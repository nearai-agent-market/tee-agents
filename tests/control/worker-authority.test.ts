import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckpointRef, Lease, RuntimeVersion } from '../../src/core/contracts.ts';
import type { BackupReceipt } from '../../src/backup/restic.ts';
import { ControlStore } from '../../src/control/store.ts';
import { ThreadContentStore, ThreadLocks } from '../../src/control/content.ts';
import { WorkerAuthorityService } from '../../src/control/worker-authority.ts';
const version: RuntimeVersion = { packageDigest: `sha256:${'a'.repeat(64)}`, imageDigest: `sha256:${'b'.repeat(64)}`, runtimeVersion: '2.6.7', stateFormat: 1 };
async function fixture(t: TestContext, verify?: (lease: Lease, checkpoint: CheckpointRef, receipt: BackupReceipt) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'tee-authority-'));
  const store = new ControlStore({ path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'local' });
  const content = new ThreadContentStore(join(directory, 'content'));
  const scope = store.createThread('tenant', store.createDeployment('tenant', version, 'manifest'));
  store.registerReadyWorker({ workerId: 'worker', endpoint: 'http://127.0.0.1:1234', evidenceRef: 'synthetic', validUntil: Date.now() + 300_000, mode: 'local' });
  const lease = store.allocate(scope);
  let verifications = 0;
  const service = new WorkerAuthorityService({ store, content, locks: new ThreadLocks(), authenticateWorker: async () => 'worker', verifyBackup: async (...args) => { verifications++; await verify?.(...args); } });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const checkpoint: CheckpointRef = { tenantId: lease.tenantId, threadId: lease.threadId, generation: lease.generation, ...version, id: 'snapshot', digest: `sha256:${'c'.repeat(64)}`, bytes: 42, createdAt: Date.now(), interrupted: false };
  const receipt: BackupReceipt = { tenantId: lease.tenantId, threadId: lease.threadId, snapshotId: 'd'.repeat(64), sourcePath: '/private/snapshot', format: 1 };
  return { store, content, lease, checkpoint, receipt, service, get verifications() { return verifications; } };
}
test('supervisor callbacks persist output and independently verify backup before committing a turn', async t => {
  const f = await fixture(t), run = (action: Parameters<typeof f.service.execute>[0], fields = {}) => f.service.execute(action, { lease: f.lease, ...fields }, 'worker');
  const message = f.store.acceptMessage(f.lease, 'message', version.packageDigest, 'input'); f.store.nextMessage(f.lease);
  await assert.rejects(run('turn-settled', { messageId: message.id, interrupted: false }), { code: 'OUTPUT_REQUIRED' });
  await run('record-output', { messageId: message.id, output: { text: 'synthetic result' } });
  await run('turn-settled', { messageId: message.id, interrupted: false }); await run('begin-checkpoint');
  await assert.rejects(run('commit-checkpoint', { checkpoint: f.checkpoint }), { code: 'BACKUP_RECEIPT_MISSING' });
  await run('backup-put', { checkpoint: f.checkpoint, receipt: f.receipt });
  await run('before-checkpoint-commit', { checkpoint: f.checkpoint }); await run('commit-checkpoint', { checkpoint: f.checkpoint });
  assert.equal(f.verifications, 3); f.store.assertCommittedTurn(f.lease, message.id, f.checkpoint);
  const ref = f.store.messages(f.lease)[0]!.outputRef!;
  assert.deepEqual(JSON.parse((await f.content.read(f.lease, ref)).toString()), { text: 'synthetic result' });
});
test('callbacks reject foreign identity, lease scope, enrollment pins and agent capabilities', async t => {
  const f = await fixture(t);
  await assert.rejects(f.service.execute('assert-lease', { lease: f.lease }, 'other-worker'), { code: 'WRONG_WORKER' });
  await assert.rejects(f.service.execute('assert-lease', { lease: { ...f.lease, tenantId: 'other' } }, 'worker'), { code: 'WORKER_ENROLLMENT_MISMATCH' });
  await assert.rejects(f.service.execute('assert-lease', { lease: f.lease, authorization: 'injected' }, 'worker'), { code: 'AUTHORITY_REQUEST' });
  const enrollment = { operationId: 'enroll', lease: f.lease, version, manifestRef: 'manifest' };
  await f.service.execute('assert-enrollment', { lease: f.lease, enrollment }, 'worker');
  await assert.rejects(f.service.execute('assert-enrollment', { lease: f.lease, enrollment: { ...enrollment, manifestRef: 'other' } }, 'worker'), { code: 'ENROLLMENT_MISMATCH' });
  const token = f.store.issueCapability(f.lease, 'inference', 30_000);
  await assert.rejects(f.service.execute('authorize', { lease: f.lease, token, rpcAction: 'turn' }, 'worker'), { code: 'UNAUTHORIZED' });
});
test('backup failure and deletion during verification never admit a checkpoint receipt', async t => {
  const bad = await fixture(t, async () => { throw new Error('synthetic private verifier detail'); });
  bad.store.beginCheckpoint(bad.lease);
  await assert.rejects(bad.service.execute('backup-put', { lease: bad.lease, checkpoint: bad.checkpoint, receipt: bad.receipt }, 'worker'), error => {
    assert.equal((error as Error).message.includes('private verifier'), false); return (error as { code?: string }).code === 'BACKUP_UNVERIFIED';
  });
  assert.throws(() => bad.store.getBackupReceipt(bad.checkpoint), { code: 'BACKUP_RECEIPT_MISSING' });
  assert.equal(bad.store.workerStatus('worker'), 'leased');
  let revoke = () => {};
  const raced = await fixture(t, async () => revoke()); revoke = () => { raced.store.beginDeletion(raced.lease); };
  raced.store.beginCheckpoint(raced.lease);
  await assert.rejects(raced.service.execute('backup-put', { lease: raced.lease, checkpoint: raced.checkpoint, receipt: raced.receipt }, 'worker'), { code: 'THREAD_DELETED' });
  assert.equal(raced.store.getThread(raced.lease).checkpointId, null);
});
test('quarantine closes all active callbacks but terminal postconditions use immutable worker binding', async t => {
  const f = await fixture(t);
  await f.service.execute('checkpoint-failed', { lease: f.lease }, 'worker');
  await assert.rejects(f.service.execute('assert-lease', { lease: f.lease }, 'worker'), { code: 'WORKER_QUARANTINED' });
  await assert.rejects(f.service.execute('record-output', { lease: f.lease, messageId: 'message', output: {} }, 'worker'), { code: 'WORKER_QUARANTINED' });
  f.store.beginDeletion(f.lease); await f.service.execute('assert-deleted', { lease: f.lease }, 'worker');
  await assert.rejects(f.service.execute('assert-deleted', { lease: { ...f.lease, generation: 2 } }, 'worker'), { code: 'WORKER_ENROLLMENT_MISMATCH' });
});

