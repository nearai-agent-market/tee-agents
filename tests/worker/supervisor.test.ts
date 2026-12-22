import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkerSupervisor } from '../../src/worker/supervisor.ts';
import type { SupervisorOptions } from '../../src/worker/supervisor.ts';
import type { CheckpointRef } from '../../src/core/contracts.ts';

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
