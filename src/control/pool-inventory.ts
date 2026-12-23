import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import type { Clock } from '../core/contracts.ts';
import { invariant } from '../core/errors.ts';
import { identifier, positiveInteger } from '../core/validate.ts';
import { inWorkerPipeline, type DestroyAuthorization, type PoolEntry, type PoolInventory, type PoolSnapshot, type PoolUpdate, type ReserveWorkerInput } from '../pool/contracts.ts';
import { ReadinessProof } from '../pool/readiness.ts';

export const poolSchema = `
CREATE TABLE IF NOT EXISTS pool_entries(id TEXT PRIMARY KEY,request_id TEXT NOT NULL UNIQUE,worker_id TEXT UNIQUE,revision INTEGER NOT NULL,record TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS pool_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
INSERT OR IGNORE INTO pool_meta VALUES ('mode','active');
INSERT OR IGNORE INTO pool_meta VALUES ('coverage','{"complete":false,"observedAt":0}');
`;
function parse(row: Record<string, unknown> | undefined): PoolEntry | undefined { return row ? JSON.parse(String(row.record)) as PoolEntry : undefined; }
function save(db: DatabaseSync, entry: PoolEntry): void {
  db.prepare('INSERT INTO pool_entries(id,request_id,worker_id,revision,record) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET worker_id=excluded.worker_id,revision=excluded.revision,record=excluded.record')
    .run(entry.id, entry.requestId, entry.workerId ?? null, entry.revision, JSON.stringify(entry));
}
/** Called inside the same transaction that changes a worker's authoritative lease. */
export function poolWorkerTransition(db: DatabaseSync, workerId: string, state: PoolEntry['state'], authorization?: DestroyAuthorization): void {
  const entry = parse(db.prepare('SELECT record FROM pool_entries WHERE worker_id=?').get(workerId));
  if (!entry) return;
  save(db, { ...entry, state, revision: entry.revision + 1, everAssigned: entry.everAssigned || state === 'leased', ...(authorization ? { destroyAuthorization: authorization } : {}) });
}

