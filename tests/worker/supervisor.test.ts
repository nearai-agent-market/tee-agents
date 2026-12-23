import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkerSupervisor } from '../../src/worker/supervisor.ts';
import type { SupervisorOptions } from '../../src/worker/supervisor.ts';
import type { CheckpointRef } from '../../src/core/contracts.ts';
import { PlatformError } from '../../src/core/errors.ts';
import { checkpointFailureDiagnostic, validateCheckpointFailureDiagnostic, type CheckpointFailureDiagnostic, type CheckpointFailureStage } from '../../src/worker/checkpoint-diagnostics.ts';

function fixture(fail?: string) {
  const events: string[] = [];
  const action = async (name: string) => { events.push(name); if (name === fail) throw new Error(`failed ${name}`); };
  const lease = { tenantId: 'tenant', threadId: 'thread', workerId: 'worker', generation: 1, epoch: 'epoch', expiresAt: Date.now() + 60_000 };
  const version = { packageDigest: 'package', runtimeVersion: '2.6.7', stateFormat: 1 as const, imageDigest: 'image' };
  const ref: CheckpointRef = { tenantId: lease.tenantId, threadId: lease.threadId, id: 'checkpoint', digest: 'digest', bytes: 42, createdAt: 1, generation: 1, interrupted: false, ...version };
  const options: SupervisorOptions = {
    lease, version, roots: [], guard: { signal: new AbortController().signal, assertActive: async () => {} },
    runtime: { start: async () => action('start'), runTurn: async () => action('turn'), quiesce: async () => action('quiesce'), stop: async () => action('stop') },
    provider: { mode: 'local', provision: async () => ({ workerId: 'worker' }), destroy: async () => action('destroy') },
    checkpoints: {
      capture: async request => { await action('capture'); return { ...ref, interrupted: request.interrupted }; },
      restore: async () => { await action('restore'); return { format: 1, checkpoint: ref, roots: [], files: [], directories: [] }; },
      removeThread: async () => action('removeThread'),
    },
    lifecycle: {
      beginCheckpoint: async () => action('begin'), commitCheckpoint: async () => action('commit'),
      finishSuspend: async () => action('suspend'), recordWorkerDestroyed: async () => action('destroyed'),
      turnSettled: async () => action('settled'),
    },
  };
  return { events, options, supervisor: new WorkerSupervisor(options) };
}

test('every successful turn quiesces, captures, commits and restarts on the same worker', async () => {
  const f = fixture(); await f.supervisor.start();
  await f.supervisor.runTurn('msg_one', 'hello');
  assert.deepEqual(f.events, ['start', 'turn', 'settled', 'begin', 'quiesce', 'capture', 'commit', 'start']);
  assert.equal(f.supervisor.phase, 'ready'); assert.ok(f.supervisor.checkpoint);
});

test('suspend destroys only after durable capture and authoritative commit', async () => {
  const f = fixture(); await f.supervisor.start(); await f.supervisor.suspend();
  assert.deepEqual(f.events, ['start', 'begin', 'quiesce', 'capture', 'commit', 'suspend', 'destroy', 'destroyed']);
  assert.equal(f.supervisor.phase, 'suspended');
});

for (const stage of ['quiesce', 'capture', 'commit', 'suspend']) test(`failure at ${stage} preserves worker and prevents normal deletion`, async () => {
  const f = fixture(stage); await f.supervisor.start();
  await assert.rejects(f.supervisor.suspend(), new RegExp(`failed ${stage}`));
  assert.equal(f.supervisor.phase, 'quarantined'); assert.equal(f.events.includes('destroy'), false);
});

test('failed turn receives an interrupted checkpoint and error remains visible', async () => {
  const f = fixture('turn'); await f.supervisor.start();
  await assert.rejects(f.supervisor.runTurn('msg_one', 'hello'), /failed turn/);
  assert.equal(f.supervisor.checkpoint?.interrupted, true);
  assert.equal(f.supervisor.phase, 'ready'); assert.equal(f.events.includes('destroy'), false);
});

test('concurrent turn or suspension cannot pass active-work admission', async () => {
  const f = fixture(); let finish: (() => void) | undefined;
  f.options.runtime.runTurn = async () => new Promise(resolve => { finish = resolve; });
  await f.supervisor.start(); const turn = f.supervisor.runTurn('msg_one', 'hello');
  await assert.rejects(f.supervisor.suspend(), { code: 'WORKER_BUSY' });
  await assert.rejects(f.supervisor.runTurn('msg_two', 'world'), { code: 'WORKER_BUSY' });
  while (!finish) await new Promise(resolve => setImmediate(resolve));
  finish(); await turn;
});

