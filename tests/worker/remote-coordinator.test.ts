import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlStore } from '../../src/control/store.ts';
import { ThreadContentStore, ThreadLocks } from '../../src/control/content.ts';
import { FileCheckpointStore } from '../../src/storage/checkpoints.ts';
import type { CheckpointRef, Lease, OperationGuard, RuntimeVersion, ThreadScope } from '../../src/core/contracts.ts';
import { invariant, PlatformError } from '../../src/core/errors.ts';
import { TurnFailureError } from '../../src/worker/turn-diagnostics.ts';
import type { WorkerContext } from '../../src/worker/coordinator.ts';
import { WorkerRpcService, type WorkerRpcAction, type WorkerRpcResult } from '../../src/worker/rpc.ts';
import { RemoteThreadRunner, type RemoteThreadRunnerOptions, type RemoteThreadClient } from '../../src/worker/remote-coordinator.ts';

const version: RuntimeVersion = { packageDigest: `sha256:${'a'.repeat(64)}`, imageDigest: `sha256:${'b'.repeat(64)}`, runtimeVersion: '2.6.7', stateFormat: 1 };
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }

test('direct remote cleanup preserves a tombstoned unresolved effect before transport or provider deletion', async t => {
  const f = await fixture(t); f.worker('worker-effect'); const lease = f.store.allocate(f.scope); f.store.bindAssignment(f.scope, 'assignment-effect');
  const intent = f.store.prepareOutbox(lease, 'submit', 'effect', 'payload-effect'); f.store.transitionOutbox(lease, intent.id, 'sending'); f.store.transitionOutbox(lease, intent.id, 'unknown');
  f.store.authority.tombstone(f.scope); f.reopen();
  await assert.rejects(f.runner().removeContent(f.scope, lease.workerId), { code: 'DELETION_RECONCILIATION_REQUIRED' });
  assert.deepEqual(f.events, []); assert.equal(f.store.outboxStatus(f.scope, intent.id), 'unknown');
});

