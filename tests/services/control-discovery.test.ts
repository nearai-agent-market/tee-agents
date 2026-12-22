import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { WorkerProvider } from '../../src/core/contracts.ts';
import { WarmPoolController } from '../../src/pool/controller.ts';
import { PhalaWorkerBootstrap, type BootstrapJournal, type BootstrapRecord, type PhalaBootstrapApi } from '../../src/providers/bootstrap.ts';
import { createControlWorkerDiscovery, resolveControlPoolConfig } from '../../src/services/control-discovery.ts';
import { workerEnvironmentDigest } from '../../src/services/worker-config.ts';
import { entry, release, TestInventory, workerFixture } from '../pool/fixtures.ts';

const target = { workerId: '550e8400e29b41d4a716446655440000', appId: 'aa'.repeat(20), composeHash: release.composeHash };
const inspection = { ...target, environmentKeys: ['TEE_BOOTSTRAP_ID', 'TEE_WORKER_BOOTSTRAP'], readyForEnvironmentUpdate: true };
const ready = { workerId: target.workerId, phase: 'ready' as const, bootstrapId: 'synthetic-bootstrap', environmentDigest: 'a'.repeat(64), instanceId: 'ee'.repeat(20) };
const provider: WorkerProvider = { mode: 'phala', async provision() { throw new Error('No provisioning in discovery tests.'); }, async destroy() { throw new Error('No deletion in discovery tests.'); } };
function deferred() { let resolve!: () => void; return { promise: new Promise<void>(done => { resolve = done; }), resolve: () => resolve() }; }

test('actual pool permits bootstrap observation beyond its generic ten-second discovery default without resending an uncertain update', async t => {
  // Real elapsed time deliberately crosses the old default. TLS and verifier
  // responses remain local synthetic fixtures, never evidence of a live TEE.
  const bootstrapId = 'synthetic-bootstrap', encoded = 'synthetic-config', pin = '02' + '11'.repeat(32);
  const environmentDigest = workerEnvironmentDigest(bootstrapId, encoded);
  const fixture = await workerFixture({ health: { workerId: target.workerId, bootstrapId, environmentDigest } }); t.after(() => fixture.close());
  let record: BootstrapRecord = { format: 1, ...target, bootstrapId, environmentDigest, phase: 'submitting',
    policyDigest: createHash('sha256').update(JSON.stringify({ keys: inspection.environmentKeys, pin, keyEvidence: 'legacy-pinned-root' })).digest('hex') };
  const journal: BootstrapJournal = { async get() { return structuredClone(record); }, async put(value) { record = structuredClone(value); } };
  let updates = 0, observed = false;
  const api: PhalaBootstrapApi = { async inspect() { return inspection; }, async encryptionKey() { throw new Error('Uncertain update cannot fetch a new key.'); }, async updateEnvironment() { updates++; throw new Error('Uncertain update cannot be resent.'); } };
  const bootstrap = new PhalaWorkerBootstrap({ api, journal, pinnedKmsSigningKey: pin, keyEvidence: 'legacy-pinned-root', environmentKeys: inspection.environmentKeys, timeoutMs: 12000,
    async environment() { return [{ key: 'TEE_WORKER_BOOTSTRAP', value: encoded }]; },
    async observe(_worker, _nonce, signal) { await sleep(10100, undefined, { signal }); observed = true; return { ...target, bootstrapId, environmentDigest, instanceId: fixture.discovery.instanceId }; },
  });
  const lifetime = new AbortController(), inventory = new TestInventory(); t.after(() => inventory.close());
  inventory.put(entry('bootstrapping', { state: 'booting', workerId: target.workerId }));
  const pool = new WarmPoolController({ provider, inventory, release, readiness: fixture.readiness,
    config: resolveControlPoolConfig({ maxLive: 1, desiredReady: 0 }, { bootstrapTimeoutMs: 12000, apiTimeoutMs: 1000 }),
    discover: createControlWorkerDiscovery({ composeHash: release.composeHash, api, bootstrap, signal: lifetime.signal, discover: async () => ({ ...fixture.discovery, workerId: target.workerId }) }),
  }); t.after(() => pool.close());
  const result = await pool.tick();
  assert.equal(observed, true); assert.equal(updates, 0); assert.equal(record.phase, 'ready');
  assert.equal(result.ready, 1); assert.equal(inventory.get('bootstrapping')?.ready?.environmentDigest, environmentDigest);
  assert.equal(inventory.get('bootstrapping')?.lastErrorCode, undefined);
});

