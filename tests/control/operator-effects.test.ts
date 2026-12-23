import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { ControlStore } from '../../src/control/store.ts';
import { OperatorAuthenticator } from '../../src/control/operator.ts';
import { createOperatorEffectsHandler } from '../../src/control/operator-effects.ts';

const token = 'synthetic-operator-only-' + 'o'.repeat(43), tenantToken = 'synthetic-tenant-' + 't'.repeat(43);
const version = { packageDigest: 'sha256:' + '11'.repeat(32), imageDigest: 'sha256:' + '22'.repeat(32), runtimeVersion: '2.6.7', stateFormat: 1 as const };
/** Real HTTP and durable SQLite; no upstream effects, cloud calls or live TEE claims. */
async function fixture(t: TestContext, approved = true) {
  const directory = await mkdtemp(join(tmpdir(), 'operator-effects-')), path = join(directory, 'control.db');
  const options = { path, authorityDirectory: join(directory, 'authority'), mode: 'local' as const, clock: { now: () => 1000 } };
  let store = new ControlStore(options);
  const deploymentId = store.createDeployment('tenant', version, 'private-manifest-ref'), scope = store.createThread('tenant', deploymentId);
  if (approved) store.bindApprovedAssignment(scope, deploymentId, { ...version, tenantId: 'tenant', assignmentId: 'assignment', approvalId: 'private-approval-id', approvalDigest: 'sha256:' + '33'.repeat(32), expiresAt: 2000 });
  else store.bindAssignment(scope, 'assignment');
  store.registerReadyWorker({ workerId: 'worker', endpoint: 'http://127.0.0.1:1234', evidenceRef: 'synthetic-only', validUntil: 100000, mode: 'local' });
  const lease = store.allocate(scope), capability = store.issueCapability(lease, 'market', 1000, 'assignment'), lifetime = new AbortController();
  const auth = new OperatorAuthenticator(token, [tenantToken]);
  const server = createServer((request, response) => createOperatorEffectsHandler({ auth, store, signal: lifetime.signal })(request, response));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); const address = server.address(); assert(address && typeof address !== 'string');
  t.after(async () => { lifetime.abort(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); store.close(); await rm(directory, { recursive: true, force: true }); });
  const body = () => ({ tenantId: scope.tenantId, threadId: scope.threadId, assignmentId: 'assignment', generation: store.getThread(scope).generation });
  const request = async (input: unknown = body(), bearer: string | null = token, route = '/v1/operator/effects/observe') => {
    const response = await fetch(`http://127.0.0.1:${address.port}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(input) });
    return { status: response.status, text: await response.text() };
  };
  const raw = (run: (db: DatabaseSync) => void) => { const db = new DatabaseSync(path); try { run(db); } finally { db.close(); } };
  const prepare = () => store.prepareOutbox(lease, 'progress', randomUUID(), 'private-payload-ref');
  return { get store() { return store; }, scope, lease, capability, body, request, raw, prepare, lifetime,
    reopen: () => { store.close(); store = new ControlStore(options); } };
}

test('operator sees finite complete local statuses and proven cancellation across restart, never private references', async t => {
  const f = await fixture(t), pending = f.prepare(), completed = f.prepare();
  f.store.transitionOutbox(f.lease, completed.id, 'sending'); f.store.transitionOutbox(f.lease, completed.id, 'completed');
  const cancelled = f.prepare(); f.store.transitionOutbox(f.lease, cancelled.id, 'sending'); f.store.reconcileOutbox(f.lease, cancelled.id, 'private-proof-ref', 'cancelled');
  const legacy = f.prepare(); f.raw(db => db.prepare("UPDATE outbox SET status='cancelled' WHERE id=?").run(legacy.id));
  const unknown = f.prepare(); f.store.transitionOutbox(f.lease, unknown.id, 'sending'); f.store.transitionOutbox(f.lease, unknown.id, 'unknown');
  f.reopen(); const result = await f.request(); assert.equal(result.status, 200);
  const value = JSON.parse(result.text);
  assert.deepEqual(Object.keys(value).sort(), ['schema', 'tenantId', 'threadId', 'assignmentId', 'generation', 'observedAt', 'complete', 'effects'].sort());
  assert.equal(value.schema, 'tee-agents/operator-effects@1'); assert.equal(value.complete, true); assert(Number.isSafeInteger(value.observedAt));
  assert.deepEqual(value.effects, [
    { id: pending.id, status: 'pending', cancellationProven: false }, { id: completed.id, status: 'completed', cancellationProven: false },
    { id: cancelled.id, status: 'cancelled', cancellationProven: true }, { id: legacy.id, status: 'cancelled', cancellationProven: false },
    { id: unknown.id, status: 'unknown', cancellationProven: false },
  ].sort((a, b) => a.id.localeCompare(b.id)));
  for (const secret of ['private-payload-ref', 'private-proof-ref', 'private-approval-id', 'private-manifest-ref', f.lease.epoch, token, f.capability, 'proof_ref', 'request_key']) assert(!result.text.includes(secret));
  assert.throws(() => f.store.beginDeletion(f.scope), { code: 'DELETION_RECONCILIATION_REQUIRED' });
});

test('authentication, exact approved assignment and finite input fail before effects enumeration', async t => {
  const f = await fixture(t); let reads = 0;
  const original = f.store.observeEffects.bind(f.store); t.mock.method(f.store, 'observeEffects', (...args: Parameters<ControlStore['observeEffects']>) => { reads++; return original(...args); });
  for (const bearer of [null, tenantToken, f.capability]) assert.equal((await f.request(f.body(), bearer)).status, 401);
  for (const change of [{ generation: -1 }, { generation: 1.5 }, { generation: '1' }, { extra: 'unapproved' }, { assignmentId: 'x'.repeat(2000) }]) assert((await f.request({ ...f.body(), ...change })).status >= 400);
  assert.equal((await f.request(f.body(), token, '/v1/operator/effects/observe?cursor=extra')).status, 400); assert.equal(reads, 0);
  for (const change of [{ tenantId: 'foreign' }, { threadId: 'foreign' }, { assignmentId: 'foreign' }, { generation: 2 }]) assert((await f.request({ ...f.body(), ...change })).status >= 400);
  const legacy = await fixture(t, false); assert.equal((await legacy.request()).status, 409);
});

test('fixed 1000-row cap never returns a partial success or hides a foreign assignment', async t => {
  const f = await fixture(t);
  f.raw(db => {
    db.exec('BEGIN'); const insert = db.prepare('INSERT INTO outbox VALUES (?,?,?,?,?,?,?,?)');
    for (let n = 0; n < 1000; n++) insert.run(`effect-${String(n).padStart(4, '0')}`, f.scope.tenantId, f.scope.threadId, 'assignment', 'progress', `key-${n}`, 'private-payload-ref', 'completed');
    db.exec('COMMIT');
  });
  const complete = await f.request(); assert.equal(complete.status, 200); assert.equal(JSON.parse(complete.text).effects.length, 1000);
  f.raw(db => db.prepare('INSERT INTO outbox VALUES (?,?,?,?,?,?,?,?)').run('effect-extra', f.scope.tenantId, f.scope.threadId, 'assignment', 'progress', 'extra', 'private-payload-ref', 'pending'));
  const overflow = await f.request(); assert.equal(overflow.status, 409); assert.equal(JSON.parse(overflow.text).error.code, 'OPERATOR_EFFECTS_INCOMPLETE'); assert(!overflow.text.includes('effects":'));
  f.raw(db => { db.prepare('DELETE FROM outbox WHERE id=?').run('effect-extra'); db.prepare('UPDATE outbox SET assignment=? WHERE id=?').run('foreign', 'effect-0000'); });
  assert.equal(JSON.parse((await f.request()).text).error.code, 'ASSIGNMENT_MISMATCH');
  f.raw(db => db.prepare('UPDATE outbox SET assignment=?,status=? WHERE id=?').run('assignment', 'private-arbitrary-status', 'effect-0000'));
  const corrupt = await f.request(); assert.equal(JSON.parse(corrupt.text).error.code, 'OPERATOR_METADATA'); assert(!corrupt.text.includes('private-arbitrary-status'));
});

test('retained terminal unknown effects remain observable without reopening a lease or mutation authority', async t => {
  const f = await fixture(t), effect = f.prepare(); f.store.transitionOutbox(f.lease, effect.id, 'sending'); f.store.transitionOutbox(f.lease, effect.id, 'unknown');
  const old = f.body(); f.store.authority.tombstone(f.scope); f.reopen();
  assert.equal(f.store.getThread(f.scope).status, 'deleting'); assert.equal(f.store.workerStatus('worker'), 'quarantined');
  assert.equal((await f.request(old)).status, 409);
  const response = await f.request(); assert.equal(response.status, 200); assert.deepEqual(JSON.parse(response.text).effects, [{ id: effect.id, status: 'unknown', cancellationProven: false }]);
  assert.throws(() => f.store.currentLease(f.scope), { code: 'THREAD_DELETED' });
  assert.throws(() => f.store.reconcileOutbox(f.lease, effect.id, 'untrusted-proof', 'cancelled'), { code: 'THREAD_DELETED' });
  assert.throws(() => f.store.completeDeletion(f.scope), { code: 'DELETION_RECONCILIATION_REQUIRED' });
  assert.throws(() => f.store.authenticateCapability(f.capability, 'market'), { code: 'UNAUTHORIZED' });
});

for (const changed of ['status', 'binding', 'generation', 'epoch', 'tombstone', 'shutdown'] as const) test(`final ${changed} fence suppresses stale effects output`, async t => {
  const f = await fixture(t), effect = f.prepare(), original = f.store.observeEffects.bind(f.store); let reads = 0;
  t.mock.method(f.store, 'observeEffects', (...args: Parameters<ControlStore['observeEffects']>) => {
    const result = original(...args);
    if (++reads === 1) {
      if (changed === 'status') f.store.transitionOutbox(f.lease, effect.id, 'sending');
      else if (changed === 'binding') f.raw(db => db.prepare('UPDATE assignment_bindings SET approval_digest=?').run('sha256:' + '44'.repeat(32)));
      else if (changed === 'generation') f.raw(db => db.prepare('UPDATE threads SET generation=generation+1 WHERE id=?').run(f.scope.threadId));
      else if (changed === 'epoch') Object.defineProperty(f.store.authority, 'epoch', { value: 'synthetic-other-epoch' });
      else if (changed === 'tombstone') f.store.authority.tombstone(f.scope);
      else f.lifetime.abort();
    }
    return result;
  });
  const response = await f.request(); assert(response.status >= 400); assert(!response.text.includes(effect.id)); assert(!response.text.includes('effects":'));
});
