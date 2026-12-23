import type { RequestListener } from 'node:http';
import type { Clock } from '../core/contracts.ts';
import { systemClock } from '../core/contracts.ts';
import { invariant, PlatformError, publicError } from '../core/errors.ts';
import { positiveInteger } from '../core/validate.ts';
import type { PoolSnapshot } from '../pool/contracts.ts';
import type { OperatorAuthenticator } from './operator.ts';

/** Account observation only. The callback shares the scheduler gate, never pool lifecycle actions. */
export function createOperatorInventoryHandler(options: {
  auth: OperatorAuthenticator; refresh(): Promise<void>; coverage(): PoolSnapshot['coverage'];
  signal: AbortSignal; clock?: Clock; timeoutMs?: number;
}): RequestListener {
  const clock = options.clock ?? systemClock, timeoutMs = positiveInteger(options.timeoutMs ?? 120_000, 120_000);
  return (request, response) => {
    const disconnected = new AbortController(), deadline = new AbortController();
    const signal = AbortSignal.any([options.signal, disconnected.signal, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(), timeoutMs), abort = () => disconnected.abort();
    request.once('aborted', abort); response.once('close', abort);
    const active = () => invariant(!signal.aborted, 'OPERATOR_INVENTORY_CANCELLED', 'Inventory observation was cancelled.', 409);
    void (async () => {
      options.auth.authenticate(request.headers.authorization);
      invariant(request.method === 'POST' && request.url === '/v1/operator/pool/refresh'
        && !request.headers['transfer-encoding'] && (request.headers['content-length'] === undefined || request.headers['content-length'] === '0'),
      'INVALID_REQUEST', 'Inventory refresh requires the exact bodyless POST route.', 400);
      active();
      let rejectAborted = () => {};
      try {
        // A caller timeout stops waiting, not the shared provider observation.
        // Its owner retains the scan until settlement, including during close().
        await new Promise<void>((resolve, reject) => {
          rejectAborted = () => reject(new PlatformError('OPERATOR_INVENTORY_CANCELLED', 'Inventory observation was cancelled.', 409));
          signal.addEventListener('abort', rejectAborted, { once: true });
          Promise.resolve().then(() => { active(); return options.refresh(); }).then(resolve, reject);
        });
      } finally { signal.removeEventListener('abort', rejectAborted); }
      active();
      const coverage = options.coverage(), now = clock.now();
      invariant(typeof coverage.complete === 'boolean' && Number.isSafeInteger(coverage.observedAt) && coverage.observedAt >= 0
        && Number.isSafeInteger(now) && now >= 0, 'OPERATOR_METADATA', 'Stored account coverage is invalid.');
      invariant(coverage.complete && coverage.observedAt <= now && now - coverage.observedAt <= 30_000,
        'OPERATOR_INVENTORY_PENDING', 'Complete fresh account inventory is not yet available.', 503);
      options.auth.authenticate(request.headers.authorization); active();
      // No await after the synchronous coverage read. Timestamp remains the scan
      // start, not this response time; no ownership, absence or cleanup authority.
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        .end(JSON.stringify({ schema: 'tee-agents/operator-inventory@1', complete: true, observedAt: coverage.observedAt }));
    })().catch(error => {
      const safe = publicError(error);
      if (!response.headersSent && !response.destroyed) response.writeHead(safe.status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify({ error: { code: safe.code, message: safe.message } }));
      else response.destroy();
    }).finally(() => { clearTimeout(timer); request.removeListener('aborted', abort); response.removeListener('close', abort); });
  };
}
