import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { ControlStore } from '../../src/control/store.ts';
import type { CheckpointRef } from '../../src/core/contracts.ts';
import type { PoolEntry, ReserveWorkerInput } from '../../src/pool/contracts.ts';
import { ReadinessProof } from '../../src/pool/readiness.ts';
import { WarmPoolController } from '../../src/pool/controller.ts';
import { release, workerFixture } from './fixtures.ts';

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'tee-pool-store-'));
  const options = { path: join(directory, 'control.sqlite'), authorityDirectory: join(directory, 'authority'), mode: 'phala' as const };
  let store = new ControlStore(options);
  const version = { runtimeVersion: release.runtimeVersion, imageDigest: release.imageDigest, stateFormat: 1 as const, packageDigest: 'sha256:' + 'ab'.repeat(32) };
  const deployment = store.createDeployment('tenant-a', version, 'manifest-a');
  const thread = store.createThread('tenant-a', deployment);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { get store() { return store; }, thread, version, path: options.path, reopen() { store.close(); store = new ControlStore(options); } };
}
function reservation(id: string, patch: Partial<ReserveWorkerInput> = {}): ReserveWorkerInput {
  return { id, requestId: 'request-' + id, releaseId: release.id, now: Date.now(), maxLive: 4, desiredPipeline: 3, maxProvisioning: 3, maxInventoryAgeMs: 30_000, ...patch };
}

test('owned-worker cap survives restart and unrelated account removals across releases', async t => {
  const f = fixture(t);
  f.store.pool.observeAccount(['unrelated'], true, Date.now());
  const limits = { maxLive: 20, maxWorkers: 2, desiredPipeline: 2 };
  const a = await f.store.pool.reserveWorker(reservation('cap-a', limits)); assert(a);
  await f.store.pool.update(a.id, a.revision, { state: 'quarantined' });
  const b = await f.store.pool.reserveWorker(reservation('cap-b', { ...limits, releaseId: 'new-release' })); assert(b);
  f.reopen();
  f.store.pool.observeAccount([], true, Date.now());
  assert.equal(await f.store.pool.reserveWorker(reservation('cap-c', { ...limits, releaseId: 'third-release' })), undefined);
  assert.equal((await f.store.pool.snapshot()).entries.filter(e => e.role === 'worker').length, 2);
});

test('active pool retirement requires verified expiry and loses an allocation race safely', async t => {
  const f = fixture(t), worker = await workerFixture(); t.after(() => worker.close());
  const booting = await reserveBooting(f.store);
  const proof = await ReadinessProof.verify(worker.discovery, release, worker.readiness, AbortSignal.timeout(10000));
  const ready = await f.store.pool.markReady(booting.id, booting.revision, proof); assert(ready);
  assert.equal(await f.store.pool.retireUnused(ready.id, ready.revision, release.id), undefined);
  const db = new DatabaseSync(f.path);
  t.after(() => db.close());
  const expiring = { ...ready, ready: { ...ready.ready!, certificateExpiresAt: Date.now() + 60_000 } };
  db.prepare('UPDATE pool_entries SET record=? WHERE id=?').run(JSON.stringify(expiring), ready.id);
  const lease = f.store.allocate(f.thread);
  assert.equal(await f.store.pool.retireUnused(ready.id, ready.revision, release.id), undefined);
  assert.equal(f.store.getThread(f.thread).workerId, lease.workerId);
  assert.deepEqual(f.store.expiringWorkerCandidates(), [{ tenantId: f.thread.tenantId, threadId: f.thread.threadId }]);
});

test('unused worker nearing TLS expiry is retired without draining the active pool', async t => {
  const f = fixture(t), worker = await workerFixture(); t.after(() => worker.close());
  const booting = await reserveBooting(f.store);
  const proof = await ReadinessProof.verify(worker.discovery, release, worker.readiness, AbortSignal.timeout(10000));
  const ready = await f.store.pool.markReady(booting.id, booting.revision, proof); assert(ready);
  const db = new DatabaseSync(f.path); t.after(() => db.close());
  db.prepare('UPDATE pool_entries SET record=? WHERE id=?').run(JSON.stringify({ ...ready, ready: { ...ready.ready!, certificateExpiresAt: Date.now() + 60_000 } }), ready.id);
  const retired = await f.store.pool.retireUnused(ready.id, ready.revision, release.id);
  assert.equal(retired?.state, 'destroy_pending');
  assert.equal(retired?.destroyAuthorization?.kind, 'never_assigned');
  assert.equal((await f.store.pool.snapshot()).mode, 'active');
  assert.throws(() => f.store.allocate(f.thread), { code: 'NO_READY_CAPACITY' });
});
async function reserveBooting(store: ControlStore, id = 'worker'): Promise<PoolEntry> {
  store.pool.observeAccount([], true, Date.now());
  const row = await store.pool.reserveWorker(reservation(id)); assert(row);
  const booting = await store.pool.update(row.id, row.revision, { state: 'booting', workerId: 'cvm-test', attempts: { provision: 1, readiness: 2, destroy: 0 } }); assert(booting);
  return booting;
}