/** Real metadata, checkpoint files and RPC service; transport and runtime are explicitly synthetic. */
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tee-remote-coordinator-'));
  let now = 1000;
  const storeOptions = { path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'local' as const, clock: { now: () => now } };
  let store = new ControlStore(storeOptions);
  const deployment = store.createDeployment('tenant-a', version, 'manifest-a');
  const scope = store.createThread('tenant-a', deployment);
  const content = new ThreadContentStore(join(directory, 'content'));
  const checkpoints = new FileCheckpointStore(join(directory, 'checkpoints'));
  const runners: RemoteThreadRunner[] = [], services = new Map<string, WorkerRpcService>();
  const contexts: WorkerContext[] = [], turns: { text: string; workerId: string }[] = [], events: string[] = [];
  let turnHook: ((text: string, guard: OperationGuard) => Promise<void>) | undefined;
  let afterRpc: ((action: WorkerRpcAction, result: WorkerRpcResult) => Promise<void>) | undefined;
  let beforeCommit: ((ref: CheckpointRef) => Promise<void>) | undefined;
  let failDestroy = false;
  const assertActive = async (lease: Lease) => {
    store.assertLease(lease);
    invariant(store.workerStatus(lease.workerId) === 'leased', 'WORKER_QUARANTINED', 'Worker is quarantined.');
  };
  const connect = async (context: WorkerContext): Promise<RemoteThreadClient> => {
    contexts.push(context);
    let service = services.get(context.lease.workerId);
    if (!service) {
      const root = join(directory, context.lease.workerId);
      await mkdir(root, { recursive: true });
      service = new WorkerRpcService({
        workerId: context.lease.workerId, journalDirectory: join(root, 'journal'),
        authorize: async () => {}, assertLease: assertActive,
        assertSuspended: async (lease, ref) => { store.assertSuspended(lease, ref); },
        assertDeleted: async lease => { store.assertDeletedWorker(lease); },
        assertEnrollment: async enrollment => {
          await assertActive(enrollment.lease);
          assert.deepEqual(enrollment.version, version);
          assert.deepEqual(enrollment.checkpoint, store.enrollmentCheckpoint(enrollment.lease));
        },
        createWorker: async current => {
          events.push(`start-runtime:${current.lease.workerId}`);
          const roots = [{ name: 'workspace' as const, directory: join(root, 'workspace') }, { name: 'opencode-data' as const, directory: join(root, 'data') }];
          for (const mutable of roots) await mkdir(mutable.directory, { recursive: true });
          const state = join(roots[0]!.directory, 'conversation.txt');
          let transcript = '';
          return {
            roots,
            runtime: {
              start: async () => { transcript = await readFile(state, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; }); },
              runTurn: async (_id, text, guard) => {
                turns.push({ text, workerId: current.lease.workerId });
                await turnHook?.(text, guard); await guard.assertActive();
                transcript += `${text}\n`; await writeFile(state, transcript);
              },
              quiesce: async () => {}, stop: async () => {},
            },
            collectOutput: async guard => { await guard.assertActive(); return { transcript }; },
          };
        },
        recordOutput: async (lease, id, output) => {
          await assertActive(lease);
          const saved = await content.put(lease, Buffer.from(JSON.stringify(output)));
          await assertActive(lease); store.recordOutput(lease, id, saved.ref);
        },
        stopAssignedRuntime: async () => {}, deleteSession: async () => {}, checkpoints,
        lifecycle: {
          beginCheckpoint: async lease => { await assertActive(lease); store.beginCheckpoint(lease); },
          beforeCheckpointCommit: async (_lease, ref) => beforeCommit?.(ref),
          commitCheckpoint: async (lease, ref) => { await assertActive(lease); store.commitCheckpoint(lease, ref); events.push(`commit:${lease.workerId}`); },
          finishSuspend: async (lease, id) => { await assertActive(lease); store.finishSuspend(lease, id); events.push(`suspended:${lease.workerId}`); },
          checkpointFailed: async (lease, diagnostic) => { store.checkpointFailed(lease, diagnostic); },
          turnSettled: async (lease, id, outcome) => { await assertActive(lease); store.finishTurn(lease, id, outcome.interrupted ? 'interrupted' : 'completed', outcome.diagnostic); },
          recordWorkerDestroyed: async () => { assert.fail('Remote worker must not own infrastructure destruction.'); },
        },
      });
      services.set(context.lease.workerId, service);
    }
    const execute = async (action: WorkerRpcAction, fields: Record<string, unknown>) => {
      const result = await service.execute(action, { ...fields, lease: context.lease }, 'synthetic-controller-token');
      await afterRpc?.(action, result); return result;
    };
    return {
      enroll: (operationId, pin, manifestRef, checkpoint) => execute('enroll', { operationId, version: pin, manifestRef, ...(checkpoint ? { checkpoint } : {}) }),
      turn: (messageId, text) => execute('turn', { operationId: messageId, messageId, text }),
      suspend: operationId => execute('suspend', { operationId }),
      close: () => { events.push(`close:${context.lease.workerId}`); },
    };
  };
  const options = (): RemoteThreadRunnerOptions => ({
    store, content, connect,
    provider: { mode: 'local', provision: async () => { throw new Error('Pool owned'); }, destroy: async id => { events.push(`destroy-attempt:${id}`); if (failDestroy) throw new Error('Destroy unavailable'); events.push(`destroy:${id}`); } },
    removeWorkerState: async () => { events.push('remove-state'); },
    removeCheckpoints: scope => checkpoints.removeThread(scope),
  });
  t.after(async () => {
    for (const runner of runners) await runner.close();
    for (const service of services.values()) await service.close();
    store.close(); await rm(directory, { recursive: true, force: true });
  });
  return {
    get store() { return store; }, scope, content, contexts, turns, events, services, options,
    runner(overrides: Partial<RemoteThreadRunnerOptions> = {}) { const runner = new RemoteThreadRunner({ ...options(), ...overrides }); runners.push(runner); return runner; },
    worker(id: string) { store.registerReadyWorker({ workerId: id, endpoint: 'http://127.0.0.1:1234', evidenceRef: 'synthetic-fixture', validUntil: now + 1_000_000, mode: 'local' }); },
    thread() { return store.createThread('tenant-a', deployment); },
    async persist(key: string, text: string, target: ThreadScope = scope) { const saved = await content.put(target, Buffer.from(text)); return store.acceptMessage(target, key, saved.digest, saved.ref); },
    advance(ms: number) { now += ms; },
    reopen() { store.close(); store = new ControlStore(storeOptions); },
    setTurnHook(hook: typeof turnHook) { turnHook = hook; },
    setAfterRpc(hook: typeof afterRpc) { afterRpc = hook; },
    setBeforeCommit(hook: typeof beforeCommit) { beforeCommit = hook; },
    setDestroyFailure(fail: boolean) { failDestroy = fail; },
  };
}

