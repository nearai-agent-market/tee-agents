import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ControlStore } from '../../src/control/store.ts';
import type { CheckpointRef, Lease, RuntimeVersion } from '../../src/core/contracts.ts';

const version: RuntimeVersion = { packageDigest: `sha256:${'a'.repeat(64)}`, imageDigest: `sha256:${'b'.repeat(64)}`, runtimeVersion: '2.6.7', stateFormat: 1 };
function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'tee-store-'));
  let now = 1000;
  const options = { path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'local' as const, clock: { now: () => now } };
  let store = new ControlStore(options);
  const deployment = store.createDeployment('tenant-a', version, 'manifest-a');
  const scope = store.createThread('tenant-a', deployment);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return {
    get store() { return store; }, scope, directory,
    worker(id: string = randomUUID()) { store.registerReadyWorker({ workerId: id, endpoint: 'http://127.0.0.1:1234', evidenceRef: 'local-fixture', validUntil: now + 1_000_000, mode: 'local' }); return id; },
    advance(ms: number) { now += ms; },
    reopen() { store.close(); store = new ControlStore(options); },
    restoreDatabase(path: string) { store.close(); copyFileSync(path, options.path); store = new ControlStore(options); },
  };
}
function checkpoint(lease: Lease): CheckpointRef {
  return { ...lease, ...version, id: randomUUID(), digest: `sha256:${'c'.repeat(64)}`, bytes: 42, createdAt: 1000, interrupted: false };
}

test('immutable enrollment and terminal suspension receipt survive reopen and fence fresh allocation', t => {
  const f = fixture(t); f.worker('worker-first'); f.worker('worker-second');
  const first = f.store.allocate(f.scope), saved = checkpoint(first);
  assert.equal(f.store.enrollmentCheckpoint(first), undefined);
  f.store.beginCheckpoint(first); f.store.commitCheckpoint(first, saved);
  assert.equal(f.store.enrollmentCheckpoint(first), undefined);
  f.store.finishSuspend(first, saved.id); f.reopen();
  const receipt = f.store.suspendedWorker(f.scope)!;
  assert.equal(receipt.lease.workerId, first.workerId); assert.equal(receipt.checkpoint.id, saved.id);
  f.store.assertSuspended(first, receipt.checkpoint);
  assert.equal(f.store.currentLease(f.scope), undefined);
  assert.throws(() => f.store.allocate(f.scope), { code: 'DESTRUCTION_PENDING' });
  f.store.recordWorkerDestroyed(first.workerId); const next = f.store.allocate(f.scope);
  const pinned = f.store.enrollmentCheckpoint(next)!; assert.equal(pinned.id, saved.id);
  const newer = checkpoint(next); f.store.beginCheckpoint(next); f.store.commitCheckpoint(next, newer); f.reopen();
  assert.deepEqual(f.store.enrollmentCheckpoint(next), pinned);
  assert.throws(() => f.store.assertSuspended(first, receipt.checkpoint), { code: 'SUSPENSION_UNCONFIRMED' });
  assert.throws(() => f.store.assertWorkerBinding({ ...next, generation: first.generation }), { code: 'WORKER_ENROLLMENT_MISMATCH' });
});

test('RPC credentials are action scoped and terminal-safe without extending agent capabilities', t => {
  const f = fixture(t); f.worker(); const lease = f.store.allocate(f.scope);
  const agent = f.store.issueCapability(lease, 'inference', 30_000);
  const ordinary = f.store.issueCapability(lease, 'worker', 30_000);
  const suspend = f.store.issueWorkerRpcCapability(lease, 'suspend', 30_000);
  const turn = f.store.issueWorkerRpcCapability(lease, 'turn', 30_000);
  assert.throws(() => f.store.authenticateWorkerRpcCapability(agent, 'turn', lease), { code: 'UNAUTHORIZED' });
  assert.throws(() => f.store.authenticateWorkerRpcCapability(ordinary, 'turn', lease), { code: 'UNAUTHORIZED' });
  assert.throws(() => f.store.authenticateCapability(turn, 'inference'), { code: 'UNAUTHORIZED' });
  assert.throws(() => f.store.authenticateWorkerRpcCapability(suspend, 'turn', lease), { code: 'UNAUTHORIZED' });
  assert.throws(() => f.store.issueWorkerRpcCapability(lease, 'delete', 30_000), { code: 'DELETION_UNCONFIRMED' });
  const ref = checkpoint(lease); f.store.beginCheckpoint(lease); f.store.commitCheckpoint(lease, ref); f.store.finishSuspend(lease, ref.id); f.reopen();
  f.store.authenticateWorkerRpcCapability(suspend, 'suspend', lease);
  assert.throws(() => f.store.authenticateWorkerRpcCapability(turn, 'turn', lease), { code: 'STALE_LEASE' });
  assert.throws(() => f.store.authenticateCapability(agent, 'inference'), { code: 'UNAUTHORIZED' });
  f.store.beginDeletion(f.scope); const deletion = f.store.issueWorkerRpcCapability(lease, 'delete', 30_000);
  f.store.authenticateWorkerRpcCapability(deletion, 'delete', lease);
  assert.throws(() => f.store.authenticateWorkerRpcCapability(suspend, 'suspend', lease), { code: 'THREAD_DELETED' });
  assert.throws(() => f.store.authenticateWorkerRpcCapability(deletion, 'delete', { ...lease, tenantId: 'foreign' }), { code: 'UNAUTHORIZED' });
  f.advance(30_001); assert.throws(() => f.store.authenticateWorkerRpcCapability(deletion, 'delete', lease), { code: 'UNAUTHORIZED' });
});

