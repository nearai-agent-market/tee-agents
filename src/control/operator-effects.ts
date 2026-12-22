import type { IncomingMessage, RequestListener } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { invariant, publicError } from '../core/errors.ts';
import { identifier } from '../core/validate.ts';
import type { OperatorAuthenticator } from './operator.ts';
import type { ControlStore } from './store.ts';

async function input(request: IncomingMessage) {
  invariant(request.method === 'POST' && request.url === '/v1/operator/effects/observe', 'INVALID_REQUEST', 'Effects observation requires the exact POST route.', 400);
  invariant(request.headers['content-type']?.split(';')[0] === 'application/json', 'CONTENT_TYPE', 'Expected application/json.', 415);
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    size += chunk.length; invariant(size <= 1024, 'BODY_TOO_LARGE', 'Effects observation exceeds its byte limit.', 413); chunks.push(Buffer.from(chunk));
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { invariant(false, 'INVALID_JSON', 'Invalid JSON.', 400); }
  invariant(value && typeof value === 'object' && !Array.isArray(value), 'INVALID_REQUEST', 'Expected effects observation parameters.', 400);
  const row = value as Record<string, unknown>;
  invariant(Object.keys(row).length === 4 && Object.keys(row).every(key => ['tenantId', 'threadId', 'assignmentId', 'generation'].includes(key)), 'INVALID_REQUEST', 'Effects observation requires an exact scope, assignment and generation.', 400);
  invariant(typeof row.generation === 'number' && Number.isSafeInteger(row.generation) && row.generation >= 0, 'INVALID_REQUEST', 'A current thread generation is required.', 400);
  return { tenantId: identifier(row.tenantId as string), threadId: identifier(row.threadId as string), assignmentId: identifier(row.assignmentId as string), generation: row.generation };
}

/** Local durable statuses, not independent proof of upstream success or reconciliation. */
export function createOperatorEffectsHandler(options: { auth: OperatorAuthenticator; store: ControlStore; signal: AbortSignal }): RequestListener {
  return (request, response) => {
    void (async () => {
      options.auth.authenticate(request.headers.authorization);
      const scope = await input(request), { store } = options;
      options.signal.throwIfAborted();
      const original = store.observeEffects(scope, scope.assignmentId, scope.generation);
      const encoded = JSON.stringify({ schema: 'tee-agents/operator-effects@1', ...scope, observedAt: Date.now(), complete: true, effects: original.effects });
      invariant(Buffer.byteLength(encoded) <= 256 * 1024, 'OPERATOR_LIMIT', 'Effects observation exceeds its bounded response.');
      options.signal.throwIfAborted();
      invariant(isDeepStrictEqual(store.observeEffects(scope, scope.assignmentId, scope.generation), original), 'EFFECTS_OBSERVATION_CHANGED', 'Effects or their authority changed during observation.', 409);
      // Synchronous final epoch, binding, generation, terminal-state and full-status
      // fence above: no await between it and output. No lease is issued or reopened.
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(encoded);
    })().catch(error => {
      const safe = publicError(error);
      if (!response.headersSent) response.writeHead(safe.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: { code: safe.code, message: safe.message } })); else response.destroy();
    });
  };
}