test('remote callbacks alone commit turns; suspend destroys only after commit and fresh generation continues saved files', async t => {
  const f = await fixture(t); f.worker('worker-a'); f.worker('worker-b');
  const runner = f.runner(); await f.persist('first', 'one');
  await Promise.all([runner.dispatch(f.scope), runner.dispatch(f.scope)]);
  assert.equal(f.turns.length, 1);
  await runner.suspend(f.scope);
  assert.equal(f.store.workerStatus('worker-a'), 'destroyed');
  assert.ok(f.events.indexOf('commit:worker-a') < f.events.indexOf('suspended:worker-a'));
  assert.ok(f.events.indexOf('suspended:worker-a') < f.events.indexOf('destroy:worker-a'));
  await f.persist('second', 'two'); await runner.dispatch(f.scope);
  assert.equal(f.store.getThread(f.scope).generation, 2);
  assert.deepEqual(f.turns.map(turn => turn.workerId), ['worker-a', 'worker-b']);
  const messages = f.store.messages(f.scope);
  assert.deepEqual(messages.map(message => message.status), ['completed', 'completed']);
  assert.deepEqual(JSON.parse((await f.content.read(f.scope, messages[1]!.outputRef!)).toString()), { transcript: 'one\ntwo\n' });
  assert.equal(f.events.filter(event => event === 'destroy:worker-a').length, 1);
});

test('different remote threads execute concurrently while each thread keeps a durable single turn claim', async t => {
  const f = await fixture(t); const scopes = [f.scope, f.thread(), f.thread()];
  scopes.forEach((_scope, index) => f.worker(`worker-${index}`));
  const release = deferred(), allEntered = deferred(); let entered = 0;
  f.setTurnHook(async () => { if (++entered === scopes.length) allEntered.resolve(); await release.promise; });
  const runner = f.runner();
  await Promise.all(scopes.map((scope, index) => f.persist(`message-${index}`, `turn-${index}`, scope)));
  const operations = scopes.map(scope => runner.dispatch(scope));
  await allEntered.promise;
  assert.equal(new Set(f.turns.map(turn => turn.workerId)).size, 3);
  assert.ok(scopes.every(scope => f.store.getThread(scope).activeOperations === 1));
  release.resolve(); await Promise.all(operations);
  assert.ok(scopes.every(scope => f.store.messages(scope)[0]?.status === 'completed'));
});