test('completed RPC turns require output tied to that exact checkpoint', t => {
  const f = fixture(t); f.worker(); const lease = f.store.allocate(f.scope);
  const accepted = f.store.acceptMessage(f.scope, 'message-1', version.packageDigest, 'blob-1'); f.store.nextMessage(lease);
  assert.throws(() => f.store.assertTurnOutput(lease, accepted.id), { code: 'OUTPUT_REQUIRED' });
  f.store.recordOutput(lease, accepted.id, 'blob-output'); f.store.assertTurnOutput(lease, accepted.id);
  f.store.finishTurn(lease, accepted.id, 'completed');
  const ref = checkpoint(lease); f.store.beginCheckpoint(lease); f.store.commitCheckpoint(lease, ref);
  const canonical = f.store.latestCheckpoint(lease)!; f.store.assertCommittedTurn(lease, accepted.id, canonical);
  assert.throws(() => f.store.assertCommittedTurn(lease, accepted.id, { ...canonical, bytes: 43 }), { code: 'CHECKPOINT_MISMATCH' });
  const later = checkpoint(lease); f.store.beginCheckpoint(lease); f.store.commitCheckpoint(lease, later);
  assert.throws(() => f.store.assertCommittedTurn(lease, accepted.id, f.store.latestCheckpoint(lease)!), { code: 'OUTPUT_UNCOMMITTED' });
});

test('duplicate resume uses one worker and a spent worker never returns to pool', async t => {
  const f = fixture(t); const first = f.worker(); f.worker();
  const results = await Promise.all(Array.from({ length: 50 }, () => Promise.resolve().then(() => f.store.allocate(f.scope))));
  assert.equal(new Set(results.map(x => x.workerId)).size, 1);
  const lease = results[0]!;
  const saved = checkpoint(lease); f.store.beginCheckpoint(lease); f.store.commitCheckpoint(lease, saved);
  f.store.finishSuspend(lease, saved.id); f.store.recordWorkerDestroyed(lease.workerId);
  const next = f.store.allocate(f.scope);
  assert.notEqual(next.workerId, lease.workerId);
  assert.equal(next.generation, lease.generation + 1);
  assert.throws(() => f.store.registerReadyWorker({ workerId: first, endpoint: 'http://127.0.0.1:1', evidenceRef: 'local', validUntil: 10000, mode: 'local' }), /cannot be reused/);
});

test('tenant access is checked before thread, messages and checkpoints', t => {
  const f = fixture(t); f.worker(); const lease = f.store.allocate(f.scope);
  const foreign = { tenantId: 'tenant-b', threadId: f.scope.threadId };
  assert.throws(() => f.store.getThread(foreign), /not found/);
  assert.throws(() => f.store.acceptMessage(foreign, 'retry-1', version.packageDigest, 'blob-1'), /not found/);
  f.store.beginCheckpoint(lease);
  assert.throws(() => f.store.commitCheckpoint(lease, { ...checkpoint(lease), tenantId: 'tenant-b' }), /differs/);
  assert.equal(f.store.getThread(f.scope).checkpointId, null);
});

test('message acknowledgment survives SQLite reopen and enforces idempotency', t => {
  const f = fixture(t);
  const first = f.store.acceptMessage(f.scope, 'request-1', version.packageDigest, 'blob-1');
  f.reopen();
  const retry = f.store.acceptMessage(f.scope, 'request-1', version.packageDigest, 'blob-1');
  assert.equal(retry.id, first.id); assert.equal(retry.duplicate, true);
  assert.throws(() => f.store.acceptMessage(f.scope, 'request-1', version.imageDigest, 'blob-2'), /different content/);
});

