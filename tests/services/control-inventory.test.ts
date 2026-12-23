import test from 'node:test';
import assert from 'node:assert/strict';
import { ControlInventoryRefresh, INVENTORY_FAILURE_BASE_MS, INVENTORY_FAILURE_MAX_MS, INVENTORY_REFRESH_INTERVAL_MS } from '../../src/services/control-inventory.ts';
import { WarmPoolController } from '../../src/pool/controller.ts';
import { release, TestInventory } from '../pool/fixtures.ts';

test('one-second scheduler ticks share a bounded healthy inventory cadence and draining sends no scans', async () => {
  let now = 1000, scans = 0;
  const gate = new ControlInventoryRefresh({ clock: { now: () => now }, refresh: async () => { scans++; }, invalidate: async () => assert.fail('No failure'), onError: () => assert.fail('No failure') });
  await gate.tick('active'); assert.equal(scans, 1);
  for (let second = 1; second < 15; second++) { now += 1000; await gate.tick('active'); } assert.equal(scans, 1);
  now += 1000; await gate.tick('active'); assert.equal(scans, 2);
  now += 600_000; for (let i = 0; i < 100; i++) await gate.tick('draining'); assert.equal(scans, 2);
  await gate.tick('active'); assert.equal(scans, 3);
});

test('failed observations invalidate coverage and back off for 60/120/240/300 seconds; success resets backoff', async () => {
  let now = 1000, scans = 0, invalidations = 0, failed = true; const errors: unknown[] = [];
  const unavailable = new Error('synthetic unavailable');
  const gate = new ControlInventoryRefresh({ clock: { now: () => now }, refresh: async () => { scans++; if (failed) throw unavailable; }, invalidate: async () => { invalidations++; }, onError: error => errors.push(error) });
  await gate.tick('active'); assert.equal(scans, 1); assert.equal(invalidations, 1);
  for (const [index, delay] of [60_000, 120_000, 240_000, 300_000, 300_000].entries()) {
    now += delay - 1; await gate.tick('active'); assert.equal(scans, index + 1);
    now++; await gate.tick('active'); assert.equal(scans, index + 2);
  }
  assert.equal(errors.length, 6); assert.equal(invalidations, 6);
  failed = false; now += INVENTORY_FAILURE_MAX_MS; await gate.tick('active'); assert.equal(scans, 7);
  failed = true; now += INVENTORY_REFRESH_INTERVAL_MS; await gate.tick('active'); assert.equal(scans, 8);
  now += INVENTORY_FAILURE_BASE_MS; await gate.tick('active'); assert.equal(scans, 9);
});

test('slow concurrent refresh coalesces and cooldown begins after settlement', async () => {
  let now = 1000, scans = 0; let finish!: () => void;
  const block = new Promise<void>(resolve => { finish = resolve; });
  const gate = new ControlInventoryRefresh({ clock: { now: () => now }, refresh: async () => { scans++; await block; }, invalidate: async () => {}, onError: () => {} });
  const first = gate.tick('active'); assert.strictEqual(gate.tick('active'), first); assert.strictEqual(gate.tick('draining'), first);
  now += 100_000; finish(); await first; await gate.tick('active'); assert.equal(scans, 1);
  now += INVENTORY_REFRESH_INTERVAL_MS; await gate.tick('active'); assert.equal(scans, 2);
});

test('failure to revoke account coverage propagates instead of admitting a subsequent pool tick', async () => {
  let scans = 0; const gate = new ControlInventoryRefresh({ refresh: async () => { scans++; throw new Error('listing failed'); }, invalidate: async () => { throw new Error('durability failed'); }, onError: () => assert.fail('No successful invalidation') });
  await assert.rejects(gate.tick('active'), /durability failed/); await assert.rejects(gate.tick('active'), /durability failed/); await assert.rejects(gate.tick('draining'), /durability failed/); assert.equal(scans, 1);
});

test('real pool reservation stays fenced throughout inventory backoff and resumes only with fresh complete coverage', async () => {
  let now = Date.now(), creates = 0, healthy = false; const inventory = new TestInventory(); inventory.coverage(now);
  const gate = new ControlInventoryRefresh({ clock: { now: () => now }, refresh: async () => { if (!healthy) throw new Error('listing rate limited'); inventory.coverage(now); }, invalidate: async () => { inventory.coverage(now, false); }, onError: () => {} });
  const pool = new WarmPoolController({ provider: { mode: 'phala', provision: async () => { creates++; return { workerId: 'synthetic-new-worker' }; }, destroy: async () => assert.fail('No deletion authorized') }, inventory, discover: async () => undefined, release, readiness: { verifierOrigin: 'http://127.0.0.1:8080' }, config: { desiredReady: 1, maxLive: 2, inventoryMaxAgeMs: 30000 }, clock: { now: () => now } });
  try {
    await gate.tick('active'); assert.equal((await pool.tick()).capacity, 'unknown'); assert.equal(creates, 0);
    now += 59000; healthy = true; await gate.tick('active'); await pool.tick(); assert.equal(creates, 0);
    now += 1000; await gate.tick('active'); await pool.tick(); assert.equal(creates, 1);
  } finally { await pool.close(); inventory.close(); }
});
