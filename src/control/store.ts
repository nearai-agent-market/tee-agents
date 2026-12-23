import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CheckpointRef, Clock, Lease, RuntimeVersion, ThreadScope } from '../core/contracts.ts';
import { systemClock } from '../core/contracts.ts';
import { invariant } from '../core/errors.ts';
import { digest, identifier, positiveInteger } from '../core/validate.ts';
import { AuthorityLedger } from './authority.ts';
import { SqlitePoolInventory, poolWorkerTransition } from './pool-inventory.ts';
import type { BackupReceipt } from '../backup/restic.ts';
import type { WorkerRpcAction } from '../worker/rpc.ts';
import { validateCheckpointFailureDiagnostic, type CheckpointFailureDiagnostic } from '../worker/checkpoint-diagnostics.ts';
import { validateTurnFailureDiagnostic, type RecordedTurnFailure } from '../worker/turn-diagnostics.ts';
import { validateGatewayFailureDiagnostic, type RecordedGatewayFailure } from '../worker/gateway-diagnostics.ts';

type Row = Record<string, string | number | null>;
export type ThreadStatus = 'suspended' | 'active' | 'checkpointing' | 'interrupted' | 'deleting' | 'deleted';
export interface ThreadRecord extends ThreadScope, RuntimeVersion {
  deploymentId: string; status: ThreadStatus; generation: number;
  workerId: string | null; checkpointId: string | null; lastActivity: number; activeOperations: number; needsCheckpoint: boolean;
}
export interface MessageRecord { id: string; contentRef: string; status: string; duplicate: boolean }
export interface MessageHistoryRecord { id: string; status: string; createdAt: number; outputRef?: string; failure?: RecordedTurnFailure; gatewayFailure?: RecordedGatewayFailure }
export interface MessagePage { messages: MessageHistoryRecord[]; nextCursor?: string }
export interface WorkerEnrollmentRecord { lease: Lease; checkpoint?: CheckpointRef }
export interface AssignmentBinding extends ThreadScope {
  deploymentId: string; assignmentId: string; approvalId: string; approvalDigest: string; boundAt: number;
}
export interface ApprovedAssignment extends RuntimeVersion {
  tenantId: string; assignmentId: string; approvalId: string; approvalDigest: string; expiresAt: number;
}
export interface StoreOptions { path: string; authorityDirectory: string; mode: 'local' | 'phala'; maxWorkers?: number; clock?: Clock }