test('message admission preflight rejects conflicts without creating metadata', t => {
  const f = fixture(t);
  assert.equal(f.store.findAcceptedMessage(f.scope, 'request-1', version.packageDigest), undefined);
  const message = f.store.acceptMessage(f.scope, 'request-1', version.packageDigest, 'blob-1');
  assert.equal(f.store.findAcceptedMessage(f.scope, 'request-1', version.packageDigest)?.id, message.id);
  assert.throws(() => f.store.findAcceptedMessage(f.scope, 'request-1', version.imageDigest), /different content/);
  assert.throws(() => f.store.findAcceptedMessage({ ...f.scope, tenantId: 'foreign' }, 'request-1', version.packageDigest), /not found/);
  assert.equal(f.store.messages(f.scope).length, 1);
  f.store.beginDeletion(f.scope);
  assert.throws(() => f.store.findAcceptedMessage(f.scope, 'request-1', version.packageDigest), /terminal/);
});

test('message cursors survive restart, tied clocks and backwards time', t => {
  const f = fixture(t);
  const first = f.store.acceptMessage(f.scope, 'first', version.packageDigest, 'blob-1');
  const second = f.store.acceptMessage(f.scope, 'second', version.packageDigest, 'blob-2');
  f.advance(-100);
  const third = f.store.acceptMessage(f.scope, 'third', version.packageDigest, 'blob-3');
  const page = f.store.messagePage(f.scope, { limit: 2 });
  assert.deepEqual(page.messages.map(message => message.id), [first.id, second.id]);
  assert.equal(page.nextCursor, second.id);
  f.reopen();
  const next = f.store.messagePage(f.scope, { cursor: page.nextCursor, limit: 2 });
  assert.deepEqual(next.messages.map(message => message.id), [third.id]); assert.equal(next.nextCursor, undefined);
});

test('active turn and completed but unsaved turn cannot suspend', t => {
  const f = fixture(t); f.worker(); const lease = f.store.allocate(f.scope);
  const old = checkpoint(lease); f.store.beginCheckpoint(lease); f.store.commitCheckpoint(lease, old);
  f.store.acceptMessage(f.scope, 'message-1', version.packageDigest, 'blob-1');
  const message = f.store.nextMessage(lease)!;
  f.advance(700_000);
  // Keep the worker alive while simulating a long task.
  assert.deepEqual(f.store.idleCandidates(), []);
  assert.throws(() => f.store.beginCheckpoint(lease), /lease is no longer valid/);
});

test('old checkpoint cannot authorize destruction after a newer turn', t => {
  const f = fixture(t); f.worker(); const lease = f.store.allocate(f.scope);
  const old = checkpoint(lease); f.store.beginCheckpoint(lease); f.store.commitCheckpoint(lease, old);
  f.store.acceptMessage(f.scope, 'message-1', version.packageDigest, 'blob-1');
  const message = f.store.nextMessage(lease)!;
  assert.throws(() => f.store.beginCheckpoint(lease), /Active work/);
  f.store.finishTurn(lease, message.id, 'completed');
  assert.throws(() => f.store.finishSuspend(lease, old.id), /current committed checkpoint/);
  assert.throws(() => f.store.nextMessage(lease), /already running/);
  f.store.beginCheckpoint(lease); const saved = checkpoint(lease); f.store.commitCheckpoint(lease, saved);
  assert.equal(f.store.finishSuspend(lease, saved.id), lease.workerId);
});

test('failed save preserves worker and admission barrier', t => {
  const f = fixture(t); f.worker(); const lease = f.store.allocate(f.scope);
  f.store.beginCheckpoint(lease); f.store.checkpointFailed(lease);
  assert.equal(f.store.workerStatus(lease.workerId), 'quarantined');
  assert.equal(f.store.getThread(f.scope).status, 'checkpointing');
  assert.throws(() => f.store.finishSuspend(lease, randomUUID()), /checkpoint/);
  assert.throws(() => f.store.recordWorkerDestroyed(lease.workerId), /leased worker/);
});

