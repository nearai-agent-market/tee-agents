import type { IncomingMessage, RequestListener } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { invariant, PlatformError, publicError } from '../core/errors.ts';
import { identifier, positiveInteger } from '../core/validate.ts';
import type { DurableMarketRecords } from '../market/adapters.ts';
import { validateMessageReceipt } from '../market/message-receipt.ts';
import type { OperatorAuthenticator } from './operator.ts';
import type { ControlStore } from './store.ts';

async function input(request: IncomingMessage) {
  invariant(request.method === 'POST' && request.url === '/v1/operator/effects/message-receipt', 'INVALID_REQUEST', 'Message receipt observation requires the exact POST route.', 400);
  invariant(request.headers['content-type']?.split(';')[0] === 'application/json', 'CONTENT_TYPE', 'Expected application/json.', 415);
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    size += chunk.length; invariant(size <= 1024, 'BODY_TOO_LARGE', 'Message receipt observation exceeds its byte limit.', 413); chunks.push(Buffer.from(chunk));
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { invariant(false, 'INVALID_JSON', 'Invalid JSON.', 400); }
  invariant(value && typeof value === 'object' && !Array.isArray(value), 'INVALID_REQUEST', 'Expected message receipt parameters.', 400);
  const row = value as Record<string, unknown>;
  invariant(Object.keys(row).length === 5 && Object.keys(row).every(key => ['tenantId', 'threadId', 'assignmentId', 'generation', 'effectId'].includes(key)), 'INVALID_REQUEST', 'An exact scope, assignment, generation and effect ID are required.', 400);
  invariant(typeof row.generation === 'number' && Number.isSafeInteger(row.generation) && row.generation > 0, 'INVALID_REQUEST', 'A current active generation is required.', 400);
  return { tenantId: identifier(row.tenantId as string), threadId: identifier(row.threadId as string), assignmentId: identifier(row.assignmentId as string), generation: row.generation, effectId: identifier(row.effectId as string) };
}

/** A stored acknowledgment only, never independent upstream outcome or reconciliation proof. */
export function createOperatorMessageReceiptHandler(options: {
  auth: OperatorAuthenticator; store: ControlStore; records: Pick<DurableMarketRecords, 'getResult'>; signal: AbortSignal; timeoutMs?: number;
}): RequestListener {
  const timeoutMs = positiveInteger(options.timeoutMs ?? 5000, 30_000);
  return (request, response) => {
    const disconnected = new AbortController(), deadline = new AbortController();
    const signal = AbortSignal.any([options.signal, disconnected.signal, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    const abort = () => disconnected.abort();
    request.once('aborted', abort); response.once('close', abort);
    const active = () => invariant(!signal.aborted, 'MESSAGE_RECEIPT_CANCELLED', 'Message receipt observation was cancelled.', 409);
    async function bounded<T>(operation: () => Promise<T>): Promise<T> {
      active(); let rejectAborted = () => {};
      try {
        return await new Promise<T>((resolve, reject) => {
          rejectAborted = () => reject(new PlatformError('MESSAGE_RECEIPT_CANCELLED', 'Message receipt observation was cancelled.', 409));
          signal.addEventListener('abort', rejectAborted, { once: true });
          Promise.resolve().then(() => { active(); return operation(); }).then(value => { try { active(); resolve(value); } catch (error) { reject(error); } }, reject);
        });
      } finally { signal.removeEventListener('abort', rejectAborted); }
    }
    void (async () => {
      options.auth.authenticate(request.headers.authorization);
      const scope = await bounded(() => input(request)), { store } = options;
      active();
      const original = store.observeMessageReceipt(scope, scope.assignmentId, scope.generation, scope.effectId);
      let receipt: ReturnType<typeof validateMessageReceipt>;
      try {
        const result = await bounded(() => options.records.getResult(scope, scope.effectId));
        receipt = validateMessageReceipt(result, scope.assignmentId);
      } catch {
        active(); throw new PlatformError('MESSAGE_RECEIPT_UNAVAILABLE', 'No intact completed message receipt is available.', 409);
      }
      const encoded = JSON.stringify({ schema: 'tee-agents/operator-message-receipt@1', ...scope, observedAt: Date.now(), receipt });
      invariant(Buffer.byteLength(encoded) <= 2048, 'OPERATOR_LIMIT', 'Message receipt observation exceeds its bounded response.');
      active();
      invariant(isDeepStrictEqual(store.observeMessageReceipt(scope, scope.assignmentId, scope.generation, scope.effectId), original), 'MESSAGE_RECEIPT_AUTHORITY_CHANGED', 'Message receipt authority changed during observation.', 409);
      active();
      // Synchronous final lease/binding/epoch/generation/tombstone/completed-state
      // fence above, with no await before output. Gateway results are immutable.
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(encoded);
    })().catch(error => {
      const safe = publicError(error);
      if (!response.headersSent && !response.destroyed) response.writeHead(safe.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: { code: safe.code, message: safe.message } })); else response.destroy();
    }).finally(() => { clearTimeout(timer); request.removeListener('aborted', abort); response.removeListener('close', abort); });
  };
}
