import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import type { ThreadScope } from '../core/contracts.ts';
import { invariant, publicError } from '../core/errors.ts';
import { identifier } from '../core/validate.ts';
import type { ControlStore } from './store.ts';
import type { TenantAuthenticator } from './auth.ts';
import { ThreadContentStore, ThreadLocks } from './content.ts';

export interface ApiServices {
  store: ControlStore;
  auth: TenantAuthenticator;
  content: ThreadContentStore;
  /** Shared with trusted worker output persistence; never held while awaiting worker RPC. */
  locks?: ThreadLocks;
  /** Explicit optional adapters: missing functionality returns unavailable, never fake success. */
  deploy?: (tenantId: string, bundle: unknown) => Promise<unknown>;
  resume?: (scope: ThreadScope) => Promise<unknown>;
  suspend?: (scope: ThreadScope) => Promise<void>;
  dispatch?: (scope: ThreadScope) => Promise<void>;
  removeContent?: (scope: ThreadScope, workerId: string | null) => Promise<void>;
  readArtifacts?: (scope: ThreadScope) => Promise<unknown>;
}
async function jsonBody(request: IncomingMessage, maxBytes = 1_048_576): Promise<Record<string, unknown>> {
  invariant(request.headers['content-type']?.split(';')[0] === 'application/json', 'CONTENT_TYPE', 'Expected application/json.', 415);
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    invariant(size <= maxBytes, 'BODY_TOO_LARGE', 'Request exceeds its byte limit.', 413);
    chunks.push(Buffer.from(chunk));
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { invariant(false, 'INVALID_JSON', 'Invalid JSON.', 400); }
  invariant(value && typeof value === 'object' && !Array.isArray(value), 'INVALID_JSON', 'Expected a JSON object.', 400);
  return value as Record<string, unknown>;
}
function send(response: ServerResponse, status: number, body: unknown): void {
  sendJson(response, status, JSON.stringify(body));
}
function sendJson(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  response.end(body);
}
export const MAX_HISTORY_RESPONSE_BYTES = 8 * 1024 * 1024;
function fields(body: Record<string, unknown>, allowed: string[]): void {
  invariant(Object.keys(body).every(key => allowed.includes(key)), 'UNKNOWN_FIELD', 'Unsupported request field.', 400);
}
export function createControlHandler(services: ApiServices): RequestListener {
  const locks = services.locks ?? new ThreadLocks();
  return (request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://control.invalid');
      if (request.method === 'GET' && url.pathname === '/healthz') return send(response, 200, { status: 'ok', mode: services.store.mode });
      const tenantId = services.auth.authenticate(request.headers.authorization);
      if (request.method === 'POST' && url.pathname === '/v1/deployments') {
        invariant(services.deploy, 'BUILD_UNAVAILABLE', 'No attested build service is configured.', 503);
        return send(response, 201, await services.deploy(tenantId, await jsonBody(request, 16 * 1024 * 1024)));
      }
      if (request.method === 'POST' && url.pathname === '/v1/threads') {
        const body = await jsonBody(request); fields(body, ['deploymentId']);
        invariant(typeof body.deploymentId === 'string', 'INVALID_REQUEST', 'deploymentId is required.', 400);
        const key = request.headers['idempotency-key'];
        invariant(typeof key === 'string', 'IDEMPOTENCY_REQUIRED', 'Idempotency-Key is required.', 400); identifier(key);
        return send(response, 201, services.store.createThread(tenantId, body.deploymentId, key));
      }
      const lookup = /^\/v1\/thread-requests\/([a-zA-Z0-9_-]+)$/.exec(url.pathname);
      if (request.method === 'GET' && lookup) {
        invariant(url.search === '', 'INVALID_REQUEST', 'Thread lookup does not accept query parameters.', 400);
        const thread = services.store.findThreadRequest(tenantId, identifier(lookup[1]!));
        invariant(thread, 'NOT_FOUND', 'Thread request not found.', 404);
        return send(response, 200, thread);
      }
      const messageLookup = /^\/v1\/threads\/([a-zA-Z0-9_-]+)\/message-requests\/([a-zA-Z0-9_-]+)$/.exec(url.pathname);
      if (request.method === 'GET' && messageLookup) {
        invariant(url.search === '', 'INVALID_REQUEST', 'Message lookup does not accept query parameters.', 400);
        const message = services.store.messageRequest({ tenantId, threadId: identifier(messageLookup[1]!) }, identifier(messageLookup[2]!));
        invariant(message, 'NOT_FOUND', 'Message request not found.', 404);
        return send(response, 200, message);
      }
      const match = /^\/v1\/threads\/([a-zA-Z0-9_-]+)(?:\/(messages|resume|suspend|artifacts))?$/.exec(url.pathname);
      invariant(match, 'NOT_FOUND', 'Route not found.', 404);
      const scope = { tenantId, threadId: identifier(match[1]!) };
      services.store.getThread(scope); // Check ownership before disclosing adapter/config state.
      if (request.method === 'GET' && !match[2]) return send(response, 200, services.store.getThread(scope));
      if (request.method === 'GET' && match[2] === 'messages') {
        invariant([...url.searchParams.keys()].every(key => ['cursor', 'limit'].includes(key)) && url.searchParams.getAll('cursor').length <= 1 && url.searchParams.getAll('limit').length <= 1, 'INVALID_PAGE', 'Unsupported or repeated history parameter.', 400);
        const rawLimit = url.searchParams.get('limit');
        invariant(rawLimit === null || /^[1-9][0-9]{0,2}$/.test(rawLimit), 'INVALID_PAGE', 'History limit must be between 1 and 100.', 400);
        const limit = rawLimit === null ? 100 : Number(rawLimit);
        invariant(limit <= 100, 'INVALID_PAGE', 'History limit must be between 1 and 100.', 400);
        const cursor = url.searchParams.get('cursor');
        const page = services.store.messagePage(scope, { limit, ...(cursor === null ? {} : { cursor }) });
        const parts: string[] = []; let bytes = 0; let lastId: string | undefined;
        // Read one bounded blob at a time; stop before the aggregate response exceeds its budget.
        for (const message of page.messages) {
          const { outputRef, ...metadata } = message;
          const output = outputRef ? JSON.parse((await services.content.read(scope, outputRef, MAX_HISTORY_RESPONSE_BYTES)).toString()) as unknown : undefined;
          const part = JSON.stringify({ ...metadata, ...(outputRef ? { output } : {}) });
          const length = Buffer.byteLength(part) + (parts.length ? 1 : 0);
          if (bytes + length > MAX_HISTORY_RESPONSE_BYTES - 256) {
            invariant(parts.length > 0, 'HISTORY_OUTPUT_TOO_LARGE', 'One message output exceeds the history response limit.', 413);
            break;
          }
          parts.push(part); bytes += length; lastId = message.id;
        }
        invariant(!['deleting', 'deleted'].includes(services.store.getThread(scope).status), 'THREAD_DELETED', 'Thread is terminal.', 410);
        const hasMore = parts.length < page.messages.length || page.nextCursor !== undefined;
        const body = `{"messages":[${parts.join(',')}]${hasMore ? `,"nextCursor":${JSON.stringify(lastId)}` : ''}}`;
        invariant(Buffer.byteLength(body) <= MAX_HISTORY_RESPONSE_BYTES, 'HISTORY_RESPONSE_LIMIT', 'History response exceeds its limit.', 413);
        return sendJson(response, 200, body);
      }
      if (request.method === 'POST' && match[2] === 'messages') {
        const body = await jsonBody(request); fields(body, ['text']);
        invariant(typeof body.text === 'string' && body.text.trim().length > 0, 'INVALID_REQUEST', 'A nonempty text message is required.', 400);
        const key = request.headers['idempotency-key'];
        invariant(typeof key === 'string', 'IDEMPOTENCY_REQUIRED', 'Idempotency-Key is required.', 400); identifier(key);
        const text = body.text;
        const result = await locks.run(scope, async () => {
          const current = services.store.getThread(scope);
          invariant(!['deleting', 'deleted'].includes(current.status), 'THREAD_DELETED', 'Thread is terminal.', 410);
          const bytes = Buffer.from(text);
          const prior = services.store.findAcceptedMessage(scope, key, `sha256:${createHash('sha256').update(bytes).digest('hex')}`);
          if (prior) return prior;
          const content = await services.content.put(scope, bytes);
          return services.store.acceptMessage(scope, key, content.digest, content.ref);
        });
        send(response, 202, { messageId: result.id, status: result.status, duplicate: result.duplicate });
        if (services.dispatch) void services.dispatch(scope).catch(() => { /* Durable message remains visible for reconciliation. */ });
        return;
      }
      if (request.method === 'POST' && match[2] === 'resume') {
        invariant(services.resume, 'RUNTIME_UNAVAILABLE', 'No worker runtime is configured.', 503);
        return send(response, 200, await services.resume(scope));
      }
      if (request.method === 'POST' && match[2] === 'suspend') {
        invariant(services.suspend, 'RUNTIME_UNAVAILABLE', 'No worker runtime is configured.', 503);
        await services.suspend(scope); return send(response, 200, services.store.getThread(scope));
      }
      if (request.method === 'GET' && match[2] === 'artifacts') {
        invariant(services.readArtifacts, 'ARTIFACTS_UNAVAILABLE', 'Artifact service is not configured.', 503);
        return send(response, 200, await services.readArtifacts(scope));
      }
      if (request.method === 'DELETE' && !match[2]) {
        const deletion = await locks.run(scope, async () => {
          const current = services.store.getThread(scope);
          if (current.status === 'deleted') return { complete: true, workerId: current.workerId };
          const { workerId } = services.store.beginDeletion(scope);
          return { complete: false, workerId };
        });
        if (!deletion.complete && services.removeContent) {
          // Tombstone fences new writes; release admission lock before a remote
          // stop waits for an in-flight output callback to observe that fence.
          services.store.assertDeletionSafe(scope);
          await services.removeContent(scope, deletion.workerId);
          await locks.run(scope, async () => {
            if (services.store.getThread(scope).status === 'deleted') return;
            services.store.assertDeletionSafe(scope);
            await services.content.removeThread(scope);
            services.store.completeDeletion(scope);
          });
        }
        const result = services.store.getThread(scope);
        return send(response, result.status === 'deleted' ? 200 : 202, result);
      }
      invariant(false, 'NOT_FOUND', 'Route not found.', 404);
    })().catch(error => { const result = publicError(error); if (!response.headersSent) send(response, result.status, { error: { code: result.code, message: result.message } }); else response.destroy(); });
  };
}
export function createControlServer(services: ApiServices): Server {
  const server = createServer(createControlHandler(services));
  server.requestTimeout = 30_000; server.headersTimeout = 10_000; server.maxHeadersCount = 32;
  return server;
}