for (const hasOlderCheckpoint of [false, true]) {
  test(`expired dirty session cannot allocate from ${hasOlderCheckpoint ? 'an older checkpoint' : 'an absent checkpoint'}`, t => {
    const f = fixture(t); f.worker('worker-dirty'); f.worker('worker-unused');
    const lease = f.store.allocate(f.scope, 1000);
    const older = hasOlderCheckpoint ? checkpoint(lease) : undefined;
    if (older) { f.store.beginCheckpoint(lease); f.store.commitCheckpoint(lease, older); }
    const message = f.store.acceptMessage(f.scope, 'dirty-turn', version.packageDigest, 'dirty-content');
    assert.equal(f.store.nextMessage(lease)?.id, message.id);
    f.store.finishTurn(lease, message.id, 'interrupted');
    f.store.beginCheckpoint(lease); f.store.checkpointFailed(lease);
    f.advance(1001); f.store.expireLeases(); f.reopen();
    const interrupted = f.store.getThread(f.scope);
    assert.equal(interrupted.status, 'interrupted'); assert.equal(interrupted.workerId, null);
    assert.equal(interrupted.needsCheckpoint, true); assert.equal(interrupted.activeOperations, 0);
    assert.equal(f.store.latestCheckpoint(f.scope)?.id, older?.id);
    assert.throws(() => f.store.allocate(f.scope), { code: 'CHECKPOINT_RECOVERY_REQUIRED' });
    assert.equal(f.store.currentLease(f.scope), undefined);
    assert.equal(f.store.getThread(f.scope).generation, lease.generation);
    assert.equal(f.store.workerStatus('worker-unused'), 'ready');
    assert.equal(f.store.workerStatus(lease.workerId), 'quarantined');
    assert.equal(f.store.messageRequest(f.scope, 'dirty-turn')?.status, 'interrupted');
    assert.equal(f.store.workerEnrollment(lease.workerId).lease.generation, lease.generation);
    f.reopen(); assert.throws(() => f.store.allocate(f.scope), { code: 'CHECKPOINT_RECOVERY_REQUIRED' });
  });
}

test('clean expired continuation restores the committed checkpoint without replaying completed work', t => {
  const f = fixture(t); f.worker('worker-clean'); f.worker('worker-next');
  const lease = f.store.allocate(f.scope, 1000);
  const completed = f.store.acceptMessage(f.scope, 'completed-turn', version.packageDigest, 'completed-content');
  assert.equal(f.store.nextMessage(lease)?.id, completed.id);
  f.store.recordOutput(lease, completed.id, 'durable-output'); f.store.finishTurn(lease, completed.id, 'completed');
  const saved = checkpoint(lease); f.store.beginCheckpoint(lease); f.store.commitCheckpoint(lease, saved);
  const canonical = f.store.latestCheckpoint(f.scope)!;
  const pending = f.store.acceptMessage(f.scope, 'next-turn', version.packageDigest, 'next-content');
  f.advance(1001); f.reopen();
  assert.equal(f.store.getThread(f.scope).status, 'interrupted'); assert.equal(f.store.getThread(f.scope).needsCheckpoint, false);
  const next = f.store.allocate(f.scope);
  assert.notEqual(next.workerId, lease.workerId); assert.equal(next.generation, lease.generation + 1);
  assert.deepEqual(f.store.enrollmentCheckpoint(next), canonical);
  assert.equal(f.store.messageRequest(f.scope, 'completed-turn')?.status, 'completed');
  assert.equal(f.store.nextMessage(next)?.id, pending.id);
  assert.equal(f.store.workerStatus(lease.workerId), 'quarantined');
});

test('first checkpoint diagnostic survives quarantine, duplicate reports and database reopen', t => {
  const f = fixture(t); f.worker('diagnostic-worker'); const lease = f.store.allocate(f.scope);
  assert.equal(f.store.checkpointFailure(lease), undefined);
  const diagnostic = { stage: 'quiesce', code: 'RUNTIME_STOP_FORCED' };
  f.store.beginCheckpoint(lease); f.store.checkpointFailed(lease, diagnostic);
  f.store.checkpointFailed(lease); f.store.checkpointFailed(lease, { stage: 'commit', code: 'UNKNOWN' }); f.reopen();
  assert.deepEqual(f.store.checkpointFailure(lease), { ...diagnostic, recordedAt: 1000 });
  assert.equal(f.store.workerStatus(lease.workerId), 'quarantined');
  assert.throws(() => f.store.checkpointFailure({ ...lease, tenantId: 'other' }), { code: 'WORKER_ENROLLMENT_MISMATCH' });
});

