import type { RequestListener } from 'node:http';
import type { Server } from 'node:https';
import { invariant } from '../core/errors.ts';
import { digest, identifier } from '../core/validate.ts';
import { hex } from '../providers/attestation.ts';
import { createEvidenceHandler, type EvidenceAttester } from '../providers/evidence.ts';
import { closeTrustedServer, createTrustedTlsServer, type ServiceTlsIdentity } from './tls.ts';

const STAGES = ['runtime_image', 'network_boundary', 'runtime_services', 'listener'] as const;
type Stage = typeof STAGES[number];
const CODES = new Set(['STARTUP_FAILED', 'RUNTIME_IMAGE', 'RUNTIME_BOUNDARY_TIMEOUT', 'RUNTIME_BOUNDARY_OUTPUT', 'RUNTIME_NETWORK',
  'GUEST_NETWORK', 'GUEST_NETWORK_CLEANUP', 'GUEST_PREFLIGHT', 'GUEST_STATE', 'GUEST_OWNERSHIP', 'GUEST_WORKER_SPENT',
  'BOOTSTRAP_CONFIG', 'BOOTSTRAP_PATH', 'WORKER_IDENTITY_MISMATCH', 'TLS_IDENTITY_INVALID', 'WORKER_NOT_HEALTHY',
  'EACCES', 'EPERM', 'ENOENT', 'EEXIST', 'ENOSPC', 'EROFS', 'EADDRINUSE', 'EADDRNOTAVAIL']);
export interface WorkerStartupReceipt { workerId: string; bootstrapId: string; environmentDigest: string; instanceId: string; imageDigest: string }
export interface WorkerStartupStatus extends WorkerStartupReceipt {
  schema: 'tee-agents/worker-startup@1'; stage: Stage; state: 'starting' | 'failed'; code: string | null;
}
function receipt(input: WorkerStartupReceipt): WorkerStartupReceipt {
  identifier(input.workerId); identifier(input.bootstrapId); hex(input.instanceId, 20); digest(input.imageDigest);
  invariant(/^[a-f0-9]{64}$/.test(input.environmentDigest), 'WORKER_STARTUP_RECORD', 'A sealed environment digest is required.');
  return { workerId: input.workerId, bootstrapId: input.bootstrapId, environmentDigest: input.environmentDigest, instanceId: input.instanceId, imageDigest: input.imageDigest };
}
export function workerStartupCode(error: unknown): string {
  try { const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined; return typeof code === 'string' && CODES.has(code) ? code : 'STARTUP_FAILED'; }
  catch { return 'STARTUP_FAILED'; }
}
/** Observers must validate the exact sealed receipt after verifying the TLS/TEE channel. */
export function validateWorkerStartupStatus(raw: unknown, expected: WorkerStartupReceipt): Readonly<WorkerStartupStatus> {
  const bound = receipt(expected);
  invariant(raw && typeof raw === 'object' && !Array.isArray(raw), 'WORKER_STARTUP_RECORD', 'A startup record is required.');
  const row = raw as WorkerStartupStatus;
  invariant(Object.keys(row).length === 9 && row.schema === 'tee-agents/worker-startup@1' && Object.entries(bound).every(([key, value]) => row[key as keyof WorkerStartupReceipt] === value)
    && STAGES.includes(row.stage) && (row.state === 'starting' && row.code === null || row.state === 'failed' && typeof row.code === 'string' && CODES.has(row.code)),
  'WORKER_STARTUP_RECORD', 'Startup status differs from the exact sealed receipt or fixed vocabulary.');
  return Object.freeze({ schema: row.schema, ...bound, stage: row.stage, state: row.state, code: row.code });
}

interface WorkerHandle { server: Server; close(): Promise<void> }
/**
 * A separate, admission-free listener exists only during sealed startup. It always
 * returns health 503; no RPC or tenant resources are reachable. It is fully closed
 * before the unchanged worker service listens, including existing keepalive sockets.
 * Failure keeps only this read-only listener for diagnosis, without restarting work.
 */
export async function startWorkerWithDiagnostics(options: {
  receipt: WorkerStartupReceipt; identity: ServiceTlsIdentity; certificatePath: string; dstackEndpoint: string;
  port: number; host?: string; signal: AbortSignal;
  pullImage(): Promise<void>; checkNetwork(): Promise<void>; createWorker(): Promise<WorkerHandle>;
}, attester?: EvidenceAttester): Promise<{ ready: boolean; close(): Promise<void> }> {
  const bound = receipt(options.receipt);
  let stage: Stage = 'runtime_image', failureCode: string | null = null;
  const evidence = createEvidenceHandler({ certificatePath: options.certificatePath, dstackEndpoint: options.dstackEndpoint, timeoutMs: 5000, maxConcurrent: 2 }, attester);
  const unavailable = '{"error":{"code":"WORKER_STARTING"}}';
  const handler: RequestListener = (request, response) => {
    void (async () => {
      if (await evidence(request, response)) return;
      const body = request.method === 'GET' && request.url === '/v1/health' && !request.headers['content-length'] && !request.headers['transfer-encoding']
        ? JSON.stringify(validateWorkerStartupStatus({ schema: 'tee-agents/worker-startup@1', ...bound, stage, state: failureCode === null ? 'starting' : 'failed', code: failureCode }, bound)) : unavailable;
      response.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(body);
    })().catch(() => { if (!response.headersSent) response.writeHead(503).end(unavailable); else response.destroy(); });
  };
  const diagnostic = createTrustedTlsServer({ identity: options.identity, handler, requestTimeoutMs: 10_000, maxConnections: 8 });
  const listen = async (server: Server) => {
    options.signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port, options.host ?? '0.0.0.0', () => { server.removeListener('error', reject); resolve(); });
    });
  };
  let worker: WorkerHandle | undefined;
  let closing: Promise<void> | undefined;
  const closeDiagnostic = () => diagnostic.listening ? closeTrustedServer(diagnostic, async () => undefined, 5000) : Promise.resolve();
  const close = () => closing ??= (async () => { try { await closeDiagnostic(); } finally { await worker?.close(); } })();
  try {
    await listen(diagnostic);
    options.signal.throwIfAborted(); await options.pullImage();
    options.signal.throwIfAborted(); stage = 'network_boundary'; await options.checkNetwork();
    options.signal.throwIfAborted(); stage = 'runtime_services'; worker = await options.createWorker();
    options.signal.throwIfAborted(); stage = 'listener'; await closeDiagnostic();
    await listen(worker.server);
    options.signal.throwIfAborted();
    return { ready: true, close };
  } catch (error) {
    failureCode = workerStartupCode(error);
    // Never reopen a closed diagnostic listener or infer cleanup from a timeout.
    // Before handoff, no worker listener (and therefore no admission) has existed.
    if (options.signal.aborted || !diagnostic.listening) { await close(); throw error; }
    return { ready: false, close };
  }
}
