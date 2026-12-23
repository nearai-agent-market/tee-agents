import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ControlStore } from '../../src/control/store.ts';
import { ThreadContentStore, ThreadLocks } from '../../src/control/content.ts';
import { WorkerAuthorityService } from '../../src/control/worker-authority.ts';
import { WorkerSupervisor } from '../../src/worker/supervisor.ts';
import { PlatformError } from '../../src/core/errors.ts';
import type { CheckpointRef } from '../../src/core/contracts.ts';
import { TurnFailureError, turnFailureDiagnostic, validateTurnFailureDiagnostic } from '../../src/worker/turn-diagnostics.ts';

const version = { packageDigest: 'sha256:' + 'a'.repeat(64), imageDigest: 'sha256:' + 'b'.repeat(64), runtimeVersion: '2.6.7', stateFormat: 1 as const };
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tee-turn-diagnostic-'));
  const options = { path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'local' as const };
  let store = new ControlStore(options);
  const scope = store.createThread('tenant', store.createDeployment('tenant', version, 'package'));
  const ready = (workerId: string) => store.registerReadyWorker({ workerId, endpoint: 'http://127.0.0.1:1234', evidenceRef: 'synthetic', validUntil: Date.now() + 1_000_000, mode: 'local' });
  ready('worker'); const lease = store.allocate(scope);
  const message = store.acceptMessage(scope, 'request', version.packageDigest, 'private-input'); store.nextMessage(lease);
  const service = new WorkerAuthorityService({ store, content: new ThreadContentStore(join(directory, 'content')), locks: new ThreadLocks(), authenticateWorker: async () => 'worker', verifyBackup: async () => {} });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  return { get store() { return store; }, scope, lease, message, service, ready,
    reopen(legacy = false) { store.close(); if (legacy) { const db = new DatabaseSync(options.path); db.exec('DROP TABLE message_turn_failures; DROP TABLE message_gateway_failures'); db.close(); } store = new ControlStore(options); },
  };
}

test('original timed-out turn is durable before failed checkpoint and survives controller reopen', async t => {
  const f = await fixture(t), events: string[] = [];
  const supervisor = new WorkerSupervisor({ lease: f.lease, version, roots: [], destructionOwner: 'controller',
    guard: { signal: new AbortController().signal, assertActive: async () => { f.store.assertLease(f.lease); } },
    runtime: { start: async () => {}, stop: async () => {}, quiesce: async () => { events.push('quiesce'); },
      runTurn: async () => {
        events.push('turn');
        await f.service.execute('gateway-failed', { lease: f.lease, messageId: f.message.id, diagnostic: { stage: 'upstream', code: 'INFERENCE_SDK_PROVENANCE_IMAGE_REQUEST_FAILED', status: 502 } }, 'worker');
        throw new TurnFailureError(turnFailureDiagnostic('wait', new DOMException('private model text', 'TimeoutError')));
      } },
    checkpoints: {
      capture: async () => {
        assert.deepEqual(f.store.messages(f.scope)[0]?.failure, { stage: 'wait', code: 'OPERATION_TIMEOUT', generation: 1, recordedAt: f.store.latestTurnFailure(f.lease)!.recordedAt });
        events.push('capture'); throw new PlatformError('BACKUP_CAPACITY', 'private backup failure');
      }, restore: async () => { throw new Error('unexpected restore'); }, removeThread: async () => { events.push('delete'); },
    },
    lifecycle: {
      turnSettled: async (lease, messageId, outcome) => { await f.service.execute('turn-settled', { lease, messageId, ...outcome }, 'worker'); events.push('settled'); },
      beginCheckpoint: async lease => { await f.service.execute('begin-checkpoint', { lease }, 'worker'); },
      checkpointFailed: async (lease, diagnostic) => { await f.service.execute('checkpoint-failed', { lease, diagnostic }, 'worker'); },
      commitCheckpoint: async () => { events.push('commit'); }, finishSuspend: async () => { events.push('suspend'); }, recordWorkerDestroyed: async () => { events.push('destroy'); },
    },
  });
  await supervisor.start();
  await assert.rejects(supervisor.runTurn(f.message.id, 'private input'), { code: 'BACKUP_CAPACITY' });
  assert.deepEqual(events, ['turn', 'settled', 'quiesce', 'capture']); assert.equal(supervisor.phase, 'quarantined');
  const turn = f.store.latestTurnFailure(f.lease), checkpoint = f.store.checkpointFailure(f.lease), gateway = f.store.latestGatewayFailure(f.lease);
  assert.equal(gateway?.stage, 'upstream'); assert.equal(gateway?.code, 'INFERENCE_SDK_PROVENANCE_IMAGE_REQUEST_FAILED'); assert.equal(gateway?.status, 502);
  assert.equal(turn?.stage, 'wait'); assert.equal(turn?.code, 'OPERATION_TIMEOUT');
  assert.equal(checkpoint?.stage, 'capture'); assert.equal(checkpoint?.code, 'BACKUP_CAPACITY');
  assert.equal(f.store.messages(f.scope)[0]?.status, 'interrupted'); assert.equal(f.store.messages(f.scope)[0]?.outputRef, undefined);
  assert.deepEqual(f.store.messageRequest(f.scope, 'request')?.failure, f.store.messages(f.scope)[0]?.failure);
  f.reopen(); assert.deepEqual(f.store.latestTurnFailure(f.lease), turn); assert.deepEqual(f.store.checkpointFailure(f.lease), checkpoint);
  assert.deepEqual(f.store.latestGatewayFailure(f.lease), gateway);
  assert.deepEqual(f.store.messageRequest(f.scope, 'request')?.gatewayFailure, f.store.messages(f.scope)[0]?.gatewayFailure);
  const serialized = JSON.stringify({ turn, checkpoint, gateway, history: f.store.messages(f.scope) });
  for (const secret of ['private input', 'private model text', 'private backup failure', f.lease.epoch]) assert(!serialized.includes(secret));
});