test('a configured bootstrap deadline still aborts observation and preserves an uncertain mutation without resend', async () => {
  const bootstrapId = 'synthetic-bootstrap', encoded = 'synthetic-config', pin = '02' + '11'.repeat(32);
  let record: BootstrapRecord = { format: 1, ...target, bootstrapId, environmentDigest: workerEnvironmentDigest(bootstrapId, encoded), phase: 'submitting', policyDigest: createHash('sha256').update(JSON.stringify({ keys: inspection.environmentKeys, pin, keyEvidence: 'legacy-pinned-root' })).digest('hex') };
  let updates = 0;
  const api: PhalaBootstrapApi = { async inspect() { return inspection; }, async encryptionKey() { throw new Error('No key fetch.'); }, async updateEnvironment() { updates++; } };
  const bootstrap = new PhalaWorkerBootstrap({ api, pinnedKmsSigningKey: pin, environmentKeys: inspection.environmentKeys, keyEvidence: 'legacy-pinned-root', timeoutMs: 20,
    journal: { async get() { return structuredClone(record); }, async put(value) { record = structuredClone(value); } },
    async environment() { return [{ key: 'TEE_WORKER_BOOTSTRAP', value: encoded }]; }, async observe() { return new Promise(() => {}); },
  });
  const discover = createControlWorkerDiscovery({ composeHash: release.composeHash, api, bootstrap, signal: new AbortController().signal, discover: async () => { throw new Error('No readiness before observation.'); } });
  const keepAlive = setInterval(() => {}, 1000);
  try {
    for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(discover(target.workerId, AbortSignal.timeout(2000)), { code: 'BOOTSTRAP_CANCELLED' });
  } finally { clearInterval(keepAlive); }
  assert.equal(updates, 0); assert.equal(record.phase, 'submitting');
});

test('controller shutdown cancels every discovery stage even if an adapter ignores its signal', async () => {
  for (const stage of ['inspect', 'bootstrap', 'discovery'] as const) {
    const lifetime = new AbortController(), reached = deferred(); let calls = 0; let signal: AbortSignal | undefined;
    const block = async (received: AbortSignal) => { signal = received; reached.resolve(); return new Promise<never>(() => {}); };
    const discover = createControlWorkerDiscovery({ composeHash: release.composeHash, signal: lifetime.signal,
      api: { async inspect(_id, received) { calls++; return stage === 'inspect' ? block(received) : inspection; } },
      bootstrap: { async ensure(_target, received) { calls++; assert(received); return stage === 'bootstrap' ? block(received) : ready; } },
      async discover(_id, received) { calls++; return block(received); },
    });
    const pending = discover(target.workerId, AbortSignal.timeout(360000)); await reached.promise;
    lifetime.abort(); await assert.rejects(pending, { code: 'CONTROL_DISCOVERY_CANCELLED' });
    assert.equal(signal?.aborted, true); assert.equal(calls, ['inspect', 'bootstrap', 'discovery'].indexOf(stage) + 1);
    await assert.rejects(discover(target.workerId, AbortSignal.timeout(360000)));
  }
});

test('shutdown lets the actual pool settle promptly despite the longer discovery budget', async () => {
  const inventory = new TestInventory(), lifetime = new AbortController(), reached = deferred();
  inventory.put(entry('closing', { state: 'booting', workerId: target.workerId }));
  const pool = new WarmPoolController({ provider, inventory, release, readiness: { verifierOrigin: 'http://127.0.0.1:1' },
    config: resolveControlPoolConfig({ maxLive: 1, desiredReady: 0 }, { bootstrapTimeoutMs: 300000, apiTimeoutMs: 30000 }),
    discover: createControlWorkerDiscovery({ composeHash: release.composeHash, signal: lifetime.signal, api: { async inspect() { return inspection; } },
      bootstrap: { async ensure() { reached.resolve(); return new Promise(() => {}); } }, discover: async () => undefined }),
  });
  try { const tick = pool.tick(); await reached.promise; lifetime.abort(); await pool.close(); await tick; assert.equal(inventory.get('closing')?.lastErrorCode, 'CONTROL_DISCOVERY_CANCELLED'); }
  finally { await pool.close(); inventory.close(); }
});

test('composed discovery preserves exact target and post-bootstrap instance fences', async () => {
  let ensures = 0;
  const options = { composeHash: release.composeHash, signal: new AbortController().signal, api: { async inspect() { return inspection; } }, bootstrap: { async ensure() { ensures++; return ready; } }, discover: async () => ({ workerId: target.workerId, appId: target.appId, instanceId: 'ff'.repeat(20), origin: 'https://worker.example', status: 'running' as const }) };
  await assert.rejects(createControlWorkerDiscovery({ ...options, api: { async inspect() { return { ...inspection, composeHash: 'cc'.repeat(32) }; } } })(target.workerId, AbortSignal.timeout(1000)), { code: 'BOOTSTRAP_TARGET' });
  assert.equal(ensures, 0);
  await assert.rejects(createControlWorkerDiscovery(options)(target.workerId, AbortSignal.timeout(1000)), { code: 'BOOTSTRAP_TARGET' });
  assert.equal(ensures, 1);
});
