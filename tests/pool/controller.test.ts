import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { WorkerProvider } from '../../src/core/contracts.ts';
import { retryDelay, WarmPoolController, type PoolConfig } from '../../src/pool/controller.ts';
import type { DiscoverWorker } from '../../src/pool/contracts.ts';
import { ReadinessProof } from '../../src/pool/readiness.ts';
import { entry, release, TestInventory, workerFixture } from './fixtures.ts';

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
function provider(overrides: Partial<WorkerProvider> = {}): WorkerProvider & { creates: string[]; deletes: string[] } {
  const creates: string[] = []; const deletes: string[] = [];
  return { mode: 'phala', creates, deletes, async provision(requestId) { creates.push(requestId); return { workerId: 'cvm-' + requestId }; }, async destroy(workerId) { deletes.push(workerId); }, ...overrides };
}
function controller(inventory: TestInventory, cloud: WorkerProvider, config: Partial<PoolConfig> = {}, options: { now?: () => number; discover?: DiscoverWorker } = {}) {
  return new WarmPoolController({ provider: cloud, inventory, discover: options.discover ?? (async () => undefined), release, readiness: { verifierOrigin: 'http://127.0.0.1:1' }, config: { maxLive: 8, desiredReady: 2, retryBaseMs: 100, retryMaxMs: 1000, ...config }, random: () => 0, ...(options.now ? { clock: { now: options.now } } : {}) });
}

test('all live CVM roles and durable reservations consume capacity, including quarantine', async () => {
  const inventory = new TestInventory(); const cloud = provider();
  for (const [id, role, state] of [['leased', 'worker', 'leased'], ['quarantine', 'worker', 'quarantined'], ['build', 'build', 'provisioning'], ['control', 'control', 'ready'], ['external', 'unmanaged', 'booting']] as const) inventory.put(entry(id, { role, state, workerId: 'cvm-' + id, everAssigned: state === 'leased', releaseId: role === 'worker' ? release.id : 'external-release' }));
  const pool = controller(inventory, cloud, { maxLive: 5 });
  const result = await pool.tick();
  assert.equal(result.capacity, 'exhausted'); assert.equal(result.live, 5); assert.equal(cloud.creates.length, 0); assert.equal(cloud.deletes.length, 0);
  inventory.put(entry('already-deleted', { state: 'destroyed', workerId: 'cvm-old' }));
  assert.equal((await pool.tick()).live, 5);
  await pool.close(); inventory.close();
});

test('incomplete or stale account coverage fails closed before any create', async () => {
  const inventory = new TestInventory(); const cloud = provider(); const now = Date.now();
  const pool = controller(inventory, cloud, {}, { now: () => now });
  for (const [observed, complete] of [[now, false], [now - 31_000, true], [now + 1, true]] as const) {
    inventory.coverage(observed, complete);
    assert.equal((await pool.tick()).capacity, 'unknown');
  }
  assert.equal(cloud.creates.length, 0); assert.equal((await inventory.snapshot()).entries.length, 0);
  await pool.close(); inventory.close();
});

test('reserves durable intent before create and stops at reserve target and provision concurrency', async () => {
  const inventory = new TestInventory(); let active = 0; let highWater = 0;
  const cloud = provider({ async provision(requestId) {
    const records = (await inventory.snapshot()).entries;
    assert(records.some(row => row.requestId === requestId && row.state === 'provisioning' && row.attempts.provision === 1));
    active++; highWater = Math.max(highWater, active); await sleep(10); active--;
    return { workerId: 'cvm-' + requestId };
  } });
  const pool = controller(inventory, cloud, { desiredReady: 5, maxProvisionConcurrency: 2 });
  assert.equal((await pool.tick()).pending, 2);
  assert.equal(highWater, 2);
  assert.equal((await pool.tick()).pending, 4);
  assert.equal((await pool.tick()).pending, 5);
  assert.equal((await inventory.snapshot()).entries.length, 5);
  await pool.tick(); assert.equal((await inventory.snapshot()).entries.length, 5);
  await pool.close(); inventory.close();
});