test('lease revocation after capture prevents commit, restart and deletion', async () => {
  const f = fixture(); let stale = false;
  const capture = f.options.checkpoints.capture;
  f.options.checkpoints.capture = async request => { const ref = await capture(request); stale = true; return ref; };
  f.options.guard.assertActive = async () => { if (stale) throw new Error('stale'); };
  await f.supervisor.start(); await assert.rejects(f.supervisor.suspend(), /stale/);
  assert.equal(f.events.includes('commit'), false); assert.equal(f.events.includes('destroy'), false);
  assert.equal(f.supervisor.phase, 'quarantined');
});

for (const stage of ['begin', 'quiesce', 'capture', 'backup', 'commit', 'restart', 'suspend'] as const) test(`checkpoint failure records trusted ${stage} before quarantine without replay or deletion`, async () => {
  const f = fixture(); await f.supervisor.start();
  const diagnostics: CheckpointFailureDiagnostic[] = [];
  f.options.lifecycle.checkpointFailed = async (_lease, diagnostic) => {
    assert.equal(f.supervisor.phase, 'checkpointing'); assert(diagnostic); diagnostics.push(diagnostic);
  };
  const fail = async () => { throw new PlatformError('RUNTIME_STOP_FORCED', 'synthetic secret that must never be copied'); };
  if (stage === 'begin') f.options.lifecycle.beginCheckpoint = fail;
  if (stage === 'quiesce') f.options.runtime.quiesce = fail;
  if (stage === 'capture') f.options.checkpoints.capture = fail;
  if (stage === 'backup') f.options.lifecycle.beforeCheckpointCommit = fail;
  if (stage === 'commit') f.options.lifecycle.commitCheckpoint = fail;
  if (stage === 'restart') f.options.runtime.start = fail;
  if (stage === 'suspend') f.options.lifecycle.finishSuspend = fail;
  await assert.rejects(stage === 'restart' ? f.supervisor.runTurn('message', 'synthetic input') : f.supervisor.suspend(), { code: 'RUNTIME_STOP_FORCED' });
  assert.deepEqual(diagnostics, [{ stage, code: 'RUNTIME_STOP_FORCED' }]);
  assert.equal(f.supervisor.phase, 'quarantined'); assert.equal(f.events.includes('destroy'), false);
  assert.equal(JSON.stringify(diagnostics).includes('synthetic secret'), false);
});

test('checkpoint diagnostics redact arbitrary exceptions and reject extra remote fields', () => {
  const secret = 'AWS_SECRET_ACCESS_KEY_SYNTHETIC_VALUE';
  for (const error of [new Error(secret), { code: secret }, { code: 'BACKUP_FAILED_' + secret }, { get code() { throw new Error(secret); } }]) {
    assert.deepEqual(checkpointFailureDiagnostic('capture', error), { stage: 'capture', code: 'UNKNOWN' });
  }
  assert.deepEqual(checkpointFailureDiagnostic('quiesce', new DOMException('private URL', 'TimeoutError')), { stage: 'quiesce', code: 'OPERATION_TIMEOUT' });
  for (const value of [{ stage: 'capture', code: secret }, { stage: secret, code: 'UNKNOWN' }, { stage: 'capture', code: 'UNKNOWN', message: secret }, null]) {
    assert.throws(() => validateCheckpointFailureDiagnostic(value), { code: 'CHECKPOINT_DIAGNOSTIC' });
  }
});

test('failed settlement records begin diagnostic while preserving the original error', async () => {
  const f = fixture(), diagnostics: { stage: CheckpointFailureStage; code: string }[] = [];
  await f.supervisor.start();
  f.options.lifecycle.turnSettled = async () => { throw new PlatformError('AUTHORITY_UNCERTAIN', 'synthetic private callback'); };
  f.options.lifecycle.checkpointFailed = async (_lease, diagnostic) => { if (diagnostic) diagnostics.push(diagnostic); };
  await assert.rejects(f.supervisor.runTurn('message', 'synthetic input'), { code: 'AUTHORITY_UNCERTAIN' });
  assert.deepEqual(diagnostics, [{ stage: 'begin', code: 'AUTHORITY_UNCERTAIN' }]); assert.equal(f.events.includes('capture'), false);
});
