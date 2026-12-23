import { timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { Lease, OperationGuard } from '../core/contracts.ts';
import { invariant, PlatformError, publicError } from '../core/errors.ts';
import { identifier, positiveInteger } from '../core/validate.ts';
import { connectVerifiedDestination, type ConnectionOptionsVerified } from '../providers/channel.ts';
import { gatewayFailureDiagnostic, gatewayResponseFailure, type GatewayFailureDiagnostic, type GatewayFailureStage } from '../worker/gateway-diagnostics.ts';

export interface GuestRelayOptions {
  connection: ConnectionOptionsVerified;
  lease: Lease;
  guard: OperationGuard;
  /** Guest-local capabilities only. No account credential is accepted by this service. */
  capabilities: { inference: string; market?: string };
  gatewayCapability(lease: Lease, purpose: 'inference' | 'market', signal?: AbortSignal): Promise<string>;
  /** Cancels the underlying authority request, keeping cancellation resource-bounded. */
  assertActive?(signal: AbortSignal): Promise<void>;
  maxConcurrent?: number;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  timeoutMs?: number;
  /** Trusted runtime identity is captured before any await, never read from the agent request. */
  diagnostics?: {
    captureMessageId(): string | undefined;
    record(messageId: string, diagnostic: GatewayFailureDiagnostic, signal: AbortSignal): Promise<void>;
  };
}
function matches(actual: string | undefined, expected: string | undefined): boolean {
  if (!expected || !actual?.startsWith('Bearer ')) return false;
  const left = Buffer.from(actual.slice(7)), right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}
async function cancellable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new PlatformError('RELAY_CANCELLED', 'The guest request was cancelled.', 503));
    signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
  });
  try { return await Promise.race([operation, cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}

/** Fixed-route guest bridge; it cannot fetch arbitrary origins, URLs or supervisor endpoints. */
export function createGuestRelay(options: GuestRelayOptions): { server: Server; close(): Promise<void> } {
  invariant(options.connection.policy.expectedInstanceId, 'GATEWAY_IDENTITY_REQUIRED', 'The gateway requires an exact attested service instance.');
  for (const token of Object.values(options.capabilities)) invariant(typeof token === 'string' && token.length >= 32 && token.length <= 256 && !/[\r\n\0]/.test(token), 'RELAY_CAPABILITY', 'A scoped guest capability is required.');
  const maxConcurrent = positiveInteger(options.maxConcurrent ?? 8, 64);
  const requestLimit = positiveInteger(options.maxRequestBytes ?? 1024 * 1024, 8 * 1024 * 1024);
  const responseLimit = positiveInteger(options.maxResponseBytes ?? 16 * 1024 * 1024, 64 * 1024 * 1024);
  const timeoutMs = positiveInteger(options.timeoutMs ?? 120_000, 300_000);
  const closing = new AbortController(); let active = 0;
  const server = createServer((request, response) => {
    void (async () => {
      const purpose = request.url === '/v1/chat/completions' ? 'inference' : request.url === '/mcp' ? 'market' : undefined;
      invariant(purpose, 'NOT_FOUND', 'Relay route not found.', 404);
      invariant(matches(request.headers.authorization, options.capabilities[purpose]), 'UNAUTHORIZED', 'A scoped guest capability is required.', 401);
      invariant(request.method === 'POST', 'METHOD_NOT_ALLOWED', 'Only POST is supported.', 405);
      invariant(request.headers.origin === undefined && request.headers['content-encoding'] === undefined && request.headers['content-type']?.split(';')[0]?.trim() === 'application/json', 'INVALID_REQUEST', 'Expected a direct JSON gateway request.', 400);
      invariant(!closing.signal.aborted && active < maxConcurrent, 'RELAY_CAPACITY', 'The guest relay is unavailable.', 503);
      const captured = purpose === 'inference' ? options.diagnostics?.captureMessageId() : undefined;
      const messageId = captured === undefined ? undefined : identifier(captured);
      const declared = request.headers['content-length'];
      invariant(declared === undefined || (/^\d+$/.test(declared) && Number(declared) <= requestLimit), 'REQUEST_TOO_LARGE', 'Request exceeds its byte limit.', 413);
      active++;
      const disconnected = new AbortController();
      const abort = () => disconnected.abort();
      const closed = () => { if (!response.writableEnded) abort(); };
      request.once('aborted', abort); response.once('close', closed);
      const signal = AbortSignal.any([options.guard.signal, closing.signal, disconnected.signal, AbortSignal.timeout(timeoutMs)]);
      const terminate = () => { if (!request.complete) request.destroy(); };
      signal.addEventListener('abort', terminate, { once: true });
      const check = async () => { signal.throwIfAborted(); await cancellable(options.assertActive ? options.assertActive(signal) : options.guard.assertActive(), signal); signal.throwIfAborted(); };
      let stage: GatewayFailureStage = 'authorize', diagnosticAttempted = false;
      const record = async (diagnostic: GatewayFailureDiagnostic) => {
        if (messageId === undefined || !options.diagnostics || diagnosticAttempted || signal.aborted) return;
        diagnosticAttempted = true;
        const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
        // Metadata failure never replaces the gateway error. The authority owns
        // the final exact-message/lease check; no callback is retried.
        try { await cancellable(options.diagnostics.record(messageId, diagnostic, boundedSignal), boundedSignal); } catch { /* Preserve primary failure. */ }
      };
      try {
        await check();
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of request) { signal.throwIfAborted(); const bytes = Buffer.from(chunk); size += bytes.length; invariant(size <= requestLimit, 'REQUEST_TOO_LARGE', 'Request exceeds its byte limit.', 413); chunks.push(bytes); }
        // Verify before requesting a fresh upstream capability. Neither the local
        // capability nor caller-selected routing headers are forwarded upstream.
        stage = 'connect';
        const destination = await connectVerifiedDestination({ ...options.connection, signal, maxResponseBytes: responseLimit, requestTimeoutMs: timeoutMs, identityLifetimeMs: timeoutMs });
        try {
          await check();
          stage = 'capability';
          const capability = await cancellable(options.gatewayCapability(options.lease, purpose, signal), signal);
          invariant(typeof capability === 'string' && capability.length >= 16 && capability.length <= 4096 && !/[\r\n\0]/.test(capability), 'RELAY_CAPABILITY', 'The upstream capability is invalid.', 503);
          await check();
          const headers: Record<string, string> = { authorization: `Bearer ${capability}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
          if (purpose === 'market' && request.headers['mcp-protocol-version'] !== undefined) {
            invariant(request.headers['mcp-protocol-version'] === '2025-06-18', 'INVALID_REQUEST', 'Unsupported MCP protocol version.', 400);
            headers['mcp-protocol-version'] = '2025-06-18';
          }
          // A lost response may represent an executed Market mutation. Never retry.
          stage = 'upstream';
          const upstream = await destination.request(request.url!, { method: 'POST', headers, body: Buffer.concat(chunks), signal });
          const body = Buffer.from(await upstream.arrayBuffer());
          const contentType = upstream.headers.get('content-type');
          stage = 'response';
          invariant(body.length <= responseLimit && (body.length === 0 || contentType?.startsWith('application/json') || (purpose === 'inference' && contentType?.startsWith('text/event-stream'))), 'RELAY_RESPONSE', 'Gateway response is invalid.', 502);
          await check();
          if (purpose === 'inference' && upstream.status >= 400 && messageId !== undefined) {
            await record(gatewayResponseFailure(upstream.status, body)); await check();
          }
          invariant(!response.destroyed && !response.headersSent, 'RELAY_CANCELLED', 'The guest request was cancelled.', 503);
          response.writeHead(upstream.status, { 'content-type': contentType ?? 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(body);
        } finally { destination.close(); }
      } catch (error) {
        await record(gatewayFailureDiagnostic(stage, error)); throw error;
      } finally { active--; signal.removeEventListener('abort', terminate); request.removeListener('aborted', abort); response.removeListener('close', closed); }
    })().catch(error => {
      const safe = publicError(error);
      if (!response.destroyed && !response.headersSent) response.writeHead(safe.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: { code: safe.code, message: safe.message } }));
      else if (!response.writableEnded) response.destroy();
    });
  });
  server.requestTimeout = timeoutMs; server.headersTimeout = Math.min(10_000, timeoutMs); server.maxHeadersCount = 32; server.maxConnections = maxConcurrent + 8;
  return { server, close: async () => {
    closing.abort(new PlatformError('RELAY_CLOSED', 'The guest relay is closed.', 503));
    if (!server.listening) return;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  } };
}