test('checkpoint failure callbacks require exact supervisor lease and finite diagnostics', async t => {
  const f = await fixture(t), diagnostic = { stage: 'backup', code: 'BACKUP_UNVERIFIED' };
  for (const value of [{ ...diagnostic, code: 'BACKUP_SECRET_SYNTHETIC' }, { ...diagnostic, detail: 'private' }]) {
    await assert.rejects(f.service.execute('checkpoint-failed', { lease: f.lease, diagnostic: value }, 'worker'), { code: 'CHECKPOINT_DIAGNOSTIC' });
    assert.equal(f.store.checkpointFailure(f.lease), undefined); assert.equal(f.store.workerStatus('worker'), 'leased');
  }
  await assert.rejects(f.service.execute('checkpoint-failed', { lease: f.lease, diagnostic }, 'other'), { code: 'WRONG_WORKER' });
  await assert.rejects(f.service.execute('checkpoint-failed', { lease: { ...f.lease, generation: 2 }, diagnostic }, 'worker'), { code: 'WORKER_ENROLLMENT_MISMATCH' });
  await f.service.execute('checkpoint-failed', { lease: f.lease, diagnostic }, 'worker');
  const recorded = f.store.checkpointFailure(f.lease); assert(recorded); assert.deepEqual({ stage: recorded.stage, code: recorded.code }, diagnostic);
  await f.service.execute('checkpoint-failed', { lease: f.lease }, 'worker'); assert.deepEqual(f.store.checkpointFailure(f.lease), recorded);
  f.store.beginDeletion(f.lease); await assert.rejects(f.service.execute('checkpoint-failed', { lease: f.lease, diagnostic }, 'worker'), { code: 'THREAD_DELETED' });
});
test('suspension callbacks revoke active authority and keep only exact terminal confirmation', async t => {
  const f = await fixture(t), run = (action: Parameters<typeof f.service.execute>[0], fields = {}) => f.service.execute(action, { lease: f.lease, ...fields }, 'worker');
  await run('begin-checkpoint'); await run('backup-put', { checkpoint: f.checkpoint, receipt: f.receipt }); await run('commit-checkpoint', { checkpoint: f.checkpoint });
  await run('finish-suspend', { checkpointId: f.checkpoint.id }); await run('assert-suspended', { checkpoint: f.checkpoint });
  await assert.rejects(run('assert-lease'), { code: 'STALE_LEASE' });
  await assert.rejects(run('assert-suspended', { checkpoint: { ...f.checkpoint, bytes: 43 } }), { code: 'SUSPENSION_UNCONFIRMED' });
});
test('supervisor can renew only active inference or assignment-bound Market capabilities', async t => {
  const f = await fixture(t), run = (purpose: string, lease = f.lease) => f.service.execute('gateway-capability', { lease, purpose }, 'worker');
  const inference = await run('inference');
  assert.equal(f.store.authenticateCapability(inference.capability!, 'inference').lease.workerId, f.lease.workerId);
  assert.throws(() => f.store.authenticateCapability(inference.capability!, 'market'), { code: 'UNAUTHORIZED' });
  await assert.rejects(run('worker'), { code: 'CAPABILITY_PURPOSE' });
  await assert.rejects(run('market'), { code: 'ASSIGNMENT_REQUIRED' });
  await assert.rejects(run('inference', { ...f.lease, threadId: 'foreign' }), { code: 'WORKER_ENROLLMENT_MISMATCH' });
  f.store.bindAssignment(f.lease, 'assignment'); const market = await run('market');
  assert.equal(f.store.authenticateCapability(market.capability!, 'market').assignmentId, 'assignment');
  f.store.beginDeletion(f.lease);
  await assert.rejects(run('inference'), { code: 'THREAD_DELETED' });
  assert.throws(() => f.store.authenticateCapability(inference.capability!, 'inference'), { code: 'UNAUTHORIZED' });
});