test('build reservations share the provisioning budget', async () => {
  const inventory = new TestInventory(); const cloud = provider();
  inventory.put(entry('build', { role: 'build', state: 'provisioning' }));
  const pool = controller(inventory, cloud, { maxProvisionConcurrency: 1 });
  await pool.tick(); assert.equal(cloud.creates.length, 0);
  await pool.close(); inventory.close();
});

test('restart reconciles the same durable request after an ambiguous provider result', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tee-pool-restart-')); const path = join(directory, 'pool.sqlite');
  let now = Date.now(); let calls = 0; const created = new Map<string, string>();
  const cloud = provider({ async provision(requestId) {
    calls++;
    if (!created.has(requestId)) { created.set(requestId, 'cvm-once'); throw new Error('lost commit response'); }
    return { workerId: created.get(requestId)! };
  } });
  let inventory = new TestInventory(path); inventory.coverage(now); let pool = controller(inventory, cloud, { desiredReady: 1 }, { now: () => now });
  await pool.tick(); const intent = (await inventory.snapshot()).entries[0]!;
  assert.equal(intent.state, 'provisioning'); assert.equal(intent.attempts.provision, 1);
  await pool.close(); inventory.close();
  now += 60; inventory = new TestInventory(path); inventory.coverage(now);
  pool = controller(inventory, cloud, { desiredReady: 1 }, { now: () => now });
  await pool.tick();
  assert.equal(inventory.get(intent.id)?.requestId, intent.requestId);
  assert.equal(inventory.get(intent.id)?.workerId, 'cvm-once'); assert.equal(inventory.get(intent.id)?.state, 'booting');
  assert.equal(calls, 2); assert.equal(created.size, 1); assert.equal((await inventory.snapshot()).entries.length, 1);
  await pool.close(); inventory.close(); await rm(directory, { recursive: true, force: true });
});

test('attempt ceilings quarantine ambiguous creates and retain their capacity', async () => {
  const inventory = new TestInventory(); let now = Date.now(); let calls = 0;
  const cloud = provider({ async provision() { calls++; throw new Error('unavailable'); } });
  const pool = controller(inventory, cloud, { desiredReady: 1, maxLive: 1, maxProvisionAttempts: 2 }, { now: () => now });
  await pool.tick(); const id = (await inventory.snapshot()).entries[0]!.id;
  assert.equal(inventory.get(id)?.nextAttemptAt, now + 50);
  await pool.tick(); assert.equal(calls, 1);
  now += 50; await pool.tick(); assert.equal(inventory.get(id)?.state, 'quarantined');
  now += 1000; const result = await pool.tick(); assert.equal(calls, 2); assert.equal(result.capacity, 'exhausted'); assert.equal(cloud.deletes.length, 0);
  await pool.close(); inventory.close();
});

test('storage failure recording a claim prevents its provider create', async () => {
  const inventory = new TestInventory(); const cloud = provider(); inventory.put(entry('failed-intent'));
  inventory.failUpdate = (_id, patch) => patch.attempts?.provision === 1;
  const pool = controller(inventory, cloud, { desiredReady: 1 });
  await assert.rejects(pool.tick(), /storage failure/); assert.equal(cloud.creates.length, 0);
  await pool.close(); inventory.close();
});

test('overlapping ticks share one operation; close awaits every call after another fails', async () => {
  const inventory = new TestInventory(); inventory.put(entry('fast')); inventory.put(entry('slow'));
  const started = deferred<void>(); const finish = deferred<void>(); let calls = 0;
  const cloud = provider({ async provision(requestId) { calls++; if (requestId === 'request-slow') { started.resolve(); await finish.promise; } return { workerId: 'cvm-' + requestId }; } });
  inventory.failUpdate = (id, patch) => id === 'fast' && patch.state === 'booting';
  const pool = controller(inventory, cloud, { desiredReady: 2 });
  const first = pool.tick(); const outcome = assert.rejects(first, /storage failure/);
  assert.strictEqual(pool.tick(), first); await started.promise; await sleep(10);
  assert.strictEqual(pool.tick(), first); let closed = false;
  const closing = pool.close().catch(error => { assert.match(String(error), /storage failure/); }).then(() => { closed = true; });
  await sleep(10); assert.equal(closed, false); finish.resolve(); await closing; await outcome;
  assert.equal(calls, 2); assert.throws(() => pool.tick(), /closed/); inventory.close();
});

