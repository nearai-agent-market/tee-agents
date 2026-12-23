import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createOperatorAssignmentHandler } from '../../src/control/assignments.ts';
import { OperatorAuthenticator } from '../../src/control/operator.ts';
import { ControlStore } from '../../src/control/store.ts';
import { AssignmentPolicy, type RuntimeAssignmentApproval } from '../../src/services/gateway-policy.ts';
import { admitGatewayCapability } from '../../src/services/gateway-authorization.ts';

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'operator-assignment-'));
  let now = 1000;
  const store = new ControlStore({ path: join(root, 'control.db'), authorityDirectory: join(root, 'authority'), mode: 'local', clock: { now: () => now } });
  const version = { packageDigest: 'sha256:' + 'a'.repeat(64), imageDigest: 'sha256:' + 'b'.repeat(64), runtimeVersion: '2.6.7', stateFormat: 1 as const };
  const deploymentId = store.createDeployment('tenant', version, 'manifest');
  const scope = store.createThread('tenant', deploymentId, 'thread-create');
  const raw: RuntimeAssignmentApproval = { approvalId: 'approved', tenantId: 'tenant', assignmentId: 'assignment', deployment: { ...version }, expiresAt: 2000, tools: ['market_get_assignment', 'market_submit_deliverable'], outputKinds: ['report'] };
  const runtime = { deploymentFor: store.getThread.bind(store), bindingFor: store.assignmentBinding.bind(store) };
  const policy = new AssignmentPolicy([raw], scope => store.getThread(scope).packageDigest, () => now, runtime);
  const tenantToken = randomBytes(32).toString('base64url'), operatorToken = randomBytes(32).toString('base64url');
  const server = createServer(createOperatorAssignmentHandler({ auth: new OperatorAuthenticator(operatorToken, [tenantToken]), store, policy }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); store.close(); await rm(root, { force: true, recursive: true }); });
  const input = { tenantId: scope.tenantId, threadId: scope.threadId, deploymentId, approvalId: 'approved' };
  const request = (path: string, method = 'GET', body?: unknown, token = operatorToken) => fetch(endpoint + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { store, scope, version, raw, runtime, policy, input, request, tenantToken, advance(ms: number) { now += ms; } };
}

test('only a distinct operator may bind a preapproved deployment and reconcile its exact durable result', async t => {
  const f = await fixture(t), path = '/v1/operator/assignments';
  assert.equal((await f.request(path, 'POST', f.input, f.tenantToken)).status, 401);
  assert.equal((await f.request(path, 'POST', { ...f.input, assignmentId: 'agent-chosen' })).status, 400);
  assert.equal((await f.request(path, 'POST', { ...f.input, approvalId: 'unapproved' })).status, 409);
  assert.equal((await f.request(path, 'POST', { ...f.input, deploymentId: 'other' })).status, 409);
  assert.equal((await f.request(path, 'POST', { ...f.input, tenantId: 'other' })).status, 409);
  const reads = await Promise.all(Array.from({ length: 4 }, () => f.request(path, 'POST', f.input)));
  assert.ok(reads.every(response => response.status === 200));
  const bindings = await Promise.all(reads.map(response => response.json()));
  assert.ok(bindings.every(binding => JSON.stringify(binding) === JSON.stringify(bindings[0])));
  const lookup = `${path}/${f.scope.tenantId}/${f.scope.threadId}`;
  assert.deepEqual(await (await f.request(lookup)).json(), bindings[0]);
  assert.equal((await f.request(lookup, 'GET', undefined, f.tenantToken)).status, 401);
  assert.equal((await f.request(lookup + '?assignmentId=other')).status, 400);
  f.store.beginDeletion(f.scope);
  assert.equal((await f.request(path, 'POST', f.input)).status, 410);
  assert.deepEqual(await (await f.request(lookup)).json(), bindings[0]);
});

