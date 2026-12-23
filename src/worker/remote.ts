import type { CheckpointRef, Lease, OperationGuard, RuntimeVersion } from '../core/contracts.ts';
import { invariant, PlatformError } from '../core/errors.ts';
import { digest, identifier, positiveInteger } from '../core/validate.ts';
import { connectVerifiedDestination } from '../providers/channel.ts';
import type { ConnectionOptionsVerified, VerifiedDestination } from '../providers/channel.ts';
import type { WorkerRpcAction, WorkerRpcResult } from './rpc.ts';
import { validateRpcLease } from './rpc.ts';

export interface RemoteWorkerOptions {
  connection: ConnectionOptionsVerified;
  lease: Lease;
  version: RuntimeVersion;
  guard: OperationGuard;
  /** Requested only after evidence verification; caller binds capabilities to this lease/action. */
  authorization(action: WorkerRpcAction, lease: Lease): Promise<string>;
  /** Postconditions authenticate replies after suspension/deletion has revoked the active lease. */
  assertSuspended(lease: Lease, checkpoint: CheckpointRef): Promise<void>;
  assertDeleted(lease: Lease): Promise<void>;
  maxRequestBytes?: number;
}

/** Verified control-to-worker RPC. No local-path substitution for remote snapshots is provided. */
export class RemoteWorkerClient {
  private readonly options: RemoteWorkerOptions;
  private destination: VerifiedDestination;
  private connecting: Promise<VerifiedDestination> | undefined;
  private closed = false;
  private readonly limit: number;
  private readonly terminalOnly: boolean;
  private constructor(options: RemoteWorkerOptions, destination: VerifiedDestination, terminalOnly: boolean) {
    this.options = { ...options, lease: { ...options.lease }, version: { ...options.version } }; this.destination = destination;
    this.terminalOnly = terminalOnly;
    this.limit = positiveInteger(options.maxRequestBytes ?? 1_048_576, 8 * 1024 * 1024);
  }
  static async connect(options: RemoteWorkerOptions): Promise<RemoteWorkerClient> {
    return RemoteWorkerClient.connectMode(options, false);
  }
  static async connectForDeletion(options: RemoteWorkerOptions): Promise<RemoteWorkerClient> {
    return RemoteWorkerClient.connectMode(options, true);
  }
  private static async connectMode(options: RemoteWorkerOptions, terminalOnly: boolean): Promise<RemoteWorkerClient> {
    validateRpcLease(options.lease);
    digest(options.version.packageDigest); digest(options.version.imageDigest);
    invariant(options.version.runtimeVersion === '2.6.7' && options.version.stateFormat === 1, 'RPC_VERSION', 'Unsupported worker runtime pins.');
    invariant(options.connection.policy.expectedInstanceId, 'WORKER_IDENTITY_REQUIRED', 'Remote worker connections must pin the expected instance identity.');
    invariant(typeof options.authorization === 'function' && typeof options.assertSuspended === 'function' && typeof options.assertDeleted === 'function', 'RPC_UNAVAILABLE', 'Authoritative RPC authorization and postconditions are required.', 503);
    if (terminalOnly) await options.assertDeleted(options.lease);
    else { options.guard.signal.throwIfAborted(); await options.guard.assertActive(); }
    // The preflight deliberately has neither controller capability nor request payload.
    const destination = await connectVerifiedDestination({ ...options.connection, maxResponseBytes: options.connection.maxResponseBytes ?? 4 * 1024 * 1024 });
    try {
      if (terminalOnly) await options.assertDeleted(options.lease);
      else { options.guard.signal.throwIfAborted(); await options.guard.assertActive(); }
    }
    catch (error) { destination.close(); throw error; }
    return new RemoteWorkerClient(options, destination, terminalOnly);
  }
  get identity() { return this.destination.identity; }
  private async verified(): Promise<VerifiedDestination> {
    invariant(!this.closed, 'RPC_CLOSED', 'The remote worker connection is closed.', 503);
    const operationWindow = Math.max(1000, Math.min(this.options.connection.requestTimeoutMs ?? 30_000, this.options.connection.identityLifetimeMs ?? 60_000) - 1000);
    if (Date.now() >= this.destination.validUntil - operationWindow) {
      this.connecting ??= connectVerifiedDestination({ ...this.options.connection, maxResponseBytes: this.options.connection.maxResponseBytes ?? 4 * 1024 * 1024 });
      const pending = this.connecting;
      try {
        const destination = await pending;
        if (this.closed) { destination.close(); throw new PlatformError('RPC_CLOSED', 'The remote worker connection is closed.', 503); }
        if (this.destination !== destination) { this.destination.close(); this.destination = destination; }
      } finally { if (this.connecting === pending) this.connecting = undefined; }
    }
    return this.destination;
  }
  private async request(action: WorkerRpcAction, fields: Record<string, unknown>, deletion = false): Promise<WorkerRpcResult> {
    invariant(!this.terminalOnly || action === 'delete', 'THREAD_DELETED', 'Terminal connections permit deletion only.', 410);
    if (deletion) await this.options.assertDeleted(this.options.lease);
    else { this.options.guard.signal.throwIfAborted(); await this.options.guard.assertActive(); }
    const encoded = JSON.stringify({ ...fields, lease: this.options.lease });
    invariant(Buffer.byteLength(encoded) <= this.limit, 'RPC_REQUEST_LIMIT', 'Worker request exceeds its limit.', 413);
    const destination = await this.verified();
    if (deletion) await this.options.assertDeleted(this.options.lease);
    else { this.options.guard.signal.throwIfAborted(); await this.options.guard.assertActive(); }
    const token = await this.options.authorization(action, this.options.lease);
    invariant(token.length >= 16 && token.length <= 4096 && !/[\r\n]/.test(token), 'UNAUTHORIZED', 'A scoped controller capability is required.', 401);
    if (deletion) await this.options.assertDeleted(this.options.lease);
    else { this.options.guard.signal.throwIfAborted(); await this.options.guard.assertActive(); }
    const response = await destination.request(`/v1/worker/${action}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: encoded,
      ...(!deletion ? { signal: this.options.guard.signal } : {}),
    });
    const body = await response.json() as { error?: { code?: string }; status?: string; checkpoint?: CheckpointRef; output?: unknown };
    if (!response.ok) throw new PlatformError(typeof body.error?.code === 'string' ? body.error.code : 'REMOTE_WORKER_FAILED', 'Verified worker rejected the operation.', response.status);
    const statuses: Record<WorkerRpcAction, string> = { enroll: 'ready', turn: 'completed', suspend: 'suspended', cancel: 'cancelled', delete: 'deleted' };
    invariant(body.status === statuses[action] && Object.keys(body).every(key => ['status', 'checkpoint', 'output'].includes(key)), 'RPC_RESPONSE', 'Verified worker returned an invalid response.', 502);
    if (action === 'turn' || action === 'suspend') {
      const checkpoint = body.checkpoint;
      invariant(checkpoint && checkpoint.tenantId === this.options.lease.tenantId && checkpoint.threadId === this.options.lease.threadId && checkpoint.generation === this.options.lease.generation && checkpoint.packageDigest === this.options.version.packageDigest && checkpoint.imageDigest === this.options.version.imageDigest && checkpoint.runtimeVersion === this.options.version.runtimeVersion && checkpoint.stateFormat === this.options.version.stateFormat, 'CHECKPOINT_MISMATCH', 'Remote checkpoint scope or runtime pins differ.');
      identifier(checkpoint.id); digest(checkpoint.digest);
      invariant(Number.isSafeInteger(checkpoint.bytes) && checkpoint.bytes >= 0 && Number.isSafeInteger(checkpoint.createdAt) && checkpoint.createdAt > 0 && typeof checkpoint.interrupted === 'boolean', 'RPC_RESPONSE', 'Invalid remote checkpoint metadata.', 502);
      if (action === 'turn') invariant(Object.hasOwn(body, 'output'), 'RPC_RESPONSE', 'Completed turn is missing its output.', 502);
    }
    if (action === 'delete') await this.options.assertDeleted(this.options.lease);
    else if (action === 'suspend') {
      invariant(body.checkpoint, 'RPC_COMMIT_REQUIRED', 'Suspension receipt is missing.');
      await this.options.assertSuspended(this.options.lease, body.checkpoint);
    } else { this.options.guard.signal.throwIfAborted(); await this.options.guard.assertActive(); }
    return body as WorkerRpcResult;
  }
  enroll(operationId: string, version: RuntimeVersion, manifestRef: string, checkpoint?: CheckpointRef): Promise<WorkerRpcResult> {
    identifier(operationId); identifier(manifestRef);
    invariant(version.packageDigest === this.options.version.packageDigest && version.imageDigest === this.options.version.imageDigest && version.runtimeVersion === this.options.version.runtimeVersion && version.stateFormat === this.options.version.stateFormat, 'RPC_VERSION', 'Enrollment pins differ from the expected deployment.');
    return this.request('enroll', { operationId, version, manifestRef, ...(checkpoint ? { checkpoint } : {}) });
  }
  turn(messageId: string, text: string): Promise<WorkerRpcResult> { identifier(messageId); return this.request('turn', { operationId: messageId, messageId, text }); }
  suspend(operationId: string): Promise<WorkerRpcResult> { identifier(operationId); return this.request('suspend', { operationId }); }
  cancel(operationId: string): Promise<WorkerRpcResult> { identifier(operationId); return this.request('cancel', { operationId }); }
  delete(operationId: string): Promise<WorkerRpcResult> { identifier(operationId); return this.request('delete', { operationId }, true); }
  close(): void { this.closed = true; this.destination.close(); }
}