test('turn settlement rejects foreign lease, unbounded diagnostics and replacement of a recorded failure', async t => {
  const f = await fixture(t), diagnostic = { stage: 'wait', code: 'OPERATION_TIMEOUT' };
  const call = (lease = f.lease, value: unknown = diagnostic, identity = 'worker') => f.service.execute('turn-settled', { lease, messageId: f.message.id, interrupted: true, diagnostic: value }, identity);
  await assert.rejects(call(f.lease, diagnostic, 'foreign'), { code: 'WRONG_WORKER' });
  for (const change of [{ generation: 2 }, { tenantId: 'foreign' }, { epoch: 'other' }]) await assert.rejects(call({ ...f.lease, ...change }), { code: 'WORKER_ENROLLMENT_MISMATCH' });
  for (const value of [{ ...diagnostic, code: 'SECRET_SYNTHETIC' }, { ...diagnostic, message: 'SECRET_SYNTHETIC' }, { ...diagnostic, stage: 'SECRET_SYNTHETIC' }]) {
    await assert.rejects(call(f.lease, value), { code: 'TURN_DIAGNOSTIC' });
    assert.equal(f.store.messages(f.scope)[0]?.status, 'inflight'); assert.equal(f.store.latestTurnFailure(f.lease), undefined);
  }
  assert.throws(() => f.store.finishTurn(f.lease, f.message.id, 'completed', diagnostic), { code: 'TURN_DIAGNOSTIC' });
  await call(); const first = f.store.latestTurnFailure(f.lease);
  await assert.rejects(call(f.lease, { stage: 'runtime', code: 'UNKNOWN' }), { code: 'NO_ACTIVE_TURN' });
  assert.deepEqual(f.store.latestTurnFailure(f.lease), first);
  assert.throws(() => f.store.messages({ ...f.scope, tenantId: 'foreign' }), { code: 'NOT_FOUND' });
  f.store.beginDeletion(f.scope);
  await assert.rejects(call(), { code: 'THREAD_DELETED' });
  assert.throws(() => f.store.messages(f.scope), { code: 'THREAD_DELETED' });
});

test('generation continuation does not inherit old worker diagnostics or authorize stale writes', async t => {
  const f = await fixture(t); f.store.recordGatewayFailure(f.lease, f.message.id, { stage: 'connect', code: 'ATTESTATION_UNAVAILABLE' });
  f.store.finishTurn(f.lease, f.message.id, 'interrupted', { stage: 'outcome', code: 'RUNTIME_TURN' });
  const checkpoint: CheckpointRef = { ...version, ...f.scope, generation: 1, id: 'snapshot', digest: 'sha256:' + 'c'.repeat(64), bytes: 1, createdAt: Date.now(), interrupted: true };
  f.store.beginCheckpoint(f.lease); f.store.commitCheckpoint(f.lease, checkpoint); f.store.finishSuspend(f.lease, checkpoint.id); f.store.recordWorkerDestroyed(f.lease.workerId);
  f.ready('worker-two'); const second = f.store.allocate(f.scope);
  assert.equal(second.generation, 2); assert.equal(f.store.latestTurnFailure(second), undefined); assert.equal(f.store.latestTurnFailure(f.lease)?.generation, 1);
  assert.equal(f.store.latestGatewayFailure(second), undefined); assert.equal(f.store.latestGatewayFailure(f.lease)?.generation, 1);
  assert.throws(() => f.store.finishTurn(f.lease, f.message.id, 'interrupted', { stage: 'wait', code: 'OPERATION_TIMEOUT' }), { code: 'STALE_LEASE' });
  const next = f.store.acceptMessage(f.scope, 'next', version.packageDigest, 'input'); f.store.nextMessage(second); f.store.finishTurn(second, next.id, 'interrupted');
  assert.equal(f.store.messages(f.scope)[1]?.failure, undefined); // Older callers remain compatible.
});