/** Shares the control database and its single process owner; every allocator change is atomic. */
export class SqlitePoolInventory implements PoolInventory {
  private readonly db: DatabaseSync;
  private readonly clock: Clock;
  constructor(db: DatabaseSync, clock: Clock) { this.db = db; this.clock = clock; db.exec(poolSchema); }
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private read(): PoolSnapshot {
    const meta = this.db.prepare('SELECT key,value FROM pool_meta').all();
    const values = new Map(meta.map(row => [String(row.key), String(row.value)]));
    return { mode: values.get('mode') as PoolSnapshot['mode'], coverage: JSON.parse(values.get('coverage')!), entries: this.db.prepare('SELECT record FROM pool_entries ORDER BY id').all().map(row => parse(row)!) };
  }
  async snapshot(): Promise<PoolSnapshot> { return this.read(); }
  /** Synchronous final observation fence on the single control owner. No account IDs leave this read. */
  accountCoverage(): PoolSnapshot['coverage'] {
    return JSON.parse(String(this.db.prepare("SELECT value FROM pool_meta WHERE key='coverage'").get()!.value)) as PoolSnapshot['coverage'];
  }
  async setMode(mode: 'active' | 'draining'): Promise<void> {
    invariant(mode === 'active' || mode === 'draining', 'POOL_MODE', 'Invalid maintenance mode.');
    this.db.prepare('UPDATE pool_meta SET value=? WHERE key=?').run(mode, 'mode');
  }
  /** Trusted account inventory only. All pages must succeed before complete=true. */
  observeAccount(workerIds: readonly string[], complete: boolean, observedAt: number): void {
    workerIds.forEach(identifier);
    invariant(new Set(workerIds).size === workerIds.length && Number.isSafeInteger(observedAt) && observedAt >= 0 && observedAt <= this.clock.now(), 'POOL_OBSERVATION', 'Invalid account inventory.');
    this.tx(() => {
      const current = this.read();
      invariant(observedAt >= current.coverage.observedAt, 'POOL_OBSERVATION', 'Older inventory cannot replace a newer observation.');
      for (const workerId of workerIds) {
        if (current.entries.some(row => row.workerId === workerId && row.state !== 'destroyed')) continue;
        // A provider identity must not reappear after confirmed deletion.
        invariant(!current.entries.some(row => row.workerId === workerId), 'POOL_IDENTITY_REUSED', 'Cloud identity reappeared after deletion.', 503);
        const id = 'external_' + createHash('sha256').update(workerId).digest('hex').slice(0, 40);
        save(this.db, { id, requestId: id, workerId, role: 'unmanaged', releaseId: 'external', state: 'quarantined', revision: 0, everAssigned: true, attempts: { provision: 0, readiness: 0, destroy: 0 }, nextAttemptAt: Number.MAX_SAFE_INTEGER });
      }
      if (complete) for (const entry of current.entries) {
        if (entry.role === 'unmanaged' && entry.workerId && !workerIds.includes(entry.workerId) && entry.state !== 'destroyed') save(this.db, { ...entry, state: 'destroyed', revision: entry.revision + 1 });
      }
      this.db.prepare('UPDATE pool_meta SET value=? WHERE key=?').run(JSON.stringify({ complete, observedAt }), 'coverage');
    });
  }
  async reserveWorker(input: ReserveWorkerInput): Promise<PoolEntry | undefined> {
    identifier(input.id); identifier(input.requestId); identifier(input.releaseId); positiveInteger(input.maxLive, 1000); positiveInteger(input.maxWorkers ?? input.maxLive, 1000); positiveInteger(input.maxInventoryAgeMs); positiveInteger(input.maxProvisioning, 1000);
    invariant(Number.isSafeInteger(input.desiredPipeline) && input.desiredPipeline >= 0 && input.desiredPipeline <= (input.maxWorkers ?? input.maxLive) && (input.maxWorkers ?? input.maxLive) <= input.maxLive && Number.isSafeInteger(input.now), 'POOL_CONFIG', 'Invalid pool reservation.');
    return this.tx(() => {
      const snapshot = this.read(); const age = input.now - snapshot.coverage.observedAt;
      if (snapshot.mode !== 'active' || !snapshot.coverage.complete || age < 0 || age > input.maxInventoryAgeMs) return undefined;
      invariant(!snapshot.entries.some(e => e.id === input.id || e.requestId === input.requestId), 'POOL_INTENT_EXISTS', 'Provision intent identities cannot be reused.');
      if (snapshot.entries.filter(e => e.state !== 'destroyed' && e.role === 'worker').length >= (input.maxWorkers ?? input.maxLive) || snapshot.entries.filter(e => e.state !== 'destroyed').length >= input.maxLive || snapshot.entries.filter(e => e.state === 'provisioning').length >= input.maxProvisioning || snapshot.entries.filter(e => inWorkerPipeline(e, input.releaseId)).length >= input.desiredPipeline) return undefined;
      const entry: PoolEntry = { id: input.id, requestId: input.requestId, role: 'worker', releaseId: input.releaseId, state: 'provisioning', revision: 0, everAssigned: false, attempts: { provision: 0, readiness: 0, destroy: 0 }, nextAttemptAt: input.now };
      save(this.db, entry); return entry;
    });
  }
  async update(id: string, revision: number, patch: PoolUpdate): Promise<PoolEntry | undefined> {
    identifier(id);
    return this.tx(() => {
      const current = parse(this.db.prepare('SELECT record FROM pool_entries WHERE id=?').get(id));
      if (!current || current.revision !== revision) return undefined;
      invariant(Object.keys(patch).every(k => ['state', 'workerId', 'attempts', 'nextAttemptAt', 'lastErrorCode'].includes(k)), 'POOL_PATCH', 'Unapproved pool update.');
      if (patch.workerId) { identifier(patch.workerId); invariant(!current.workerId || current.workerId === patch.workerId, 'POOL_IDENTITY', 'A reservation cannot change cloud identities.'); }
      // The cloud listing may observe a just-created CVM before provision() returns its ID.
      if (patch.workerId && !current.workerId) {
        const observed = parse(this.db.prepare('SELECT record FROM pool_entries WHERE worker_id=?').get(patch.workerId));
        if (observed) {
          invariant(observed.role === 'unmanaged' && observed.state !== 'destroyed', 'POOL_IDENTITY', 'Cloud identity belongs to another reservation.');
          this.db.prepare('DELETE FROM pool_entries WHERE id=?').run(observed.id);
        }
      }
      if (patch.attempts) for (const op of ['provision', 'readiness', 'destroy'] as const) invariant(Number.isSafeInteger(patch.attempts[op]) && patch.attempts[op] >= current.attempts[op], 'POOL_ATTEMPTS', 'Attempt counters cannot go backwards.');
      if (patch.nextAttemptAt !== undefined) invariant(Number.isSafeInteger(patch.nextAttemptAt) && patch.nextAttemptAt >= 0, 'POOL_DEADLINE', 'Invalid retry deadline.');
      if (patch.state && patch.state !== current.state) {
        const allowed = patch.state === 'quarantined' && current.state !== 'destroyed' || patch.state === 'booting' && ['provisioning', 'ready'].includes(current.state) && !current.everAssigned || patch.state === 'destroyed' && current.state === 'destroy_pending' && current.destroyAuthorization;
        invariant(allowed, 'POOL_TRANSITION', 'Pool state requires an authoritative lease or deletion transition.');
      }
      const next = { ...current, ...patch, revision: revision + 1 };
      save(this.db, next);
      if (next.workerId && patch.state) this.db.prepare('UPDATE workers SET status=? WHERE id=?').run(patch.state, next.workerId);
      return next;
    });
  }
  async markReady(id: string, revision: number, proof: ReadinessProof): Promise<PoolEntry | undefined> {
    invariant(proof instanceof ReadinessProof, 'READINESS_PROOF_REQUIRED', 'Verified channel evidence is required.');
    const ready = proof.toRecord();
    return this.tx(() => {
      const current = parse(this.db.prepare('SELECT record FROM pool_entries WHERE id=?').get(id));
      if (!current || current.revision !== revision) return undefined;
      if (this.read().mode !== 'active') return undefined;
      invariant(!current.everAssigned && ['booting', 'ready'].includes(current.state) && current.workerId === ready.workerId && current.releaseId === ready.releaseId && ready.validUntil > this.clock.now(), 'WORKER_NOT_READY', 'Readiness no longer matches an eligible worker.');
      if (current.ready?.bootstrapId !== undefined || current.ready?.environmentDigest !== undefined) invariant(ready.bootstrapId === current.ready.bootstrapId && ready.environmentDigest === current.ready.environmentDigest, 'HEALTH_BOOTSTRAP_MISMATCH', 'Readiness refresh cannot replace the durable bootstrap binding.');
      const prior = this.db.prepare('SELECT spent,status FROM workers WHERE id=?').get(ready.workerId);
      invariant(!prior || prior.spent === 0 && ['booting', 'ready'].includes(String(prior.status)), 'WORKER_USED', 'Spent workers cannot rejoin the pool.');
      this.db.prepare('INSERT INTO workers(id,mode,status,ready_until,endpoint,evidence_ref) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,ready_until=excluded.ready_until,endpoint=excluded.endpoint,evidence_ref=excluded.evidence_ref').run(ready.workerId, 'phala', 'ready', ready.validUntil, ready.origin, ready.id);
      const next: PoolEntry = { ...current, state: 'ready', ready, attempts: { ...current.attempts, readiness: 0 }, revision: revision + 1 }; save(this.db, next); return next;
    });
  }
  async retireUnused(id: string, revision: number, releaseId: string): Promise<PoolEntry | undefined> {
    identifier(id); identifier(releaseId);
    invariant(Number.isSafeInteger(revision) && revision >= 0, 'POOL_REVISION', 'Invalid pool revision.');
    return this.tx(() => {
      const current = parse(this.db.prepare('SELECT record FROM pool_entries WHERE id=?').get(id));
      if (!current || current.revision !== revision) return undefined;
      const expires = current.ready?.certificateExpiresAt;
      const expiring = typeof expires === 'number' && Number.isFinite(expires) && expires <= this.clock.now() + 6 * 3_600_000;
      if (this.read().mode !== 'draining' && !expiring) return undefined;
      // Unknown creation outcomes and quarantine require separate reconciliation, never guessed cleanup.
      if (current.role !== 'worker' || current.releaseId !== releaseId || current.everAssigned || !current.workerId || !['booting', 'ready'].includes(current.state)) return undefined;
      const worker = this.db.prepare('SELECT spent,status,mode FROM workers WHERE id=?').get(current.workerId);
      if (worker && (worker.spent !== 0 || worker.mode !== 'phala' || !['booting', 'ready'].includes(String(worker.status)))) return undefined;
      if (this.db.prepare('SELECT 1 FROM leases WHERE worker=?').get(current.workerId)
        || this.db.prepare('SELECT 1 FROM worker_bindings WHERE worker=?').get(current.workerId)
        || this.db.prepare('SELECT 1 FROM threads WHERE worker=?').get(current.workerId)
        || this.db.prepare('SELECT 1 FROM checkpoints WHERE worker=?').get(current.workerId)
        || this.db.prepare('SELECT 1 FROM capabilities WHERE worker=?').get(current.workerId)) return undefined;
      const next: PoolEntry = { ...current, state: 'destroy_pending', revision: revision + 1, nextAttemptAt: this.clock.now(),
        destroyAuthorization: { kind: 'never_assigned', requestId: current.requestId, releaseId } };
      delete next.ready;
      save(this.db, next);
      this.db.prepare("UPDATE workers SET status='destroy_pending',ready_until=0 WHERE id=?").run(current.workerId);
      return next;
    });
  }
}