test('failed remote checkpoint preserves worker and hides output without re-running the claimed turn', async t => {
  const f = await fixture(t); f.worker('worker-a');
  f.setBeforeCommit(async () => { throw new Error('Backup unavailable'); });
  const runner = f.runner(); await f.persist('first', 'one');
  await assert.rejects(runner.dispatch(f.scope), /Backup unavailable/);
  assert.equal(f.store.workerStatus('worker-a'), 'quarantined');
  assert.equal(f.store.messages(f.scope)[0]!.status, 'awaiting_checkpoint');
  assert.equal(f.store.messages(f.scope)[0]!.outputRef, undefined);
  assert.equal(f.store.latestCheckpoint(f.scope), undefined);
  await f.persist('second', 'two');
  await assert.rejects(runner.dispatch(f.scope), { code: 'WORKER_QUARANTINED' });
  assert.equal(f.turns.length, 1); assert.equal(f.events.some(event => event.startsWith('destroy:')), false);
});

test('remote quarantine keeps original turn diagnostic and later backup failure without replay', async t => {
  const f = await fixture(t); f.worker('worker-a');
  f.setTurnHook(async () => { throw new TurnFailureError({ stage: 'wait', code: 'OPERATION_TIMEOUT' }); });
  f.setBeforeCommit(async () => { throw new PlatformError('BACKUP_CAPACITY', 'synthetic private backup reason'); });
  const runner = f.runner(); await f.persist('first', 'synthetic input');
  await assert.rejects(runner.dispatch(f.scope), { code: 'BACKUP_CAPACITY' });
  const lease = f.contexts[0]!.lease;
  assert.equal(f.store.latestTurnFailure(lease)?.code, 'OPERATION_TIMEOUT');
  assert.equal(f.store.checkpointFailure(lease)?.code, 'BACKUP_CAPACITY');
  assert.equal(f.store.messages(f.scope)[0]?.status, 'interrupted');
  await runner.close(); f.reopen();
  assert.equal(f.store.latestTurnFailure(lease)?.stage, 'wait'); assert.equal(f.store.checkpointFailure(lease)?.stage, 'backup');
  await assert.rejects(f.runner().resume(f.scope), { code: 'RECOVERY_REQUIRED' });
  assert.equal(f.turns.length, 1); assert.equal(f.events.some(event => event.startsWith('destroy:')), false);
});

test('lost suspension response is resolved only by matching authoritative suspension and can continue on a fresh worker', async t => {
  const f = await fixture(t); f.worker('worker-a'); f.worker('worker-b');
  const runner = f.runner(); await f.persist('first', 'one'); await runner.dispatch(f.scope);
  f.setAfterRpc(async action => { if (action === 'suspend') throw new Error('Lost response'); });
  await runner.suspend(f.scope);
  assert.equal(f.store.workerStatus('worker-a'), 'destroyed');
  f.setAfterRpc(undefined); await f.persist('second', 'two'); await runner.dispatch(f.scope);
  assert.equal(f.store.getThread(f.scope).generation, 2);
});

test('a generic suspension transport error cannot destroy a worker merely because an earlier turn has a checkpoint', async t => {
  const f = await fixture(t); f.worker('worker-a');
  const actual = f.options().connect;
  const runner = f.runner({ connect: async context => {
    const client = await actual(context);
    return { ...client, suspend: async () => { throw new Error('Suspension transport failed'); } };
  } });
  await f.persist('first', 'one'); await runner.dispatch(f.scope);
  assert.ok(f.store.latestCheckpoint(f.scope));
  await assert.rejects(runner.suspend(f.scope), /Suspension transport failed/);
  assert.equal(f.store.workerStatus('worker-a'), 'quarantined');
  assert.equal(f.events.some(event => event.startsWith('destroy:')), false);
});

test('failed suspension checkpoint preserves the current worker despite an earlier successful snapshot', async t => {
  const f = await fixture(t); f.worker('worker-a'); f.worker('worker-b');
  const runner = f.runner(); await f.persist('first', 'one'); await runner.dispatch(f.scope);
  const committed = f.store.latestCheckpoint(f.scope)!;
  f.setBeforeCommit(async () => { throw new Error('Suspension backup unavailable'); });
  await assert.rejects(runner.suspend(f.scope), /Suspension backup unavailable/);
  assert.equal(f.store.latestCheckpoint(f.scope)!.id, committed.id);
  assert.equal(f.store.workerStatus('worker-a'), 'quarantined');
  await assert.rejects(runner.resume(f.scope), { code: 'WORKER_QUARANTINED' });
  assert.equal(f.store.workerStatus('worker-b'), 'ready');
  assert.equal(f.events.some(event => event.startsWith('destroy:')), false);
});

