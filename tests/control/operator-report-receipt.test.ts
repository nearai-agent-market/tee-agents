import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { ControlStore } from '../../src/control/store.ts';
import { GatewayRecords } from '../../src/services/gateway-records.ts';
import { OperatorAuthenticator } from '../../src/control/operator.ts';
import { createOperatorReportReceiptHandler } from '../../src/control/operator-report-receipt.ts';

const token = 'synthetic-operator-' + 'o'.repeat(43), tenantToken = 'synthetic-tenant-' + 't'.repeat(43);
const version = { packageDigest: 'sha256:' + '11'.repeat(32), imageDigest: 'sha256:' + '22'.repeat(32), runtimeVersion: '2.6.7', stateFormat: 1 as const };
const receipt = { recorded: true, submittedMarkdownSha256: 'aa'.repeat(32), assignmentId: 'assignment', submittedAt: '2026-12-22T00:00:00.123456Z' };

/** Real HTTP, scoped SQLite records and allocator. No upstream calls, credentials or TEE claims. */
async function fixture(t: TestContext, approved = true, timeoutMs = 1000) {
  const directory = await mkdtemp(join(tmpdir(), 'operator-report-receipt-')), path = join(directory, 'control.db');
  const time = { now: 1000 }, options = { path, authorityDirectory: join(directory, 'authority'), mode: 'local' as const, clock: { now: () => time.now } };
  let store = new ControlStore(options);
  const deploymentId = store.createDeployment('tenant', version, 'private-manifest-ref'), scope = store.createThread('tenant', deploymentId);
  if (approved) store.bindApprovedAssignment(scope, deploymentId, { ...version, tenantId: 'tenant', assignmentId: 'assignment', approvalId: 'private-approval-id', approvalDigest: 'sha256:' + '33'.repeat(32), expiresAt: 100000 });
  else store.bindAssignment(scope, 'assignment');
  store.registerReadyWorker({ workerId: 'worker', endpoint: 'http://127.0.0.1:1234', evidenceRef: 'synthetic-only', validUntil: 100000, mode: 'local' });
  const lease = store.allocate(scope), capability = store.issueCapability(lease, 'market', 1000, 'assignment'), lifetime = new AbortController();
  const makeRecords = () => new GatewayRecords({ path: join(directory, 'gateway.db'), maxRecordBytes: 16384, maxThreadBytes: 65536,
    assertScope(value) { assert.equal(value.tenantId, scope.tenantId); assert.equal(value.threadId, scope.threadId); assert.equal(value.assignmentId, store.assignmentFor(scope)); assert(!store.authority.contains(scope)); },
    assertDeleted() { throw new Error('Deletion is not permitted by this read-only test.'); },
  });
  let records = makeRecords();
  const state = { reads: 0, afterRead: async () => {} };
  const auth = new OperatorAuthenticator(token, [tenantToken]);
  const server = createServer((request, response) => createOperatorReportReceiptHandler({ auth, store, signal: lifetime.signal, timeoutMs,
    records: { async getResult(value, id) { state.reads++; const result = await records.getResult(value, id); await state.afterRead(); return result; } },
  })(request, response));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); const address = server.address(); assert(address && typeof address !== 'string');
  t.after(async () => { lifetime.abort(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); records.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  const body = (effectId: string) => ({ ...scope, assignmentId: 'assignment', generation: store.getThread(scope).generation, effectId });
  // Select only the requested public fields; ThreadRecord contains additional private state.
  const input = (effectId: string) => { const value = body(effectId); return { tenantId: value.tenantId, threadId: value.threadId, assignmentId: value.assignmentId, generation: value.generation, effectId }; };
  const request = async (value: unknown, bearer: string | null = token, route = '/v1/operator/effects/report-receipt') => {
    const response = await fetch(`http://127.0.0.1:${address.port}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(value) });
    return { status: response.status, text: await response.text() };
  };
  const raw = (run: (db: DatabaseSync) => void, database = path) => { const db = new DatabaseSync(database); try { run(db); } finally { db.close(); } };
  async function complete(value: unknown = receipt, kind = 'market_submit_deliverable') {
    const effect = store.prepareOutbox(lease, kind, randomUUID(), 'private-payload-ref');
    store.transitionOutbox(lease, effect.id, 'sending');
    await records.putResult({ ...scope, assignmentId: 'assignment' }, effect.id, value);
    store.transitionOutbox(lease, effect.id, 'completed'); return effect.id;
  }
  return { get store() { return store; }, get records() { return records; }, directory, scope, lease, capability, time, state, input, request, raw, complete, lifetime,
    reopen() { records.close(); store.close(); store = new ControlStore(options); records = makeRecords(); } };
}

test('operator receives only an intact completed report receipt across SQLite restart without any mutation', async t => {
  const f = await fixture(t), id = await f.complete(); f.reopen();
  for (const method of ['prepareOutbox', 'transitionOutbox', 'reconcileOutbox', 'beginDeletion', 'allocate'] as const) t.mock.method(f.store, method, () => { throw new Error('Read-only observation attempted a mutation.'); });
  const result = await f.request(f.input(id)); assert.equal(result.status, 200);
  const value = JSON.parse(result.text);
  assert.deepEqual(Object.keys(value).sort(), ['schema', 'tenantId', 'threadId', 'assignmentId', 'generation', 'effectId', 'observedAt', 'receipt'].sort());
  assert.equal(value.schema, 'tee-agents/operator-report-receipt@1'); assert.equal(value.effectId, id); assert(Number.isSafeInteger(value.observedAt)); assert.deepEqual(value.receipt, receipt);
  assert.equal(f.store.outboxStatus(f.scope, id), 'completed');
  for (const secret of ['private-payload-ref', 'private-approval-id', 'private-manifest-ref', f.lease.epoch, token, tenantToken, f.capability, 'sender', 'account', 'proofRef', 'body']) assert(!result.text.includes(secret));
});

test('operator authentication and exact approved scope are required before record reads', async t => {
  const f = await fixture(t), id = await f.complete();
  for (const bearer of [null, tenantToken, f.capability]) assert.equal((await f.request(f.input(id), bearer)).status, 401);
  for (const change of [{ generation: 0 }, { generation: '1' }, { generation: 1.5 }, { generation: 2 }, { tenantId: 'foreign' }, { threadId: 'foreign' }, { assignmentId: 'foreign' }, { effectId: 'foreign' }, { payloadRef: 'unapproved' }, { effectId: 'x'.repeat(2000) }]) assert((await f.request({ ...f.input(id), ...change })).status >= 400);
  assert.equal((await f.request(f.input(id), token, '/v1/operator/effects/report-receipt?extra=true')).status, 400); assert.equal(f.state.reads, 0);
  const legacy = await fixture(t, false), legacyId = await legacy.complete(); assert.equal((await legacy.request(legacy.input(legacyId))).status, 409); assert.equal(legacy.state.reads, 0);
});

test('pending, sending, unknown, cancelled, foreign-assignment and non-report effects never read or expose stored receipts', async t => {
  for (const state of ['pending', 'sending', 'unknown', 'cancelled', 'wrong-kind', 'foreign-assignment']) {
    const f = await fixture(t), id = await f.complete();
    f.raw(db => {
      if (state === 'wrong-kind') db.prepare('UPDATE outbox SET kind=? WHERE id=?').run('market_report_progress', id);
      else if (state === 'foreign-assignment') db.prepare('UPDATE outbox SET assignment=? WHERE id=?').run('foreign', id);
      else db.prepare('UPDATE outbox SET status=? WHERE id=?').run(state, id);
    });
    f.reopen(); const result = await f.request(f.input(id)); assert.equal(result.status, 409); assert.equal(f.state.reads, 0); assert(!result.text.includes(receipt.submittedMarkdownSha256));
  }
});

test('legacy, extra-field, malformed, missing and corrupt completed results never fabricate a receipt', async t => {
  const f = await fixture(t);
  for (const value of [{ recorded: true }, { ...receipt, body: 'private-report' }, { ...receipt, recorded: false }, { ...receipt, assignmentId: 'foreign' }, { ...receipt, submittedMarkdownSha256: 'private-value' }, { ...receipt, submittedAt: '2026-12-22 (PRIVATE_MARKER)' }, { ...receipt, submittedAt: '2026-02-30T00:00:00Z' }, null]) {
    const id = await f.complete(value), result = await f.request(f.input(id));
    assert.equal(result.status, 409); assert.equal(JSON.parse(result.text).error.code, 'REPORT_RECEIPT_UNAVAILABLE'); assert(!result.text.includes('receipt":')); assert(!result.text.includes('private-report'));
    assert.equal(f.store.outboxStatus(f.scope, id), 'completed');
  }
  for (const corrupt of [false, true]) {
    const id = await f.complete();
    f.raw(db => corrupt ? db.prepare('UPDATE records SET body=? WHERE kind=? AND id=?').run('{"private":"corrupt"}', 'result', id) : db.prepare('DELETE FROM records WHERE kind=? AND id=?').run('result', id), join(f.directory, 'gateway.db'));
    assert.equal(JSON.parse((await f.request(f.input(id))).text).error.code, 'REPORT_RECEIPT_UNAVAILABLE');
  }
});

for (const changed of ['expiry', 'generation', 'binding', 'epoch', 'quarantine', 'tombstone', 'status', 'kind', 'assignment', 'enrollment', 'checkpointing', 'shutdown'] as const) test(`final ${changed} fence suppresses receipt read before authority changes`, async t => {
  const f = await fixture(t), id = await f.complete();
  f.state.afterRead = async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    if (changed === 'expiry') f.time.now = f.lease.expiresAt + 1;
    else if (changed === 'epoch') Object.defineProperty(f.store.authority, 'epoch', { value: 'synthetic-other-epoch' });
    else if (changed === 'tombstone') f.store.beginDeletion(f.scope);
    else if (changed === 'shutdown') f.lifetime.abort();
    else f.raw(db => {
      if (changed === 'generation') db.prepare('UPDATE threads SET generation=generation+1 WHERE id=?').run(f.scope.threadId);
      else if (changed === 'binding') db.prepare('UPDATE assignment_bindings SET approval_digest=?').run('sha256:' + '44'.repeat(32));
      else if (changed === 'quarantine') db.prepare('UPDATE workers SET status=? WHERE id=?').run('quarantined', f.lease.workerId);
      else if (changed === 'status') db.prepare('UPDATE outbox SET status=? WHERE id=?').run('unknown', id);
      else if (changed === 'kind') db.prepare('UPDATE outbox SET kind=? WHERE id=?').run('market_report_progress', id);
      else if (changed === 'assignment') db.prepare('UPDATE outbox SET assignment=? WHERE id=?').run('foreign', id);
      else if (changed === 'enrollment') db.prepare('UPDATE worker_enrollments SET lease=? WHERE worker=?').run(JSON.stringify({ ...f.lease, threadId: 'foreign' }), f.lease.workerId);
      else db.prepare('UPDATE threads SET status=? WHERE id=?').run('checkpointing', f.scope.threadId);
    });
  };
  const result = await f.request(f.input(id)); assert(result.status >= 400); assert.equal(f.state.reads, 1); assert(!result.text.includes(receipt.submittedMarkdownSha256)); assert(!result.text.includes('receipt":'));
});

test('expired, suspended and deleted initial scopes cannot read receipts or reopen authority', async t => {
  for (const state of ['expired', 'suspended', 'deleted']) {
    const f = await fixture(t), id = await f.complete(), request = f.input(id);
    if (state === 'expired') f.time.now = f.lease.expiresAt + 1;
    else if (state === 'deleted') { f.store.beginDeletion(f.scope); f.store.recordWorkerDestroyed(f.lease.workerId); f.store.completeDeletion(f.scope); }
    else f.raw(db => { db.prepare('DELETE FROM leases WHERE thread=?').run(f.scope.threadId); db.prepare('UPDATE threads SET status=?,worker=NULL WHERE id=?').run('suspended', f.scope.threadId); });
    assert((await f.request(request)).status >= 400); assert.equal(f.state.reads, 0);
  }
});

test('ordinary lease renewal during a record read preserves the same observation authority', async t => {
  const f = await fixture(t), id = await f.complete();
  f.state.afterRead = async () => { f.time.now += 100; f.store.renew(f.lease); };
  const result = await f.request(f.input(id)); assert.equal(result.status, 200); assert.deepEqual(JSON.parse(result.text).receipt, receipt);
});

test('stalled or cancelled record reads remain bounded and late completion cannot release a receipt', async t => {
  for (const cancelled of [false, true]) {
    const f = await fixture(t, true, 50), id = await f.complete(); let finish = () => {};
    f.state.afterRead = () => new Promise<void>(resolve => { finish = resolve; if (cancelled) f.lifetime.abort(); });
    const result = await f.request(f.input(id)); assert.equal(result.status, 409); assert.equal(JSON.parse(result.text).error.code, 'REPORT_RECEIPT_CANCELLED'); assert(!result.text.includes(receipt.submittedMarkdownSha256));
    finish(); await new Promise<void>(resolve => setImmediate(resolve)); assert.equal(f.state.reads, 1); assert.equal(f.store.outboxStatus(f.scope, id), 'completed');
  }
});
