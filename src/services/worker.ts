import type { RequestListener } from 'node:http';
import type { Server } from 'node:https';
import type { WorkerRpcService } from '../worker/rpc.ts';
import { createEvidenceHandler, type EvidenceAttester } from '../providers/evidence.ts';
import { hex } from '../providers/attestation.ts';
import { digest, identifier } from '../core/validate.ts';
import { invariant, publicError } from '../core/errors.ts';
import { createTrustedTlsServer, type ServiceTlsIdentity } from './tls.ts';

export interface WorkerServiceOptions {
  workerId: string;
  /** Public nonce identifying this bootstrap operation; never a credential. */
  bootstrapId?: string;
  /** SHA-256 of the exact received sealed environment, paired with bootstrapId. */
  environmentDigest?: string;
  /** Must come from the trusted local dstack info response and match provider discovery. */
  instanceId: string;
  imageDigest: string;
  identity: ServiceTlsIdentity;
  certificatePath: string;
  dstackEndpoint: string;
  rpc: WorkerRpcService;
  /** Actual startup probes of the pinned runtime and browser; failure stops readiness. */
  preflight(): Promise<{ browserReady: true; toolsReady: true }>;
  requestTimeoutMs?: number;
}

/** Trusted guest listener. TLS keys, dstack and RPC journals never enter the agent container. */
export async function createWorkerService(options: WorkerServiceOptions, attester?: EvidenceAttester): Promise<Server> {
  identifier(options.workerId); digest(options.imageDigest); hex(options.instanceId, 20);
  const { bootstrapId, environmentDigest } = options;
  invariant((bootstrapId === undefined) === (environmentDigest === undefined), 'BOOTSTRAP_CONFIG', 'Bootstrap receipt and environment digest must be supplied together.');
  if (bootstrapId !== undefined) { identifier(bootstrapId); invariant(/^[a-f0-9]{64}$/.test(environmentDigest!), 'BOOTSTRAP_CONFIG', 'Bootstrap environment digest is invalid.'); }
  invariant(options.dstackEndpoint.startsWith('/') && !options.dstackEndpoint.includes('\0'), 'DSTACK_SOCKET_REQUIRED', 'The worker requires its local dstack socket.');
  const ready = await options.preflight();
  invariant(ready.browserReady === true && ready.toolsReady === true, 'WORKER_NOT_HEALTHY', 'Runtime readiness probes did not pass.', 503);
  const evidence = createEvidenceHandler({ certificatePath: options.certificatePath, dstackEndpoint: options.dstackEndpoint }, attester);
  const handler: RequestListener = (request, response) => {
    void (async () => {
      if (await evidence(request, response)) return;
      if (request.method === 'GET' && request.url === '/v1/health') {
        invariant(!request.headers['content-length'] && !request.headers['transfer-encoding'], 'INVALID_REQUEST', 'Health requests cannot contain a body.', 400);
        const status = await options.rpc.health();
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({
          schema: 'tee-agents/worker-health@1', workerId: options.workerId, instanceId: options.instanceId,
          ...(bootstrapId === undefined ? {} : { bootstrapId, environmentDigest }),
          runtimeVersion: '2.6.7', stateFormat: 1, imageDigest: options.imageDigest, ...status,
          threadId: status.threadId === null ? null : 'assigned', ...ready,
        }));
        return;
      }
      options.rpc.handler(request, response);
    })().catch(error => {
      const safe = publicError(error);
      if (!response.headersSent) response.writeHead(safe.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: { code: safe.code, message: safe.message } }));
      else response.destroy();
    });
  };
  return createTrustedTlsServer({ identity: options.identity, handler, ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }) });
}