test('committed suspension with failed destruction blocks new allocation across controller restart', async t => {
  const f = await fixture(t); f.worker('worker-a'); f.worker('worker-b');
  const first = f.runner(); await f.persist('first', 'one'); await first.dispatch(f.scope);
  f.setDestroyFailure(true); await assert.rejects(first.suspend(f.scope), /Destroy unavailable/);
  await first.close(); f.reopen(); const restarted = f.runner();
  await assert.rejects(restarted.resume(f.scope), /Destroy unavailable/);
  assert.equal(f.store.getThread(f.scope).generation, 1);
  assert.equal(f.store.workerStatus('worker-b'), 'ready');
  f.setDestroyFailure(false); await restarted.resume(f.scope);
  assert.equal(f.store.workerStatus('worker-a'), 'destroyed');
  assert.equal(f.store.getThread(f.scope).workerId, 'worker-b');
});

test('idle controller restart reattaches the existing ready runtime using its original enrollment checkpoint', async t => {
  const f = await fixture(t); f.worker('worker-a');
  const first = f.runner(); await f.persist('first', 'one'); await first.dispatch(f.scope);
  await first.close(); f.reopen();
  const restarted = f.runner(); await f.persist('second', 'two'); await restarted.dispatch(f.scope);
  assert.equal(f.store.getThread(f.scope).generation, 1);
  assert.equal(f.events.filter(event => event === 'start-runtime:worker-a').length, 1);
  assert.deepEqual(f.turns.map(turn => turn.text), ['one', 'two']);
});

test('worker RPC process restart cannot use completed enrollment journal to create another runtime', async t => {
  const f = await fixture(t); f.worker('worker-a');
  const first = f.runner(); await first.resume(f.scope); await first.close();
  await f.services.get('worker-a')!.close(); f.services.delete('worker-a'); f.reopen();
  const restarted = f.runner(); await assert.rejects(restarted.resume(f.scope), { code: 'RECOVERY_REQUIRED' });
  assert.equal(f.events.filter(event => event === 'start-runtime:worker-a').length, 1);
  assert.equal(f.store.workerStatus('worker-a'), 'quarantined');
});

test('a late response after lease revocation cannot release output or destroy the unsaved worker', async t => {
  const f = await fixture(t); f.worker('worker-a');
  const entered = deferred(), release = deferred();
  f.setTurnHook(async () => { entered.resolve(); await release.promise; });
  const runner = f.runner(); await f.persist('first', 'one');
  const operation = assert.rejects(runner.dispatch(f.scope), { code: 'STALE_LEASE' });
  await entered.promise; f.advance(60_001); f.store.expireLeases(); release.resolve(); await operation;
  assert.equal(f.store.messages(f.scope)[0]!.status, 'interrupted');
  assert.equal(f.store.messages(f.scope)[0]!.outputRef, undefined);
  assert.equal(f.store.latestCheckpoint(f.scope), undefined);
  assert.equal(f.events.some(event => event.startsWith('destroy:')), false);
});

test('transport failure before turn settlement leaves the durable claim uncertain and never replays it', async t => {
  const f = await fixture(t); f.worker('worker-a');
  const actual = f.options().connect;
  const runner = f.runner({ connect: async context => {
    const client = await actual(context);
    return { ...client, turn: async () => { throw new Error('Connection interrupted'); } };
  } });
  await f.persist('first', 'one'); await assert.rejects(runner.dispatch(f.scope), /Connection interrupted/);
  assert.equal(f.store.messages(f.scope)[0]!.status, 'inflight');
  await runner.close(); f.reopen(); await f.persist('second', 'two');
  await assert.rejects(f.runner().dispatch(f.scope), { code: 'RECOVERY_REQUIRED' });
  assert.equal(f.turns.length, 0); assert.equal(f.events.some(event => event.startsWith('destroy:')), false);
});

