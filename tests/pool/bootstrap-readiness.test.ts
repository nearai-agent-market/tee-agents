import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ReadinessProof } from '../../src/pool/readiness.ts';
import { WarmPoolController } from '../../src/pool/controller.ts';
import { ControlStore } from '../../src/control/store.ts';
import { entry, release, TestInventory, workerFixture } from './fixtures.ts';

const binding = { bootstrapId: 'approved-bootstrap', environmentDigest: 'a'.repeat(64) };

test('actual TLS readiness persists independently expected bootstrap nonce and configuration digest', async t => {
  // Hardware verification is synthetic; TLS, readiness checks and serialization are real.
  const worker = await workerFixture({ health: binding }); t.after(() => worker.close());
  const proof = await ReadinessProof.verify({ ...worker.discovery, ...binding }, release, worker.readiness, AbortSignal.timeout(10000));
  assert.equal(proof.toRecord().bootstrapId, binding.bootstrapId); assert.equal(proof.toRecord().environmentDigest, binding.environmentDigest);
  await assert.rejects(ReadinessProof.verify(worker.discovery, release, worker.readiness, AbortSignal.timeout(10000)), { code: 'BOOTSTRAP_EXPECTATION_REQUIRED' });
  await assert.rejects(ReadinessProof.verify({ ...worker.discovery, bootstrapId: binding.bootstrapId }, release, worker.readiness, AbortSignal.timeout(10000)), { code: 'BOOTSTRAP_EXPECTATION_REQUIRED' });
});

test('same attested instance and nonce cannot admit changed or omitted bootstrap configuration', async t => {
  const health: Record<string, unknown> = { ...binding };
  const worker = await workerFixture({ health }); t.after(() => worker.close());
  const discovery = { ...worker.discovery, ...binding };
  health.environmentDigest = 'b'.repeat(64);
  await assert.rejects(ReadinessProof.verify(discovery, release, worker.readiness, AbortSignal.timeout(10000)), { code: 'HEALTH_BOOTSTRAP_MISMATCH' });
  delete health.environmentDigest;
  await assert.rejects(ReadinessProof.verify(discovery, release, worker.readiness, AbortSignal.timeout(10000)), { code: 'HEALTH_BOOTSTRAP_MISMATCH' });
  health.environmentDigest = binding.environmentDigest; health.bootstrapId = 'different-bootstrap';
  await assert.rejects(ReadinessProof.verify(discovery, release, worker.readiness, AbortSignal.timeout(10000)), { code: 'HEALTH_BOOTSTRAP_MISMATCH' });
});

test('pool refresh cannot discard or replace prior bootstrap expectations', async t => {
  const worker = await workerFixture({ health: binding }); t.after(() => worker.close());
  const proof = await ReadinessProof.verify({ ...worker.discovery, ...binding }, release, worker.readiness, AbortSignal.timeout(10000));
  const inventory = new TestInventory(); t.after(() => inventory.close());
  inventory.put(entry('bootstrapped', { state: 'booting', workerId: 'cvm-test', ready: proof.toRecord() }));
  const pool = new WarmPoolController({ provider: { mode: 'phala', async provision() { assert.fail('Unexpected cloud mutation'); }, async destroy() { assert.fail('Unexpected destruction'); } }, inventory, discover: async () => worker.discovery, release, readiness: worker.readiness, config: { maxLive: 1, desiredReady: 1 } });
  t.after(() => pool.close());
  const result = await pool.tick(); assert.equal(result.ready, 0);
  assert.equal(inventory.get('bootstrapped')?.state, 'quarantined'); assert.equal(inventory.get('bootstrapped')?.lastErrorCode, 'HEALTH_BOOTSTRAP_MISMATCH');
});

// Generated extension by gstack ship coverage audit.
// Value: protects=verified peer expiry survives readiness admission and SQLite restart;
// fails_when=readiness drops or substitutes certificateExpiresAt;
// why_new=retirement tests seed expiry directly instead of checking its verified origin; seam=none;
// no_claim=live TEE verification (generated local TLS certificate and fixture verifier).
test('SQLite readiness refresh keeps the exact bootstrap binding across control restart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bound-readiness-'));
  const options = { path: join(root, 'control.db'), authorityDirectory: join(root, 'authority'), mode: 'phala' as const };
  let store = new ControlStore(options);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const health: Record<string, unknown> = { ...binding }, worker = await workerFixture({ health }); t.after(() => worker.close());
  store.pool.observeAccount([], true, Date.now());
  const reserved = await store.pool.reserveWorker({ id: 'reserved', requestId: 'request', releaseId: release.id, now: Date.now(), maxLive: 1, desiredPipeline: 1, maxProvisioning: 1, maxInventoryAgeMs: 30000 }); assert(reserved);
  const booting = await store.pool.update(reserved.id, reserved.revision, { state: 'booting', workerId: 'cvm-test' }); assert(booting);
  const proof = await ReadinessProof.verify({ ...worker.discovery, ...binding }, release, worker.readiness, AbortSignal.timeout(10000));
  const ready = await store.pool.markReady(booting.id, booting.revision, proof); assert(ready);
  store.close(); store = new ControlStore(options);
  assert.equal((await store.pool.snapshot()).entries[0]?.ready?.environmentDigest, binding.environmentDigest);
  const expectedExpiry = Date.parse(new X509Certificate(worker.readiness.ca).validTo);
  assert.equal(proof.toRecord().certificateExpiresAt, expectedExpiry);
  assert.equal((await store.pool.snapshot()).entries[0]?.ready?.certificateExpiresAt, expectedExpiry);
  const refreshing = await store.pool.update(ready.id, ready.revision, { state: 'booting' }); assert(refreshing);
  health.environmentDigest = 'b'.repeat(64);
  const changedProof = await ReadinessProof.verify({ ...worker.discovery, ...binding, environmentDigest: 'b'.repeat(64) }, release, worker.readiness, AbortSignal.timeout(10000));
  await assert.rejects(store.pool.markReady(refreshing.id, refreshing.revision, changedProof), { code: 'HEALTH_BOOTSTRAP_MISMATCH' });
  assert.equal((await store.pool.snapshot()).entries[0]?.state, 'booting');
});
