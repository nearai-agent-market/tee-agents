import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { ControlStore } from '../../src/control/store.ts';
import { GatewayRecords } from '../../src/services/gateway-records.ts';
import { createOperatorHandler, OperatorAuthenticator, type OperatorPoolService } from '../../src/control/operator.ts';
import { createOperatorInferenceHandler } from '../../src/control/operator-inference.ts';

const token = 'synthetic-operator-' + 'o'.repeat(43), tenantToken = 'synthetic-tenant-' + 't'.repeat(43);
const version = { packageDigest: 'sha256:' + '11'.repeat(32), imageDigest: 'sha256:' + '22'.repeat(32), runtimeVersion: '2.6.7', stateFormat: 1 as const };
const evidence = { completionId: 'private-completion-id', model: 'private/provider-model', policyVersion: 'private-policy', signatureKind: 'provider_tee' as const, completionTokens: 7, totalTokens: 19, outputBytes: 123 };

/** Real durable stores and production handlers, with in-memory HTTP streams only.
 * No sockets, provider calls, credentials or live verification claims. */
async function fixture(t: TestContext, timeoutMs = 1000) {
  const directory = await mkdtemp(join(tmpdir(), 'operator-inference-')), path = join(directory, 'control.db');
  const time = { now: 1000 }, options = { path, authorityDirectory: join(directory, 'authority'), mode: 'local' as const, clock: { now: () => time.now } };
  let store = new ControlStore(options);
  const deploymentId = store.createDeployment('tenant', version, 'private-manifest-ref'), thread = store.createThread('tenant', deploymentId);
  const scope = { tenantId: thread.tenantId, threadId: thread.threadId };
  store.registerReadyWorker({ workerId: 'worker', endpoint: 'http://127.0.0.1:1234', evidenceRef: 'synthetic-only', validUntil: 100000, mode: 'local' });
  const lease = store.allocate(scope), capability = store.issueCapability(lease, 'inference', 1000), lifetime = new AbortController();
  const makeRecords = () => new GatewayRecords({ path: join(directory, 'gateway.db'), maxRecordBytes: 16384, maxThreadBytes: 1024 * 1024,
    assertScope(value) { store.getThread(value); assert(!store.authority.contains(value)); },
    assertDeleted() { throw new Error('No removal is allowed by this diagnostic fixture.'); },
  });
  let records = makeRecords(); const state = { reads: 0, afterRead: async () => {} };
  const auth = new OperatorAuthenticator(token, [tenantToken]);
  const request = (body: unknown = scope, bearer: string | null = token, route = '/v1/operator/inference/observe', method = 'POST', mounted = true): Promise<{ status: number; text: string; headers: Record<string, string> }> => new Promise(resolve => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage;
    req.method = method; req.url = route; req.headers = { 'content-type': 'application/json', ...(bearer ? { authorization: 'Bearer ' + bearer } : {}) };
    let status = 0, sent = false, headers: Record<string, string> = {};
    const response = new EventEmitter() as ServerResponse;
    Object.defineProperty(response, 'headersSent', { get: () => sent }); response.destroyed = false;
    response.writeHead = ((value: number, input: Record<string, string>) => { status = value; headers = input; sent = true; return response; }) as typeof response.writeHead;
    response.end = ((value: string) => { resolve({ status, text: value, headers }); return response; }) as typeof response.end;
    response.destroy = (() => { response.destroyed = true; resolve({ status, text: '', headers }); return response; }) as typeof response.destroy;
    const inference = createOperatorInferenceHandler({ auth, store, signal: lifetime.signal, timeoutMs, records: {
      async summarizeInferenceEvidence(value) { state.reads++; const result = await records.summarizeInferenceEvidence(value); await state.afterRead(); return result; },
    } });
    const handler = mounted ? createOperatorHandler({ auth, inference, pool: new Proxy({}, { get: () => { throw new Error('Pool action forbidden.'); } }) as OperatorPoolService }) : inference;
    handler(req, response);
  });
  const raw = (run: (db: DatabaseSync) => void, database = path) => { const db = new DatabaseSync(database); try { run(db); } finally { db.close(); } };
  t.after(async () => { lifetime.abort(); records.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  return { get store() { return store; }, get records() { return records; }, directory, scope, lease, capability, time, state, request, raw, lifetime,
    reopen() { records.close(); store.close(); store = new ControlStore(options); records = makeRecords(); } };
}

test('operator receives only complete lifetime receipt totals across restart, never turn/output claims', async t => {
  const f = await fixture(t);
  await f.records.recordEvidence(f.scope, evidence);
  await f.records.recordEvidence(f.scope, { ...evidence, completionId: 'another-private-id', completionTokens: 3, totalTokens: 8 });
  f.reopen();
  for (const method of ['allocate', 'beginDeletion', 'finishTurn', 'renew', 'expireLeases'] as const) t.mock.method(f.store, method, () => { throw new Error('Observation attempted mutation.'); });
  const response = await f.request(); assert.equal(response.status, 200); assert.equal(response.headers['cache-control'], 'no-store');
  const value = JSON.parse(response.text);
  assert.deepEqual({ ...value, observedAt: 0 }, { schema: 'tee-agents/operator-inference@1', ...f.scope, observedAt: 0,
    complete: true, scope: 'thread-lifetime', evidence: 'verified_provider_receipts', verifiedReceipts: 2, completionTokens: 10, totalTokens: 27,
    turnCompletion: 'not_recorded', outputRelease: 'not_recorded', generationAttribution: 'not_recorded' });
  assert(Number.isSafeInteger(value.observedAt));
  for (const secret of [token, tenantToken, f.capability, f.lease.epoch, evidence.completionId, evidence.model, evidence.policyVersion, 'outputBytes', 'private-manifest-ref']) assert(!response.text.includes(secret));
});

test('no recorded evidence is explicit and interrupted expired threads remain observable without a new lease', async t => {
  const f = await fixture(t);
  let response = await f.request(), value = JSON.parse(response.text);
  assert.equal(response.status, 200); assert.equal(value.evidence, 'none_recorded'); assert.equal(value.verifiedReceipts, 0); assert.equal(value.totalTokens, 0); assert.equal(value.outputRelease, 'not_recorded');
  await f.records.recordEvidence(f.scope, evidence);
  f.time.now = f.lease.expiresAt + 1; f.store.expireLeases();
  assert.equal(f.store.getThread(f.scope).status, 'interrupted'); assert.equal(f.store.currentLease(f.scope), undefined);
  response = await f.request(); value = JSON.parse(response.text); assert.equal(response.status, 200); assert.equal(value.verifiedReceipts, 1);
  assert.equal(f.store.currentLease(f.scope), undefined); assert.equal(f.store.workerStatus('worker'), 'quarantined');
});

test('exact operator scope and bounded input are required before record reads', async t => {
  const f = await fixture(t);
  for (const bearer of [null, tenantToken, f.capability]) assert.equal((await f.request(f.scope, bearer)).status, 401);
  for (const body of [{ ...f.scope, tenantId: 'foreign' }, { ...f.scope, threadId: 'missing' }, { ...f.scope, assignmentId: 'not-accepted' }, { ...f.scope, generation: 1 }, { ...f.scope, threadId: 'x'.repeat(2000) }, null]) assert((await f.request(body)).status >= 400);
  assert.equal((await f.request(f.scope, token, '/v1/operator/inference/observe?extra=true')).status, 400);
  assert.equal((await f.request(f.scope, token, '/v1/operator/inference/observe', 'GET')).status, 400);
  assert.equal(f.state.reads, 0);
});

test('corrupt and legacy records reject rather than report zero or partial evidence', async t => {
  const f = await fixture(t); await f.records.recordEvidence(f.scope, evidence);
  f.raw(db => db.prepare("UPDATE records SET body=? WHERE kind='inference'").run('{"private":"not-verified"}'), join(f.directory, 'gateway.db'));
  const response = await f.request(); assert.equal(response.status, 409); assert.equal(JSON.parse(response.text).error.code, 'INFERENCE_EVIDENCE_INVALID');
  assert(!response.text.includes('verifiedReceipts')); assert(!response.text.includes('not-verified'));
});

for (const changed of ['generation', 'deployment', 'status', 'worker', 'epoch', 'tombstone', 'shutdown'] as const) test(`final ${changed} scope fence suppresses a previously read summary`, async t => {
  const f = await fixture(t); await f.records.recordEvidence(f.scope, evidence);
  f.state.afterRead = async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    if (changed === 'epoch') Object.defineProperty(f.store.authority, 'epoch', { value: 'new-epoch' });
    else if (changed === 'tombstone') f.store.authority.tombstone(f.scope);
    else if (changed === 'shutdown') f.lifetime.abort();
    else f.raw(db => {
      if (changed === 'generation') db.prepare('UPDATE threads SET generation=generation+1 WHERE id=?').run(f.scope.threadId);
      else if (changed === 'deployment') db.prepare('UPDATE deployments SET package_digest=?').run('sha256:' + '33'.repeat(32));
      else if (changed === 'status') db.prepare('UPDATE threads SET status=? WHERE id=?').run('checkpointing', f.scope.threadId);
      else db.prepare('UPDATE threads SET worker=NULL WHERE id=?').run(f.scope.threadId);
    });
  };
  const response = await f.request(); assert(response.status >= 400); assert.equal(f.state.reads, 1); assert(!response.text.includes('verifiedReceipts'));
});

test('already terminal threads fail before any gateway evidence read', async t => {
  const f = await fixture(t); await f.records.recordEvidence(f.scope, evidence); f.store.authority.tombstone(f.scope);
  const response = await f.request(); assert.equal(response.status, 410); assert.equal(f.state.reads, 0);
});

test('stalled and cancelled readers cannot release late evidence', async t => {
  for (const cancel of [false, true]) {
    const f = await fixture(t, 30); await f.records.recordEvidence(f.scope, evidence); let finish = () => {};
    f.state.afterRead = () => new Promise<void>(resolve => { finish = resolve; if (cancel) f.lifetime.abort(); });
    const response = await f.request(); assert.equal(response.status, 409); assert.equal(JSON.parse(response.text).error.code, 'INFERENCE_OBSERVATION_CANCELLED'); assert(!response.text.includes('verifiedReceipts'));
    finish(); await new Promise<void>(resolve => setImmediate(resolve)); assert.equal(f.state.reads, 1);
  }
});