const schema = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS deployments(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,package_digest TEXT NOT NULL,runtime_version TEXT NOT NULL,image_digest TEXT NOT NULL,manifest_ref TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'active',UNIQUE(tenant,package_digest)) STRICT;
CREATE TABLE IF NOT EXISTS workers(id TEXT PRIMARY KEY,mode TEXT NOT NULL,status TEXT NOT NULL,ready_until INTEGER NOT NULL,endpoint TEXT NOT NULL,evidence_ref TEXT NOT NULL,spent INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE INDEX IF NOT EXISTS worker_ready ON workers(status,spent,mode,ready_until);
CREATE TABLE IF NOT EXISTS threads(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,deployment TEXT NOT NULL REFERENCES deployments(id),status TEXT NOT NULL,generation INTEGER NOT NULL DEFAULT 0,worker TEXT REFERENCES workers(id),checkpoint TEXT,last_activity INTEGER NOT NULL,active_operations INTEGER NOT NULL DEFAULT 0,needs_checkpoint INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE INDEX IF NOT EXISTS thread_tenant ON threads(tenant,id);
CREATE TABLE IF NOT EXISTS thread_requests(tenant TEXT NOT NULL,request_key TEXT NOT NULL,deployment TEXT NOT NULL REFERENCES deployments(id),thread TEXT NOT NULL UNIQUE REFERENCES threads(id),PRIMARY KEY(tenant,request_key)) STRICT;
CREATE TABLE IF NOT EXISTS leases(thread TEXT PRIMARY KEY REFERENCES threads(id),tenant TEXT NOT NULL,worker TEXT NOT NULL UNIQUE REFERENCES workers(id),generation INTEGER NOT NULL,epoch TEXT NOT NULL,expires INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS worker_bindings(worker TEXT PRIMARY KEY REFERENCES workers(id),tenant TEXT NOT NULL,thread TEXT NOT NULL REFERENCES threads(id),generation INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS worker_enrollments(worker TEXT PRIMARY KEY REFERENCES workers(id),lease TEXT NOT NULL,checkpoint TEXT) STRICT;
CREATE TABLE IF NOT EXISTS worker_suspensions(worker TEXT PRIMARY KEY REFERENCES workers(id),lease TEXT NOT NULL,checkpoint TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS worker_checkpoint_failures(worker TEXT PRIMARY KEY REFERENCES workers(id),tenant TEXT NOT NULL,thread TEXT NOT NULL,generation INTEGER NOT NULL,epoch TEXT NOT NULL,stage TEXT NOT NULL,code TEXT NOT NULL,recorded INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS worker_checkpoint_transfer_failures(worker TEXT PRIMARY KEY REFERENCES worker_checkpoint_failures(worker),action TEXT NOT NULL,cause TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS worker_rpc_capabilities(hash TEXT PRIMARY KEY,worker TEXT NOT NULL REFERENCES workers(id),action TEXT NOT NULL,lease TEXT NOT NULL,expires INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,thread TEXT NOT NULL REFERENCES threads(id),request_key TEXT NOT NULL,digest TEXT NOT NULL,content_ref TEXT NOT NULL,status TEXT NOT NULL,created INTEGER NOT NULL,UNIQUE(tenant,thread,request_key)) STRICT;
CREATE INDEX IF NOT EXISTS message_dispatch ON messages(thread,status,created);
CREATE INDEX IF NOT EXISTS message_history ON messages(tenant,thread);
CREATE TABLE IF NOT EXISTS message_outputs(message TEXT PRIMARY KEY REFERENCES messages(id),content_ref TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS message_turn_failures(message TEXT PRIMARY KEY REFERENCES messages(id),tenant TEXT NOT NULL,thread TEXT NOT NULL,worker TEXT NOT NULL,generation INTEGER NOT NULL,epoch TEXT NOT NULL,stage TEXT NOT NULL,code TEXT NOT NULL,recorded INTEGER NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS message_turn_failure_worker ON message_turn_failures(worker,generation,epoch,recorded);
CREATE TABLE IF NOT EXISTS message_gateway_failures(message TEXT PRIMARY KEY REFERENCES messages(id),tenant TEXT NOT NULL,thread TEXT NOT NULL,worker TEXT NOT NULL,generation INTEGER NOT NULL,epoch TEXT NOT NULL,stage TEXT NOT NULL,code TEXT NOT NULL,status INTEGER,recorded INTEGER NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS message_gateway_failure_worker ON message_gateway_failures(worker,generation,epoch,recorded);
CREATE TABLE IF NOT EXISTS checkpoint_messages(message TEXT PRIMARY KEY REFERENCES messages(id),checkpoint TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS backup_receipts(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,thread TEXT NOT NULL,digest TEXT NOT NULL,receipt TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS checkpoints(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,thread TEXT NOT NULL REFERENCES threads(id),worker TEXT NOT NULL,generation INTEGER NOT NULL,epoch TEXT NOT NULL,digest TEXT NOT NULL,bytes INTEGER NOT NULL,created INTEGER NOT NULL,interrupted INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS capabilities(hash TEXT PRIMARY KEY,tenant TEXT NOT NULL,thread TEXT NOT NULL,worker TEXT NOT NULL,generation INTEGER NOT NULL,epoch TEXT NOT NULL,expires INTEGER NOT NULL,purpose TEXT NOT NULL,assignment TEXT) STRICT;
CREATE TABLE IF NOT EXISTS assignments(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,thread TEXT NOT NULL UNIQUE REFERENCES threads(id)) STRICT;
CREATE TABLE IF NOT EXISTS assignment_bindings(thread TEXT PRIMARY KEY REFERENCES threads(id),tenant TEXT NOT NULL,deployment TEXT NOT NULL REFERENCES deployments(id),assignment TEXT NOT NULL UNIQUE REFERENCES assignments(id),approval_id TEXT NOT NULL,approval_digest TEXT NOT NULL,created INTEGER NOT NULL,UNIQUE(tenant,approval_id)) STRICT;
CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,thread TEXT NOT NULL,assignment TEXT NOT NULL,kind TEXT NOT NULL,request_key TEXT NOT NULL,payload_ref TEXT NOT NULL,status TEXT NOT NULL,UNIQUE(tenant,thread,kind,request_key)) STRICT;
CREATE INDEX IF NOT EXISTS outbox_thread_status ON outbox(tenant,thread,status);
CREATE TABLE IF NOT EXISTS outbox_reconciliations(id TEXT PRIMARY KEY REFERENCES outbox(id),proof_ref TEXT NOT NULL,outcome TEXT NOT NULL,created INTEGER NOT NULL) STRICT;
`;

/** One synchronous SQLite owner; I/O, provisioning and snapshots run outside transactions. */
export class ControlStore {
  private readonly db: DatabaseSync;
  readonly authority: AuthorityLedger;
  readonly mode: 'local' | 'phala';
  readonly pool: SqlitePoolInventory;
  private readonly clock: Clock;
  private readonly maxWorkers: number;
  constructor(options: StoreOptions) {
    const existing = existsSync(options.path);
    this.authority = new AuthorityLedger(options.authorityDirectory, existing);
    this.mode = options.mode; this.clock = options.clock ?? systemClock;
    this.maxWorkers = positiveInteger(options.maxWorkers ?? 64, 1000);
    mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(options.path);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    this.db.exec(schema);
    this.pool = new SqlitePoolInventory(this.db, this.clock);
    const epoch = this.one('SELECT value FROM meta WHERE key=?', 'epoch');
    invariant(!epoch || epoch.value === this.authority.epoch, 'RECOVERY_REQUIRED', 'Database authority epoch differs; fenced disaster recovery is required.', 503);
    this.db.prepare('INSERT OR IGNORE INTO meta(key,value) VALUES (?,?)').run('epoch', this.authority.epoch);
    for (const scope of this.authority.entries()) this.applyDeletion(scope);
    this.expireLeases();
  }
  close(): void { this.db.close(); }
  private one(sql: string, ...args: (string | number | null)[]): Row | undefined { return this.db.prepare(sql).get(...args) as Row | undefined; }
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private scope(scope: ThreadScope): void { identifier(scope.tenantId); identifier(scope.threadId); }
  private mutable(scope: ThreadScope): ThreadRecord {
    const thread = this.getThread(scope);
    invariant(!this.authority.contains(scope) && !['deleting', 'deleted'].includes(thread.status), 'THREAD_DELETED', 'Thread is terminal.', 410);
    return thread;
  }
  createDeployment(tenantId: string, version: RuntimeVersion, manifestRef: string): string {
    identifier(tenantId); digest(version.packageDigest); digest(version.imageDigest); identifier(manifestRef);
    invariant(version.stateFormat === 1 && version.runtimeVersion === '2.6.7', 'UNSUPPORTED_RUNTIME', 'Unsupported runtime version.');
    const prior = this.one('SELECT id FROM deployments WHERE tenant=? AND package_digest=? AND status=?', tenantId, version.packageDigest, 'active');
    if (prior) return String(prior.id);
    const id = randomUUID();
    this.db.prepare('INSERT INTO deployments(id,tenant,package_digest,runtime_version,image_digest,manifest_ref) VALUES (?,?,?,?,?,?)').run(id, tenantId, version.packageDigest, version.runtimeVersion, version.imageDigest, manifestRef);
    return id;
  }
  createThread(tenantId: string, deploymentId: string, requestKey?: string): ThreadRecord {
    identifier(tenantId); identifier(deploymentId);
    if (requestKey !== undefined) identifier(requestKey);
    return this.tx(() => {
      if (requestKey !== undefined) {
        const prior = this.findThreadRequest(tenantId, requestKey);
        if (prior) {
          invariant(prior.deploymentId === deploymentId, 'IDEMPOTENCY_CONFLICT', 'Thread request key was used with another deployment.');
          return prior; // Terminal identities remain terminal; a retry never resurrects a thread.
        }
      }
      invariant(this.one('SELECT id FROM deployments WHERE id=? AND tenant=? AND status=?', deploymentId, tenantId, 'active'), 'NOT_FOUND', 'Deployment not found.', 404);
      const threadId = randomUUID();
      this.db.prepare('INSERT INTO threads(id,tenant,deployment,status,last_activity) VALUES (?,?,?,?,?)').run(threadId, tenantId, deploymentId, 'suspended', this.clock.now());
      if (requestKey !== undefined) this.db.prepare('INSERT INTO thread_requests VALUES (?,?,?,?)').run(tenantId, requestKey, deploymentId, threadId);
      return this.getThread({ tenantId, threadId });
    });
  }
  findThreadRequest(tenantId: string, requestKey: string): ThreadRecord | undefined {
    identifier(tenantId); identifier(requestKey);
    const row = this.one('SELECT thread FROM thread_requests WHERE tenant=? AND request_key=?', tenantId, requestKey);
    return row ? this.getThread({ tenantId, threadId: String(row.thread) }) : undefined;
  }
  getThread(scope: ThreadScope): ThreadRecord {
    this.scope(scope);
    const row = this.one('SELECT t.*,d.package_digest,d.runtime_version,d.image_digest FROM threads t JOIN deployments d ON t.deployment=d.id WHERE t.id=? AND t.tenant=?', scope.threadId, scope.tenantId);
    invariant(row, 'NOT_FOUND', 'Thread not found.', 404);
    return { tenantId: scope.tenantId, threadId: scope.threadId, deploymentId: String(row.deployment), status: row.status as ThreadStatus, generation: Number(row.generation), workerId: row.worker as string | null, checkpointId: row.checkpoint as string | null, lastActivity: Number(row.last_activity), activeOperations: Number(row.active_operations), needsCheckpoint: Boolean(row.needs_checkpoint), packageDigest: String(row.package_digest), runtimeVersion: String(row.runtime_version), imageDigest: String(row.image_digest), stateFormat: 1 };
  }
  deploymentFor(scope: ThreadScope): { manifestRef: string; version: RuntimeVersion } {
    const thread = this.getThread(scope);
    const deployment = this.one('SELECT manifest_ref FROM deployments WHERE id=? AND tenant=?', thread.deploymentId, scope.tenantId)!;
    return { manifestRef: String(deployment.manifest_ref), version: { packageDigest: thread.packageDigest, runtimeVersion: thread.runtimeVersion, imageDigest: thread.imageDigest, stateFormat: 1 } };
  }
  latestCheckpoint(scope: ThreadScope): CheckpointRef | undefined {
    const thread = this.getThread(scope);
    if (!thread.checkpointId) return undefined;
    const row = this.one('SELECT * FROM checkpoints WHERE id=? AND tenant=? AND thread=?', thread.checkpointId, scope.tenantId, scope.threadId);
    invariant(row, 'CHECKPOINT_MISSING', 'Committed checkpoint metadata is missing.', 503);
    return { tenantId: scope.tenantId, threadId: scope.threadId, ...this.deploymentFor(scope).version, id: String(row.id), digest: String(row.digest), bytes: Number(row.bytes), createdAt: Number(row.created), generation: Number(row.generation), interrupted: Boolean(row.interrupted) };
  }
  putBackupReceipt(checkpoint: CheckpointRef, receipt: BackupReceipt): void {
    this.mutable(checkpoint); identifier(checkpoint.id); digest(checkpoint.digest);
    invariant(receipt.tenantId === checkpoint.tenantId && receipt.threadId === checkpoint.threadId, 'BACKUP_SCOPE', 'Backup scope differs.');
    this.db.prepare('INSERT INTO backup_receipts VALUES (?,?,?,?,?)').run(checkpoint.id, checkpoint.tenantId, checkpoint.threadId, checkpoint.digest, JSON.stringify(receipt));
  }
  getBackupReceipt(checkpoint: CheckpointRef): BackupReceipt {
    this.mutable(checkpoint);
    const row = this.one('SELECT receipt FROM backup_receipts WHERE id=? AND tenant=? AND thread=? AND digest=?', checkpoint.id, checkpoint.tenantId, checkpoint.threadId, checkpoint.digest);
    invariant(row, 'BACKUP_RECEIPT_MISSING', 'No matching backup receipt exists.', 503);
    return JSON.parse(String(row.receipt)) as BackupReceipt;
  }
  removeBackupReceipts(scope: ThreadScope): void {
    invariant(this.authority.contains(scope), 'DELETE_NOT_STARTED', 'Deletion must be terminal before removing backup receipts.');
    this.db.prepare('DELETE FROM backup_receipts WHERE tenant=? AND thread=?').run(scope.tenantId, scope.threadId);
  }
  /** Called by a trusted provider only after health AND attested-channel policy succeeds. */
  registerReadyWorker(input: { workerId: string; endpoint: string; evidenceRef: string; validUntil: number; mode: 'local' | 'phala' }): void {
    invariant(this.mode === 'local', 'READINESS_PROOF_REQUIRED', 'Phala readiness requires verified channel evidence.');
    identifier(input.workerId); identifier(input.evidenceRef);
    invariant(input.mode === this.mode && input.validUntil > this.clock.now(), 'WORKER_NOT_READY', 'Worker mode or readiness is invalid.');
    const url = new URL(input.endpoint);
    invariant(url.protocol === 'https:' || (this.mode === 'local' && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)), 'INVALID_ENDPOINT', 'Invalid worker endpoint.');
    this.tx(() => {
      invariant(!this.one('SELECT id FROM workers WHERE id=?', input.workerId), 'WORKER_EXISTS', 'Worker identities cannot be reused.');
      const count = this.one("SELECT count(*) AS n FROM workers WHERE status!='destroyed'");
      invariant(Number(count?.n) < this.maxWorkers, 'CAPACITY', 'Worker capacity limit reached.', 429);
      this.db.prepare('INSERT INTO workers(id,mode,status,ready_until,endpoint,evidence_ref) VALUES (?,?,?,?,?,?)').run(input.workerId, input.mode, 'ready', input.validUntil, input.endpoint, input.evidenceRef);
    });
  }
  allocate(scope: ThreadScope, ttlMs = 60_000): Lease {
    positiveInteger(ttlMs, 300_000);
    return this.tx(() => {
      this.expireInside();
      const thread = this.mutable(scope);
      const existing = this.one('SELECT * FROM leases WHERE thread=? AND tenant=?', scope.threadId, scope.tenantId);
      if (existing) return this.asLease(existing);
      if (this.mode === 'phala') invariant(this.one("SELECT value FROM pool_meta WHERE key='mode'")?.value === 'active', 'POOL_DRAINING', 'The worker pool is draining.', 503);
      invariant(['suspended', 'interrupted'].includes(thread.status), 'THREAD_BUSY', 'Thread cannot be allocated.');
      // Lease expiry fences the old worker; it does not persist its unsaved state.
      // An absent or older checkpoint cannot authorize a fresh continuation.
      invariant(!thread.needsCheckpoint && thread.activeOperations === 0, 'CHECKPOINT_RECOVERY_REQUIRED', 'Unsaved session state requires checkpoint recovery before allocating another worker.', 409);
      invariant(!this.one("SELECT b.worker FROM worker_bindings b JOIN workers w ON w.id=b.worker WHERE b.tenant=? AND b.thread=? AND w.status='destroy_pending'", scope.tenantId, scope.threadId), 'DESTRUCTION_PENDING', 'The previous worker must be confirmed destroyed before another allocation.', 503);
      const checkpoint = this.latestCheckpoint(scope);
      const worker = this.mode === 'phala'
        ? this.one("SELECT w.id FROM workers w JOIN pool_entries p ON p.worker_id=w.id WHERE w.status='ready' AND w.spent=0 AND w.mode='phala' AND w.ready_until>? AND json_extract(p.record,'$.ready.imageDigest')=? AND json_extract(p.record,'$.ready.runtimeVersion')=? ORDER BY w.ready_until,w.id LIMIT 1", this.clock.now(), thread.imageDigest, thread.runtimeVersion)
        : this.one('SELECT id FROM workers WHERE status=? AND spent=0 AND mode=? AND ready_until>? ORDER BY ready_until,id LIMIT 1', 'ready', this.mode, this.clock.now());
      invariant(worker, 'NO_READY_CAPACITY', 'No eligible ready worker is available.', 503);
      const lease: Lease = { tenantId: scope.tenantId, threadId: scope.threadId, workerId: String(worker.id), generation: thread.generation + 1, epoch: this.authority.epoch, expiresAt: this.clock.now() + ttlMs };
      this.db.prepare('UPDATE workers SET status=?,spent=1 WHERE id=?').run('leased', lease.workerId);
      poolWorkerTransition(this.db, lease.workerId, 'leased');
      this.db.prepare('UPDATE threads SET status=?,generation=?,worker=?,last_activity=? WHERE id=?').run('active', lease.generation, lease.workerId, this.clock.now(), scope.threadId);
      this.db.prepare('INSERT INTO leases(thread,tenant,worker,generation,epoch,expires) VALUES (?,?,?,?,?,?)').run(scope.threadId, scope.tenantId, lease.workerId, lease.generation, lease.epoch, lease.expiresAt);
      this.db.prepare('INSERT INTO worker_bindings(worker,tenant,thread,generation) VALUES (?,?,?,?)').run(lease.workerId, lease.tenantId, lease.threadId, lease.generation);
      this.db.prepare('INSERT INTO worker_enrollments(worker,lease,checkpoint) VALUES (?,?,?)').run(lease.workerId, JSON.stringify(lease), checkpoint ? JSON.stringify(checkpoint) : null);
      return lease;
    });
  }
  private asLease(row: Row): Lease { return { tenantId: String(row.tenant), threadId: String(row.thread), workerId: String(row.worker), generation: Number(row.generation), epoch: String(row.epoch), expiresAt: Number(row.expires) }; }
  assertLease(lease: Lease): ThreadRecord {
    const thread = this.mutable(lease);
    const row = this.one('SELECT * FROM leases WHERE thread=? AND tenant=?', lease.threadId, lease.tenantId);
    invariant(row && row.worker === lease.workerId && row.generation === lease.generation && row.epoch === lease.epoch && lease.epoch === this.authority.epoch && Number(row.expires) > this.clock.now(), 'STALE_LEASE', 'Worker lease is no longer valid.', 409);
    return thread;
  }
  /** Does not allocate or silently revive an expired lease. */
  currentLease(scope: ThreadScope): Lease | undefined {
    this.mutable(scope);
    const row = this.one('SELECT * FROM leases WHERE thread=? AND tenant=?', scope.threadId, scope.tenantId);
    if (!row || Number(row.expires) <= this.clock.now()) return undefined;
    const lease = this.asLease(row); this.assertLease(lease); return lease;
  }
  /** Immutable assignment survives suspension/deletion; never an active authority by itself. */
  workerEnrollment(workerId: string): WorkerEnrollmentRecord {
    identifier(workerId);
    const row = this.one('SELECT e.lease,e.checkpoint FROM worker_enrollments e JOIN worker_bindings b ON b.worker=e.worker WHERE e.worker=?', workerId);
    invariant(row, 'WORKER_ENROLLMENT_MISSING', 'Worker enrollment is unavailable.', 503);
    const lease = JSON.parse(String(row.lease)) as Lease;
    invariant(lease.workerId === workerId && lease.epoch === this.authority.epoch && this.one('SELECT worker FROM worker_bindings WHERE worker=? AND tenant=? AND thread=? AND generation=?', workerId, lease.tenantId, lease.threadId, lease.generation), 'WORKER_ENROLLMENT_MISMATCH', 'Worker enrollment does not match the durable assignment.');
    return { lease, ...(row.checkpoint ? { checkpoint: JSON.parse(String(row.checkpoint)) as CheckpointRef } : {}) };
  }
  assertWorkerBinding(lease: Lease): void {
    const bound = this.workerEnrollment(lease.workerId).lease;
    invariant(bound.tenantId === lease.tenantId && bound.threadId === lease.threadId && bound.generation === lease.generation && bound.epoch === lease.epoch, 'WORKER_ENROLLMENT_MISMATCH', 'Worker enrollment belongs to another assignment.', 403);
  }
  enrollmentCheckpoint(lease: Lease): CheckpointRef | undefined {
    this.assertLease(lease); this.assertWorkerBinding(lease);
    return this.workerEnrollment(lease.workerId).checkpoint;
  }
  workerConnection(workerId: string): { endpoint: string; evidenceRef: string; status: string } {
    identifier(workerId);
    const row = this.one('SELECT endpoint,evidence_ref,status FROM workers WHERE id=?', workerId);
    invariant(row, 'WORKER_NOT_FOUND', 'Worker is unavailable.', 404);
    return { endpoint: String(row.endpoint), evidenceRef: String(row.evidence_ref), status: String(row.status) };
  }
  assertCommittedTurn(lease: Lease, messageId: string, checkpoint: CheckpointRef): void {
    identifier(messageId); const thread = this.assertLease(lease); this.assertWorkerBinding(lease);
    const saved = this.latestCheckpoint(lease);
    invariant(this.workerStatus(lease.workerId) === 'leased' && thread.status === 'active' && !thread.needsCheckpoint && thread.activeOperations === 0 && saved && this.sameCheckpoint(saved, checkpoint) && saved.generation === lease.generation && this.one('SELECT id FROM checkpoints WHERE id=? AND worker=? AND epoch=?', saved.id, lease.workerId, lease.epoch), 'CHECKPOINT_MISMATCH', 'Turn does not have a current committed checkpoint.');
    invariant(this.one("SELECT m.id FROM messages m JOIN message_outputs o ON o.message=m.id JOIN checkpoint_messages c ON c.message=m.id WHERE m.id=? AND m.tenant=? AND m.thread=? AND m.status='completed' AND c.checkpoint=?", messageId, lease.tenantId, lease.threadId, checkpoint.id), 'OUTPUT_UNCOMMITTED', 'Turn does not have committed durable output.');
  }
  private sameCheckpoint(a: CheckpointRef, b: CheckpointRef): boolean {
    return (['id', 'tenantId', 'threadId', 'generation', 'packageDigest', 'imageDigest', 'runtimeVersion', 'stateFormat', 'digest', 'bytes', 'createdAt', 'interrupted'] as const).every(key => a[key] === b[key]);
  }
  assertSuspended(lease: Lease, checkpoint: CheckpointRef): void {
    this.assertWorkerBinding(lease); const thread = this.mutable(lease);
    const saved = this.latestCheckpoint(lease);
    const row = this.one('SELECT checkpoint FROM worker_suspensions WHERE worker=?', lease.workerId);
    invariant(thread.status === 'suspended' && thread.generation === lease.generation && thread.workerId === null && thread.activeOperations === 0 && !thread.needsCheckpoint && !this.one('SELECT thread FROM leases WHERE thread=?', lease.threadId) && ['destroy_pending', 'destroyed'].includes(this.workerStatus(lease.workerId) ?? '') && saved && this.sameCheckpoint(saved, checkpoint) && row && this.sameCheckpoint(JSON.parse(String(row.checkpoint)) as CheckpointRef, checkpoint), 'SUSPENSION_UNCONFIRMED', 'Worker suspension is not authoritatively committed.');
  }
  suspendedWorker(scope: ThreadScope): { lease: Lease; checkpoint: CheckpointRef } | undefined {
    const thread = this.mutable(scope);
    if (thread.status !== 'suspended' || !thread.checkpointId) return undefined;
    const row = this.one('SELECT s.lease,s.checkpoint FROM worker_suspensions s JOIN worker_bindings b ON b.worker=s.worker WHERE b.tenant=? AND b.thread=? AND b.generation=?', scope.tenantId, scope.threadId, thread.generation);
    invariant(row, 'SUSPENSION_UNCONFIRMED', 'Suspended worker receipt is unavailable.', 503);
    const result = { lease: JSON.parse(String(row.lease)) as Lease, checkpoint: JSON.parse(String(row.checkpoint)) as CheckpointRef };
    this.assertSuspended(result.lease, result.checkpoint); return result;
  }
  assertDeletedWorker(lease: Lease): void {
    this.assertWorkerBinding(lease); const thread = this.getThread(lease);
    this.assertDeletionSafe(lease);
    invariant(this.authority.contains(lease) && ['deleting', 'deleted'].includes(thread.status) && ['destroy_pending', 'destroyed'].includes(this.workerStatus(lease.workerId) ?? '') && !this.one('SELECT thread FROM leases WHERE worker=?', lease.workerId), 'DELETION_UNCONFIRMED', 'Worker has no terminal deletion authorization.');
  }
  renew(lease: Lease, ttlMs = 60_000): Lease {
    positiveInteger(ttlMs, 300_000);
    return this.tx(() => {
      this.assertLease(lease);
      const expiresAt = this.clock.now() + ttlMs;
      this.db.prepare('UPDATE leases SET expires=? WHERE thread=?').run(expiresAt, lease.threadId);
      return { ...lease, expiresAt };
    });
  }
  /** Call under the same admission lock as content persistence and acceptMessage. */
  findAcceptedMessage(scope: ThreadScope, key: string, contentDigest: string): MessageRecord | undefined {
    identifier(key); digest(contentDigest); this.mutable(scope);
    const prior = this.one('SELECT * FROM messages WHERE tenant=? AND thread=? AND request_key=?', scope.tenantId, scope.threadId, key);
    if (!prior) return undefined;
    invariant(prior.digest === contentDigest, 'IDEMPOTENCY_CONFLICT', 'Request key was used with different content.');
    return { id: String(prior.id), contentRef: String(prior.content_ref), status: String(prior.status), duplicate: true };
  }
  acceptMessage(scope: ThreadScope, key: string, contentDigest: string, durableContentRef: string): MessageRecord {
    identifier(key); digest(contentDigest); identifier(durableContentRef);
    return this.tx(() => {
      const prior = this.findAcceptedMessage(scope, key, contentDigest);
      if (prior) return prior;
      const id = randomUUID();
      this.db.prepare('INSERT INTO messages(id,tenant,thread,request_key,digest,content_ref,status,created) VALUES (?,?,?,?,?,?,?,?)').run(id, scope.tenantId, scope.threadId, key, contentDigest, durableContentRef, 'accepted', this.clock.now());
      this.db.prepare('UPDATE threads SET last_activity=? WHERE id=?').run(this.clock.now(), scope.threadId);
      return { id, contentRef: durableContentRef, status: 'accepted', duplicate: false };
    });
  }
  nextMessage(lease: Lease): MessageRecord | undefined {
    return this.tx(() => {
      const thread = this.assertLease(lease);
      invariant(thread.status === 'active' && thread.activeOperations === 0, 'THREAD_BUSY', 'Thread is not ready for a turn.');
      invariant(!this.one("SELECT id FROM messages WHERE thread=? AND status IN ('inflight','awaiting_checkpoint')", lease.threadId), 'THREAD_BUSY', 'A turn is already running.');
      // Stop an already-running drain at the next committed turn boundary. The
      // accepted queue stays durable for the replacement worker after suspension.
      if (this.workerCertificateExpiring(lease.workerId)) return undefined;
      const row = this.one("SELECT * FROM messages WHERE thread=? AND status='accepted' ORDER BY created,rowid LIMIT 1", lease.threadId);
      if (!row) return undefined;
      this.db.prepare("UPDATE messages SET status='inflight' WHERE id=?").run(row.id!);
      this.db.prepare('UPDATE threads SET active_operations=active_operations+1,needs_checkpoint=1,last_activity=? WHERE id=?').run(this.clock.now(), lease.threadId);
      return { id: String(row.id), contentRef: String(row.content_ref), status: 'inflight', duplicate: false };
    });
  }
  hasPendingMessages(scope: ThreadScope): boolean {
    this.mutable(scope);
    return Boolean(this.one("SELECT id FROM messages WHERE tenant=? AND thread=? AND status='accepted'", scope.tenantId, scope.threadId));
  }
  pendingScopes(): ThreadScope[] {
    return this.db.prepare("SELECT DISTINCT m.tenant,m.thread FROM messages m JOIN threads t ON t.id=m.thread WHERE m.status='accepted' AND t.status NOT IN ('deleting','deleted')").all().map(row => ({ tenantId: String(row.tenant), threadId: String(row.thread) }));
  }
  recordOutput(lease: Lease, messageId: string, contentRef: string): void {
    identifier(messageId); identifier(contentRef);
    this.tx(() => {
      this.assertLease(lease);
      invariant(this.one("SELECT id FROM messages WHERE id=? AND tenant=? AND thread=? AND status='inflight'", messageId, lease.tenantId, lease.threadId), 'NO_ACTIVE_TURN', 'Output requires the current running turn.');
      this.db.prepare('INSERT INTO message_outputs(message,content_ref) VALUES (?,?)').run(messageId, contentRef);
    });
  }
  assertTurnOutput(lease: Lease, messageId: string): void {
    identifier(messageId); this.assertLease(lease);
    invariant(this.one("SELECT m.id FROM messages m JOIN message_outputs o ON o.message=m.id WHERE m.id=? AND m.tenant=? AND m.thread=? AND m.status='inflight'", messageId, lease.tenantId, lease.threadId), 'OUTPUT_REQUIRED', 'Successful turn settlement requires durable output.');
  }
  messagePage(scope: ThreadScope, options: { cursor?: string; limit?: number } = {}): MessagePage {
    this.mutable(scope);
    const limit = options.limit ?? 100;
    invariant(Number.isSafeInteger(limit) && limit >= 1 && limit <= 1000, 'INVALID_PAGE', 'Page limit must be between 1 and 1000.', 400);
    let after = 0;
    if (options.cursor !== undefined) {
      identifier(options.cursor);
      const cursor = this.one('SELECT rowid AS position FROM messages WHERE id=? AND tenant=? AND thread=?', options.cursor, scope.tenantId, scope.threadId);
      invariant(cursor, 'INVALID_CURSOR', 'Cursor does not identify a message in this thread.', 400);
      after = Number(cursor.position);
    }
    // Acceptance order remains stable when wall time moves backwards or timestamps tie.
    const rows = this.db.prepare('SELECT m.id,m.status,m.created,o.content_ref,f.stage,f.code,f.generation,f.recorded,g.stage AS g_stage,g.code AS g_code,g.status AS g_status,g.generation AS g_generation,g.recorded AS g_recorded FROM messages m LEFT JOIN message_outputs o ON o.message=m.id LEFT JOIN message_turn_failures f ON f.message=m.id AND f.tenant=m.tenant AND f.thread=m.thread LEFT JOIN message_gateway_failures g ON g.message=m.id AND g.tenant=m.tenant AND g.thread=m.thread WHERE m.tenant=? AND m.thread=? AND m.rowid>? ORDER BY m.rowid LIMIT ?').all(scope.tenantId, scope.threadId, after, limit + 1);
    const messages = rows.slice(0, limit).map(row => ({ id: String(row.id), status: String(row.status), createdAt: Number(row.created), ...(row.status === 'completed' && row.content_ref ? { outputRef: String(row.content_ref) } : {}), ...(row.stage === null ? {} : { failure: this.turnFailureRecord(row as Row) }), ...(row.g_stage === null ? {} : { gatewayFailure: this.gatewayFailureRecord(row as Row, 'g_') }) }));
    return { messages, ...(rows.length > limit ? { nextCursor: messages.at(-1)!.id } : {}) };
  }
  messages(scope: ThreadScope): MessageHistoryRecord[] { return this.messagePage(scope, { limit: 1000 }).messages; }
  /** Exact read-only reconciliation of a lost message acknowledgment; no prompt or blob reference is exposed. */
  messageRequest(scope: ThreadScope, requestKey: string): Omit<MessageHistoryRecord, 'outputRef'> | undefined {
    identifier(requestKey); this.mutable(scope);
    const row = this.one('SELECT m.id,m.status,m.created,f.stage,f.code,f.generation,f.recorded,g.stage AS g_stage,g.code AS g_code,g.status AS g_status,g.generation AS g_generation,g.recorded AS g_recorded FROM messages m LEFT JOIN message_turn_failures f ON f.message=m.id AND f.tenant=m.tenant AND f.thread=m.thread LEFT JOIN message_gateway_failures g ON g.message=m.id AND g.tenant=m.tenant AND g.thread=m.thread WHERE m.tenant=? AND m.thread=? AND m.request_key=?', scope.tenantId, scope.threadId, requestKey);
    return row ? { id: String(row.id), status: String(row.status), createdAt: Number(row.created), ...(row.stage === null ? {} : { failure: this.turnFailureRecord(row) }), ...(row.g_stage === null ? {} : { gatewayFailure: this.gatewayFailureRecord(row, 'g_') }) } : undefined;
  }
  private turnFailureRecord(row: Row): RecordedTurnFailure {
    const diagnostic = validateTurnFailureDiagnostic({ stage: row.stage, code: row.code }), generation = Number(row.generation), recordedAt = Number(row.recorded);
    invariant(Number.isSafeInteger(generation) && generation > 0 && Number.isSafeInteger(recordedAt) && recordedAt >= 0, 'TURN_DIAGNOSTIC', 'Invalid turn diagnostic metadata.');
    return { ...diagnostic, generation, recordedAt };
  }
  /** Immutable enrollment scopes operator diagnostics, including a quarantined worker. */
  latestTurnFailure(lease: Lease): (RecordedTurnFailure & { messageId: string }) | undefined {
    this.assertWorkerBinding(lease);
    const row = this.one('SELECT message,stage,code,generation,recorded FROM message_turn_failures WHERE worker=? AND tenant=? AND thread=? AND generation=? AND epoch=? ORDER BY recorded DESC,rowid DESC LIMIT 1', lease.workerId, lease.tenantId, lease.threadId, lease.generation, lease.epoch);
    return row ? { messageId: identifier(String(row.message)), ...this.turnFailureRecord(row) } : undefined;
  }
  private gatewayFailureRecord(row: Row, prefix = ''): RecordedGatewayFailure {
    const status = row[prefix + 'status'];
    const diagnostic = validateGatewayFailureDiagnostic({ stage: row[prefix + 'stage'], code: row[prefix + 'code'], ...(status === null ? {} : { status }) });
    const generation = Number(row[prefix + 'generation']), recordedAt = Number(row[prefix + 'recorded']);
    invariant(Number.isSafeInteger(generation) && generation > 0 && Number.isSafeInteger(recordedAt) && recordedAt >= 0, 'GATEWAY_DIAGNOSTIC', 'Invalid gateway diagnostic metadata.');
    return { ...diagnostic, generation, recordedAt };
  }
  latestGatewayFailure(lease: Lease): (RecordedGatewayFailure & { messageId: string }) | undefined {
    this.assertWorkerBinding(lease);
    const row = this.one('SELECT message,stage,code,status,generation,recorded FROM message_gateway_failures WHERE worker=? AND tenant=? AND thread=? AND generation=? AND epoch=? ORDER BY recorded DESC,rowid DESC LIMIT 1', lease.workerId, lease.tenantId, lease.threadId, lease.generation, lease.epoch);
    return row ? { messageId: identifier(String(row.message)), ...this.gatewayFailureRecord(row) } : undefined;
  }
  /** Request captured this exact turn before upstream I/O; late callbacks cannot target a later turn. */
  recordGatewayFailure(lease: Lease, messageId: string, diagnostic: unknown): void {
    identifier(messageId);
    this.tx(() => {
      const thread = this.assertLease(lease); this.assertWorkerBinding(lease);
      invariant(this.workerStatus(lease.workerId) === 'leased' && thread.status === 'active', 'WORKER_QUARANTINED', 'Worker admission is closed.');
      invariant(thread.activeOperations === 1 && this.one("SELECT id FROM messages WHERE id=? AND tenant=? AND thread=? AND status='inflight'", messageId, lease.tenantId, lease.threadId), 'NO_ACTIVE_TURN', 'Gateway failure requires its original active turn.');
      const safe = validateGatewayFailureDiagnostic(diagnostic), now = this.clock.now();
      invariant(Number.isSafeInteger(now) && now >= 0, 'GATEWAY_DIAGNOSTIC', 'Invalid gateway diagnostic timestamp.');
      this.db.prepare('INSERT OR IGNORE INTO message_gateway_failures VALUES (?,?,?,?,?,?,?,?,?,?)').run(messageId, lease.tenantId, lease.threadId, lease.workerId, lease.generation, lease.epoch, safe.stage, safe.code, safe.status ?? null, now);
    });
  }
  finishTurn(lease: Lease, messageId: string, outcome: 'completed' | 'interrupted', diagnostic?: unknown): void {
    this.tx(() => {
      const thread = this.assertLease(lease);
      const safe = diagnostic === undefined ? undefined : validateTurnFailureDiagnostic(diagnostic);
      invariant(!safe || outcome === 'interrupted', 'TURN_DIAGNOSTIC', 'Successful turn cannot carry a failure diagnostic.', 400);
      if (safe) this.assertWorkerBinding(lease);
      invariant(thread.activeOperations > 0, 'NO_ACTIVE_TURN', 'No active turn.');
      const changed = this.db.prepare("UPDATE messages SET status=? WHERE id=? AND thread=? AND tenant=? AND status='inflight'").run(outcome === 'completed' ? 'awaiting_checkpoint' : outcome, messageId, lease.threadId, lease.tenantId);
      invariant(changed.changes === 1, 'NO_ACTIVE_TURN', 'No matching active turn.');
      if (safe) {
        const now = this.clock.now(); invariant(Number.isSafeInteger(now) && now >= 0, 'TURN_DIAGNOSTIC', 'Invalid turn diagnostic timestamp.');
        this.db.prepare('INSERT INTO message_turn_failures VALUES (?,?,?,?,?,?,?,?,?)').run(messageId, lease.tenantId, lease.threadId, lease.workerId, lease.generation, lease.epoch, safe.stage, safe.code, now);
      }
      this.db.prepare('UPDATE threads SET active_operations=active_operations-1,last_activity=? WHERE id=?').run(this.clock.now(), lease.threadId);
    });
  }
  beginCheckpoint(lease: Lease): void {
    this.tx(() => {
      const thread = this.assertLease(lease);
      invariant(['active', 'checkpointing'].includes(thread.status) && thread.activeOperations === 0, 'THREAD_BUSY', 'Active work prevents checkpointing.');
      this.db.prepare("UPDATE threads SET status='checkpointing' WHERE id=?").run(lease.threadId);
    });
  }
  commitCheckpoint(lease: Lease, checkpoint: CheckpointRef): void {
    identifier(checkpoint.id); digest(checkpoint.digest);
    invariant(Number.isSafeInteger(checkpoint.bytes) && checkpoint.bytes >= 0, 'INVALID_CHECKPOINT', 'Invalid checkpoint size.');
    this.tx(() => {
      const thread = this.assertLease(lease);
      invariant(thread.status === 'checkpointing' && thread.activeOperations === 0, 'NOT_QUIESCED', 'Checkpoint admission barrier is absent.');
      invariant(checkpoint.tenantId === lease.tenantId && checkpoint.threadId === lease.threadId && checkpoint.generation === lease.generation && checkpoint.packageDigest === thread.packageDigest && checkpoint.runtimeVersion === thread.runtimeVersion && checkpoint.imageDigest === thread.imageDigest && checkpoint.stateFormat === thread.stateFormat, 'CHECKPOINT_MISMATCH', 'Checkpoint identity or runtime differs.');
      if (this.mode === 'phala') this.getBackupReceipt(checkpoint);
      this.db.prepare('INSERT INTO checkpoints(id,tenant,thread,worker,generation,epoch,digest,bytes,created,interrupted) VALUES (?,?,?,?,?,?,?,?,?,?)').run(checkpoint.id, lease.tenantId, lease.threadId, lease.workerId, lease.generation, lease.epoch, checkpoint.digest, checkpoint.bytes, checkpoint.createdAt, Number(checkpoint.interrupted));
      this.db.prepare("INSERT INTO checkpoint_messages(message,checkpoint) SELECT id,? FROM messages WHERE thread=? AND status='awaiting_checkpoint'").run(checkpoint.id, lease.threadId);
      this.db.prepare("UPDATE messages SET status='completed' WHERE thread=? AND status='awaiting_checkpoint'").run(lease.threadId);
      this.db.prepare('UPDATE threads SET checkpoint=?,status=?,needs_checkpoint=0,last_activity=? WHERE id=?').run(checkpoint.id, 'active', this.clock.now(), lease.threadId);
    });
  }
  checkpointFailure(lease: Lease): (CheckpointFailureDiagnostic & { recordedAt: number }) | undefined {
    this.assertWorkerBinding(lease);
    const row = this.one('SELECT f.stage,f.code,f.recorded,t.action,t.cause FROM worker_checkpoint_failures f LEFT JOIN worker_checkpoint_transfer_failures t ON t.worker=f.worker WHERE f.worker=? AND f.tenant=? AND f.thread=? AND f.generation=? AND f.epoch=?', lease.workerId, lease.tenantId, lease.threadId, lease.generation, lease.epoch);
    if (!row) return undefined;
    const diagnostic = validateCheckpointFailureDiagnostic({ stage: row.stage, code: row.code, ...(row.action === null && row.cause === null ? {} : { transfer: { action: row.action, cause: row.cause } }) }), recordedAt = Number(row.recorded);
    invariant(Number.isSafeInteger(recordedAt) && recordedAt >= 0, 'CHECKPOINT_DIAGNOSTIC', 'Invalid checkpoint diagnostic timestamp.');
    return { ...diagnostic, recordedAt };
  }
  checkpointFailed(lease: Lease, diagnostic?: unknown): void {
    this.tx(() => {
      this.assertLease(lease);
      if (diagnostic !== undefined) {
        this.assertWorkerBinding(lease);
        const safe = validateCheckpointFailureDiagnostic(diagnostic), now = this.clock.now();
        invariant(Number.isSafeInteger(now) && now >= 0, 'CHECKPOINT_DIAGNOSTIC', 'Invalid checkpoint diagnostic timestamp.');
        // Keep the first causal failure, including when outer cleanup reports no reason.
        const inserted = this.db.prepare('INSERT OR IGNORE INTO worker_checkpoint_failures VALUES (?,?,?,?,?,?,?,?)').run(lease.workerId, lease.tenantId, lease.threadId, lease.generation, lease.epoch, safe.stage, safe.code, now);
        if (inserted.changes === 1 && safe.transfer) this.db.prepare('INSERT INTO worker_checkpoint_transfer_failures VALUES (?,?,?)').run(lease.workerId, safe.transfer.action, safe.transfer.cause);
      }
      // Keep admission closed and preserve this worker for retry/operator recovery.
      this.db.prepare("UPDATE workers SET status='quarantined' WHERE id=?").run(lease.workerId);
      this.db.prepare("UPDATE threads SET status='checkpointing' WHERE id=?").run(lease.threadId);
      this.db.prepare('DELETE FROM capabilities WHERE thread=?').run(lease.threadId);
      poolWorkerTransition(this.db, lease.workerId, 'quarantined');
    });
  }
  finishSuspend(lease: Lease, checkpointId: string): string {
    return this.tx(() => {
      const thread = this.assertLease(lease);
      const saved = this.one('SELECT * FROM checkpoints WHERE id=? AND thread=? AND generation=? AND worker=?', checkpointId, lease.threadId, lease.generation, lease.workerId);
      invariant(saved && thread.checkpointId === checkpointId && thread.status === 'active' && thread.activeOperations === 0 && !thread.needsCheckpoint, 'SAVE_REQUIRED', 'A current committed checkpoint is required before suspension.');
      const pendingStates = this.workerCertificateExpiring(lease.workerId) ? "('inflight','awaiting_checkpoint')" : "('accepted','inflight','awaiting_checkpoint')";
      invariant(!this.one(`SELECT id FROM messages WHERE thread=? AND status IN ${pendingStates}`, lease.threadId), 'THREAD_BUSY', 'Pending work prevents suspension.');
      const checkpoint = this.latestCheckpoint(lease)!;
      this.db.prepare('INSERT INTO worker_suspensions(worker,lease,checkpoint) VALUES (?,?,?)').run(lease.workerId, JSON.stringify(lease), JSON.stringify(checkpoint));
      this.db.prepare("UPDATE threads SET status='suspended',worker=NULL WHERE id=?").run(lease.threadId);
      this.db.prepare('DELETE FROM leases WHERE thread=?').run(lease.threadId);
      this.db.prepare('DELETE FROM capabilities WHERE thread=?').run(lease.threadId);
      this.db.prepare("UPDATE workers SET status='destroy_pending' WHERE id=?").run(lease.workerId);
      poolWorkerTransition(this.db, lease.workerId, 'destroy_pending', { kind: 'checkpoint_committed', threadId: lease.threadId, checkpointId, generation: lease.generation });
      return lease.workerId;
    });
  }
  idleCandidates(idleMs = 600_000): ThreadScope[] {
    positiveInteger(idleMs);
    return this.db.prepare("SELECT tenant,id FROM threads t WHERE status='active' AND active_operations=0 AND last_activity<=? AND NOT EXISTS(SELECT 1 FROM messages m WHERE m.thread=t.id AND m.status IN ('accepted','inflight','awaiting_checkpoint'))").all(this.clock.now() - idleMs).map(row => ({ tenantId: String(row.tenant), threadId: String(row.id) }));
  }
  /** Proactive checkpointed suspension; expiry never authorizes destroying unsaved work. */
  private workerCertificateExpiring(workerId: string): boolean {
    return Boolean(this.one("SELECT id FROM pool_entries WHERE worker_id=? AND json_type(record,'$.ready.certificateExpiresAt') IN ('integer','real') AND json_extract(record,'$.ready.certificateExpiresAt')<=?", workerId, this.clock.now() + 6 * 3_600_000));
  }
  expiringWorkerCandidates(): ThreadScope[] {
    return this.db.prepare("SELECT t.tenant,t.id FROM threads t JOIN pool_entries p ON p.worker_id=t.worker WHERE t.status='active' AND json_type(p.record,'$.ready.certificateExpiresAt') IN ('integer','real') AND json_extract(p.record,'$.ready.certificateExpiresAt')<=?")
      .all(this.clock.now() + 6 * 3_600_000).map(row => ({ tenantId: String(row.tenant), threadId: String(row.id) }));
  }
  expireLeases(): void { this.tx(() => this.expireInside()); }
  private expireInside(): void {
    const rows = this.db.prepare('SELECT * FROM leases WHERE expires<=?').all(this.clock.now()) as Row[];
    for (const row of rows) {
      this.db.prepare("UPDATE workers SET status='quarantined' WHERE id=?").run(row.worker!);
      poolWorkerTransition(this.db, String(row.worker), 'quarantined');
      this.db.prepare("UPDATE threads SET status='interrupted',worker=NULL,active_operations=0 WHERE id=? AND status NOT IN ('deleting','deleted')").run(row.thread!);
      this.db.prepare("UPDATE messages SET status='interrupted' WHERE thread=? AND status IN ('inflight','awaiting_checkpoint')").run(row.thread!);
      this.db.prepare("UPDATE outbox SET status='unknown' WHERE thread=? AND status='sending'").run(row.thread!);
      this.db.prepare('DELETE FROM capabilities WHERE thread=?').run(row.thread!);
      this.db.prepare('DELETE FROM leases WHERE thread=?').run(row.thread!);
    }
  }
  issueCapability(lease: Lease, purpose: 'inference' | 'market' | 'worker', ttlMs: number, assignmentId?: string): string {
    this.assertLease(lease); positiveInteger(ttlMs, 300_000);
    if (assignmentId) identifier(assignmentId);
    invariant(purpose !== 'market' || (assignmentId && this.assignmentFor(lease) === assignmentId), 'ASSIGNMENT_REQUIRED', 'Market capabilities require the bound assignment.');
    const token = randomBytes(32).toString('base64url');
    this.db.prepare('INSERT INTO capabilities(hash,tenant,thread,worker,generation,epoch,expires,purpose,assignment) VALUES (?,?,?,?,?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), lease.tenantId, lease.threadId, lease.workerId, lease.generation, lease.epoch, this.clock.now() + ttlMs, purpose, assignmentId ?? null);
    return token;
  }
  authenticateCapability(token: string, purpose: string): { lease: Lease; assignmentId?: string } {
    invariant(typeof token === 'string' && token.length <= 256, 'UNAUTHORIZED', 'Invalid capability.', 401);
    const row = this.one('SELECT * FROM capabilities WHERE hash=? AND purpose=?', createHash('sha256').update(token).digest('hex'), purpose);
    invariant(row && Number(row.expires) > this.clock.now(), 'UNAUTHORIZED', 'Invalid capability.', 401);
    const lease = this.asLease(row); this.assertLease(lease);
    return row.assignment ? { lease, assignmentId: String(row.assignment) } : { lease };
  }
  private assertWorkerRpcAction(lease: Lease, action: WorkerRpcAction): void {
    invariant(['enroll', 'turn', 'suspend', 'cancel', 'delete'].includes(action), 'UNAUTHORIZED', 'Unknown worker operation.', 401);
    this.assertWorkerBinding(lease);
    if (action === 'delete') { this.assertDeletedWorker(lease); return; }
    if (action === 'suspend' && this.getThread(lease).status === 'suspended') {
      const checkpoint = this.latestCheckpoint(lease);
      invariant(checkpoint, 'SUSPENSION_UNCONFIRMED', 'Suspended checkpoint is unavailable.');
      this.assertSuspended(lease, checkpoint); return;
    }
    this.assertLease(lease);
    invariant(this.workerStatus(lease.workerId) === 'leased', 'WORKER_QUARANTINED', 'Worker admission is closed.', 409);
  }
  /** RPC-only credentials. These never authenticate supervisor callbacks or agent gateways. */
  issueWorkerRpcCapability(lease: Lease, action: WorkerRpcAction, ttlMs: number): string {
    positiveInteger(ttlMs, 300_000); this.assertWorkerRpcAction(lease, action);
    const token = randomBytes(32).toString('base64url');
    this.db.prepare('INSERT INTO worker_rpc_capabilities(hash,worker,action,lease,expires) VALUES (?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), lease.workerId, action, JSON.stringify(lease), this.clock.now() + ttlMs);
    return token;
  }
  authenticateWorkerRpcCapability(token: string, action: WorkerRpcAction, lease: Lease): void {
    invariant(typeof token === 'string' && token.length >= 16 && token.length <= 256, 'UNAUTHORIZED', 'Invalid worker capability.', 401);
    const row = this.one('SELECT * FROM worker_rpc_capabilities WHERE hash=? AND action=? AND worker=?', createHash('sha256').update(token).digest('hex'), action, lease.workerId);
    invariant(row && Number(row.expires) > this.clock.now(), 'UNAUTHORIZED', 'Invalid worker capability.', 401);
    const expected = JSON.parse(String(row.lease)) as Lease;
    invariant(expected.tenantId === lease.tenantId && expected.threadId === lease.threadId && expected.generation === lease.generation && expected.epoch === lease.epoch, 'UNAUTHORIZED', 'Invalid worker capability.', 401);
    this.assertWorkerRpcAction(lease, action);
  }
  bindAssignment(scope: ThreadScope, assignmentId: string): void {
    identifier(assignmentId); this.mutable(scope);
    const prior = this.assignmentFor(scope);
    invariant(!prior || prior === assignmentId, 'ASSIGNMENT_CONFLICT', 'Thread is already bound to another assignment.');
    this.db.prepare('INSERT OR IGNORE INTO assignments(id,tenant,thread) VALUES (?,?,?)').run(assignmentId, scope.tenantId, scope.threadId);
    invariant(this.assignmentFor(scope) === assignmentId, 'ASSIGNMENT_CONFLICT', 'Assignment is already bound to another thread.');
  }
  /** Trusted operator only. The first grant must precede every worker lease and message. */
  bindApprovedAssignment(scope: ThreadScope, deploymentId: string, approval: ApprovedAssignment): AssignmentBinding {
    identifier(deploymentId); identifier(approval.tenantId); identifier(approval.assignmentId); identifier(approval.approvalId);
    digest(approval.approvalDigest); digest(approval.packageDigest); digest(approval.imageDigest);
    return this.tx(() => {
      const thread = this.mutable(scope);
      invariant(approval.tenantId === scope.tenantId && thread.deploymentId === deploymentId &&
        (['packageDigest', 'imageDigest', 'runtimeVersion', 'stateFormat'] as const).every(key => thread[key] === approval[key]), 'MARKET_POLICY', 'Assignment approval differs from the exact thread deployment.');
      invariant(Number.isSafeInteger(approval.expiresAt) && approval.expiresAt > this.clock.now(), 'MARKET_POLICY', 'Assignment authorization has expired.');
      const prior = this.assignmentBinding(scope);
      if (prior) {
        invariant(prior.approvalId === approval.approvalId && prior.approvalDigest === approval.approvalDigest && prior.assignmentId === approval.assignmentId && prior.deploymentId === deploymentId,
          'ASSIGNMENT_CONFLICT', 'Thread is already bound to another approval.');
        return prior; // Reconcile an acknowledged or unknown local binding, never modify an existing grant.
      }
      invariant(thread.status === 'suspended' && thread.generation === 0 && thread.workerId === null && thread.checkpointId === null && thread.activeOperations === 0 && !thread.needsCheckpoint &&
        !this.one('SELECT thread FROM leases WHERE thread=?', scope.threadId) && !this.one('SELECT id FROM messages WHERE thread=? LIMIT 1', scope.threadId),
        'ASSIGNMENT_TOO_LATE', 'Bind an assignment before the first lease or accepted message.');
      invariant(!this.one('SELECT thread FROM assignments WHERE id=? OR thread=?', approval.assignmentId, scope.threadId) &&
        !this.one('SELECT thread FROM assignment_bindings WHERE tenant=? AND approval_id=?', scope.tenantId, approval.approvalId),
        'ASSIGNMENT_CONFLICT', 'Assignment or approval is already bound.');
      this.db.prepare('INSERT INTO assignments VALUES (?,?,?)').run(approval.assignmentId, scope.tenantId, scope.threadId);
      this.db.prepare('INSERT INTO assignment_bindings VALUES (?,?,?,?,?,?,?)').run(scope.threadId, scope.tenantId, deploymentId, approval.assignmentId, approval.approvalId, approval.approvalDigest, this.clock.now());
      return this.assignmentBinding(scope)!;
    });
  }
  assignmentBinding(scope: ThreadScope): AssignmentBinding | undefined {
    this.getThread(scope);
    const row = this.one('SELECT * FROM assignment_bindings WHERE tenant=? AND thread=?', scope.tenantId, scope.threadId);
    return row ? { tenantId: scope.tenantId, threadId: scope.threadId, deploymentId: String(row.deployment), assignmentId: String(row.assignment), approvalId: String(row.approval_id), approvalDigest: String(row.approval_digest), boundAt: Number(row.created) } : undefined;
  }
  assignmentFor(scope: ThreadScope): string | undefined {
    this.getThread(scope);
    const row = this.one('SELECT id FROM assignments WHERE tenant=? AND thread=?', scope.tenantId, scope.threadId);
    return row ? String(row.id) : undefined;
  }
  prepareOutbox(lease: Lease, kind: string, requestKey: string, payloadRef: string): { id: string; status: string } {
    identifier(kind); identifier(requestKey); identifier(payloadRef);
    return this.tx(() => {
      this.assertLease(lease);
      const assignment = this.assignmentFor(lease);
      invariant(assignment, 'ASSIGNMENT_REQUIRED', 'Thread has no bound assignment.');
      const prior = this.one('SELECT id,status,payload_ref FROM outbox WHERE tenant=? AND thread=? AND kind=? AND request_key=?', lease.tenantId, lease.threadId, kind, requestKey);
      if (prior) {
        invariant(prior.payload_ref === payloadRef, 'IDEMPOTENCY_CONFLICT', 'Outbox key was used with different content.');
        return { id: String(prior.id), status: String(prior.status) };
      }
      const id = randomUUID();
      this.db.prepare('INSERT INTO outbox(id,tenant,thread,assignment,kind,request_key,payload_ref,status) VALUES (?,?,?,?,?,?,?,?)').run(id, lease.tenantId, lease.threadId, assignment, kind, requestKey, payloadRef, 'pending');
      return { id, status: 'pending' };
    });
  }
  transitionOutbox(lease: Lease, id: string, next: 'sending' | 'unknown' | 'completed'): void {
    this.tx(() => {
      this.assertLease(lease);
      const prior = this.one('SELECT status FROM outbox WHERE id=? AND tenant=? AND thread=?', id, lease.tenantId, lease.threadId);
      invariant(prior, 'NOT_FOUND', 'Outbox intent not found.', 404);
      invariant((next === 'sending' && prior.status === 'pending') || ((next === 'unknown' || next === 'completed') && prior.status === 'sending'), 'OUTBOX_RECONCILE_REQUIRED', 'Ambiguous external effects require explicit reconciliation.');
      if (next === 'sending') invariant(!this.one("SELECT id FROM outbox WHERE tenant=? AND thread=? AND id!=? AND status IN ('sending','unknown')", lease.tenantId, lease.threadId, id), 'OUTBOX_RECONCILE_REQUIRED', 'Another external effect is pending reconciliation.');
      this.db.prepare('UPDATE outbox SET status=? WHERE id=?').run(next, id);
    });
  }
  outboxStatus(scope: ThreadScope, id: string): string {
    this.getThread(scope);
    const row = this.one('SELECT status FROM outbox WHERE id=? AND tenant=? AND thread=?', id, scope.tenantId, scope.threadId);
    invariant(row, 'NOT_FOUND', 'Outbox intent not found.', 404); return String(row.status);
  }
  /** Operator-only metadata projection. Terminal observations never reopen mutation authority. */
  observeEffects(scope: ThreadScope, assignmentId: string, generation: number) {
    identifier(assignmentId);
    invariant(Number.isSafeInteger(generation) && generation >= 0, 'INVALID_REQUEST', 'A current thread generation is required.', 400);
    return this.tx(() => {
      const thread = this.getThread(scope), binding = this.assignmentBinding(scope);
      invariant(binding && binding.assignmentId === assignmentId && binding.deploymentId === thread.deploymentId && this.assignmentFor(scope) === assignmentId,
        'ASSIGNMENT_MISMATCH', 'The exact approved assignment binding is required.', 409);
      invariant(thread.generation === generation, 'EFFECTS_OBSERVATION_CHANGED', 'The observed thread generation changed.', 409);
      const rows = this.db.prepare(`SELECT o.id,o.assignment,o.status,r.outcome FROM outbox o LEFT JOIN outbox_reconciliations r ON r.id=o.id
        WHERE o.tenant=? AND o.thread=? ORDER BY o.id LIMIT 1001`).all(scope.tenantId, scope.threadId);
      invariant(rows.length <= 1000, 'OPERATOR_EFFECTS_INCOMPLETE', 'The complete effects observation exceeds its fixed limit.', 409);
      const effects = rows.map(row => {
        invariant(row.assignment === assignmentId, 'ASSIGNMENT_MISMATCH', 'Stored effects differ from the approved assignment.', 409);
        invariant(typeof row.status === 'string' && ['pending', 'sending', 'unknown', 'completed', 'cancelled'].includes(row.status), 'OPERATOR_METADATA', 'Stored effect status is invalid.');
        invariant(row.outcome === null || (['completed', 'cancelled'].includes(String(row.outcome)) && row.outcome === row.status), 'OPERATOR_METADATA', 'Stored reconciliation metadata is invalid.');
        return { id: identifier(row.id as string), status: row.status as 'pending' | 'sending' | 'unknown' | 'completed' | 'cancelled', cancellationProven: row.status === 'cancelled' && row.outcome === 'cancelled' };
      });
      // These fences are internal only; the handler explicitly selects public fields.
      return { epoch: this.authority.epoch, tombstoned: this.authority.contains(scope), threadStatus: thread.status, binding, generation, effects };
    });
  }
  /** Operator diagnostic scope; no lease, assignment or recovery authority is issued. */
  observeInferenceScope(scope: ThreadScope) {
    const thread = this.mutable(scope);
    // This is a read-only thread-lifetime observation. An interrupted or
    // quarantined worker needs no live lease to inspect its retained receipts.
    return { epoch: this.authority.epoch, deploymentId: thread.deploymentId, generation: thread.generation,
      threadStatus: thread.status, workerId: thread.workerId, packageDigest: thread.packageDigest, imageDigest: thread.imageDigest };
  }
  /** Receipt observation requires current active authority; it never creates or reopens a lease. */
  observeMessageReceipt(scope: ThreadScope, assignmentId: string, generation: number, effectId: string) {
    identifier(assignmentId); identifier(effectId);
    invariant(Number.isSafeInteger(generation) && generation > 0, 'INVALID_REQUEST', 'A current active generation is required.', 400);
    return this.tx(() => {
      const thread = this.mutable(scope), binding = this.assignmentBinding(scope);
      invariant(binding && binding.assignmentId === assignmentId && binding.deploymentId === thread.deploymentId && this.assignmentFor(scope) === assignmentId,
        'ASSIGNMENT_MISMATCH', 'The exact approved assignment binding is required.', 409);
      invariant(thread.generation === generation && thread.status === 'active', 'MESSAGE_RECEIPT_AUTHORITY_CHANGED', 'Message receipt observation requires the current active assignment.', 409);
      const lease = this.currentLease(scope);
      invariant(lease && lease.generation === generation && thread.workerId === lease.workerId && this.workerStatus(lease.workerId) === 'leased',
        'MESSAGE_RECEIPT_AUTHORITY_CHANGED', 'Message receipt observation requires a valid active worker lease.', 409);
      this.assertWorkerBinding(lease);
      const effect = this.one('SELECT id,assignment,kind,status FROM outbox WHERE tenant=? AND thread=? AND id=?', scope.tenantId, scope.threadId, effectId);
      invariant(effect, 'NOT_FOUND', 'Message effect is unavailable.', 404);
      invariant(effect.assignment === assignmentId && effect.kind === 'market_send_message' && effect.status === 'completed',
        'MESSAGE_RECEIPT_UNAVAILABLE', 'Only a completed scoped message effect has an observable receipt.', 409);
      // Renewal may extend expiry while preserving authority. Every observation
      // independently verifies current expiry, but compares only lease identity.
      return { binding, epoch: this.authority.epoch, generation, workerId: lease.workerId, effect: { id: effectId, assignmentId, kind: effect.kind, status: effect.status } };
    });
  }
  /** Receipt observation requires current active authority; it never creates or reopens a lease. */
  observeReportReceipt(scope: ThreadScope, assignmentId: string, generation: number, effectId: string) {
    identifier(assignmentId); identifier(effectId);
    invariant(Number.isSafeInteger(generation) && generation > 0, 'INVALID_REQUEST', 'A current active generation is required.', 400);
    return this.tx(() => {
      const thread = this.mutable(scope), binding = this.assignmentBinding(scope);
      invariant(binding && binding.assignmentId === assignmentId && binding.deploymentId === thread.deploymentId && this.assignmentFor(scope) === assignmentId,
        'ASSIGNMENT_MISMATCH', 'The exact approved assignment binding is required.', 409);
      invariant(thread.generation === generation && thread.status === 'active', 'REPORT_RECEIPT_AUTHORITY_CHANGED', 'Report receipt observation requires the current active assignment.', 409);
      const lease = this.currentLease(scope);
      invariant(lease && lease.generation === generation && thread.workerId === lease.workerId && this.workerStatus(lease.workerId) === 'leased',
        'REPORT_RECEIPT_AUTHORITY_CHANGED', 'Report receipt observation requires a valid active worker lease.', 409);
      this.assertWorkerBinding(lease);
      const effect = this.one('SELECT id,assignment,kind,status FROM outbox WHERE tenant=? AND thread=? AND id=?', scope.tenantId, scope.threadId, effectId);
      invariant(effect, 'NOT_FOUND', 'Report effect is unavailable.', 404);
      invariant(effect.assignment === assignmentId && effect.kind === 'market_submit_deliverable' && effect.status === 'completed',
        'REPORT_RECEIPT_UNAVAILABLE', 'Only a completed scoped report effect has an observable receipt.', 409);
      // Renewal may extend expiry while preserving authority. Every observation
      // independently verifies current expiry, but compares only lease identity.
      return { binding, epoch: this.authority.epoch, generation, workerId: lease.workerId, effect: { id: effectId, assignmentId, kind: effect.kind, status: effect.status } };
    });
  }
  /** Trusted reconciler only: proof references a durable authoritative upstream observation. */
  reconcileOutbox(lease: Lease, id: string, proofRef: string, outcome: 'completed' | 'cancelled'): void {
    identifier(proofRef);
    this.tx(() => {
      this.assertLease(lease);
      const current = this.outboxStatus(lease, id);
      invariant(['unknown', 'sending'].includes(current), 'RECONCILE_STATE', 'Only ambiguous external effects can be reconciled.');
      this.db.prepare('INSERT INTO outbox_reconciliations(id,proof_ref,outcome,created) VALUES (?,?,?,?)').run(id, proofRef, outcome, this.clock.now());
      this.db.prepare('UPDATE outbox SET status=? WHERE id=?').run(outcome, id);
    });
  }
  beginDeletion(scope: ThreadScope): { workerId: string | null } {
    return this.tx(() => {
      const thread = this.getThread(scope);
      // The same write transaction excludes an outbox claim between this guard
      // and the terminal lease fence. Rejection must not create a tombstone.
      this.assertDeletionSafe(scope);
      this.authority.tombstone(scope); // Durable before metadata mutation; survives older DB restore.
      this.applyDeletionMetadata(scope);
      return { workerId: thread.workerId };
    });
  }
  private hasUnresolvedExternalEffects(scope: ThreadScope): boolean {
    return Boolean(this.one(`SELECT o.id FROM outbox o LEFT JOIN outbox_reconciliations r ON r.id=o.id
      WHERE o.tenant=? AND o.thread=? AND NOT (o.status IN ('pending','completed') OR (o.status='cancelled' AND r.id IS NOT NULL AND r.outcome='cancelled')) LIMIT 1`, scope.tenantId, scope.threadId));
  }
  /** Does not cancel or reconcile effects. Queued work has not crossed the durable sending fence. */
  assertDeletionSafe(scope: ThreadScope): void {
    this.getThread(scope);
    invariant(!this.hasUnresolvedExternalEffects(scope), 'DELETION_RECONCILIATION_REQUIRED', 'External mutation outcomes must be reconciled before thread deletion.', 409);
  }
  private applyDeletion(scope: ThreadScope): void {
    this.tx(() => this.applyDeletionMetadata(scope));
  }
  private applyDeletionMetadata(scope: ThreadScope): void {
      const row = this.one('SELECT worker,status FROM threads WHERE id=? AND tenant=?', scope.threadId, scope.tenantId);
      if (!row || row.status === 'deleted') return;
      // An older database restored under an independent tombstone may contain
      // an unresolved effect. Preserve its evidence and workers without reopening it.
      const unresolved = this.hasUnresolvedExternalEffects(scope);
      for (const bound of this.db.prepare("SELECT b.worker FROM worker_bindings b JOIN workers w ON w.id=b.worker WHERE b.tenant=? AND b.thread=? AND w.status!='destroyed'").all(scope.tenantId, scope.threadId)) {
        this.db.prepare('UPDATE workers SET status=? WHERE id=?').run(unresolved ? 'quarantined' : 'destroy_pending', bound.worker!);
        poolWorkerTransition(this.db, String(bound.worker), unresolved ? 'quarantined' : 'destroy_pending', unresolved ? undefined : { kind: 'terminal_delete', tombstoneId: scope.threadId });
      }
      this.db.prepare("UPDATE threads SET status='deleting',generation=generation+1,active_operations=0 WHERE id=?").run(scope.threadId);
      this.db.prepare('DELETE FROM leases WHERE thread=?').run(scope.threadId);
      this.db.prepare('DELETE FROM capabilities WHERE thread=?').run(scope.threadId);
      this.db.prepare("UPDATE messages SET status='cancelled' WHERE thread=?").run(scope.threadId);
      // Retain original outbox states until safe final purge. A tombstone is not
      // authoritative evidence that a submitted upstream mutation was cancelled.
  }
  recordWorkerDestroyed(workerId: string): void {
    identifier(workerId);
    this.tx(() => {
      invariant(!this.one('SELECT thread FROM leases WHERE worker=?', workerId), 'WORKER_LEASED', 'A leased worker cannot be marked destroyed.');
      const result = this.db.prepare("UPDATE workers SET status='destroyed' WHERE id=? AND status IN ('destroy_pending','quarantined')").run(workerId);
      if (result.changes) poolWorkerTransition(this.db, workerId, 'destroyed');
    });
  }
  completeDeletion(scope: ThreadScope): void {
    this.tx(() => {
      const thread = this.getThread(scope);
      invariant(this.authority.contains(scope) && thread.status === 'deleting', 'DELETE_NOT_STARTED', 'Deletion is not pending.');
      this.assertDeletionSafe(scope);
      invariant(!this.one("SELECT w.id FROM worker_bindings b JOIN workers w ON w.id=b.worker WHERE b.tenant=? AND b.thread=? AND w.status!='destroyed'", scope.tenantId, scope.threadId), 'DELETE_PENDING', 'Worker destruction is not confirmed.');
      // Caller must remove and verify all live/backup content before this metadata-only completion.
      this.db.prepare('DELETE FROM worker_suspensions WHERE worker IN (SELECT worker FROM worker_bindings WHERE tenant=? AND thread=?)').run(scope.tenantId, scope.threadId);
      this.db.prepare('UPDATE worker_enrollments SET checkpoint=NULL WHERE worker IN (SELECT worker FROM worker_bindings WHERE tenant=? AND thread=?)').run(scope.tenantId, scope.threadId);
      this.db.prepare('DELETE FROM worker_rpc_capabilities WHERE worker IN (SELECT worker FROM worker_bindings WHERE tenant=? AND thread=?)').run(scope.tenantId, scope.threadId);
      this.db.prepare('DELETE FROM checkpoint_messages WHERE message IN (SELECT id FROM messages WHERE thread=?)').run(scope.threadId);
      this.db.prepare('DELETE FROM message_outputs WHERE message IN (SELECT id FROM messages WHERE thread=?)').run(scope.threadId);
      this.db.prepare('DELETE FROM message_turn_failures WHERE tenant=? AND thread=?').run(scope.tenantId, scope.threadId);
      this.db.prepare('DELETE FROM message_gateway_failures WHERE tenant=? AND thread=?').run(scope.tenantId, scope.threadId);
      this.db.prepare('DELETE FROM messages WHERE thread=?').run(scope.threadId);
      this.db.prepare('DELETE FROM checkpoints WHERE thread=?').run(scope.threadId);
      this.db.prepare('DELETE FROM outbox_reconciliations WHERE id IN (SELECT id FROM outbox WHERE thread=?)').run(scope.threadId);
      this.db.prepare('DELETE FROM outbox WHERE thread=?').run(scope.threadId);
      this.db.prepare("UPDATE threads SET status='deleted',worker=NULL,checkpoint=NULL WHERE id=?").run(scope.threadId);
    });
  }
  workerStatus(workerId: string): string | undefined { const row = this.one('SELECT status FROM workers WHERE id=?', workerId); return row ? String(row.status) : undefined; }
  readyWorkerCount(): number { return Number(this.one("SELECT count(*) AS n FROM workers WHERE status='ready' AND spent=0 AND mode=? AND ready_until>?", this.mode, this.clock.now())?.n ?? 0); }
  workersForThread(scope: ThreadScope): string[] {
    this.getThread(scope);
    return this.db.prepare("SELECT b.worker FROM worker_bindings b JOIN workers w ON w.id=b.worker WHERE b.tenant=? AND b.thread=? AND w.status!='destroyed'").all(scope.tenantId, scope.threadId).map(row => String(row.worker));
  }
}