test('SQLite pool capacity includes account CVMs and pending intents across restart', async t => {
  const f = fixture(t);
  assert.equal(await f.store.pool.reserveWorker(reservation('unknown')), undefined);
  f.store.pool.observeAccount(['cvm-control', 'cvm-build'], true, Date.now());
  const first = await f.store.pool.reserveWorker(reservation('first')); assert(first);
  const second = await f.store.pool.reserveWorker(reservation('second')); assert(second);
  assert.equal(await f.store.pool.reserveWorker(reservation('overflow')), undefined);
  f.reopen();
  const snapshot = await f.store.pool.snapshot(); assert.equal(snapshot.entries.length, 4);
  assert.equal(snapshot.entries.find(row => row.id === 'first')?.requestId, first.requestId);
  assert.equal(await f.store.pool.reserveWorker(reservation('after-restart')), undefined);
});

test('SQLite atomically enforces provisioning budget and cannot overwrite a request identity', async t => {
  const f = fixture(t); f.store.pool.observeAccount([], true, Date.now());
  const first = await f.store.pool.reserveWorker(reservation('first', { maxProvisioning: 1 })); assert(first);
  assert.equal(await f.store.pool.reserveWorker(reservation('second', { maxProvisioning: 1 })), undefined);
  await f.store.pool.update(first.id, first.revision, { state: 'booting', workerId: 'cvm-first' });
  await f.store.pool.reserveWorker(reservation('first', { requestId: 'different-request' })).catch(() => undefined);
  const saved = (await f.store.pool.snapshot()).entries.find(row => row.id === first.id)!;
  assert.equal(saved.requestId, first.requestId); assert.equal(saved.state, 'booting'); assert.equal(saved.workerId, 'cvm-first');
});

test('a cloud observation racing provision completion merges one identity without releasing capacity', async t => {
  const f = fixture(t); f.store.pool.observeAccount([], true, Date.now());
  const intent = await f.store.pool.reserveWorker(reservation('creating')); assert(intent);
  f.store.pool.observeAccount(['cvm-created'], true, Date.now());
  assert.equal((await f.store.pool.snapshot()).entries.length, 2);
  await f.store.pool.update(intent.id, intent.revision, { state: 'booting', workerId: 'cvm-created' });
  const snapshot = await f.store.pool.snapshot(); assert.equal(snapshot.entries.length, 1);
  assert.equal(snapshot.entries[0]!.requestId, intent.requestId);
  assert.equal(snapshot.entries[0]!.workerId, 'cvm-created');
});

test('actual TLS readiness admission and lease allocation share a durable revision', async t => {
  const f = fixture(t); const worker = await workerFixture(); t.after(() => worker.close());
  const booting = await reserveBooting(f.store);
  assert.throws(() => f.store.registerReadyWorker({ workerId: 'forged', endpoint: worker.discovery.origin, evidenceRef: 'caller-boolean', mode: 'phala', validUntil: Date.now() + 10_000 }), /verified channel/);
  const proof = await ReadinessProof.verify(worker.discovery, release, worker.readiness, AbortSignal.timeout(10_000));
  const ready = await f.store.pool.markReady(booting.id, booting.revision, proof); assert(ready);
  assert.equal(ready.attempts.readiness, 0);
  const lease = f.store.allocate(f.thread); assert.equal(lease.workerId, 'cvm-test');
  const used = (await f.store.pool.snapshot()).entries.find(row => row.id === ready.id)!;
  assert.equal(used.state, 'leased'); assert.equal(used.everAssigned, true); assert(used.revision > ready.revision);
  assert.equal(await f.store.pool.markReady(ready.id, ready.revision, proof), undefined);
  await assert.rejects(f.store.pool.markReady(used.id, used.revision, proof), /eligible|Spent/);
  f.reopen(); assert.equal(f.store.allocate(f.thread).workerId, lease.workerId);
  assert.equal((await f.store.pool.snapshot()).entries[0]!.everAssigned, true);
});