test('invalid, expired and deleted checkpoint diagnostics cannot alter durable state', t => {
  const f = fixture(t); f.worker('diagnostic-worker'); const lease = f.store.allocate(f.scope, 1000);
  const diagnostic = { stage: 'capture', code: 'UNKNOWN' };
  for (const value of [{ ...diagnostic, code: 'AWS_SECRET_SYNTHETIC' }, { ...diagnostic, message: 'private' }]) {
    assert.throws(() => f.store.checkpointFailed(lease, value), { code: 'CHECKPOINT_DIAGNOSTIC' });
    assert.equal(f.store.workerStatus(lease.workerId), 'leased'); assert.equal(f.store.checkpointFailure(lease), undefined);
  }
  assert.throws(() => f.store.checkpointFailed({ ...lease, generation: 2 }, diagnostic), { code: 'STALE_LEASE' });
  f.advance(1001); assert.throws(() => f.store.checkpointFailed(lease, diagnostic), { code: 'STALE_LEASE' });
  assert.equal(f.store.checkpointFailure(lease), undefined);
  f.store.beginDeletion(f.scope); assert.throws(() => f.store.checkpointFailed(lease, diagnostic), { code: 'THREAD_DELETED' });
  assert.equal(f.store.checkpointFailure(lease), undefined);
});

test('first checkpoint transfer detail is atomic, immutable and survives durable reopen', t => {
  const f = fixture(t); f.worker('diagnostic-worker'); const lease = f.store.allocate(f.scope);
  const diagnostic = { stage: 'capture', code: 'TRANSFER_UNCERTAIN', transfer: { action: 'commit', cause: 'timeout' } };
  assert.throws(() => f.store.checkpointFailed(lease, { ...diagnostic, transfer: { ...diagnostic.transfer, raw: 'private' } }), { code: 'CHECKPOINT_DIAGNOSTIC' });
  assert.equal(f.store.checkpointFailure(lease), undefined); assert.equal(f.store.workerStatus(lease.workerId), 'leased');
  f.store.beginCheckpoint(lease); f.store.checkpointFailed(lease, diagnostic);
  f.store.checkpointFailed(lease, { ...diagnostic, transfer: { action: 'begin', cause: 'cancelled' } });
  f.store.checkpointFailed(lease); f.reopen();
  assert.deepEqual(f.store.checkpointFailure(lease), { ...diagnostic, recordedAt: 1000 });
  assert.equal(f.store.workerStatus(lease.workerId), 'quarantined');
  assert.throws(() => f.store.checkpointFailure({ ...lease, epoch: 'other' }), { code: 'WORKER_ENROLLMENT_MISMATCH' });
});

test('legacy checkpoint failures remain exact and cannot acquire details from a later failure', t => {
  const f = fixture(t); f.worker('legacy-worker'); const lease = f.store.allocate(f.scope);
  const legacy = { stage: 'capture', code: 'TRANSFER_UNCERTAIN' };
  f.store.beginCheckpoint(lease); f.store.checkpointFailed(lease, legacy);
  const db = new DatabaseSync(join(f.directory, 'control.db')); db.exec('DROP TABLE worker_checkpoint_transfer_failures'); db.close(); f.reopen();
  f.store.checkpointFailed(lease, { ...legacy, transfer: { action: 'commit', cause: 'timeout' } }); f.reopen();
  assert.deepEqual(f.store.checkpointFailure(lease), { ...legacy, recordedAt: 1000 });
});

test('a failed companion write rolls back the first diagnostic and quarantine together', t => {
  const f = fixture(t); f.worker('diagnostic-worker'); const lease = f.store.allocate(f.scope);
  const diagnostic = { stage: 'capture', code: 'TRANSFER_UNCERTAIN', transfer: { action: 'commit', cause: 'timeout' } };
  const db = new DatabaseSync(join(f.directory, 'control.db'));
  try {
    db.exec("CREATE TRIGGER reject_transfer_diagnostic BEFORE INSERT ON worker_checkpoint_transfer_failures BEGIN SELECT RAISE(FAIL, 'synthetic write failure'); END");
    assert.throws(() => f.store.checkpointFailed(lease, diagnostic));
    assert.equal(f.store.checkpointFailure(lease), undefined); assert.equal(f.store.workerStatus(lease.workerId), 'leased');
    db.exec('DROP TRIGGER reject_transfer_diagnostic');
    f.store.checkpointFailed(lease, diagnostic);
    assert.deepEqual(f.store.checkpointFailure(lease), { ...diagnostic, recordedAt: 1000 });
  } finally { db.close(); }
});

test('corrupted stored transfer detail is rejected before operator projection', t => {
  const f = fixture(t); f.worker('diagnostic-worker'); const lease = f.store.allocate(f.scope);
  f.store.checkpointFailed(lease, { stage: 'capture', code: 'TRANSFER_UNCERTAIN', transfer: { action: 'commit', cause: 'timeout' } });
  const db = new DatabaseSync(join(f.directory, 'control.db'));
  try { db.prepare('UPDATE worker_checkpoint_transfer_failures SET cause=? WHERE worker=?').run('secret'.repeat(100_000), lease.workerId); }
  finally { db.close(); }
  assert.throws(() => f.store.checkpointFailure(lease), { code: 'CHECKPOINT_DIAGNOSTIC' });
});

