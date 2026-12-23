import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { invariant, publicError } from '../core/errors.ts';
import { identifier } from '../core/validate.ts';
import type { AssignmentPolicy } from '../services/gateway-policy.ts';
import type { OperatorAuthenticator } from './operator.ts';
import type { ControlStore } from './store.ts';

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  invariant(request.headers['content-type']?.split(';')[0] === 'application/json', 'CONTENT_TYPE', 'Expected application/json.', 415);
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    size += chunk.length; invariant(size <= 8192, 'BODY_TOO_LARGE', 'Assignment binding exceeds its byte limit.', 413); chunks.push(Buffer.from(chunk));
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { invariant(false, 'INVALID_JSON', 'Invalid JSON.', 400); }
  invariant(value && typeof value === 'object' && !Array.isArray(value), 'INVALID_REQUEST', 'Expected an assignment binding object.', 400);
  invariant(Object.keys(value).length === 4 && Object.keys(value).every(key => ['tenantId', 'threadId', 'deploymentId', 'approvalId'].includes(key)), 'INVALID_REQUEST', 'Binding requires only tenantId, threadId, deploymentId and approvalId.', 400);
  return value as Record<string, unknown>;
}
function send(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); response.end(JSON.stringify(value));
}
/** Local durable authority only: this endpoint never invokes or retries an upstream Market mutation. */
export function createOperatorAssignmentHandler(options: { auth: OperatorAuthenticator; store: ControlStore; policy: AssignmentPolicy }): RequestListener {
  return (request, response) => {
    void (async () => {
      options.auth.authenticate(request.headers.authorization);
      const url = new URL(request.url ?? '/', 'http://operator.invalid');
      invariant(url.search === '', 'INVALID_REQUEST', 'Assignment routes do not accept query parameters.', 400);
      if (request.method === 'POST' && url.pathname === '/v1/operator/assignments') {
        const input = await body(request);
        const scope = { tenantId: identifier(input.tenantId as string), threadId: identifier(input.threadId as string) };
        const deploymentId = identifier(input.deploymentId as string), approvalId = identifier(input.approvalId as string);
        const approval = options.policy.approvalForBinding(scope, deploymentId, approvalId);
        const binding = options.store.bindApprovedAssignment(scope, deploymentId, approval);
        return send(response, 200, binding);
      }
      const match = /^\/v1\/operator\/assignments\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
      if (request.method === 'GET' && match) {
        const binding = options.store.assignmentBinding({ tenantId: identifier(match[1]!), threadId: identifier(match[2]!) });
        invariant(binding, 'NOT_FOUND', 'Runtime assignment binding not found.', 404);
        return send(response, 200, binding);
      }
      invariant(false, 'NOT_FOUND', 'Operator assignment route not found.', 404);
    })().catch(error => { const result = publicError(error); if (!response.headersSent) send(response, result.status, { error: { code: result.code, message: result.message } }); else response.destroy(); });
  };
}
