import type { IncomingMessage, ServerResponse } from 'node:http';
import { TLSSocket } from 'node:tls';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Lease, OperationGuard, RuntimeVersion } from '../core/contracts.ts';
import { invariant, PlatformError, publicError } from '../core/errors.ts';
import { digest, identifier } from '../core/validate.ts';
import type { ControlStore } from '../control/store.ts';
import { connectVerifiedDestination, type ConnectionOptionsVerified } from '../providers/channel.ts';
import { validateRpcLease } from '../worker/rpc.ts';
import { collectSource, validateBundle, type SourceBundle } from './bundle.ts';
import { PackageRegistry, type BuiltPackage } from './registry.ts';

const MAX_REQUEST_BYTES = 8192;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export interface WorkerPackageRequest { lease: Lease; manifestRef: string }
export interface WorkerPackageResponse extends WorkerPackageRequest {
  schema: 'tee-agents/worker-package/v1';
  version: RuntimeVersion;
  source: SourceBundle;
}
export interface WorkerPackageServiceOptions {
  store: ControlStore;
  registry: PackageRegistry;
  /** Authenticate the TLS private-key holder against its provisioned, attested supervisor identity. */
  authenticateWorker(request: IncomingMessage): Promise<string>;
}
function object(value: unknown): Record<string, unknown> {
  invariant(value !== null && typeof value === 'object' && !Array.isArray(value), 'PACKAGE_REQUEST', 'Expected a package transfer object.', 400);
  return value as Record<string, unknown>;
}
function requestValue(raw: unknown): WorkerPackageRequest {
  invariant(Buffer.byteLength(JSON.stringify(raw)) <= MAX_REQUEST_BYTES, 'PACKAGE_REQUEST_LIMIT', 'Package request exceeds its byte limit.', 413);
  const input = object(raw);
  invariant(Object.keys(input).every(key => ['lease', 'manifestRef'].includes(key)), 'PACKAGE_REQUEST', 'Unexpected package request field.', 400);
  return { lease: { ...validateRpcLease(input.lease) }, manifestRef: identifier(input.manifestRef as string) };
}
function versionValue(raw: unknown): RuntimeVersion {
  const value = object(raw);
  invariant(Object.keys(value).every(key => ['packageDigest', 'imageDigest', 'runtimeVersion', 'stateFormat'].includes(key)) && value.runtimeVersion === '2.6.7' && value.stateFormat === 1, 'PACKAGE_VERSION', 'Package runtime pins are unsupported.');
  digest(value.packageDigest as string); digest(value.imageDigest as string);
  return { ...value } as unknown as RuntimeVersion;
}
function canonicalRoot(root: string): void {
  invariant(path.isAbsolute(root) && path.resolve(root) === root && root !== path.parse(root).root && !/[\x00-\x1f]/.test(root), 'PACKAGE_PATH', 'Package registry requires a canonical absolute path.');
}

/** Protected source delivery to one currently assigned supervisor; never an agent-facing endpoint. */
export class WorkerPackageService {
  private readonly options: WorkerPackageServiceOptions;
  constructor(options: WorkerPackageServiceOptions) {
    canonicalRoot(options.registry.root);
    invariant(typeof options.authenticateWorker === 'function', 'PACKAGE_AUTHORITY', 'Authenticated supervisor identity is required.');
    this.options = options;
  }
  private active(input: WorkerPackageRequest, workerId: string): RuntimeVersion {
    identifier(workerId);
    invariant(input.lease.workerId === workerId, 'WRONG_WORKER', 'Supervisor identity differs from the requested worker.', 403);
    this.options.store.assertWorkerBinding(input.lease);
    const thread = this.options.store.assertLease(input.lease);
    invariant(this.options.store.workerStatus(workerId) === 'leased' && ['active', 'checkpointing'].includes(thread.status), 'WORKER_QUARANTINED', 'Worker package admission is closed.');
    const deployment = this.options.store.deploymentFor(input.lease);
    invariant(deployment.manifestRef === input.manifestRef && deployment.version.imageDigest === this.options.registry.imageDigest, 'PACKAGE_MISMATCH', 'Package reference or runtime image differs from the assigned deployment.');
    return versionValue(deployment.version);
  }
  async execute(raw: unknown, authenticatedWorkerId: string): Promise<WorkerPackageResponse> {
    const input = requestValue(raw), expected = this.active(input, authenticatedWorkerId);
    const root = this.options.registry.root, agent = path.join(root, input.lease.tenantId, input.manifestRef);
    invariant(await realpath(root) === root && await realpath(agent) === agent, 'PACKAGE_PATH', 'Package paths must not contain links.');
    this.active(input, authenticatedWorkerId);
    const source = await collectSource(agent), version = this.options.registry.versionFor(source.digest);
    invariant(isDeepStrictEqual(version, expected) && input.manifestRef === `package-${version.packageDigest.slice(7)}`, 'PACKAGE_MISMATCH', 'Collected source does not match the assigned package.');
    const result: WorkerPackageResponse = { schema: 'tee-agents/worker-package/v1', lease: { ...input.lease }, manifestRef: input.manifestRef, version, source: source.bundle };
    invariant(Buffer.byteLength(JSON.stringify(result)) <= MAX_RESPONSE_BYTES, 'PACKAGE_RESPONSE_LIMIT', 'Package response exceeds its byte limit.', 413);
    invariant(isDeepStrictEqual(this.active(input, authenticatedWorkerId), expected), 'PACKAGE_MISMATCH', 'Deployment changed during source collection.');
    return result;
  }
  readonly handler = (request: IncomingMessage, response: ServerResponse): void => {
    void (async () => {
      invariant(request.socket instanceof TLSSocket && request.socket.encrypted, 'TLS_REQUIRED', 'Package delivery requires TLS.', 400);
      invariant(request.method === 'POST' && request.url === '/v1/worker-package', 'NOT_FOUND', 'Package route not found.', 404);
      const workerId = await this.options.authenticateWorker(request);
      invariant(request.headers['content-type']?.split(';')[0] === 'application/json', 'CONTENT_TYPE', 'Expected JSON.', 415);
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of request) { size += chunk.length; invariant(size <= MAX_REQUEST_BYTES, 'PACKAGE_REQUEST_LIMIT', 'Package request exceeds its byte limit.', 413); chunks.push(Buffer.from(chunk)); }
      let raw: unknown;
      try { raw = JSON.parse(Buffer.concat(chunks).toString()); } catch { invariant(false, 'PACKAGE_REQUEST', 'Invalid package request JSON.', 400); }
      const result = await this.execute(raw, workerId), encoded = JSON.stringify(result);
      invariant(isDeepStrictEqual(this.active(result, workerId), result.version), 'PACKAGE_MISMATCH', 'Deployment changed before source delivery.');
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(encoded);
    })().catch(error => {
      const result = publicError(error), code = /^[A-Z0-9_]{1,64}$/.test(result.code) ? result.code : 'PACKAGE_FAILED';
      if (!response.headersSent) response.writeHead(result.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: { code, message: 'Worker package delivery failed.' } }));
      else response.destroy();
    });
  };
}