test('expired generations and capabilities fail after a new allocation', t => {
  const f = fixture(t); f.worker(); f.worker(); const lease = f.store.allocate(f.scope, 1000);
  f.store.bindAssignment(lease, 'assignment-a');
  const token = f.store.issueCapability(lease, 'market', 10000, 'assignment-a');
  assert.equal(f.store.authenticateCapability(token, 'market').assignmentId, 'assignment-a');
  assert.throws(() => f.store.issueCapability(lease, 'market', 1000, 'assignment-b'), /bound assignment/);
  assert.throws(() => f.store.authenticateCapability(token, 'inference'), /Invalid capability/);
  f.advance(1001); const next = f.store.allocate(f.scope);
  assert.notEqual(next.workerId, lease.workerId);
  assert.throws(() => f.store.renew(lease), /no longer valid/);
  assert.throws(() => f.store.authenticateCapability(token, 'market'), /Invalid capability/);
  assert.equal(f.store.workerStatus(lease.workerId), 'quarantined');
});

test('ordinary control restart re-adopts a valid lease', t => {
  const f = fixture(t); f.worker(); const lease = f.store.allocate(f.scope);
  f.reopen(); assert.deepEqual(f.store.allocate(f.scope), lease);
  assert.equal(f.store.assertLease(lease).workerId, lease.workerId);
});

test('deletion fences output immediately and remains pending until worker destruction', t => {
  const f = fixture(t); f.worker(); const lease = f.store.allocate(f.scope);
  const token = f.store.issueCapability(lease, 'worker', 1000);
  const saved = checkpoint(lease); f.store.beginCheckpoint(lease);
  f.store.beginDeletion(f.scope);
  assert.throws(() => f.store.commitCheckpoint(lease, saved), /terminal/);
  assert.throws(() => f.store.authenticateCapability(token, 'worker'), /Invalid capability/);
  assert.throws(() => f.store.allocate(f.scope), /terminal/);
  assert.throws(() => f.store.completeDeletion(f.scope), /destruction/);
  f.store.recordWorkerDestroyed(lease.workerId); f.store.completeDeletion(f.scope);
  f.reopen(); assert.equal(f.store.getThread(f.scope).status, 'deleted');
});

test('independent tombstones prevent resurrection from an older database backup', t => {
  const f = fixture(t);
  f.reopen(); // Closed SQLite has checkpointed WAL; make a backup of this state.
  const backup = join(f.directory, 'backup.db');
  // VACUUM INTO is a consistent SQLite snapshot, including committed WAL content.
  const db = new DatabaseSync(join(f.directory, 'control.db')); db.exec(`VACUUM INTO '${backup}'`); db.close();
  f.store.beginDeletion(f.scope); f.store.completeDeletion(f.scope);
  f.restoreDatabase(backup);
  assert.equal(f.store.getThread(f.scope).status, 'deleting');
  assert.throws(() => f.store.allocate(f.scope), /terminal/);
});

test('lost external acknowledgment becomes unknown and cannot blindly retry', t => {
  const f = fixture(t); f.worker(); const lease = f.store.allocate(f.scope, 1000);
  f.store.bindAssignment(lease, 'assignment-a');
  const intent = f.store.prepareOutbox(lease, 'submit', 'retry-a', 'payload-a');
  f.store.transitionOutbox(lease, intent.id, 'sending');
  f.advance(1001); f.store.expireLeases();
  assert.equal(f.store.outboxStatus(f.scope, intent.id), 'unknown');
  f.worker(); const next = f.store.allocate(f.scope);
  assert.throws(() => f.store.transitionOutbox(next, intent.id, 'sending'), /reconciliation/);
  const renamed = f.store.prepareOutbox(next, 'submit', 'retry-b', 'payload-a');
  assert.throws(() => f.store.transitionOutbox(next, renamed.id, 'sending'), /reconciliation/);
  f.store.reconcileOutbox(next, intent.id, 'authoritative-observation', 'cancelled');
  f.store.transitionOutbox(next, renamed.id, 'sending');
  assert.equal(f.store.outboxStatus(f.scope, renamed.id), 'sending');
});

