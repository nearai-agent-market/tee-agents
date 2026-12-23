import type { IncomingMessage, ServerResponse } from 'node:http';
import { TLSSocket } from 'node:tls';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { BackupReceipt } from '../backup/restic.ts';
import type { CheckpointRef, Lease } from '../core/contracts.ts';
import { invariant, PlatformError, publicError } from '../core/errors.ts';
import { digest, identifier, positiveInteger } from '../core/validate.ts';
import type { WorkerRpcAction } from '../worker/rpc.ts';
import { sameRpcLease, validateRpcLease } from '../worker/rpc.ts';
import type { ThreadContentStore, ThreadLocks } from './content.ts';
import type { ControlStore } from './store.ts';

export const workerAuthorityActions = ['authorize', 'assert-lease', 'assert-enrollment', 'record-output', 'begin-checkpoint', 'before-checkpoint-commit', 'commit-checkpoint', 'finish-suspend', 'checkpoint-failed', 'turn-settled', 'assert-suspended', 'assert-deleted', 'backup-put', 'backup-get', 'gateway-capability', 'gateway-failed'] as const;
export type WorkerAuthorityAction = typeof workerAuthorityActions[number];
export interface WorkerAuthorityOptions {
  store: ControlStore;
  content: ThreadContentStore;
  /** Shared with API content admission/deletion; never hold across controller-to-worker RPC. */
  locks: ThreadLocks;
  /** TLS key possession plus the provisioned, attested supervisor identity; never a bearer token. */
  authenticateWorker(request: IncomingMessage): Promise<string>;
  /** Independently read/check the backup and match the exact checkpoint. A worker assertion is insufficient. */
  verifyBackup(lease: Lease, checkpoint: CheckpointRef, receipt: BackupReceipt): Promise<void>;
  maxRequestBytes?: number;
}
function object(value: unknown): Record<string, unknown> {
  invariant(value !== null && typeof value === 'object' && !Array.isArray(value), 'AUTHORITY_REQUEST', 'Expected an object.', 400);
  return value as Record<string, unknown>;
}
function fields(input: Record<string, unknown>, allowed: readonly string[]): void {
  invariant(Object.keys(input).every(key => allowed.includes(key)), 'AUTHORITY_REQUEST', 'Unknown authority field.', 400);
}
export function validateAuthorityCheckpoint(raw: unknown): CheckpointRef {
  const ref = object(raw);
  fields(ref, ['id', 'tenantId', 'threadId', 'generation', 'packageDigest', 'imageDigest', 'runtimeVersion', 'stateFormat', 'digest', 'bytes', 'createdAt', 'interrupted']);
  for (const key of ['id', 'tenantId', 'threadId']) identifier(ref[key] as string);
  for (const key of ['digest', 'packageDigest', 'imageDigest']) digest(ref[key] as string);
  positiveInteger(ref.generation as number); positiveInteger(ref.createdAt as number);
  invariant(ref.runtimeVersion === '2.6.7' && ref.stateFormat === 1 && typeof ref.interrupted === 'boolean' && Number.isSafeInteger(ref.bytes) && (ref.bytes as number) >= 0, 'AUTHORITY_REQUEST', 'Invalid checkpoint metadata.', 400);
  return ref as unknown as CheckpointRef;
}
function validateReceipt(raw: unknown, checkpoint: CheckpointRef): BackupReceipt {
  const receipt = object(raw); fields(receipt, ['tenantId', 'threadId', 'snapshotId', 'sourcePath', 'format']);
  invariant(receipt.tenantId === checkpoint.tenantId && receipt.threadId === checkpoint.threadId && receipt.format === 1 && typeof receipt.snapshotId === 'string' && /^[a-f0-9]{64}$/.test(receipt.snapshotId), 'BACKUP_SCOPE', 'Backup receipt scope is invalid.');
  invariant(typeof receipt.sourcePath === 'string' && receipt.sourcePath.length <= 4096 && isAbsolute(receipt.sourcePath) && !/[\r\n\0:]/.test(receipt.sourcePath), 'BACKUP_PATH', 'Backup source path is invalid.');
  return receipt as unknown as BackupReceipt;
}