test('runtime policy uses immutable operator grants and renewed exact lease fences before each Market effect', async t => {
  const f = await fixture(t), scope = { ...f.scope, assignmentId: f.raw.assignmentId };
  assert.throws(() => f.policy.allowedTools(scope), { code: 'MARKET_POLICY' });
  assert.equal((await f.request('/v1/operator/assignments', 'POST', f.input)).status, 200);
  f.raw.tools.push('market_cancel_assignment'); f.raw.outputKinds.push('cancel'); f.raw.deployment.imageDigest = f.version.packageDigest;
  assert.deepEqual([...f.policy.allowedTools(scope)], ['market_get_assignment', 'market_submit_deliverable']);
  f.store.registerReadyWorker({ workerId: 'worker', endpoint: 'http://127.0.0.1:1234', evidenceRef: 'synthetic-only', validUntil: 100000, mode: 'local' });
  const lease = f.store.allocate(f.scope), signal = new AbortController().signal;
  const token = f.store.issueCapability(lease, 'market', 1000, scope.assignmentId);
  const admission = admitGatewayCapability({ store: f.store, signal, token, purpose: 'market', authorizeAssignment: scope => { f.policy.allowedTools(scope); } });
  const context = { ...scope, lease, guard: admission.guard, allowedTools: f.policy.allowedTools(scope) };
  await f.policy.approveOutput(context, 'report', {});
  await assert.rejects(f.policy.approveOutput(context, 'cancel', {}), { code: 'MARKET_OUTPUT_DENIED' });
  // Changing tools or expiration under the same ID cannot silently alter an existing binding.
  const changed = new AssignmentPolicy([{ ...f.raw, deployment: f.version }], () => f.version.packageDigest, () => 1000, f.runtime);
  assert.throws(() => changed.allowedTools(scope), { code: 'MARKET_POLICY' });
  f.advance(1000); f.store.renew(lease);
  await assert.rejects(admission.guard.assertActive(), { code: 'MARKET_POLICY' });
  assert.equal((await f.request('/v1/operator/assignments', 'POST', f.input)).status, 409);
  f.store.beginDeletion(f.scope); await assert.rejects(admission.guard.assertActive(), { code: 'THREAD_DELETED' });
});

test('dynamic policy rejects incomplete versions, broad grants and duplicate global assignment ownership', async t => {
  const f = await fixture(t);
  for (const raw of [
    { ...f.raw, deployment: { packageDigest: f.version.packageDigest } },
    { ...f.raw, deployment: { ...f.version, stateFormat: 2 } },
    { ...f.raw, deployment: { ...f.version, runtimeVersion: 'latest' } },
    { ...f.raw, threadId: 'chosen' }, { ...f.raw, tools: ['direct_http'] },
  ]) assert.throws(() => new AssignmentPolicy([raw], () => f.version.packageDigest, () => 1000));
  assert.throws(() => new AssignmentPolicy([f.raw, { ...f.raw, approvalId: 'other' }], () => f.version.packageDigest, () => 1000), { code: 'MARKET_POLICY' });
  assert.throws(() => new AssignmentPolicy([f.raw], () => f.version.packageDigest, () => 2000), { code: 'MARKET_POLICY' });
  const noRuntime = new AssignmentPolicy([f.raw], () => f.version.packageDigest, () => 1000);
  assert.throws(() => noRuntime.approvalForBinding(f.scope, f.input.deploymentId, 'approved'), { code: 'MARKET_POLICY' });
});

test('approved Market binding survives checkpointed worker replacement while the old capability stays revoked', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/v1/operator/assignments', 'POST', f.input)).status, 200);
  const binding = f.store.assignmentBinding(f.scope);
  for (const workerId of ['first', 'fresh']) f.store.registerReadyWorker({ workerId, endpoint: 'http://127.0.0.1:1234', evidenceRef: 'synthetic-only', validUntil: 100000, mode: 'local' });
  const first = f.store.allocate(f.scope), oldToken = f.store.issueCapability(first, 'market', 1000, 'assignment');
  const options = { store: f.store, signal: new AbortController().signal, purpose: 'market' as const, authorizeAssignment: (scope: { tenantId: string; threadId: string; assignmentId: string }) => { f.policy.allowedTools(scope); } };
  const admitted = admitGatewayCapability({ ...options, token: oldToken });
  const saved = { tenantId: f.scope.tenantId, threadId: f.scope.threadId, ...f.version, id: 'checkpoint-one', digest: 'sha256:' + 'c'.repeat(64), bytes: 42, createdAt: 1000, generation: first.generation, interrupted: false };
  f.store.beginCheckpoint(first); f.store.commitCheckpoint(first, saved); f.store.finishSuspend(first, saved.id);
  await assert.rejects(admitted.guard.assertActive());
  f.store.recordWorkerDestroyed(first.workerId); const fresh = f.store.allocate(f.scope);
  assert.notEqual(fresh.workerId, first.workerId); assert.equal(fresh.generation, first.generation + 1);
  assert.equal(f.store.enrollmentCheckpoint(fresh)?.id, saved.id);
  assert.deepEqual(f.store.assignmentBinding(f.scope), binding);
  assert.throws(() => admitGatewayCapability({ ...options, token: oldToken }), { code: 'UNAUTHORIZED' });
  const newToken = f.store.issueCapability(fresh, 'market', 1000, 'assignment');
  await admitGatewayCapability({ ...options, token: newToken }).guard.assertActive();
  assert.throws(() => f.store.issueCapability(fresh, 'market', 1000, 'agent-chosen'), { code: 'ASSIGNMENT_REQUIRED' });
  // An exact binding retry acknowledges existing authority without changing a running thread.
  assert.equal((await f.request('/v1/operator/assignments', 'POST', f.input)).status, 200);
});
