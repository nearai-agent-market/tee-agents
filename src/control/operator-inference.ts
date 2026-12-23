import type { IncomingMessage, RequestListener } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { invariant, PlatformError, publicError } from '../core/errors.ts';
import { identifier, positiveInteger } from '../core/validate.ts';
import type { GatewayRecords } from '../services/gateway-records.ts';
import type { OperatorAuthenticator } from './operator.ts';
import type { ControlStore } from './store.ts';

async function input(request: IncomingMessage) {
  invariant(request.method === 'POST' && request.url === '/v1/operator/inference/observe', 'INVALID_REQUEST', 'Inference observation requires the exact POST route.', 400);
  invariant(request.headers['content-type']?.split(';')[0] === 'application/json', 'CONTENT_TYPE', 'Expected application/json.', 415);
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    size += chunk.length; invariant(size <= 1024, 'BODY_TOO_LARGE', 'Inference observation exceeds its byte limit.', 413); chunks.push(Buffer.from(chunk));
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { invariant(false, 'INVALID_JSON', 'Invalid JSON.', 400); }
  invariant(value && typeof value === 'object' && !Array.isArray(value), 'INVALID_REQUEST', 'Expected inference observation parameters.', 400);
  const row = value as Record<string, unknown>;
  invariant(Object.keys(row).length === 2 && Object.keys(row).every(key => ['tenantId', 'threadId'].includes(key)), 'INVALID_REQUEST', 'An exact tenant and thread are required.', 400);
  return { tenantId: identifier(row.tenantId as string), threadId: identifier(row.threadId as string) };
}

/** Durable verified receipts only: never a claim that output or an agent turn completed. */
export function createOperatorInferenceHandler(options: {
  auth: OperatorAuthenticator; store: ControlStore; records: Pick<GatewayRecords, 'summarizeInferenceEvidence'>; signal: AbortSignal; timeoutMs?: number;
}): RequestListener {
  const timeoutMs = positiveInteger(options.timeoutMs ?? 5000, 30_000);
  return (request, response) => {
    const disconnected = new AbortController(), deadline = new AbortController();
    const signal = AbortSignal.any([options.signal, disconnected.signal, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(), timeoutMs), abort = () => disconnected.abort();
    request.once('aborted', abort); response.once('close', abort);
    const active = () => invariant(!signal.aborted, 'INFERENCE_OBSERVATION_CANCELLED', 'Inference observation was cancelled.', 409);
    async function bounded<T>(operation: () => Promise<T>): Promise<T> {
      active(); let rejectAborted = () => {};
      try {
        return await new Promise<T>((resolve, reject) => {
          rejectAborted = () => reject(new PlatformError('INFERENCE_OBSERVATION_CANCELLED', 'Inference observation was cancelled.', 409));
          signal.addEventListener('abort', rejectAborted, { once: true });
          Promise.resolve().then(() => { active(); return operation(); }).then(value => { try { active(); resolve(value); } catch (error) { reject(error); } }, reject);
        });
      } finally { signal.removeEventListener('abort', rejectAborted); }
    }
    void (async () => {
      options.auth.authenticate(request.headers.authorization);
      const scope = await bounded(() => input(request)); active();
      const original = options.store.observeInferenceScope(scope);
      const summary = await bounded(() => options.records.summarizeInferenceEvidence(scope));
      invariant([summary.observedAt, summary.verifiedReceipts, summary.completionTokens, summary.totalTokens].every(value => Number.isSafeInteger(value) && value >= 0)
        && summary.verifiedReceipts <= 1000 && summary.completionTokens <= summary.totalTokens
        && (summary.verifiedReceipts !== 0 || summary.totalTokens === 0), 'INFERENCE_EVIDENCE_INVALID', 'Stored inference evidence is invalid.', 409);
      const encoded = JSON.stringify({ schema: 'tee-agents/operator-inference@1', ...scope, observedAt: summary.observedAt,
        complete: true, scope: 'thread-lifetime', evidence: summary.verifiedReceipts === 0 ? 'none_recorded' : 'verified_provider_receipts',
        verifiedReceipts: summary.verifiedReceipts, completionTokens: summary.completionTokens, totalTokens: summary.totalTokens,
        turnCompletion: 'not_recorded', outputRelease: 'not_recorded', generationAttribution: 'not_recorded' });
      invariant(Buffer.byteLength(encoded) <= 2048, 'OPERATOR_LIMIT', 'Inference observation exceeds its bounded response.');
      active();
      invariant(isDeepStrictEqual(options.store.observeInferenceScope(scope), original), 'INFERENCE_OBSERVATION_CHANGED', 'Inference observation authority changed.', 409);
      active();
      // No await after the final epoch, thread binding and tombstone fence.
      // Immutable receipts were fully enumerated at observedAt; later additions
      // are not attributed to this observation or to any generation/message.
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(encoded);
    })().catch(error => {
      const safe = publicError(error);
      if (!response.headersSent && !response.destroyed) response.writeHead(safe.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: { code: safe.code, message: safe.message } })); else response.destroy();
    }).finally(() => { clearTimeout(timer); request.removeListener('aborted', abort); response.removeListener('close', abort); });
  };
}
