import type { RequestListener } from 'node:http';
import type { Server } from 'node:https';
import { createControlHandler, type ApiServices } from '../control/api.ts';
import { ThreadLocks } from '../control/content.ts';
import { WorkerAuthorityService, type WorkerAuthorityOptions } from '../control/worker-authority.ts';
import { createEvidenceHandler, type EvidenceAttester } from '../providers/evidence.ts';
import { invariant, publicError } from '../core/errors.ts';
import { createTrustedTlsServer, createWorkerPeerAuthenticator, type ServiceTlsIdentity } from './tls.ts';
import { validateControlBootstrapReceipt, type ControlBootstrapReceipt } from './control-health.ts';

export interface ControlServiceOptions {
  api: ApiServices;
  identity: ServiceTlsIdentity;
  certificatePath: string;
  dstackEndpoint: string;
  bootstrapReceipt?: ControlBootstrapReceipt;
  verifyBackup: WorkerAuthorityOptions['verifyBackup'];
  inference: RequestListener;
  market: RequestListener;
  packages: RequestListener;
  checkpoints: RequestListener;
  operator?: RequestListener;
  requestTimeoutMs?: number;
}

/** One trusted TLS boundary for the customer API, supervisor callbacks and scoped gateways. */
export function createControlService(options: ControlServiceOptions, attester?: EvidenceAttester): Server {
  const receipt = options.bootstrapReceipt === undefined ? undefined : validateControlBootstrapReceipt(options.bootstrapReceipt);
  invariant(options.api.store.mode === 'phala', 'DEPLOYMENT_REQUIRED', 'The trusted control service requires Phala mode.');
  invariant(options.dstackEndpoint.startsWith('/') && !options.dstackEndpoint.includes('\0'), 'DSTACK_SOCKET_REQUIRED', 'The control service requires its local dstack socket.');
  invariant([options.inference, options.market, options.packages, options.checkpoints].every(handler => typeof handler === 'function'), 'GATEWAYS_REQUIRED', 'Scoped gateways and authenticated source/storage handlers are required.');
  const locks = options.api.locks ?? new ThreadLocks();
  const api = createControlHandler({ ...options.api, locks });
  const authority = new WorkerAuthorityService({ store: options.api.store, content: options.api.content, locks,
    authenticateWorker: createWorkerPeerAuthenticator(options.api.store.pool), verifyBackup: options.verifyBackup });
  // Session bursts may all request fresh evidence. Keep quote generation bounded
  // while briefly queueing challenges instead of rejecting an eleven-worker burst.
  const evidence = createEvidenceHandler({ certificatePath: options.certificatePath, dstackEndpoint: options.dstackEndpoint,
    maxConcurrent: 4, maxQueued: 16, queueTimeoutMs: 5000 }, attester);
  const handler: RequestListener = (request, response) => {
    void (async () => {
      if (await evidence(request, response)) return;
      if (request.url === '/v1/health') {
        invariant(request.method === 'GET' && !request.headers['content-length'] && !request.headers['transfer-encoding'], 'INVALID_REQUEST', 'Control health requires a GET request without a body.', 400);
        invariant(receipt, 'CONTROL_BOOTSTRAP_UNAVAILABLE', 'No sealed control bootstrap receipt is available.', 503);
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ schema: 'tee-agents/control-health@1', ...receipt }));
        return;
      }
      if (request.url?.startsWith('/v1/worker-authority/')) return authority.handler(request, response);
      if (request.url?.startsWith('/v1/operator/')) {
        invariant(options.operator, 'OPERATOR_UNAVAILABLE', 'Operator management is unavailable.', 503);
        return options.operator(request, response);
      }
      if (request.url === '/v1/worker-package') return options.packages(request, response);
      if (request.url?.startsWith('/v1/checkpoints/')) return options.checkpoints(request, response);
      if (request.url === '/v1/chat/completions') return options.inference(request, response);
      if (request.url === '/mcp') return options.market(request, response);
      return api(request, response);
    })().catch(error => {
      const safe = publicError(error);
      if (!response.headersSent) response.writeHead(safe.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: { code: safe.code, message: safe.message } }));
      else response.destroy();
    });
  };
  return createTrustedTlsServer({ identity: options.identity, handler, ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }) });
}