test('restored tombstone with an unresolved effect quarantines the actual pool entry before provider cleanup', async t => {
  const f = fixture(t), worker = await workerFixture(); t.after(() => worker.close());
  const booting = await reserveBooting(f.store);
  const proof = await ReadinessProof.verify(worker.discovery, release, worker.readiness, AbortSignal.timeout(10000));
  await f.store.pool.markReady(booting.id, booting.revision, proof);
  const lease = f.store.allocate(f.thread); f.store.bindAssignment(f.thread, 'assignment-effect');
  const intent = f.store.prepareOutbox(lease, 'submit', 'effect', 'payload-effect'); f.store.transitionOutbox(lease, intent.id, 'sending');
  // Model an old-version deletion record that incorrectly granted destruction.
  const db = new DatabaseSync(f.path);
  try {
    const row = db.prepare('SELECT record FROM pool_entries WHERE worker_id=?').get(lease.workerId) as { record: string };
    const entry = JSON.parse(row.record) as PoolEntry;
    db.prepare('UPDATE pool_entries SET record=? WHERE worker_id=?').run(JSON.stringify({ ...entry, state: 'destroy_pending', destroyAuthorization: { kind: 'terminal_delete', tombstoneId: f.thread.threadId } }), lease.workerId);
  } finally { db.close(); }
  f.store.authority.tombstone(f.thread); f.reopen();
  assert.equal((await f.store.pool.snapshot()).entries[0]!.state, 'quarantined'); assert.equal(f.store.workerStatus(lease.workerId), 'quarantined');
  let destroys = 0;
  const pool = new WarmPoolController({ inventory: f.store.pool, release, readiness: worker.readiness, discover: async () => undefined, config: { maxLive: 1, desiredReady: 0 },
    provider: { mode: 'phala', async provision() { assert.fail('No provisioning permitted'); }, async destroy() { destroys++; } },
  });
  try { await pool.drainAndRetireUnused(); await pool.tick(); assert.equal(destroys, 0); } finally { await pool.close(); }
  assert.equal(f.store.outboxStatus(f.thread, intent.id), 'sending');
});

test('refresh removes allocator eligibility until another actual channel verification succeeds', async t => {
  const f = fixture(t); const worker = await workerFixture(); t.after(() => worker.close());
  const booting = await reserveBooting(f.store);
  const proof = await ReadinessProof.verify(worker.discovery, release, worker.readiness, AbortSignal.timeout(10_000));
  const ready = await f.store.pool.markReady(booting.id, booting.revision, proof); assert(ready);
  const refreshing = await f.store.pool.update(ready.id, ready.revision, { state: 'booting', nextAttemptAt: Date.now() }); assert(refreshing);
  assert.throws(() => f.store.allocate(f.thread), /No eligible ready worker/);
  const refreshedProof = await ReadinessProof.verify(worker.discovery, release, worker.readiness, AbortSignal.timeout(10_000));
  const refreshed = await f.store.pool.markReady(refreshing.id, refreshing.revision, refreshedProof); assert(refreshed);
  assert.equal(f.store.allocate(f.thread).workerId, 'cvm-test');
});

test('durable drain mode rejects new readiness admission and fresh lease allocation', async t => {
  const f = fixture(t); const worker = await workerFixture(); t.after(() => worker.close());
  const booting = await reserveBooting(f.store);
  const proof = await ReadinessProof.verify(worker.discovery, release, worker.readiness, AbortSignal.timeout(10_000));
  await f.store.pool.setMode('draining');
  let admitted: PoolEntry | undefined;
  try { admitted = await f.store.pool.markReady(booting.id, booting.revision, proof); } catch { /* fail closed may throw */ }
  assert.equal(admitted, undefined);
  await f.store.pool.setMode('active');
  const ready = await f.store.pool.markReady(booting.id, booting.revision, proof); assert(ready);
  await f.store.pool.setMode('draining'); f.reopen();
  assert.throws(() => f.store.allocate(f.thread), /draining|maintenance/i);
});

