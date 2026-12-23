import assert from 'node:assert/strict';
import test from 'node:test';
import { ResticBackups, type BackupRepository, type ResticRunner } from '../../src/backup/restic.ts';
import type { OperationGuard, ThreadScope } from '../../src/core/contracts.ts';

const scope = (threadId: string): ThreadScope => ({ tenantId: 'tenant', threadId });
const deferred = <T = void>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; };
const guard = (controller = new AbortController()): OperationGuard => ({ signal: controller.signal, assertActive: async () => {} });
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

/** Local synthetic executor only; no cloud, real credentials or delete operations. */
function fixture(options: { maxParallel?: number; timeoutMs?: number; runner: ResticRunner; password?: (scope: ThreadScope) => Promise<string> }) {
  const keys: string[] = [], locations: string[] = [], purged: string[] = [];
  const repository: BackupRepository = {
    location: async scope => { locations.push(scope.threadId); return { repository: `/synthetic/${scope.threadId}`, environment: {} }; },
    purgeAndConfirm: async scope => { purged.push(scope.threadId); },
  };
  const backups = new ResticBackups({ repository, runner: options.runner, maxParallel: options.maxParallel ?? 1, timeoutMs: options.timeoutMs ?? 2000,
    keys: { password: async scope => { keys.push(scope.threadId); return options.password ? options.password(scope) : 'synthetic-only-password-material-32-characters'; } },
  });
  return { backups, keys, locations, purged };
}

test('full backup slots queue different threads in FIFO order instead of failing capacity', async () => {
  const entered = deferred(), release = deferred(), order: string[] = [];
  const f = fixture({ runner: async (args, environment) => {
    assert(args.includes('snapshots')); const thread = environment.RESTIC_REPOSITORY!;
    order.push(thread); if (order.length === 1) { entered.resolve(); await release.promise; }
    return { code: 10, output: '' };
  } });
  const first = f.backups.removeThread(scope('first'), guard()); await entered.promise;
  const second = f.backups.removeThread(scope('second'), guard()), third = f.backups.removeThread(scope('third'), guard());
  let settled = false; void second.then(() => { settled = true; }, () => { settled = true; }); await flush();
  assert.equal(settled, false); assert.deepEqual(f.keys, ['first']); assert.deepEqual(f.purged, []);
  release.resolve(); await Promise.all([first, second, third]);
  assert.deepEqual(order, ['/synthetic/first', '/synthetic/second', '/synthetic/third']); assert.deepEqual(f.purged, ['first', 'second', 'third']);
});

test('same-thread exclusion covers all queued work while unrelated threads use free slots', async () => {
  const entered = deferred(), release = deferred(); let sameRuns = 0, sameActive = 0, maximumSame = 0;
  const f = fixture({ maxParallel: 2, runner: async (_args, environment) => {
    if (environment.RESTIC_REPOSITORY === '/synthetic/same') {
      sameRuns++; sameActive++; maximumSame = Math.max(maximumSame, sameActive);
      if (sameRuns === 1) { entered.resolve(); await release.promise; }
      sameActive--;
    }
    return { code: 10, output: '' };
  } });
  const first = f.backups.removeThread(scope('same'), guard()); await entered.promise;
  const queued = f.backups.removeThread(scope('same'), guard());
  await f.backups.removeThread(scope('other'), guard()); assert.equal(sameRuns, 1); assert.deepEqual(f.purged, ['other']);
  release.resolve(); await Promise.all([first, queued]); assert.equal(sameRuns, 2); assert.equal(maximumSame, 1);
});

test('cancellation removes both same-thread and capacity waiters before keys, repository or executor access', async () => {
  const entered = deferred(), release = deferred(); let calls = 0;
  const f = fixture({ runner: async () => { calls++; entered.resolve(); await release.promise; return { code: 10, output: '' }; } });
  const first = f.backups.removeThread(scope('busy'), guard()); await entered.promise;
  const same = new AbortController(), different = new AbortController();
  const cancelled = [f.backups.removeThread(scope('busy'), guard(same)), f.backups.removeThread(scope('waiting'), guard(different))].map(promise => assert.rejects(promise, { code: 'BACKUP_CANCELLED' }));
  same.abort(new Error('private reason')); different.abort(new Error('private reason')); await Promise.all(cancelled);
  assert.deepEqual(f.keys, ['busy']); assert.deepEqual(f.locations, ['busy']); assert.equal(calls, 1);
  release.resolve(); await first; await flush(); assert.equal(calls, 1); assert.deepEqual(f.purged, ['busy']);
});

