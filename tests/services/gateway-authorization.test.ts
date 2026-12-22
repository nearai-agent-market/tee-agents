import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ControlStore } from '../../src/control/store.ts';
import { admitGatewayCapability, assertGatewayLeaseActive } from '../../src/services/gateway-authorization.ts';

function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'gateway-auth-')); let now = 1000;
  const store = new ControlStore({ path: join(root, 'control.db'), authorityDirectory: join(root, 'authority'), mode: 'local', clock: { now: () => now } });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const deployment = store.createDeployment('tenant', { packageDigest: 'sha256:' + 'a'.repeat(64), imageDigest: 'sha256:' + 'b'.repeat(64), runtimeVersion: '2.6.7', stateFormat: 1 }, 'manifest');
  const scope = store.createThread('tenant', deployment);
  store.registerReadyWorker({ workerId: 'worker', endpoint: 'http://127.0.0.1:1234', evidenceRef: 'synthetic', validUntil: 1000000, mode: 'local' });
  const lease = store.allocate(scope), controller = new AbortController();
  return { store, scope, lease, controller, advance(ms: number) { now += ms; } };
}
test('expired gateway token cannot admit a new request while renewed exact-lease work can finish', async t => {
  const f = fixture(t); const token = f.store.issueCapability(f.lease, 'inference', 1000);
  const options = { store: f.store, signal: f.controller.signal, token, purpose: 'inference' as const, authorizeAssignment() { assert.fail('Inference cannot authorize Market'); } };
  const admitted = admitGatewayCapability(options);
  f.advance(1001); f.store.renew(f.lease);
  assert.throws(() => admitGatewayCapability(options), { code: 'UNAUTHORIZED' });
  await admitted.guard.assertActive();
  assert.throws(() => assertGatewayLeaseActive(f.store, f.controller.signal, { ...f.lease, tenantId: 'other' }), { code: 'WORKER_ENROLLMENT_MISMATCH' });
  f.store.beginDeletion(f.scope); await assert.rejects(admitted.guard.assertActive());
});

test('gateway guards retain purpose, assignment policy, quarantine and cancellation fences', async t => {
  const f = fixture(t); f.store.bindAssignment(f.scope, 'assignment'); let allowed = true;
  const token = f.store.issueCapability(f.lease, 'market', 1000, 'assignment');
  const options = { store: f.store, signal: f.controller.signal, token, purpose: 'market' as const, authorizeAssignment(scope: { assignmentId: string }) { assert.equal(scope.assignmentId, 'assignment'); assert(allowed, 'approval revoked'); } };
  assert.throws(() => admitGatewayCapability({ ...options, purpose: 'inference' }), { code: 'UNAUTHORIZED' });
  const admitted = admitGatewayCapability(options); allowed = false;
  await assert.rejects(admitted.guard.assertActive(), /approval revoked/);
  allowed = true; f.store.checkpointFailed(f.lease);
  await assert.rejects(admitted.guard.assertActive(), { code: 'WORKER_QUARANTINED' });
  assert.throws(() => admitGatewayCapability(options), { code: 'UNAUTHORIZED' });
  f.controller.abort(); await assert.rejects(admitted.guard.assertActive(), { name: 'AbortError' });
});