test('only the committed current checkpoint transaction authorizes pool destruction', async t => {
  const f = fixture(t); const worker = await workerFixture(); t.after(() => worker.close());
  const booting = await reserveBooting(f.store);
  const proof = await ReadinessProof.verify(worker.discovery, release, worker.readiness, AbortSignal.timeout(10_000));
  await f.store.pool.markReady(booting.id, booting.revision, proof);
  const lease = f.store.allocate(f.thread);
  assert.throws(() => f.store.finishSuspend(lease, 'missing-checkpoint'), /checkpoint/);
  assert.equal((await f.store.pool.snapshot()).entries[0]!.state, 'leased');
  const checkpoint: CheckpointRef = { ...f.thread, ...f.version, id: 'checkpoint-current', digest: 'sha256:' + 'bc'.repeat(32), bytes: 42, createdAt: Date.now(), generation: lease.generation, interrupted: false };
  f.store.putBackupReceipt(checkpoint, { tenantId: f.thread.tenantId, threadId: f.thread.threadId, snapshotId: 'cd'.repeat(32), sourcePath: '/private/checkpoint-test', format: 1 });
  f.store.beginCheckpoint(lease); f.store.commitCheckpoint(lease, checkpoint); f.store.finishSuspend(lease, checkpoint.id);
  const deleting = (await f.store.pool.snapshot()).entries[0]!;
  assert.equal(deleting.state, 'destroy_pending');
  assert.deepEqual(deleting.destroyAuthorization, { kind: 'checkpoint_committed', threadId: f.thread.threadId, checkpointId: checkpoint.id, generation: lease.generation });
  assert.equal(deleting.everAssigned, true);
});

// Generated for the certificate-expiry queue regression.
// Value: protects=expiry stops the next turn while preserving accepted work across checkpointed replacement;
// fails_when=an expiring worker consumes the queue or accepted work blocks safe suspension;
// why_new=existing expiry tests cover retirement but not an active drain; seam=none;
// no_claim=live TEE/cloud lifecycle (local TLS verifier fixtures and seeded expiry).
test('expiry fences the next turn and preserves accepted work across checkpointed suspension and replacement', async t => {
  const f = fixture(t), worker = await workerFixture(); t.after(() => worker.close());
  const booting = await reserveBooting(f.store);
  const proof = await ReadinessProof.verify(worker.discovery, release, worker.readiness, AbortSignal.timeout(10_000));
  const ready = await f.store.pool.markReady(booting.id, booting.revision, proof); assert(ready);
  const lease = f.store.allocate(f.thread);
  const active = f.store.acceptMessage(f.thread, 'running-before-expiry', f.version.packageDigest, 'content-active');
  const queued = f.store.acceptMessage(f.thread, 'queued-after-turn', f.version.packageDigest, 'content-queued');
  assert.equal(f.store.nextMessage(lease)?.id, active.id);
  const db = new DatabaseSync(f.path);
  try {
    const row = (await f.store.pool.snapshot()).entries.find(entry => entry.workerId === lease.workerId)!;
    db.prepare('UPDATE pool_entries SET record=? WHERE id=?').run(JSON.stringify({ ...row, ready: { ...row.ready!, certificateExpiresAt: Date.now() + 6 * 3_600_000 } }), row.id);
  } finally { db.close(); }
  assert.throws(() => f.store.nextMessage(lease), { code: 'THREAD_BUSY' });
  assert.throws(() => f.store.finishSuspend(lease, 'missing-checkpoint'), { code: 'SAVE_REQUIRED' });
  f.store.finishTurn(lease, active.id, 'completed');
  assert.throws(() => f.store.nextMessage(lease), { code: 'THREAD_BUSY' });
  assert.throws(() => f.store.finishSuspend(lease, 'missing-checkpoint'), { code: 'SAVE_REQUIRED' });
  assert.equal(f.store.workerStatus(lease.workerId), 'leased');
  const checkpoint: CheckpointRef = { ...f.thread, ...f.version, id: 'expiry-checkpoint', digest: 'sha256:' + 'bc'.repeat(32), bytes: 42, createdAt: Date.now(), generation: lease.generation, interrupted: false };
  f.store.beginCheckpoint(lease);
  assert.throws(() => f.store.commitCheckpoint(lease, checkpoint), { code: 'BACKUP_RECEIPT_MISSING' });
  assert.throws(() => f.store.finishSuspend(lease, checkpoint.id), { code: 'SAVE_REQUIRED' });
  assert.equal(f.store.workerStatus(lease.workerId), 'leased');
  f.store.putBackupReceipt(checkpoint, { tenantId: f.thread.tenantId, threadId: f.thread.threadId, snapshotId: 'cd'.repeat(32), sourcePath: '/private/checkpoint-test', format: 1 });
  f.store.commitCheckpoint(lease, checkpoint);
  assert.equal(f.store.nextMessage(lease), undefined, 'expiry fences an already-running drain at the committed turn boundary');
  assert.equal(f.store.findAcceptedMessage(f.thread, 'queued-after-turn', f.version.packageDigest)?.status, 'accepted');
  assert.equal(f.store.finishSuspend(lease, checkpoint.id), lease.workerId);
  f.reopen();
  assert.equal(f.store.getThread(f.thread).status, 'suspended');
  assert.equal(f.store.findAcceptedMessage(f.thread, 'queued-after-turn', f.version.packageDigest)?.id, queued.id);
  assert.throws(() => f.store.allocate(f.thread), { code: 'DESTRUCTION_PENDING' });
  f.store.recordWorkerDestroyed(lease.workerId);
  const replacement = await workerFixture({ health: { workerId: 'cvm-replacement' } }); t.after(() => replacement.close());
  f.store.pool.observeAccount([], true, Date.now());
  const intent = await f.store.pool.reserveWorker(reservation('replacement')); assert(intent);
  const starting = await f.store.pool.update(intent.id, intent.revision, { state: 'booting', workerId: 'cvm-replacement' }); assert(starting);
  const fresh = await ReadinessProof.verify({ ...replacement.discovery, workerId: 'cvm-replacement' }, release, replacement.readiness, AbortSignal.timeout(10_000));
  assert(await f.store.pool.markReady(starting.id, starting.revision, fresh));
  const next = f.store.allocate(f.thread);
  assert.equal(next.workerId, 'cvm-replacement'); assert.equal(f.store.enrollmentCheckpoint(next)?.id, checkpoint.id);
  assert.equal(f.store.nextMessage(next)?.id, queued.id);
  assert.throws(() => f.store.assertLease(lease));
});