test('fixed 100-waiter bound includes same-thread work and cancelled entries free queue capacity', async () => {
  const entered = deferred(), release = deferred(); let calls = 0;
  const f = fixture({ runner: async () => { calls++; entered.resolve(); await release.promise; return { code: 10, output: '' }; } });
  const first = f.backups.removeThread(scope('same'), guard()); await entered.promise;
  const abort = new AbortController();
  const waiting = Array.from({ length: 100 }, () => assert.rejects(f.backups.removeThread(scope('same'), guard(abort)), { code: 'BACKUP_CANCELLED' }));
  await assert.rejects(f.backups.removeThread(scope('overflow'), guard()), { code: 'BACKUP_CAPACITY' }); assert.equal(calls, 1);
  abort.abort(); await Promise.all(waiting);
  const replacement = f.backups.removeThread(scope('replacement'), guard()); release.resolve(); await Promise.all([first, replacement]);
  assert.equal(calls, 2); assert.deepEqual(f.keys, ['same', 'replacement']);
});

test('queue time counts toward the absolute operation deadline and expired work never starts', async () => {
  const entered = deferred(), release = deferred(); let calls = 0, runningSignal: AbortSignal | undefined;
  const f = fixture({ timeoutMs: 40, runner: async (_args, _environment, signal) => { calls++; runningSignal = signal; entered.resolve(); await release.promise; return { code: 10, output: '' }; } });
  const first = assert.rejects(f.backups.removeThread(scope('first'), guard()), { code: 'BACKUP_SNAPSHOTS_TIMEOUT' }); await entered.promise;
  await assert.rejects(f.backups.removeThread(scope('expired'), guard()), { code: 'BACKUP_QUEUE_TIMEOUT' }); await first;
  assert.equal(runningSignal?.aborted, true); assert.equal(calls, 1); assert.deepEqual(f.keys, ['first']);
  release.resolve(); await flush(); assert.equal(calls, 1); assert.deepEqual(f.purged, []);
});

for (const maxParallel of [1, 2]) test(`cancelled noncooperative executor retains its global/thread slot until settled (parallel=${maxParallel})`, async () => {
  const entered = deferred(), release = deferred(), cancel = new AbortController(); let calls = 0, sameCalls = 0;
  const f = fixture({ maxParallel, runner: async (_args, environment) => {
    calls++; if (environment.RESTIC_REPOSITORY === '/synthetic/same') {
      sameCalls++; if (sameCalls === 1) { entered.resolve(); await release.promise; }
    }
    return { code: 10, output: '' };
  } });
  const first = assert.rejects(f.backups.removeThread(scope('same'), guard(cancel)), { code: 'BACKUP_CANCELLED' }); await entered.promise; cancel.abort(); await first;
  const same = f.backups.removeThread(scope('same'), guard()), other = f.backups.removeThread(scope('other'), guard()); await flush();
  assert.equal(sameCalls, 1); assert.equal(calls, maxParallel); // Parallel=2 may run only the unrelated thread.
  release.resolve(); await Promise.all([same, other]); assert.equal(sameCalls, 2); assert.equal(calls, 3); assert.equal(f.purged.filter(thread => thread === 'same').length, 1);
});

test('deadline covers stalled KMS setup, retains admission, and prevents late repository/effect access', async () => {
  const entered = deferred(), release = deferred<string>(); let calls = 0;
  const f = fixture({ timeoutMs: 40, password: async value => { if (value.threadId === 'stalled') { entered.resolve(); return release.promise; } return 'synthetic-only-password-material-32-characters'; }, runner: async () => { calls++; return { code: 10, output: '' }; } });
  const first = assert.rejects(f.backups.removeThread(scope('stalled'), guard()), { code: 'BACKUP_KEY_TIMEOUT' }); await entered.promise; await first;
  const queued = f.backups.removeThread(scope('next'), guard()); await flush(); assert.deepEqual(f.keys, ['stalled']);
  release.resolve('synthetic-only-password-material-32-characters'); await queued;
  assert.deepEqual(f.locations, ['next']); assert.equal(calls, 1); assert.deepEqual(f.purged, ['next']);
});

test('queued admission rechecks current authority and failures neither retry nor poison later scheduling', async () => {
  const entered = deferred(), release = deferred(); let valid = true, calls = 0;
  const f = fixture({ runner: async () => { calls++; if (calls === 1) { entered.resolve(); await release.promise; return { code: 2, output: '' }; } return { code: 10, output: '' }; } });
  const first = assert.rejects(f.backups.removeThread(scope('first'), guard()), { code: 'BACKUP_FAILED' }); await entered.promise;
  const revoked = assert.rejects(f.backups.removeThread(scope('revoked'), { ...guard(), assertActive: async () => { assert(valid, 'authority revoked'); } }), /authority revoked/);
  const next = f.backups.removeThread(scope('next'), guard()); valid = false; release.resolve(); await Promise.all([first, revoked, next]);
  assert.equal(calls, 2); assert.deepEqual(f.keys, ['first', 'next']); assert.deepEqual(f.purged, ['next']);
});