export interface DownloadWorkerPackageOptions extends WorkerPackageRequest {
  connection: ConnectionOptionsVerified;
  version: RuntimeVersion;
  registry: PackageRegistry;
  guard: OperationGuard;
}

/** Attestation-pinned mTLS download and guarded immutable local publication; no fetch fallback. */
export async function downloadWorkerPackage(options: DownloadWorkerPackageOptions): Promise<BuiltPackage> {
  const request = requestValue({ lease: options.lease, manifestRef: options.manifestRef }), expected = versionValue(options.version);
  canonicalRoot(options.registry.root);
  invariant(options.connection.clientIdentity?.cert && options.connection.clientIdentity.key, 'SUPERVISOR_IDENTITY_REQUIRED', 'Package download requires a supervisor TLS client identity.');
  invariant(options.connection.policy.expectedInstanceId, 'PACKAGE_IDENTITY_REQUIRED', 'Package download must pin the expected service instance.');
  invariant(options.registry.imageDigest === expected.imageDigest && request.manifestRef === `package-${expected.packageDigest.slice(7)}`, 'PACKAGE_MISMATCH', 'Guest registry or reference differs from the assigned package.');
  const active = async () => { options.guard.signal.throwIfAborted(); await options.guard.assertActive(); options.guard.signal.throwIfAborted(); };
  await active();
  const destination = await connectVerifiedDestination({ ...options.connection, maxResponseBytes: MAX_RESPONSE_BYTES });
  try {
    await active();
    const response = await destination.request('/v1/worker-package', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request), signal: options.guard.signal });
    if (response.status !== 200) {
      let code = 'PACKAGE_REJECTED';
      try { const error = object(await response.json()).error as { code?: unknown }; if (error && typeof error.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code)) code = error.code; } catch { /* No upstream response content is exposed. */ }
      throw new PlatformError(code, 'Package service rejected the download.', response.status);
    }
    invariant(response.headers.get('content-type')?.split(';')[0] === 'application/json', 'PACKAGE_RESPONSE', 'Package response must be JSON.', 502);
    let raw: unknown;
    try { raw = await response.json(); } catch { invariant(false, 'PACKAGE_RESPONSE', 'Package response JSON is invalid.', 502); }
    const value = object(raw);
    invariant(Object.keys(value).every(key => ['schema', 'lease', 'manifestRef', 'version', 'source'].includes(key)) && value.schema === 'tee-agents/worker-package/v1' && value.manifestRef === request.manifestRef && isDeepStrictEqual(validateRpcLease(value.lease), request.lease) && isDeepStrictEqual(versionValue(value.version), expected), 'PACKAGE_MISMATCH', 'Package response belongs to another assignment or deployment.');
    const source = validateBundle(value.source);
    invariant(isDeepStrictEqual(options.registry.versionFor(source.digest), expected), 'PACKAGE_MISMATCH', 'Downloaded source differs from the assigned package.');
    await active();
    const published = await options.registry.publish(request.lease.tenantId, source.bundle, options.guard);
    invariant(published.manifestRef === request.manifestRef && isDeepStrictEqual(published.version, expected), 'PACKAGE_MISMATCH', 'Published package identity differs from enrollment.');
    await active();
    return published;
  } finally { destination.close(); }
}