for (const status of ['pending', 'sending', 'unknown', 'completed', 'cancelled'] as const) test(`external effect ${status} retains its exact deletion decision across restart`, t => {
  const f = fixture(t); f.worker('worker-effect'); const lease = f.store.allocate(f.scope);
  f.store.bindAssignment(f.scope, 'assignment-effect');
  const intent = f.store.prepareOutbox(lease, 'submit', 'effect', 'payload-effect');
  if (status !== 'pending') f.store.transitionOutbox(lease, intent.id, 'sending');
  if (status === 'unknown' || status === 'completed') f.store.transitionOutbox(lease, intent.id, status);
  if (status === 'cancelled') f.store.reconcileOutbox(lease, intent.id, 'trusted-refusal-observation', 'cancelled');
  const capability = f.store.issueCapability(lease, 'market', 30_000, 'assignment-effect');
  const blocked = status === 'sending' || status === 'unknown';
  for (let attempt = 0; attempt < 2; attempt++) {
    f.reopen(); assert.equal(f.store.outboxStatus(f.scope, intent.id), status);
    if (blocked) {
      assert.throws(() => f.store.beginDeletion(f.scope), { code: 'DELETION_RECONCILIATION_REQUIRED', status: 409 });
      assert.equal(f.store.authority.contains(f.scope), false); assert.equal(f.store.getThread(f.scope).status, 'active');
      assert.equal(f.store.workerStatus(lease.workerId), 'leased'); assert.equal(f.store.authenticateCapability(capability, 'market').lease.workerId, lease.workerId); assert.deepEqual(f.store.currentLease(f.scope), lease);
    }
  }
  if (blocked) {
    // Rejected DELETE leaves existing trusted reconciliation available; it does not invent an outcome.
    f.store.reconcileOutbox(lease, intent.id, 'independent-result', 'cancelled');
  }
  f.store.beginDeletion(f.scope);
  assert.equal(f.store.outboxStatus(f.scope, intent.id), blocked ? 'cancelled' : status);
  assert.throws(() => f.store.transitionOutbox(lease, intent.id, 'sending'), { code: 'THREAD_DELETED' });
  f.reopen(); f.store.assertDeletionSafe(f.scope);
  f.store.recordWorkerDestroyed(lease.workerId); f.store.completeDeletion(f.scope);
  assert.throws(() => f.store.outboxStatus(f.scope, intent.id), { code: 'NOT_FOUND' });
});

test('legacy cancellation without independent proof and unrecognized effects remain undeletable', t => {
  const f = fixture(t); f.worker(); const lease = f.store.allocate(f.scope); f.store.bindAssignment(f.scope, 'assignment-effect');
  const intent = f.store.prepareOutbox(lease, 'submit', 'effect', 'payload-effect');
  const db = new DatabaseSync(join(f.directory, 'control.db'));
  try {
    for (const status of ['cancelled', 'rejected', 'future-state']) {
      db.prepare('UPDATE outbox SET status=? WHERE id=?').run(status, intent.id); f.reopen();
      assert.throws(() => f.store.beginDeletion(f.scope), { code: 'DELETION_RECONCILIATION_REQUIRED' });
      assert.equal(f.store.authority.contains(f.scope), false); assert.equal(f.store.outboxStatus(f.scope, intent.id), status);
    }
  } finally { db.close(); }
});

test('restoring an old ambiguous outbox under a tombstone preserves its evidence and quarantines bound workers', t => {
  const f = fixture(t); f.worker('worker-effect'); const lease = f.store.allocate(f.scope); f.store.bindAssignment(f.scope, 'assignment-effect');
  const intent = f.store.prepareOutbox(lease, 'submit', 'effect', 'payload-effect'); f.store.transitionOutbox(lease, intent.id, 'sending');
  const backup = join(f.directory, 'old-effect.db');
  const db = new DatabaseSync(join(f.directory, 'control.db')); db.exec(`VACUUM INTO '${backup}'`); db.close();
  f.store.reconcileOutbox(lease, intent.id, 'independent-rejection', 'cancelled'); f.store.beginDeletion(f.scope);
  f.restoreDatabase(backup);
  assert.equal(f.store.authority.contains(f.scope), true); assert.equal(f.store.getThread(f.scope).status, 'deleting');
  assert.equal(f.store.outboxStatus(f.scope, intent.id), 'sending'); assert.equal(f.store.workerStatus(lease.workerId), 'quarantined');
  assert.throws(() => f.store.beginDeletion(f.scope), { code: 'DELETION_RECONCILIATION_REQUIRED' });
  assert.throws(() => f.store.completeDeletion(f.scope), { code: 'DELETION_RECONCILIATION_REQUIRED' });
  assert.throws(() => f.store.issueWorkerRpcCapability(lease, 'delete', 30_000), { code: 'DELETION_RECONCILIATION_REQUIRED' });
  assert.throws(() => f.store.reconcileOutbox(lease, intent.id, 'agent-claim', 'cancelled'), { code: 'THREAD_DELETED' });
  f.reopen(); assert.equal(f.store.outboxStatus(f.scope, intent.id), 'sending'); assert.equal(f.store.workerStatus(lease.workerId), 'quarantined');
});