test('unused retirement requires drain, exact release and current revision and survives restart', async t => {
  const f = fixture(t); const booting = await reserveBooting(f.store);
  assert.equal(await f.store.pool.retireUnused(booting.id, booting.revision, release.id), undefined);
  await f.store.pool.setMode('draining');
  assert.equal(await f.store.pool.retireUnused(booting.id, booting.revision, 'another-release'), undefined);
  assert.equal(await f.store.pool.retireUnused(booting.id, booting.revision - 1, release.id), undefined);
  const retired = await f.store.pool.retireUnused(booting.id, booting.revision, release.id); assert(retired);
  assert.equal(retired.state, 'destroy_pending'); assert.equal(retired.everAssigned, false);
  assert.deepEqual(retired.destroyAuthorization, { kind: 'never_assigned', requestId: booting.requestId, releaseId: release.id });
  f.reopen();
  const snapshot = await f.store.pool.snapshot();
  assert.equal(snapshot.mode, 'draining'); assert.deepEqual(snapshot.entries[0], retired);
  assert.equal(await f.store.pool.retireUnused(retired.id, retired.revision, release.id), undefined);
});

test('retirement atomically removes actual ready-worker eligibility even after admission resumes', async t => {
  const f = fixture(t); const worker = await workerFixture(); t.after(() => worker.close());
  const booting = await reserveBooting(f.store);
  const proof = await ReadinessProof.verify(worker.discovery, release, worker.readiness, AbortSignal.timeout(10_000));
  const ready = await f.store.pool.markReady(booting.id, booting.revision, proof); assert(ready);
  await f.store.pool.setMode('draining');
  const retired = await f.store.pool.retireUnused(ready.id, ready.revision, release.id); assert(retired);
  assert.equal(retired.ready, undefined);
  await f.store.pool.setMode('active');
  assert.throws(() => f.store.allocate(f.thread), /No eligible ready worker/);
  assert.equal(await f.store.pool.markReady(ready.id, ready.revision, proof), undefined);
  await assert.rejects(f.store.pool.markReady(retired.id, retired.revision, proof), /eligible/);
});