test('gateway diagnostics preserve only first exact active-message failure and reject late callback attribution', async t => {
  const f = await fixture(t), diagnostic = { stage: 'upstream', code: 'INFERENCE_VERIFICATION', status: 502 };
  const call = (messageId = f.message.id, value: unknown = diagnostic, lease = f.lease, identity = 'worker') => f.service.execute('gateway-failed', { lease, messageId, diagnostic: value }, identity);
  await assert.rejects(call(f.message.id, diagnostic, f.lease, 'foreign'), { code: 'WRONG_WORKER' });
  for (const change of [{ generation: 2 }, { tenantId: 'foreign' }, { epoch: 'other' }]) await assert.rejects(call(f.message.id, diagnostic, { ...f.lease, ...change }), { code: 'WORKER_ENROLLMENT_MISMATCH' });
  for (const value of [{ ...diagnostic, code: 'SECRET_SYNTHETIC' }, { ...diagnostic, message: 'SECRET_SYNTHETIC' }, { ...diagnostic, status: 200 }]) {
    await assert.rejects(call(f.message.id, value), { code: 'GATEWAY_DIAGNOSTIC' }); assert.equal(f.store.latestGatewayFailure(f.lease), undefined);
  }
  await call(); const first = f.store.latestGatewayFailure(f.lease);
  await call(f.message.id, { stage: 'upstream', code: 'INFERENCE_UPSTREAM', status: 503 });
  assert.deepEqual(f.store.latestGatewayFailure(f.lease), first);
  f.store.finishTurn(f.lease, f.message.id, 'interrupted');
  const checkpoint: CheckpointRef = { ...version, ...f.scope, generation: 1, id: 'snapshot', digest: 'sha256:' + 'c'.repeat(64), bytes: 1, createdAt: Date.now(), interrupted: true };
  f.store.beginCheckpoint(f.lease); f.store.commitCheckpoint(f.lease, checkpoint);
  const next = f.store.acceptMessage(f.scope, 'second', version.packageDigest, 'input'); f.store.nextMessage(f.lease);
  await assert.rejects(call(), { code: 'NO_ACTIVE_TURN' });
  assert.equal(f.store.messages(f.scope)[1]?.gatewayFailure, undefined);
  await call(next.id); assert.equal(f.store.latestGatewayFailure(f.lease)?.messageId, next.id);
  f.store.checkpointFailed(f.lease); await assert.rejects(call(next.id), { code: 'WORKER_QUARANTINED' });
  assert.throws(() => f.store.latestGatewayFailure({ ...f.lease, tenantId: 'foreign' }), { code: 'WORKER_ENROLLMENT_MISMATCH' });
  f.store.beginDeletion(f.scope); await assert.rejects(call(next.id), { code: 'THREAD_DELETED' });
  f.store.recordWorkerDestroyed(f.lease.workerId); f.store.completeDeletion(f.scope);
  assert.equal(f.store.latestGatewayFailure(f.lease), undefined);
});

test('existing database without diagnostic table migrates without inventing legacy failure reasons', async t => {
  const f = await fixture(t); f.store.finishTurn(f.lease, f.message.id, 'interrupted'); f.reopen(true);
  assert.equal(f.store.messages(f.scope)[0]?.status, 'interrupted'); assert.equal(f.store.messages(f.scope)[0]?.failure, undefined);
  assert.equal(f.store.latestTurnFailure(f.lease), undefined);
  assert.equal(f.store.latestGatewayFailure(f.lease), undefined);
  f.store.beginDeletion(f.scope); f.store.recordWorkerDestroyed(f.lease.workerId); f.store.completeDeletion(f.scope);
  assert.equal(f.store.getThread(f.scope).status, 'deleted');
});

test('diagnostic vocabulary never retains arbitrary codes, getters, messages or causes', () => {
  const secret = 'SECRET_SYNTHETIC';
  for (const error of [new Error(secret), { code: secret }, { code: 'RUNTIME_TURN_' + secret }, { get code() { throw new Error(secret); } }]) {
    assert.deepEqual(turnFailureDiagnostic('runtime', error), { stage: 'runtime', code: 'UNKNOWN' });
  }
  assert.deepEqual(turnFailureDiagnostic('authorize', new DOMException(secret, 'AbortError')), { stage: 'authorize', code: 'OPERATION_CANCELLED' });
  assert.throws(() => validateTurnFailureDiagnostic({ stage: 'wait', code: 'OPERATION_TIMEOUT', cause: secret }), { code: 'TURN_DIAGNOSTIC' });
});
