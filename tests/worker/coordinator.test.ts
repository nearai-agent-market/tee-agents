import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlStore } from '../../src/control/store.ts';
import { ThreadContentStore } from '../../src/control/content.ts';
import { FileCheckpointStore } from '../../src/storage/checkpoints.ts';
import type { OperationGuard, RuntimeVersion } from '../../src/core/contracts.ts';
import { ThreadRunner } from '../../src/worker/coordinator.ts';
import type { ThreadRunnerOptions, WorkerContext, WorkerResources } from '../../src/worker/coordinator.ts';

const version: RuntimeVersion = { packageDigest: `sha256:${'a'.repeat(64)}`, imageDigest: `sha256:${'b'.repeat(64)}`, runtimeVersion: '2.6.7', stateFormat: 1 };
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }

test('direct local cleanup preserves a tombstoned unresolved effect before runtime, provider or content cleanup', async t => {
  const f = await fixture(t); f.worker('worker-effect'); const lease = f.store.allocate(f.scope); f.store.bindAssignment(f.scope, 'assignment-effect');
  const intent = f.store.prepareOutbox(lease, 'submit', 'effect', 'payload-effect'); f.store.transitionOutbox(lease, intent.id, 'sending');
  f.store.authority.tombstone(f.scope); f.reopen();
  await assert.rejects(f.runner().removeContent(f.scope, lease.workerId), { code: 'DELETION_RECONCILIATION_REQUIRED' });
  assert.deepEqual(f.events, []); assert.equal(f.store.outboxStatus(f.scope, intent.id), 'sending');
});

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tee-coordinator-'));
  let now = 1000;
  const storeOptions = { path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'local' as const, clock: { now: () => now } };
  let store = new ControlStore(storeOptions);
  const scope = store.createThread('tenant-a', store.createDeployment('tenant-a', version, 'manifest-a'));
  const content = new ThreadContentStore(join(directory, 'content'));
  const checkpoints = new FileCheckpointStore(join(directory, 'checkpoints'));
  const events: string[] = [];
  const turns: { id: string; text: string; worker: string }[] = [];
  const runners: ThreadRunner[] = [];
  const contexts: WorkerContext[] = [];
  let hook: ((text: string, guard: OperationGuard) => Promise<void>) | undefined;
  const createWorker = async (context: WorkerContext): Promise<WorkerResources> => {
    contexts.push(context); events.push(`factory:${context.lease.workerId}`);
    const root = join(directory, 'workers', context.lease.workerId);
    const roots = [{ name: 'workspace' as const, directory: join(root, 'workspace') }, { name: 'opencode-data' as const, directory: join(root, 'data') }];
    for (const root of roots) await mkdir(root.directory, { recursive: true });
    const state = join(roots[0]!.directory, 'conversation.txt');
    let transcript = '';
    return {
      roots,
      runtime: {
        start: async () => { events.push('start'); transcript = await readFile(state, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; }); },
        runTurn: async (id, text, guard) => {
          turns.push({ id, text, worker: context.lease.workerId }); events.push(`turn:${text}`);
          await hook?.(text, guard); await guard.assertActive();
          transcript += `${text}\n`; await writeFile(state, transcript);
        },
        quiesce: async () => { events.push('quiesce'); },
        stop: async () => { events.push('stop'); },
      },
      collectOutput: async guard => { await guard.assertActive(); events.push('output'); return { transcript }; },
    };
  };
  const provider = { mode: 'local' as const, provision: async () => { throw new Error('provision is pool-owned'); }, destroy: async (id: string) => { events.push(`destroy:${id}`); } };
  const options = (): ThreadRunnerOptions => ({
    store, content, checkpoints, provider, createWorker,
    removeWorkerState: async () => { events.push('remove-state'); await rm(join(directory, 'workers'), { recursive: true, force: true }); },
    onOutput: async (lease, id, output) => { const blob = await content.put(lease, Buffer.from(JSON.stringify(output))); store.recordOutput(lease, id, blob.ref); },
  });
  t.after(async () => { for (const runner of runners) await runner.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  return {
    get store() { return store; }, scope, directory, content, checkpoints, events, turns, contexts, options,
    runner(overrides: Partial<ThreadRunnerOptions> = {}) { const runner = new ThreadRunner({ ...options(), ...overrides }); runners.push(runner); return runner; },
    worker(id: string) { store.registerReadyWorker({ workerId: id, endpoint: 'http://127.0.0.1:1234', evidenceRef: 'local-fixture', validUntil: now + 1_000_000, mode: 'local' }); },
    async persist(key: string, text: string) { const blob = await content.put(scope, Buffer.from(text)); return store.acceptMessage(scope, key, blob.digest, blob.ref); },
    advance(ms: number) { now += ms; },
    reopen() { store.close(); store = new ControlStore(storeOptions); },
    turnHook(next: typeof hook) { hook = next; },
  };
}

test('durable acceptance precedes dispatch; concurrent dispatch is sequential and output is hidden until checkpoint commit', async t => {
  const f = await fixture(t); f.worker('worker-a');
  const entered = deferred(), release = deferred();
  f.turnHook(async text => { if (text === 'one') { entered.resolve(); await release.promise; } });
  const runner = f.runner({ beforeCheckpointCommit: async (_lease, ref) => {
    assert.match(ref.digest, /^sha256:[a-f0-9]{64}$/);
    assert.equal(f.store.messages(f.scope).find(message => message.status === 'awaiting_checkpoint')?.outputRef, undefined);
    f.events.push('backup');
  } });
  const accepted = await runner.accept(f.scope, 'request-one', 'one');
  assert.equal(accepted.status, 'accepted'); assert.equal(f.contexts.length, 0);
  const first = runner.dispatch(f.scope); await entered.promise;
  await f.persist('request-two', 'two');
  const simultaneous = runner.dispatch(f.scope);
  release.resolve(); await Promise.all([first, simultaneous]);
  assert.deepEqual(f.turns.map(turn => turn.text), ['one', 'two']);
  assert.equal(f.contexts.length, 1);
  assert.ok(f.store.messages(f.scope).every(message => message.status === 'completed' && message.outputRef));
  assert.equal(f.events.filter(event => event === 'backup').length, 2);
  assert.equal(f.store.getThread(f.scope).activeOperations, 0);
  assert.equal(f.store.getThread(f.scope).needsCheckpoint, false);
  const duplicate = await runner.accept(f.scope, 'request-one', 'one');
  assert.equal(duplicate.duplicate, true);
  await runner.dispatch(f.scope); assert.equal(f.turns.length, 2);
});

test('suspend commits before destruction and a fresh worker restores the committed conversation', async t => {
  const f = await fixture(t); f.worker('worker-a'); f.worker('worker-b');
  const runner = f.runner(); await f.persist('request-one', 'one'); await runner.dispatch(f.scope);
  await runner.suspend(f.scope);
  assert.equal(f.store.getThread(f.scope).status, 'suspended');
  assert.equal(f.store.workerStatus('worker-a'), 'destroyed');
  const prior = f.store.latestCheckpoint(f.scope)!;
  await f.persist('request-two', 'two'); await runner.dispatch(f.scope);
  assert.equal(f.contexts[1]!.lease.generation, prior.generation + 1);
  assert.equal(f.turns[1]!.worker, 'worker-b');
  const outputRef = f.store.messages(f.scope)[1]!.outputRef!;
  assert.deepEqual(JSON.parse((await f.content.read(f.scope, outputRef)).toString()), { transcript: 'one\ntwo\n' });
});

test('backup failure keeps the completed turn unacknowledged and never destroys or restarts its worker', async t => {
  const f = await fixture(t); f.worker('worker-a');
  const runner = f.runner({ beforeCheckpointCommit: async () => { throw new Error('independent backup unavailable'); } });
  await f.persist('request-one', 'one');
  await assert.rejects(runner.dispatch(f.scope), /backup unavailable/);
  assert.equal(f.store.messages(f.scope)[0]!.status, 'awaiting_checkpoint');
  assert.equal(f.store.messages(f.scope)[0]!.outputRef, undefined);
  assert.equal(f.store.latestCheckpoint(f.scope), undefined);
  assert.equal(f.store.workerStatus('worker-a'), 'quarantined');
  assert.equal(f.events.filter(event => event === 'start').length, 1);
  assert.equal(f.events.some(event => event.startsWith('destroy:')), false);
});

test('reopened control metadata preserves uncertain state and queued work after lease expiry', async t => {
  const f = await fixture(t); f.worker('worker-a'); f.worker('worker-b');
  const first = await f.persist('request-one', 'uncertain');
  const old = f.store.allocate(f.scope, 1000); assert.equal(f.store.nextMessage(old)!.id, first.id);
  await f.persist('request-two', 'queued'); f.reopen();
  const runner = f.runner();
  await assert.rejects(runner.dispatch(f.scope), { code: 'RECOVERY_REQUIRED' });
  assert.equal(f.contexts.length, 0);
  f.advance(1001); f.store.expireLeases();
  await assert.rejects(runner.dispatch(f.scope), { code: 'CHECKPOINT_RECOVERY_REQUIRED' });
  assert.deepEqual(f.turns, []); assert.equal(f.contexts.length, 0);
  assert.deepEqual(f.store.messages(f.scope).map(message => message.status), ['interrupted', 'accepted']);
  assert.equal(f.store.getThread(f.scope).generation, old.generation);
  assert.equal(f.store.getThread(f.scope).needsCheckpoint, true);
  assert.equal(f.store.workerStatus('worker-a'), 'quarantined');
  assert.equal(f.store.workerStatus('worker-b'), 'ready');
  assert.equal(f.events.some(event => event.startsWith('destroy:')), false);
});

test('lease revocation during a turn fences output, checkpoint commit and automatic deletion', async t => {
  const f = await fixture(t); f.worker('worker-a');
  const entered = deferred(), release = deferred();
  f.turnHook(async () => { entered.resolve(); await release.promise; });
  const runner = f.runner(); await f.persist('request-one', 'one');
  const dispatched = assert.rejects(runner.dispatch(f.scope), { code: 'STALE_LEASE' });
  await entered.promise; f.advance(60_001); f.store.expireLeases(); release.resolve(); await dispatched;
  assert.equal(f.store.messages(f.scope)[0]!.status, 'interrupted');
  assert.equal(f.store.latestCheckpoint(f.scope), undefined);
  assert.equal(f.events.includes('output'), false);
  assert.equal(f.events.some(event => event.startsWith('destroy:')), false);
});

test('terminal deletion cancels an active turn before removing its worker and all scoped state', async t => {
  const f = await fixture(t); f.worker('worker-a');
  const entered = deferred();
  f.turnHook(async (_text, guard) => { entered.resolve(); await new Promise<void>((_resolve, reject) => { guard.signal.addEventListener('abort', () => reject(guard.signal.reason), { once: true }); }); });
  const runner = f.runner(); await f.persist('request-one', 'one');
  const dispatched = assert.rejects(runner.dispatch(f.scope), { code: 'THREAD_DELETED' });
  await entered.promise; await runner.delete(f.scope); await dispatched;
  assert.equal(f.store.getThread(f.scope).status, 'deleted');
  assert.equal(f.store.workerStatus('worker-a'), 'destroyed');
  assert.ok(f.events.indexOf('stop') < f.events.indexOf('destroy:worker-a'));
  assert.ok(f.events.indexOf('destroy:worker-a') < f.events.indexOf('remove-state'));
  await assert.rejects(runner.accept(f.scope, 'late', 'late'), { code: 'THREAD_DELETED' });
  assert.equal(f.store.latestCheckpoint(f.scope), undefined);
});

test('failed terminal cleanup remains durably deleting and a retry finishes without replaying work', async t => {
  const f = await fixture(t); f.worker('worker-a'); const runner = f.runner({ removeWorkerState: async () => { throw new Error('cleanup failed'); } });
  await runner.resume(f.scope);
  await assert.rejects(runner.delete(f.scope), /cleanup failed/);
  assert.equal(f.store.getThread(f.scope).status, 'deleting'); assert.ok(f.store.authority.contains(f.scope));
  const retry = f.runner(); await retry.delete(f.scope);
  assert.equal(f.store.getThread(f.scope).status, 'deleted');
  assert.equal(f.events.filter(event => event === 'destroy:worker-a').length, 1);
});

test('missing runtime adapters fail explicitly, and empty dispatch never consumes ready capacity', async t => {
  const f = await fixture(t); f.worker('worker-a');
  assert.throws(() => new ThreadRunner({ ...f.options(), createWorker: undefined } as unknown as ThreadRunnerOptions), { code: 'RUNTIME_UNAVAILABLE' });
  const runner = f.runner(); await runner.dispatch(f.scope);
  assert.equal(f.store.workerStatus('worker-a'), 'ready'); assert.equal(f.contexts.length, 0);
  const unavailable = f.runner({ createWorker: async () => { throw new Error('worker connection unavailable'); } });
  await f.persist('request-one', 'one');
  await assert.rejects(unavailable.dispatch(f.scope), /connection unavailable/);
  assert.equal(f.store.messages(f.scope)[0]!.status, 'accepted');
  assert.equal(f.turns.length, 0);
});

test('terminal deletion also destroys quarantined workers from prior lease generations', async t => {
  const f = await fixture(t); f.worker('worker-a'); f.worker('worker-b');
  f.store.allocate(f.scope, 1000); f.advance(1001); f.store.expireLeases();
  const runner = f.runner(); await f.persist('request-one', 'one'); await runner.dispatch(f.scope);
  assert.deepEqual(f.store.workersForThread(f.scope).sort(), ['worker-a', 'worker-b']);
  await runner.delete(f.scope);
  assert.equal(f.store.getThread(f.scope).status, 'deleted');
  assert.ok(['worker-a', 'worker-b'].every(id => f.store.workerStatus(id) === 'destroyed'));
  assert.deepEqual(f.events.filter(event => event.startsWith('destroy:')).sort(), ['destroy:worker-a', 'destroy:worker-b']);
});

test('failed output persistence fences the worker without exposing or replaying its response', async t => {
  const f = await fixture(t); f.worker('worker-a');
  const runner = f.runner({ onOutput: async () => { throw new Error('output store unavailable'); } });
  await f.persist('request-one', 'one');
  await assert.rejects(runner.dispatch(f.scope), /output store unavailable/);
  assert.equal(f.store.messages(f.scope)[0]!.status, 'inflight');
  assert.equal(f.store.messages(f.scope)[0]!.outputRef, undefined);
  assert.equal(f.store.workerStatus('worker-a'), 'quarantined');
  assert.equal(f.contexts[0]!.guard.signal.aborted, true);
  await assert.rejects(runner.resume(f.scope), /output store unavailable/);
  assert.equal(f.turns.length, 1);
});

test('conflicting idempotency content is rejected before retaining its plaintext blob', async t => {
  const f = await fixture(t); const runner = f.runner();
  await runner.accept(f.scope, 'same-request', 'accepted');
  const directory = join(f.directory, 'content', f.scope.tenantId, f.scope.threadId);
  const before = await readdir(directory);
  await assert.rejects(runner.accept(f.scope, 'same-request', 'rejected private text'), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.deepEqual(await readdir(directory), before);
});