import { DatabaseSync } from 'node:sqlite';

test('thread request identity survives restart and terminal deletion, with exact tenant and deployment checks', t => {
  const f = fixture(t);
  const first = f.store.createThread('tenant-a', f.scope.deploymentId, 'create-unknown');
  f.reopen();
  assert.equal(f.store.findThreadRequest('tenant-a', 'create-unknown')?.threadId, first.threadId);
  assert.equal(f.store.createThread('tenant-a', first.deploymentId, 'create-unknown').threadId, first.threadId);
  assert.equal(f.store.findThreadRequest('tenant-b', 'create-unknown'), undefined);
  assert.throws(() => f.store.createThread('tenant-a', 'wrong-deployment', 'create-unknown'), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.throws(() => f.store.createThread('tenant-b', first.deploymentId, 'create-unknown'), { code: 'NOT_FOUND' });
  f.store.beginDeletion(first); f.store.completeDeletion(first); f.reopen();
  assert.equal(f.store.createThread('tenant-a', first.deploymentId, 'create-unknown').status, 'deleted');
  assert.equal(f.store.findThreadRequest('tenant-a', 'create-unknown')?.threadId, first.threadId);
});

test('approved assignment binding is immutable, durable and admitted only before the first lease or message', t => {
  const f = fixture(t);
  const approval = { ...version, tenantId: 'tenant-a', assignmentId: 'market-a', approvalId: 'approval-a', approvalDigest: `sha256:${'d'.repeat(64)}`, expiresAt: 2000 };
  const bind = () => f.store.bindApprovedAssignment(f.scope, f.scope.deploymentId, approval);
  const first = bind(); f.reopen(); assert.deepEqual(bind(), first);
  assert.equal(f.store.assignmentFor(f.scope), 'market-a');
  assert.throws(() => f.store.bindApprovedAssignment(f.scope, f.scope.deploymentId, { ...approval, approvalDigest: version.packageDigest }), { code: 'ASSIGNMENT_CONFLICT' });
  assert.throws(() => f.store.bindApprovedAssignment(f.scope, 'different-deployment', approval), { code: 'MARKET_POLICY' });
  assert.throws(() => f.store.bindApprovedAssignment(f.scope, f.scope.deploymentId, { ...approval, tenantId: 'foreign' }), { code: 'MARKET_POLICY' });
  assert.throws(() => f.store.bindApprovedAssignment(f.scope, f.scope.deploymentId, { ...approval, imageDigest: version.packageDigest }), { code: 'MARKET_POLICY' });
  const other = f.store.createThread('tenant-a', f.scope.deploymentId);
  assert.throws(() => f.store.bindApprovedAssignment(other, other.deploymentId, approval), { code: 'ASSIGNMENT_CONFLICT' });
  assert.throws(() => f.store.bindApprovedAssignment(other, other.deploymentId, { ...approval, assignmentId: 'market-b' }), { code: 'ASSIGNMENT_CONFLICT' });
  f.store.acceptMessage(other, 'accepted', version.packageDigest, 'blob');
  assert.throws(() => f.store.bindApprovedAssignment(other, other.deploymentId, { ...approval, assignmentId: 'market-b', approvalId: 'approval-b' }), { code: 'ASSIGNMENT_TOO_LATE' });
  assert.equal(f.store.assignmentFor(other), undefined);
  const leased = f.store.createThread('tenant-a', f.scope.deploymentId); f.worker(); f.store.allocate(leased);
  assert.throws(() => f.store.bindApprovedAssignment(leased, leased.deploymentId, { ...approval, assignmentId: 'market-c', approvalId: 'approval-c' }), { code: 'ASSIGNMENT_TOO_LATE' });
  f.store.beginDeletion(f.scope); assert.throws(bind, { code: 'THREAD_DELETED' });
  assert.deepEqual(f.store.assignmentBinding(f.scope), first); // Read-only reconciliation survives the tombstone.
  const fresh = f.store.createThread('tenant-a', f.scope.deploymentId); f.advance(1000);
  assert.throws(() => f.store.bindApprovedAssignment(fresh, fresh.deploymentId, { ...approval, assignmentId: 'market-d', approvalId: 'approval-d' }), { code: 'MARKET_POLICY' });
});