/** Authoritative supervisor callbacks. Agent gateway capabilities never enter this boundary. */
export class WorkerAuthorityService {
  private readonly options: WorkerAuthorityOptions;
  private readonly limit: number;
  constructor(options: WorkerAuthorityOptions) {
    invariant(typeof options.authenticateWorker === 'function' && typeof options.verifyBackup === 'function' && options.locks, 'AUTHORITY_UNAVAILABLE', 'Authenticated callbacks and independent backup verification are required.', 503);
    this.options = options; this.limit = positiveInteger(options.maxRequestBytes ?? 4 * 1024 * 1024, 16 * 1024 * 1024);
  }
  private active(lease: Lease): void {
    const thread = this.options.store.assertLease(lease);
    this.options.store.assertWorkerBinding(lease);
    invariant(this.options.store.workerStatus(lease.workerId) === 'leased' && ['active', 'checkpointing'].includes(thread.status), 'WORKER_QUARANTINED', 'Worker admission is closed.');
  }
  private checkpoint(lease: Lease, raw: unknown): CheckpointRef {
    const ref = validateAuthorityCheckpoint(raw), thread = this.options.store.assertLease(lease);
    invariant(ref.tenantId === lease.tenantId && ref.threadId === lease.threadId && ref.generation === lease.generation && ref.packageDigest === thread.packageDigest && ref.imageDigest === thread.imageDigest && ref.runtimeVersion === thread.runtimeVersion && ref.stateFormat === thread.stateFormat, 'CHECKPOINT_MISMATCH', 'Checkpoint scope or deployment pins differ.');
    return ref;
  }
  private async verifiedBackup(lease: Lease, checkpoint: CheckpointRef, receipt: BackupReceipt): Promise<void> {
    this.active(lease);
    try { await this.options.verifyBackup(lease, checkpoint, receipt); }
    catch { throw new PlatformError('BACKUP_UNVERIFIED', 'Independent backup verification failed; worker state is preserved.', 503); }
    this.active(lease);
  }
  async execute(action: WorkerAuthorityAction, raw: unknown, authenticatedWorkerId: string): Promise<{ ok: true; receipt?: BackupReceipt; capability?: string }> {
    invariant(workerAuthorityActions.includes(action), 'NOT_FOUND', 'Unknown authority route.', 404);
    invariant(typeof authenticatedWorkerId === 'string' && authenticatedWorkerId.length > 0, 'UNAUTHORIZED', 'A supervisor TLS identity is required.', 401);
    invariant(Buffer.byteLength(JSON.stringify(raw)) <= this.limit, 'AUTHORITY_REQUEST_LIMIT', 'Authority request exceeds its byte limit.', 413);
    const input = object(raw), lease = validateRpcLease(input.lease);
    invariant(lease.workerId === authenticatedWorkerId, 'WRONG_WORKER', 'Supervisor identity differs from the requested worker.', 403);
    this.options.store.assertWorkerBinding(lease);
    const extras: Record<WorkerAuthorityAction, string[]> = {
      authorize: ['token', 'rpcAction'], 'assert-lease': [], 'assert-enrollment': ['enrollment'], 'record-output': ['messageId', 'output'],
      'begin-checkpoint': [], 'before-checkpoint-commit': ['checkpoint'], 'commit-checkpoint': ['checkpoint'], 'finish-suspend': ['checkpointId'],
      'checkpoint-failed': ['diagnostic'], 'turn-settled': ['messageId', 'interrupted', 'diagnostic'], 'assert-suspended': ['checkpoint'], 'assert-deleted': [], 'backup-put': ['checkpoint', 'receipt'], 'backup-get': ['checkpoint'], 'gateway-capability': ['purpose'], 'gateway-failed': ['messageId', 'diagnostic'],
    };
    fields(input, ['lease', ...extras[action]]);
    if (action === 'authorize') {
      this.options.store.authenticateWorkerRpcCapability(input.token as string, input.rpcAction as WorkerRpcAction, lease);
      return { ok: true };
    }
    if (action === 'assert-suspended') {
      this.options.store.assertSuspended(lease, validateAuthorityCheckpoint(input.checkpoint)); return { ok: true };
    }
    if (action === 'assert-deleted') { this.options.store.assertDeletedWorker(lease); return { ok: true }; }
    if (action === 'checkpoint-failed') {
      this.options.store.assertLease(lease); this.options.store.checkpointFailed(lease, input.diagnostic); this.options.store.assertLease(lease); return { ok: true };
    }
    this.active(lease);
    if (action === 'gateway-capability') {
      invariant(input.purpose === 'inference' || input.purpose === 'market', 'CAPABILITY_PURPOSE', 'Only scoped agent gateways are available.', 400);
      const assignment = input.purpose === 'market' ? this.options.store.assignmentFor(lease) : undefined;
      const capability = this.options.store.issueCapability(lease, input.purpose, 60_000, assignment);
      this.active(lease); return { ok: true, capability };
    } else if (action === 'assert-enrollment') {
      const enrollment = object(input.enrollment); fields(enrollment, ['operationId', 'lease', 'version', 'manifestRef', 'checkpoint']);
      identifier(enrollment.operationId as string); validateRpcLease(enrollment.lease);
      const expected = this.options.store.deploymentFor(lease), checkpoint = this.options.store.enrollmentCheckpoint(lease);
      invariant(sameRpcLease(enrollment.lease as Lease, lease) && isDeepStrictEqual(enrollment.version, expected.version) && enrollment.manifestRef === expected.manifestRef && isDeepStrictEqual(enrollment.checkpoint, checkpoint), 'ENROLLMENT_MISMATCH', 'Enrollment does not match the authoritative deployment and restore checkpoint.');
    } else if (action === 'record-output') {
      identifier(input.messageId as string);
      invariant(Object.hasOwn(input, 'output') && input.output !== undefined, 'AUTHORITY_REQUEST', 'Turn output is required.', 400);
      await this.options.locks.run(lease, async () => {
        this.active(lease);
        const content = await this.options.content.put(lease, Buffer.from(JSON.stringify(input.output)));
        this.active(lease); this.options.store.recordOutput(lease, input.messageId as string, content.ref);
      });
    } else if (action === 'gateway-failed') {
      identifier(input.messageId as string);
      this.options.store.recordGatewayFailure(lease, input.messageId as string, input.diagnostic);
    } else if (action === 'turn-settled') {
      identifier(input.messageId as string); invariant(typeof input.interrupted === 'boolean', 'AUTHORITY_REQUEST', 'Turn outcome is required.', 400);
      if (!input.interrupted) this.options.store.assertTurnOutput(lease, input.messageId as string);
      this.options.store.finishTurn(lease, input.messageId as string, input.interrupted ? 'interrupted' : 'completed', input.diagnostic);
    } else if (action === 'begin-checkpoint') this.options.store.beginCheckpoint(lease);
    else if (action === 'finish-suspend') {
      identifier(input.checkpointId as string); const checkpoint = this.options.store.latestCheckpoint(lease);
      invariant(checkpoint && checkpoint.id === input.checkpointId, 'CHECKPOINT_MISMATCH', 'Suspension checkpoint differs.');
      this.options.store.finishSuspend(lease, input.checkpointId as string); this.options.store.assertSuspended(lease, checkpoint); return { ok: true };
    } else if (action === 'backup-get') {
      const checkpoint = validateAuthorityCheckpoint(input.checkpoint);
      invariant(isDeepStrictEqual(checkpoint, this.options.store.enrollmentCheckpoint(lease)), 'CHECKPOINT_MISMATCH', 'Backup access is limited to the assigned restore checkpoint.');
      const receipt = this.options.store.getBackupReceipt(checkpoint); this.active(lease); return { ok: true, receipt };
    } else if (action === 'backup-put' || action === 'before-checkpoint-commit' || action === 'commit-checkpoint') {
      const checkpoint = this.checkpoint(lease, input.checkpoint);
      invariant(this.options.store.getThread(lease).status === 'checkpointing', 'NOT_QUIESCED', 'A checkpoint barrier is required.');
      const receipt = action === 'backup-put' ? validateReceipt(input.receipt, checkpoint) : validateReceipt(this.options.store.getBackupReceipt(checkpoint), checkpoint);
      await this.verifiedBackup(lease, checkpoint, receipt);
      if (action === 'backup-put') this.options.store.putBackupReceipt(checkpoint, receipt);
      else if (action === 'commit-checkpoint') this.options.store.commitCheckpoint(lease, checkpoint);
    }
    this.active(lease); return { ok: true };
  }
  readonly handler = (request: IncomingMessage, response: ServerResponse): void => {
    void (async () => {
      invariant(request.socket instanceof TLSSocket && request.socket.encrypted, 'TLS_REQUIRED', 'Supervisor callbacks require TLS.', 400);
      const match = /^\/v1\/worker-authority\/([a-z-]+)$/.exec(request.url ?? '');
      invariant(request.method === 'POST' && match && workerAuthorityActions.includes(match[1] as WorkerAuthorityAction), 'NOT_FOUND', 'Authority route not found.', 404);
      const workerId = await this.options.authenticateWorker(request);
      invariant(request.headers['content-type']?.split(';')[0] === 'application/json', 'CONTENT_TYPE', 'Expected JSON.', 415);
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of request) { size += chunk.length; invariant(size <= this.limit, 'AUTHORITY_REQUEST_LIMIT', 'Authority request exceeds its byte limit.', 413); chunks.push(Buffer.from(chunk)); }
      let raw: unknown; try { raw = JSON.parse(Buffer.concat(chunks).toString()); } catch { invariant(false, 'AUTHORITY_REQUEST', 'Invalid JSON.', 400); }
      const result = await this.execute(match[1] as WorkerAuthorityAction, raw, workerId);
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(result));
    })().catch(error => {
      const result = publicError(error), code = /^[A-Z0-9_]{1,64}$/.test(result.code) ? result.code : 'AUTHORITY_FAILED';
      if (!response.headersSent) response.writeHead(result.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: { code, message: 'Worker authority rejected the operation.' } }));
      else response.destroy();
    });
  };
}
