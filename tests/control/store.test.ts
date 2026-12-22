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
    worker(id = randomUUID()) { store.registerReadyWorker({ workerId: id, endpoint: 'http://127.0.0.1:1234', evidenceRef: 'local-fixture', validUntil: now + 1_000_000, mode: 'local' }); return id; },
    advance(ms: number) { now += ms; },
    reopen() { store.close(); store = new ControlStore(options); },
    restoreDatabase(path: string) { store.close(); copyFileSync(path, options.path); store = new ControlStore(options); },
  };
}
function checkpoint(lease: Lease): CheckpointRef {
  return { ...lease, ...version, id: randomUUID(), digest: `sha256:${'c'.repeat(64)}`, bytes: 42, createdAt: 1000, interrupted: false };
}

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

import { DatabaseSync } from 'node:sqlite';