test('drain persists admission stop, waits for started calls, and leaves workers intact', async () => {
  const inventory = new TestInventory(); const started = deferred<void>(); const finish = deferred<void>();
  const cloud = provider({ async provision() { started.resolve(); await finish.promise; return { workerId: 'cvm-drained' }; } });
  const pool = controller(inventory, cloud, { desiredReady: 1 }); const ticking = pool.tick(); await started.promise;
  let drained = false; const draining = pool.drain().then(() => { drained = true; }); await sleep(5);
  assert.equal((await inventory.snapshot()).mode, 'draining'); assert.equal(drained, false);
  finish.resolve(); await draining; await ticking;
  const result = await pool.tick(); assert.equal(result.mode, 'draining'); assert.equal(result.live, 1); assert.equal(cloud.deletes.length, 0);
  await pool.close(); inventory.close();
});

test('unused retirement waits for a started create, queues deletion and never refills the drained pool', async () => {
  const inventory = new TestInventory(); const started = deferred<void>(); const finish = deferred<void>();
  const cloud = provider({ async provision() { started.resolve(); await finish.promise; return { workerId: 'cvm-unused' }; } });
  const pool = controller(inventory, cloud, { desiredReady: 1 }); const ticking = pool.tick(); await started.promise;
  let settled = false; const retirement = pool.drainAndRetireUnused().then(result => { settled = true; return result; });
  await sleep(5); assert.equal((await inventory.snapshot()).mode, 'draining'); assert.equal(settled, false);
  finish.resolve(); await ticking;
  const result = await retirement; assert.equal(result.queued.length, 1); assert.deepEqual(result.unresolved, []);
  assert.equal(cloud.deletes.length, 0); assert.equal(inventory.get(result.queued[0]!)?.state, 'destroy_pending');
  assert.deepEqual(await pool.drainAndRetireUnused(), result);
  const after = await pool.tick(); assert.equal(after.live, 0); assert.equal(after.mode, 'draining');
  assert.deepEqual(cloud.deletes, ['cvm-unused']);
  await pool.tick(); assert.equal((await inventory.snapshot()).entries.length, 1);
  await pool.close(); inventory.close();
});

test('unused retirement reports unknown and quarantined intents and preserves assigned and foreign workers', async () => {
  const inventory = new TestInventory(); const cloud = provider();
  inventory.put(entry('unused', { state: 'booting', workerId: 'cvm-unused' }));
  inventory.put(entry('unknown', { attempts: { provision: 1, readiness: 0, destroy: 0 } }));
  inventory.put(entry('quarantined', { state: 'quarantined', workerId: 'cvm-quarantined' }));
  inventory.put(entry('assigned', { state: 'leased', workerId: 'cvm-assigned', everAssigned: true }));
  inventory.put(entry('foreign', { state: 'booting', workerId: 'cvm-foreign', releaseId: 'foreign-release' }));
  inventory.put(entry('external', { state: 'booting', workerId: 'cvm-external', role: 'unmanaged' }));
  const pool = controller(inventory, cloud);
  const result = await pool.drainAndRetireUnused();
  assert.deepEqual(result.queued, ['unused']); assert.deepEqual([...result.unresolved].sort(), ['quarantined', 'unknown']);
  await pool.tick(); assert.deepEqual(cloud.deletes, ['cvm-unused']); assert.equal(cloud.creates.length, 0);
  assert.equal(inventory.get('assigned')?.state, 'leased'); assert.equal(inventory.get('foreign')?.state, 'booting');
  assert.equal(inventory.get('external')?.state, 'booting'); assert.equal(inventory.get('unknown')?.state, 'provisioning');
  await pool.close(); inventory.close();
});