test('bounded shutdown closes a hung transport without deleting the worker or replaying its durable claim', async t => {
  const f = await fixture(t); f.worker('worker-a');
  const actual = f.options().connect, entered = deferred();
  const runner = f.runner({ shutdownTimeoutMs: 100, connect: async context => {
    const client = await actual(context);
    return { ...client, turn: async () => { entered.resolve(); return new Promise<never>(() => {}); } };
  } });
  await f.persist('first', 'one');
  const operation = assert.rejects(runner.dispatch(f.scope), { code: 'WORKER_STOPPED' });
  await entered.promise; await runner.close(); await operation;
  assert.equal(f.store.messages(f.scope)[0]!.status, 'inflight');
  assert.equal(f.store.workerStatus('worker-a'), 'quarantined');
  assert.equal(f.events.some(event => event.startsWith('destroy:')), false);
});

test('lease renewal keeps an idle remote assignment valid until controller shutdown', async t => {
  const f = await fixture(t); f.worker('worker-a');
  const runner = f.runner({ leaseTtlMs: 300 }); await runner.resume(f.scope);
  const original = f.store.currentLease(f.scope)!;
  f.advance(200); await new Promise(resolve => setTimeout(resolve, 150));
  const renewed = f.store.currentLease(f.scope)!;
  assert.ok(renewed.expiresAt > original.expiresAt);
  await runner.close(); f.advance(301); f.store.expireLeases();
  assert.equal(f.store.currentLease(f.scope), undefined);
  assert.equal(f.store.workerStatus('worker-a'), 'quarantined');
  assert.equal(f.events.some(event => event.startsWith('destroy:')), false);
});

test('terminal deletion fences a running remote turn then removes worker and saved content', async t => {
  const f = await fixture(t); f.worker('worker-a');
  const entered = deferred(), release = deferred();
  f.setTurnHook(async () => { entered.resolve(); await release.promise; });
  const runner = f.runner(); await f.persist('first', 'one');
  const operation = assert.rejects(runner.dispatch(f.scope));
  await entered.promise;
  const deleted = runner.delete(f.scope); release.resolve();
  await Promise.all([operation, deleted]);
  assert.equal(f.store.getThread(f.scope).status, 'deleted');
  assert.equal(f.store.workerStatus('worker-a'), 'destroyed');
  assert.ok(f.events.indexOf('destroy:worker-a') < f.events.indexOf('remove-state'));
});

test('standalone delete releases shared admission lock while waiting for remote callbacks and prevents late output resurrection', async t => {
  const f = await fixture(t); f.worker('worker-a');
  const locks = new ThreadLocks(), entered = deferred(), release = deferred(), checked = deferred();
  const actual = f.options().connect;
  const runner = f.runner({ contentLocks: locks, connect: async context => {
    const client = await actual(context);
    return { ...client, turn: async () => {
      entered.resolve(); await release.promise;
      return locks.run(context.lease, async () => {
        checked.resolve(); f.store.assertLease(context.lease);
        assert.fail('Deleted output must not become visible.');
      });
    } };
  } });
  await f.persist('first', 'one'); const operation = assert.rejects(runner.dispatch(f.scope)); await entered.promise;
  // Hold a callback in the shared queue while terminal deletion is admitted.
  const held = deferred(), unlock = deferred();
  const holding = locks.run(f.scope, async () => { held.resolve(); await unlock.promise; }); await held.promise;
  const deletion = runner.delete(f.scope); release.resolve(); unlock.resolve();
  await Promise.all([operation, deletion, holding, checked.promise]);
  assert.equal(f.store.getThread(f.scope).status, 'deleted');
  assert.equal(f.store.workerStatus('worker-a'), 'destroyed');
});
