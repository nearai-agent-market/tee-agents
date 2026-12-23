import type { RequestListener } from 'node:http';
import { invariant } from '../core/errors.ts';
import { createEvidenceHandler, type EvidenceAttester } from '../providers/evidence.ts';
import { createTrustedTlsServer, closeTrustedServer, type ServiceTlsIdentity } from './tls.ts';
import { validateControlStartupFailure, type ControlStartupFailure } from './control-startup-state.ts';

/** No API, store, scheduler, provider, gateway or agent is reachable through this service. */
export function createControlDiagnosticService(options: {
  identity: ServiceTlsIdentity; certificatePath: string; dstackEndpoint: string; failure: ControlStartupFailure;
}, attester?: EvidenceAttester) {
  const failure = validateControlStartupFailure(options.failure, { bootstrapId: options.failure.bootstrapId, environmentDigest: options.failure.environmentDigest, instanceId: options.failure.instanceId });
  invariant(failure.diagnosticEligible, 'CONTROL_STARTUP_RECORD', 'Uncertain cleanup or prior admission cannot start a diagnostic listener.');
  const evidence = createEvidenceHandler({ certificatePath: options.certificatePath, dstackEndpoint: options.dstackEndpoint, timeoutMs: 5000, maxConcurrent: 2 }, attester);
  const handler: RequestListener = (request, response) => {
    void (async () => {
      if (await evidence(request, response)) return;
      if (request.method === 'GET' && request.url === '/v1/health' && !request.headers['content-length'] && !request.headers['transfer-encoding']) {
        response.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(JSON.stringify(failure));
        return;
      }
      response.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end('{"error":{"code":"CONTROL_STARTUP_FAILED"}}');
    })().catch(() => {
      if (!response.headersSent) response.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end('{"error":{"code":"CONTROL_STARTUP_FAILED"}}');
      else response.destroy();
    });
  };
  const server = createTrustedTlsServer({ identity: options.identity, handler, requestTimeoutMs: 10_000, maxConnections: 8 });
  let closing: Promise<void> | undefined;
  return { server, shutdownTimeoutMs: 10_000, close(): Promise<void> { return closing ??= closeTrustedServer(server, async () => undefined, 5000); } };
}