test('unused deletion authorization cannot apply to an assigned worker or a different create identity', async () => {
  const inventory = new TestInventory(); const cloud = provider();
  for (const id of ['assigned', 'wrong-request', 'wrong-release']) inventory.put(entry(id, {
    state: 'destroy_pending', workerId: 'cvm-' + id, everAssigned: id === 'assigned',
    destroyAuthorization: { kind: 'never_assigned', requestId: id === 'wrong-request' ? 'unrelated' : 'request-' + id, releaseId: id === 'wrong-release' ? 'unrelated' : release.id },
  }));
  const pool = controller(inventory, cloud, { desiredReady: 0, maxDestroyConcurrency: 3 });
  await pool.tick(); assert.deepEqual(cloud.deletes, []);
  for (const id of ['assigned', 'wrong-request', 'wrong-release']) assert.equal(inventory.get(id)?.state, 'quarantined');
  await pool.close(); inventory.close();
});

test('draining an uncertain create preserves its intent without retrying or claiming retirement', async () => {
  const inventory = new TestInventory(); const started = deferred<void>(); const finish = deferred<void>(); let calls = 0;
  const cloud = provider({ async provision() { calls++; started.resolve(); await finish.promise; throw new Error('unknown cloud outcome'); } });
  const pool = controller(inventory, cloud, { desiredReady: 1 }); const ticking = pool.tick(); await started.promise;
  const retiring = pool.drainAndRetireUnused(); finish.resolve(); await ticking;
  const result = await retiring; assert.deepEqual(result.queued, []); assert.equal(result.unresolved.length, 1);
  const saved = inventory.get(result.unresolved[0]!)!; assert.equal(saved.state, 'provisioning'); assert.equal(saved.workerId, undefined);
  await pool.tick(); assert.equal(calls, 1); assert.deepEqual(cloud.deletes, []);
  await pool.close(); inventory.close();
});

test('retired unused worker remains pending and consumes capacity after deletion cannot be confirmed', async () => {
  const inventory = new TestInventory(); let deletes = 0;
  inventory.put(entry('unused', { state: 'booting', workerId: 'cvm-unused' }));
  const cloud = provider({ async destroy() { deletes++; throw new Error('cloud unavailable'); } });
  const pool = controller(inventory, cloud, { maxLive: 1, desiredReady: 1, maxDestroyAttempts: 1 });
  await pool.drainAndRetireUnused(); const after = await pool.tick();
  assert.equal(after.live, 1); assert.equal(after.capacity, 'exhausted'); assert.equal(inventory.get('unused')?.state, 'destroy_pending');
  assert.equal(inventory.get('unused')?.destroyAuthorization?.kind, 'never_assigned');
  assert.equal(inventory.get('unused')?.nextAttemptAt, Number.MAX_SAFE_INTEGER);
  await pool.tick(); assert.equal(deletes, 1); assert.equal(cloud.creates.length, 0);
  await pool.close(); inventory.close();
});

test('only explicit checkpoint or terminal deletion permits destroy; quarantined and active workers survive', async () => {
  const inventory = new TestInventory(); const cloud = provider();
  inventory.put(entry('checkpoint', { state: 'destroy_pending', workerId: 'cvm-checkpoint', everAssigned: true, destroyAuthorization: { kind: 'checkpoint_committed', threadId: 'thread-1', checkpointId: 'checkpoint-1', generation: 1 } }));
  inventory.put(entry('terminal', { state: 'destroy_pending', workerId: 'cvm-terminal', destroyAuthorization: { kind: 'terminal_delete', tombstoneId: 'tombstone-1' } }));
  for (const state of ['destroy_pending', 'quarantined', 'leased'] as const) inventory.put(entry(state, { state, workerId: 'cvm-' + state, everAssigned: true }));
  const pool = controller(inventory, cloud, { desiredReady: 0, maxDestroyConcurrency: 4 });
  await pool.tick(); assert.deepEqual(cloud.deletes.sort(), ['cvm-checkpoint', 'cvm-terminal']);
  assert.equal(inventory.get('destroy_pending')?.state, 'quarantined'); assert.equal(inventory.get('leased')?.state, 'leased'); assert.equal(inventory.get('quarantined')?.state, 'quarantined');
  await pool.close(); inventory.close();
});