test('allocation winning before drain protects the worker and any failed-checkpoint state', async t => {
  const f = fixture(t); const worker = await workerFixture(); t.after(() => worker.close());
  const booting = await reserveBooting(f.store);
  const proof = await ReadinessProof.verify(worker.discovery, release, worker.readiness, AbortSignal.timeout(10_000));
  const ready = await f.store.pool.markReady(booting.id, booting.revision, proof); assert(ready);
  const lease = f.store.allocate(f.thread);
  await f.store.pool.setMode('draining');
  assert.equal(await f.store.pool.retireUnused(ready.id, ready.revision, release.id), undefined);
  let current = (await f.store.pool.snapshot()).entries[0]!;
  assert.equal(await f.store.pool.retireUnused(current.id, current.revision, release.id), undefined);
  f.store.beginCheckpoint(lease); f.store.checkpointFailed(lease);
  current = (await f.store.pool.snapshot()).entries[0]!;
  assert.equal(current.state, 'quarantined');
  assert.equal(await f.store.pool.retireUnused(current.id, current.revision, release.id), undefined);
  assert.equal(current.destroyAuthorization, undefined);
});

test('retirement preserves unmanaged resources and ambiguous or quarantined unused workers', async t => {
  const f = fixture(t); f.store.pool.observeAccount(['cvm-external'], true, Date.now());
  const pending = await f.store.pool.reserveWorker(reservation('pending')); assert(pending);
  const suspect = await f.store.pool.reserveWorker(reservation('suspect')); assert(suspect);
  const quarantined = await f.store.pool.update(suspect.id, suspect.revision, { state: 'quarantined', workerId: 'cvm-suspect' }); assert(quarantined);
  await f.store.pool.setMode('draining');
  const before = await f.store.pool.snapshot();
  for (const row of before.entries) assert.equal(await f.store.pool.retireUnused(row.id, row.revision, release.id), undefined);
  assert.deepEqual(await f.store.pool.snapshot(), before);
});

test('residual tenant references independently prevent unused retirement despite an unspent pool record', async t => {
  for (const reference of ['lease', 'binding', 'thread', 'checkpoint', 'capability', 'spent', 'mode', 'status']) {
    await t.test(reference, async t => {
      const f = fixture(t); const booting = await reserveBooting(f.store);
      const db = new DatabaseSync(f.path);
      try {
        db.prepare('INSERT INTO workers(id,mode,status,ready_until,endpoint,evidence_ref) VALUES (?,?,?,?,?,?)')
          .run('cvm-test', 'phala', 'booting', 0, 'https://worker.invalid', 'synthetic-evidence');
        const { threadId, tenantId } = f.thread; const epoch = f.store.authority.epoch;
        if (reference === 'lease') db.prepare('INSERT INTO leases(thread,tenant,worker,generation,epoch,expires) VALUES (?,?,?,?,?,?)').run(threadId, tenantId, 'cvm-test', 1, epoch, Date.now() + 60_000);
        if (reference === 'binding') db.prepare('INSERT INTO worker_bindings(worker,tenant,thread,generation) VALUES (?,?,?,?)').run('cvm-test', tenantId, threadId, 1);
        if (reference === 'thread') db.prepare('UPDATE threads SET worker=? WHERE id=?').run('cvm-test', threadId);
        if (reference === 'checkpoint') db.prepare('INSERT INTO checkpoints(id,tenant,thread,worker,generation,epoch,digest,bytes,created,interrupted) VALUES (?,?,?,?,?,?,?,?,?,?)').run('synthetic-checkpoint', tenantId, threadId, 'cvm-test', 1, epoch, 'sha256:' + 'cd'.repeat(32), 1, Date.now(), 0);
        if (reference === 'capability') db.prepare('INSERT INTO capabilities(hash,tenant,thread,worker,generation,epoch,expires,purpose,assignment) VALUES (?,?,?,?,?,?,?,?,?)').run('synthetic-capability-hash', tenantId, threadId, 'cvm-test', 1, epoch, Date.now() + 60_000, 'worker', null);
        if (reference === 'spent') db.prepare('UPDATE workers SET spent=1 WHERE id=?').run('cvm-test');
        if (reference === 'mode') db.prepare("UPDATE workers SET mode='local' WHERE id=?").run('cvm-test');
        if (reference === 'status') db.prepare("UPDATE workers SET status='quarantined' WHERE id=?").run('cvm-test');
        await f.store.pool.setMode('draining');
        assert.equal(await f.store.pool.retireUnused(booting.id, booting.revision, release.id), undefined);
        assert.deepEqual((await f.store.pool.snapshot()).entries[0], booting);
      } finally { db.close(); }
    });
  }
});
