import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { IncomingMessage } from 'node:http';
import { ControlStore } from '../../src/control/store.ts';
import { ThreadContentStore } from '../../src/control/content.ts';
import { createContentArtifactRepository, createControlMarketAuthorizer, createControlMarketJournal } from '../../src/market/adapters.ts';
import type { DurableMarketRecords } from '../../src/market/adapters.ts';
import { MarketGateway } from '../../src/market/gateway.ts';
import { fixture, limits } from './fixtures.ts';

function durable(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'market-adapter-')); let now = 1000;
  const options = { path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'local' as const, clock: { now: () => now } };
  let store = new ControlStore(options);
  const deployment = store.createDeployment('tenant-a', { packageDigest: `sha256:${'a'.repeat(64)}`, imageDigest: `sha256:${'b'.repeat(64)}`, runtimeVersion: '2.6.7', stateFormat: 1 }, 'manifest-a');
  const scope = store.createThread('tenant-a', deployment);
  store.registerReadyWorker({ workerId: 'worker-a', endpoint: 'http://127.0.0.1:1234', evidenceRef: 'synthetic', validUntil: 100_000, mode: 'local' });
  const lease = store.allocate(scope); store.bindAssignment(scope, 'assignment-a');
  const token = store.issueCapability(lease, 'market', 10_000, 'assignment-a');
  const content = new ThreadContentStore(join(directory, 'content'));
  const controller = new AbortController();
  const request = { headers: { authorization: `Bearer ${token}` } } as IncomingMessage;
  const f = fixture();
  const records: DurableMarketRecords = {
    async putPayload(scope, payload) { return (await content.put(scope, Buffer.from(payload))).ref; },
    async putResult(_scope, id, value) { writeFileSync(join(directory, `${id}.json`), JSON.stringify(value)); },
    async getResult(_scope, id) { return JSON.parse(readFileSync(join(directory, `${id}.json`), 'utf8')); },
    async getProof(scope, id, _ref) { return { intentId: id, assignmentId: scope.assignmentId, outcome: 'completed', result: { recorded: true } }; },
  };
  function authorize() { return createControlMarketAuthorizer(store, { allowedTools: () => f.context.allowedTools, signalFor: () => controller.signal }); }
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { get store() { return store; }, scope, lease, token, controller, request, records, content, authorize,
    advance(milliseconds: number) { now += milliseconds; },
    reopen() { store.close(); store = new ControlStore(options); },
  };
}

test('real control capability binds assignment and rechecks expiry, worker lease and purpose', async t => {
  const d = durable(t); const authorizer = d.authorize(); const context = await authorizer(d.request);
  assert.equal(context.assignmentId, 'assignment-a'); await context.guard.assertActive();
  const inferenceToken = d.store.issueCapability(d.lease, 'inference', 10_000);
  await assert.rejects(authorizer({ headers: { authorization: `Bearer ${inferenceToken}` } } as IncomingMessage), { code: 'MARKET_SCOPE' });
  await assert.rejects(authorizer({ headers: { authorization: 'Bearer forged' } } as IncomingMessage), { code: 'MARKET_SCOPE' });
  d.advance(10_001);
  await assert.rejects(context.guard.assertActive(), { code: 'MARKET_SCOPE' });
  await assert.rejects(authorizer(d.request), { code: 'MARKET_SCOPE' });
});

test('supervisor cancellation immediately fences an already issued Market context', async t => {
  const d = durable(t); const context = await d.authorize()(d.request);
  d.controller.abort(); await assert.rejects(context.guard.assertActive(), { code: 'MARKET_CANCELLED' });
});

test('real SQLite outbox survives reopen, blocks renamed retries, and reconciles from scoped proof', async t => {
  const d = durable(t); const context = await d.authorize()(d.request);
  const f = fixture({ journal: createControlMarketJournal(d.store, d.records) }); await f.initialize();
  f.state.respond = async () => { throw new Error('simulated lost acknowledgment'); };
  await assert.rejects(f.gateway.call(context, 'market_start_assignment', { request_key: 'one' }), { code: 'MARKET_UNAVAILABLE' });
  const payloadRef = await d.records.putPayload(context, '{"request_key":"one"}');
  const intent = d.store.prepareOutbox(d.lease, 'market_start_assignment', 'one', payloadRef);
  assert.equal(intent.status, 'unknown');
  d.reopen();
  const nextContext = await d.authorize()(d.request);
  const journal = createControlMarketJournal(d.store, d.records);
  const next = new MarketGateway({ ...f.dependencies, journal }, limits); await next.initialize(d.controller.signal);
  await assert.rejects(next.call(nextContext, 'market_start_assignment', { request_key: 'one' }), { code: 'MARKET_UNKNOWN' });
  await assert.rejects(next.call(nextContext, 'market_start_assignment', { request_key: 'renamed' }), { code: 'MARKET_UNKNOWN' });
  assert.equal(f.calls.length, 1);
  await next.reconcile(nextContext, intent.id, 'proof-authoritative-observation');
  assert.equal(d.store.outboxStatus(d.scope, intent.id), 'completed');
  assert.deepEqual(await next.call(nextContext, 'market_start_assignment', { request_key: 'one' }), { recorded: true });
  assert.equal(f.calls.length, 1);
});

test('journal canonical payload keys deduplicate while changed content and unrelated proof are rejected', async t => {
  const d = durable(t); const context = await d.authorize()(d.request);
  const journal = createControlMarketJournal(d.store, d.records);
  const first = await journal.prepare(context, 'market_send_message', 'canonical', { request_key: 'canonical', body: 'hello' });
  const second = await journal.prepare(context, 'market_send_message', 'canonical', { body: 'hello', request_key: 'canonical' });
  assert.equal(first.id, second.id);
  await assert.rejects(journal.prepare(context, 'market_send_message', 'canonical', { body: 'changed', request_key: 'canonical' }));
  await journal.transition(context, first.id, 'sending'); await journal.transition(context, first.id, 'unknown');
  const bad = createControlMarketJournal(d.store, { ...d.records, async getProof() { return { intentId: 'foreign', assignmentId: 'assignment-a', outcome: 'completed', result: {} }; } });
  await assert.rejects(bad.reconcile(context, first.id, 'proof-other-intent'), { code: 'MARKET_UNKNOWN' });
  assert.equal(d.store.outboxStatus(d.scope, first.id), 'unknown');
});

test('content artifact handles survive repository replacement and enforce both tenant and assignment scope', async t => {
  const d = durable(t); const f = fixture();
  const scope = { ...d.scope, assignmentId: 'assignment-a' };
  const artifact = { ...f.local(), scope };
  const first = createContentArtifactRepository(d.content); const handle = await first.register(artifact);
  assert.match(handle, /^blob-[a-f0-9]{64}$/);
  const second = createContentArtifactRepository(d.content);
  const restored = await second.get(scope, handle);
  assert.deepEqual(Buffer.from(restored.bytes!), Buffer.from(artifact.bytes!));
  await assert.rejects(second.get({ ...scope, assignmentId: 'assignment-b' }, handle), { code: 'MARKET_SCOPE' });
  await assert.rejects(second.get({ ...scope, tenantId: 'tenant-b' }, handle), { code: 'MARKET_ARTIFACT' });
});