test('unconfirmed deletion retains capacity and stops retrying at its ceiling', async () => {
  const inventory = new TestInventory(); let calls = 0; let now = Date.now();
  const cloud = provider({ async destroy() { calls++; throw new Error('lost delete response'); } });
  inventory.put(entry('deleting', { state: 'destroy_pending', workerId: 'cvm-deleting', destroyAuthorization: { kind: 'terminal_delete', tombstoneId: 'tombstone-1' } }));
  const pool = controller(inventory, cloud, { desiredReady: 0, maxLive: 1, maxDestroyAttempts: 1 }, { now: () => now });
  await pool.tick(); now += 10_000; const result = await pool.tick();
  assert.equal(calls, 1); assert.equal(result.capacity, 'exhausted'); assert.equal(inventory.get('deleting')?.state, 'destroy_pending');
  await pool.close(); inventory.close();
});

test('used workers never return to warm admission even when a stale row says booting', async () => {
  const inventory = new TestInventory(); const cloud = provider(); let discoveries = 0;
  inventory.put(entry('spent', { state: 'booting', workerId: 'cvm-spent', everAssigned: true }));
  const pool = controller(inventory, cloud, { desiredReady: 0 }, { discover: async () => { discoveries++; return undefined; } });
  await pool.tick(); assert.equal(inventory.get('spent')?.state, 'quarantined'); assert.equal(discoveries, 0); assert.equal(cloud.deletes.length, 0);
  await pool.close(); inventory.close();
});

test('discovery has a bounded deadline even if a callback ignores cancellation', async () => {
  const inventory = new TestInventory(); inventory.put(entry('slow-discovery', { state: 'booting', workerId: 'cvm-slow' }));
  const pool = controller(inventory, provider(), { desiredReady: 0, discoveryTimeoutMs: 10 }, { discover: () => new Promise(() => {}) });
  // Keep the process alive while AbortSignal.timeout (an unreferenced timer) fires.
  const keepAlive = sleep(30); await pool.tick(); await keepAlive;
  assert.equal(inventory.get('slow-discovery')?.lastErrorCode, 'DISCOVERY_TIMEOUT');
  await pool.close(); inventory.close();
});

test('jitter is bounded, grows exponentially, and caps without a zero-delay loop', () => {
  assert.equal(retryDelay(1, 100, 1000, () => 0), 50);
  assert.equal(retryDelay(2, 100, 1000, () => 1), 200);
  assert.equal(retryDelay(100, 100, 1000, () => 0.5), 750);
  assert.throws(() => retryDelay(1, 100, 1000, () => Number.NaN));
});

test('fresh evidence and matching health on the actual TLS peer admit a ready worker', async () => {
  const fixture = await workerFixture(); const inventory = new TestInventory();
  inventory.put(entry('verified', { state: 'booting', workerId: 'cvm-test' }));
  const pool = new WarmPoolController({ provider: provider(), inventory, discover: async () => fixture.discovery, release, readiness: fixture.readiness, config: { maxLive: 1, desiredReady: 1 } });
  try {
    const result = await pool.tick(); assert.equal(result.ready, 1); assert.equal(inventory.get('verified')?.state, 'ready');
    assert.equal(fixture.requests.length, 2); assert(fixture.requests[0]?.startsWith('/v1/attestation?nonce=')); assert.equal(fixture.requests[1], '/v1/health');
    assert.equal(inventory.get('verified')?.ready?.identity.instanceId, fixture.discovery.instanceId);
    assert.throws(() => Reflect.construct(ReadinessProof, [Symbol('fake'), {}]), /Verify the worker/);
  } finally { await pool.close(); inventory.close(); await fixture.close(); }
});

