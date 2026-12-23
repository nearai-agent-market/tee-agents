import type { BackupReceipts } from '../backup/checkpoints.ts';
import type { BackupReceipt } from '../backup/restic.ts';
import type { CheckpointRef, Lease } from '../core/contracts.ts';
import { invariant, PlatformError } from '../core/errors.ts';
import { positiveInteger } from '../core/validate.ts';
import type { WorkerAuthorityAction } from '../control/worker-authority.ts';
import { connectVerifiedDestination, type ConnectionOptionsVerified, type VerifiedDestination } from '../providers/channel.ts';
import { sameRpcLease, validateRpcLease, type WorkerEnrollment, type WorkerRpcAction } from './rpc.ts';
import type { WorkerLifecycle } from './supervisor.ts';
import { validateCheckpointFailureDiagnostic } from './checkpoint-diagnostics.ts';
import { validateTurnFailureDiagnostic } from './turn-diagnostics.ts';
import { validateGatewayFailureDiagnostic, type GatewayFailureDiagnostic } from './gateway-diagnostics.ts';

export interface WorkerAuthorityClientOptions {
  connection: ConnectionOptionsVerified;
  lease: Lease;
  maxRequestBytes?: number;
}
/** Supervisor-only callback transport; its TLS private key must stay outside agent roots. */
export class WorkerAuthorityClient {
  private readonly options: WorkerAuthorityClientOptions;
  private readonly limit: number;
  private destination: VerifiedDestination;
  private closed = false;
  private connecting: Promise<VerifiedDestination> | undefined;
  private constructor(options: WorkerAuthorityClientOptions, destination: VerifiedDestination) {
    this.options = { ...options, lease: { ...options.lease }, connection: { ...options.connection } };
    this.destination = destination; this.limit = positiveInteger(options.maxRequestBytes ?? 4 * 1024 * 1024, 16 * 1024 * 1024);
  }
  static async connect(options: WorkerAuthorityClientOptions): Promise<WorkerAuthorityClient> {
    validateRpcLease(options.lease);
    invariant(options.connection.clientIdentity?.cert && options.connection.clientIdentity.key, 'SUPERVISOR_IDENTITY_REQUIRED', 'Supervisor callbacks require a private TLS client identity.');
    invariant(options.connection.policy.expectedInstanceId, 'AUTHORITY_IDENTITY_REQUIRED', 'Authority callbacks must pin the expected service instance.');
    positiveInteger(options.maxRequestBytes ?? 4 * 1024 * 1024, 16 * 1024 * 1024);
    const destination = await connectVerifiedDestination({ ...options.connection, maxResponseBytes: 64 * 1024 });
    return new WorkerAuthorityClient(options, destination);
  }
  private bound(lease: Lease): void {
    validateRpcLease(lease);
    invariant(sameRpcLease(lease, this.options.lease), 'WRONG_WORKER', 'Callback belongs to another assignment.', 403);
  }
  private async verified(signal?: AbortSignal): Promise<VerifiedDestination> {
    signal?.throwIfAborted();
    invariant(!this.closed, 'AUTHORITY_CLOSED', 'Authority callback client is closed.', 503);
    if (Date.now() >= this.destination.validUntil - 1000) {
      // One cancelled callback must not cancel another caller's shared refresh.
      // A caller with a deadline owns its refresh and can stop its underlying I/O.
      if (signal) {
        const destination = await connectVerifiedDestination({ ...this.options.connection, signal, maxResponseBytes: 64 * 1024 });
        if (this.closed || signal.aborted) { destination.close(); signal.throwIfAborted(); throw new PlatformError('AUTHORITY_CLOSED', 'Authority callback client is closed.', 503); }
        // Existing callers may already hold the earlier destination. Its own
        // expiry still fences it; replacing the cache must not invalidate them.
        this.destination = destination; return destination;
      }
      this.connecting ??= connectVerifiedDestination({ ...this.options.connection, maxResponseBytes: 64 * 1024 });
      try {
        const destination = await this.connecting;
        if (this.closed) { destination.close(); throw new PlatformError('AUTHORITY_CLOSED', 'Authority callback client is closed.', 503); }
        if (this.destination !== destination) this.destination = destination;
      } finally { this.connecting = undefined; }
    }
    return this.destination;
  }
  private async request(action: WorkerAuthorityAction, lease: Lease, fields: Record<string, unknown> = {}, signal?: AbortSignal): Promise<{ ok: true; receipt?: BackupReceipt; capability?: string }> {
    signal?.throwIfAborted();
    this.bound(lease);
    const body = JSON.stringify({ ...fields, lease });
    invariant(Buffer.byteLength(body) <= this.limit, 'AUTHORITY_REQUEST_LIMIT', 'Authority callback exceeds its byte limit.', 413);
    const destination = await this.verified(signal);
    signal?.throwIfAborted();
    invariant(!this.closed, 'AUTHORITY_CLOSED', 'Authority callback client is closed.', 503);
    // No automatic retries: a lost acknowledgement can represent a committed mutation.
    let response: Response;
    try { response = await destination.request(`/v1/worker-authority/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body, ...(signal ? { signal } : {}) }); }
    catch { throw new PlatformError('AUTHORITY_UNCERTAIN', 'Authority callback acknowledgement is unavailable; preserve worker state.', 503); }
    let result: unknown;
    try { result = await response.json(); } catch { throw new PlatformError('AUTHORITY_RESPONSE', 'Authority returned an invalid response.', 502); }
    signal?.throwIfAborted();
    invariant(result && typeof result === 'object' && !Array.isArray(result), 'AUTHORITY_RESPONSE', 'Authority returned an invalid response.', 502);
    const record = result as Record<string, unknown>;
    if (!response.ok) {
      const error = record.error as { code?: unknown } | undefined;
      const code = error && typeof error.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : 'AUTHORITY_REJECTED';
      throw new PlatformError(code, 'Authority rejected the callback.', response.status);
    }
    invariant(record.ok === true && Object.keys(record).every(key => ['ok', ...(action === 'backup-get' ? ['receipt'] : []), ...(action === 'gateway-capability' ? ['capability'] : [])].includes(key)), 'AUTHORITY_RESPONSE', 'Authority returned an invalid response.', 502);
    return record as { ok: true; receipt?: BackupReceipt; capability?: string };
  }
  async authorize(token: string, action: WorkerRpcAction, lease: Lease): Promise<void> { await this.request('authorize', lease, { token, rpcAction: action }); }
  async assertLease(lease: Lease, signal?: AbortSignal): Promise<void> { await this.request('assert-lease', lease, {}, signal); }
  async assertSuspended(lease: Lease, checkpoint: CheckpointRef): Promise<void> { await this.request('assert-suspended', lease, { checkpoint }); }
  async assertDeleted(lease: Lease): Promise<void> { await this.request('assert-deleted', lease); }
  async assertEnrollment(enrollment: WorkerEnrollment): Promise<void> { await this.request('assert-enrollment', enrollment.lease, { enrollment }); }
  async recordOutput(lease: Lease, messageId: string, output: unknown): Promise<void> { await this.request('record-output', lease, { messageId, output }); }
  async recordGatewayFailure(lease: Lease, messageId: string, diagnostic: GatewayFailureDiagnostic, signal?: AbortSignal): Promise<void> {
    await this.request('gateway-failed', lease, { messageId, diagnostic: validateGatewayFailureDiagnostic(diagnostic) }, signal);
  }
  async gatewayCapability(lease: Lease, purpose: 'inference' | 'market', signal?: AbortSignal): Promise<string> {
    const result = await this.request('gateway-capability', lease, { purpose }, signal);
    invariant(typeof result.capability === 'string' && /^[A-Za-z0-9_-]{43}$/.test(result.capability), 'AUTHORITY_RESPONSE', 'Authority returned an invalid gateway capability.', 502);
    return result.capability;
  }
  readonly lifecycle: WorkerLifecycle = {
    beginCheckpoint: async lease => { await this.request('begin-checkpoint', lease); },
    beforeCheckpointCommit: async (lease, checkpoint) => { await this.request('before-checkpoint-commit', lease, { checkpoint }); },
    commitCheckpoint: async (lease, checkpoint) => { await this.request('commit-checkpoint', lease, { checkpoint }); },
    finishSuspend: async (lease, checkpointId) => { await this.request('finish-suspend', lease, { checkpointId }); },
    recordWorkerDestroyed: async () => { throw new PlatformError('CONTROLLER_ONLY', 'Infrastructure destruction is owned by the controller.', 403); },
    checkpointFailed: async (lease, diagnostic) => { await this.request('checkpoint-failed', lease, diagnostic === undefined ? {} : { diagnostic: validateCheckpointFailureDiagnostic(diagnostic) }); },
    turnSettled: async (lease, messageId, outcome) => { await this.request('turn-settled', lease, { messageId, interrupted: outcome.interrupted, ...(outcome.diagnostic ? { diagnostic: validateTurnFailureDiagnostic(outcome.diagnostic) } : {}) }); },
  };
  readonly receipts: BackupReceipts = {
    put: async (checkpoint, receipt) => { await this.request('backup-put', this.options.lease, { checkpoint, receipt }); },
    get: async checkpoint => {
      const result = await this.request('backup-get', this.options.lease, { checkpoint });
      const receipt = result.receipt;
      invariant(receipt && receipt.tenantId === checkpoint.tenantId && receipt.threadId === checkpoint.threadId && receipt.format === 1 && typeof receipt.snapshotId === 'string' && /^[a-f0-9]{64}$/.test(receipt.snapshotId) && typeof receipt.sourcePath === 'string' && receipt.sourcePath.startsWith('/') && receipt.sourcePath.length <= 4096 && !/[\r\n\0:]/.test(receipt.sourcePath) && Object.keys(receipt).every(key => ['tenantId', 'threadId', 'snapshotId', 'sourcePath', 'format'].includes(key)), 'AUTHORITY_RESPONSE', 'Authority returned an invalid backup receipt.', 502);
      return receipt;
    },
    remove: async () => { throw new PlatformError('CONTROLLER_ONLY', 'Backup deletion is owned by the controller.', 403); },
  };
  close(): void { this.closed = true; this.destination.close(); }
}
