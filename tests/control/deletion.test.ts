import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { ControlStore } from '../../src/control/store.ts';
import { TenantAuthenticator } from '../../src/control/auth.ts';
import { createControlServer } from '../../src/control/api.ts';
import { ThreadContentStore } from '../../src/control/content.ts';
import { GatewayRecords } from '../../src/services/gateway-records.ts';
import { createControlMarketJournal } from '../../src/market/adapters.ts';
import type { MarketContext, MarketJournal } from '../../src/market/types.ts';
import { fixture as marketFixture } from '../market/fixtures.ts';

function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
/** Actual SQLite/HTTP/gateway journal; upstream Market and provider cleanup are synthetic. */
async function fixture(t: test.TestContext, wrap: (journal: MarketJournal) => MarketJournal = value => value) {
  const directory = await mkdtemp(join(tmpdir(), 'tee-deletion-'));
  const store = new ControlStore({ path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'local' });
  const deployment = store.createDeployment('tenant-a', { packageDigest: `sha256:${'a'.repeat(64)}`, imageDigest: `sha256:${'b'.repeat(64)}`, runtimeVersion: '2.6.7', stateFormat: 1 }, 'manifest');
  const scope = store.createThread('tenant-a', deployment);
  store.registerReadyWorker({ workerId: 'worker-a', endpoint: 'http://127.0.0.1:1234', evidenceRef: 'synthetic', validUntil: Date.now() + 120000, mode: 'local' });
  const lease = store.allocate(scope, 120000); store.bindAssignment(scope, 'assignment-a');
  const capability = store.issueCapability(lease, 'market', 120000, 'assignment-a');
  const records = new GatewayRecords({ path: join(directory, 'gateway.db'), maxRecordBytes: 4096, maxThreadBytes: 16384,
    assertScope(value) { assert.equal(store.authority.contains(value), false); assert.equal(store.assignmentFor(value), value.assignmentId); },
    assertDeleted(value) { store.assertDeletionSafe(value); assert.equal(store.getThread(value).status, 'deleting'); },
  });
  const journal = createControlMarketJournal(store, records), market = marketFixture({ journal: wrap(journal) }, { operationTimeoutMs: 10000 });
  await market.initialize();
  const context: MarketContext = { ...market.context, ...scope, lease, guard: { signal: market.abort.signal, async assertActive() { store.assertLease(lease); } } };
  const content = new ThreadContentStore(join(directory, 'content')), saved = await content.put(scope, Buffer.from('synthetic-private-retained-content'));
  const token = randomBytes(32).toString('hex'), calls = { cleanup: 0 };
  const server = createControlServer({ store, content, auth: new TenantAuthenticator([{ tenantId: 'tenant-a', token }]),
    async removeContent(value, workerId) {
      calls.cleanup++; store.assertDeletionSafe(value); assert.equal(workerId, lease.workerId);
      store.recordWorkerDestroyed(lease.workerId); await records.removeThread(value);
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); records.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  const remove = () => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/threads/${scope.threadId}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
  return { store, scope, lease, capability, records, journal, market, context, content, saved, calls, remove };
}

test('DELETE wins before the durable sending claim: queued intent cannot dispatch afterwards', async t => {
  const prepared = deferred(), release = deferred(); t.after(() => release.resolve());
  const f = await fixture(t, journal => ({ ...journal, async prepare(...args) { const result = await journal.prepare(...args); prepared.resolve(); await release.promise; return result; } }));
  const operation = assert.rejects(f.market.gateway.call(f.context, 'market_start_assignment', { request_key: 'queued' }), { code: 'MARKET_SCOPE' });
  await prepared.promise;
  const result = await f.remove(); assert.equal(result.status, 200); assert.equal(f.calls.cleanup, 1);
  release.resolve(); await operation;
  assert.equal(f.market.calls.length, 0); assert.equal(f.store.getThread(f.scope).status, 'deleted');
});

test('sending claim wins: HTTP DELETE leaves capabilities, payload and content intact until completion', async t => {
  const entered = deferred(), release = deferred(); t.after(() => release.resolve());
  const f = await fixture(t); f.market.state.respond = async () => { entered.resolve(); await release.promise; return { accepted: true }; };
  const operation = f.market.gateway.call(f.context, 'market_start_assignment', { request_key: 'submitted' });
  await entered.promise;
  const intent = await f.journal.prepare(f.context, 'market_start_assignment', 'submitted', { request_key: 'submitted' });
  assert.equal(intent.status, 'sending');
  const response = await f.remove(); assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: { code: 'DELETION_RECONCILIATION_REQUIRED', message: 'External mutation outcomes must be reconciled before thread deletion.' } });
  assert.equal(f.calls.cleanup, 0); assert.equal(f.store.authority.contains(f.scope), false);
  assert.equal(f.store.authenticateCapability(f.capability, 'market').lease.workerId, f.lease.workerId); assert.deepEqual(f.store.currentLease(f.scope), f.lease);
  assert.equal((await f.content.read(f.scope, f.saved.ref)).toString(), 'synthetic-private-retained-content');
  assert.deepEqual(await f.journal.prepare(f.context, 'market_start_assignment', 'submitted', { request_key: 'submitted' }), intent);
  release.resolve(); await operation;
  assert.equal(f.store.outboxStatus(f.scope, intent.id), 'completed'); assert.deepEqual(await f.records.getResult(f.context, intent.id), { recorded: true });
  assert.equal((await f.remove()).status, 200); assert.equal(f.calls.cleanup, 1); assert.equal(f.market.calls.length, 1);
});

test('unknown outcome cannot invoke any thread cleanup or obtain fabricated reconciliation proof', async t => {
  const f = await fixture(t); f.market.state.respond = async () => { throw new Error('synthetic-lost-acknowledgment'); };
  await assert.rejects(f.market.gateway.call(f.context, 'market_start_assignment', { request_key: 'unknown' }), { code: 'MARKET_UNAVAILABLE' });
  const intent = await f.journal.prepare(f.context, 'market_start_assignment', 'unknown', { request_key: 'unknown' });
  assert.equal(intent.status, 'unknown'); assert.equal((await f.remove()).status, 409); assert.equal(f.calls.cleanup, 0);
  assert.equal(f.store.authority.contains(f.scope), false); assert.equal(f.store.workerStatus(f.lease.workerId), 'leased');
  await assert.rejects(f.records.getProof(f.context, intent.id, 'agent-claim'), { code: 'GATEWAY_RECONCILIATION_REQUIRED' });
  assert.equal(f.store.outboxStatus(f.scope, intent.id), 'unknown');
  assert.equal((await f.content.read(f.scope, f.saved.ref)).toString(), 'synthetic-private-retained-content');
});