for (const [name, options, expectedState] of [
  ['different attested instance', { mutate: (result: ReturnType<typeof import('./fixtures.ts').verdict>) => { result.details.app_info.instance_id = 'ff'.repeat(20); } }, 'quarantined'],
  ['different runtime release', { health: { runtimeVersion: 'wrong' } }, 'quarantined'],
  ['spent worker', { health: { everAssigned: true } }, 'quarantined'],
  ['browser not ready', { health: { browserReady: false } }, 'booting'],
] as const) test(`cloud running cannot admit ${name}`, async () => {
  const fixture = await workerFixture(options); const inventory = new TestInventory();
  inventory.put(entry('unready', { state: 'booting', workerId: 'cvm-test' }));
  const pool = new WarmPoolController({ provider: provider(), inventory, discover: async () => fixture.discovery, release, readiness: fixture.readiness, config: { maxLive: 1, desiredReady: 1 } });
  try { const result = await pool.tick(); assert.equal(result.ready, 0); assert.equal(inventory.get('unready')?.state, expectedState); }
  finally { await pool.close(); inventory.close(); await fixture.close(); }
});

test('lease revision race prevents stale readiness proof from re-admitting a used worker', async () => {
  const fixture = await workerFixture(); const inventory = new TestInventory();
  inventory.put(entry('race', { state: 'booting', workerId: 'cvm-test' }));
  inventory.beforeReady = id => { const current = inventory.get(id)!; inventory.put({ ...current, state: 'leased', everAssigned: true, revision: current.revision + 1 }); };
  const pool = new WarmPoolController({ provider: provider(), inventory, discover: async () => fixture.discovery, release, readiness: fixture.readiness, config: { maxLive: 1, desiredReady: 1 } });
  try { const result = await pool.tick(); assert.equal(result.ready, 0); assert.equal(inventory.get('race')?.state, 'leased'); assert(result.events.some(event => event.outcome === 'conflict')); }
  finally { await pool.close(); inventory.close(); await fixture.close(); }
});


// Generated by gstack ship coverage audit.
// Value: protects=the controller enforces and reports the separate owned-worker cap;
// fails_when=maxWorkers is dropped during reservation or exhausted status ignores workers;
// why_new=SQLite cap tests bypass controller configuration and propagation; seam=none;
// no_claim=provider billing enforcement (local inventory and synthetic provider).
test('controller preserves owned-worker capacity across unrelated removal and rejects invalid cap configurations', async t => {
  const inventory = new TestInventory(), cloud = provider();
  t.after(() => inventory.close());
  inventory.put(entry('old', { releaseId: 'old-release', state: 'quarantined', workerId: 'cvm-old' }));
  inventory.put(entry('external', { role: 'unmanaged', state: 'booting', workerId: 'cvm-external' }));
  const pool = controller(inventory, cloud, { maxLive: 8, maxWorkers: 2, desiredReady: 2 });
  t.after(() => pool.close());
  assert.equal((await pool.tick()).capacity, 'exhausted'); assert.equal(cloud.creates.length, 1);
  inventory.put(entry('external', { role: 'unmanaged', state: 'destroyed', workerId: 'cvm-external' }));
  assert.equal((await pool.tick()).capacity, 'exhausted'); assert.equal(cloud.creates.length, 1);
  for (const maxWorkers of [0, -1, 1.5, 9]) assert.throws(() => controller(inventory, cloud, { maxLive: 8, maxWorkers, desiredReady: 1 }));
  assert.throws(() => controller(inventory, cloud, { maxLive: 8, maxWorkers: 1, desiredReady: 2 }), { code: 'POOL_CONFIG_INVALID' });
});
