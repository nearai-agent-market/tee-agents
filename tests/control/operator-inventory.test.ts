import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ControlStore } from '../../src/control/store.ts';
import { OperatorAuthenticator, createOperatorHandler, type OperatorPoolService } from '../../src/control/operator.ts';
import { createOperatorInventoryHandler } from '../../src/control/operator-inventory.ts';
import { ControlInventoryRefresh } from '../../src/services/control-inventory.ts';
import { PhalaAccountInventory } from '../../src/providers/discovery.ts';
import { invariant } from '../../src/core/errors.ts';

const token = 'synthetic-operator-' + 'o'.repeat(43), tenantToken = 'synthetic-tenant-' + 't'.repeat(43);
const workerId = '99999999999949998999999999999999';
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }

/** Real SQLite + complete two-scan inventory with synthetic management pages only. */
async function fixture(t: TestContext, timeoutMs = 1000) {
  const directory = await mkdtemp(join(tmpdir(), 'operator-inventory-')), time = { now: 100_000 };
  const clock = { now: () => time.now }, lifetime = new AbortController();
  const store = new ControlStore({ path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'phala', clock });
  await store.pool.setMode('draining');
  const state = { pages: 0, fail: false, beforePage: async () => {}, errors: [] as unknown[] };
  const inventory = new PhalaAccountInventory({ sink: store.pool, clock, inventory: { timeoutMs: 2000 }, api: {
    async listPage(page, pageSize) {
      state.pages++; await state.beforePage(); if (state.fail) throw new Error('synthetic-private-management-error');
      return { total: 1, pages: 1, page, page_size: pageSize, items: [{ id: 'opaque-record-123', vm_uuid: workerId }] };
    },
    info: async () => assert.fail('No worker discovery'), network: async () => assert.fail('No worker network discovery'),
  } });
  const gate = new ControlInventoryRefresh({ clock, refresh: async () => {
    const result = await inventory.observe(lifetime.signal); invariant(result.complete, 'POOL_INVENTORY_UNKNOWN', 'Complete account inventory required.');
  }, invalidate: async () => store.pool.observeAccount([], false, time.now), onError: error => state.errors.push(error) });
  const auth = new OperatorAuthenticator(token, [tenantToken]);
  const handler = createOperatorInventoryHandler({ auth, refresh: () => gate.requestRefresh(), coverage: () => store.pool.accountCoverage(), signal: lifetime.signal, timeoutMs, clock });
  const pool = new Proxy({}, { get: () => { throw new Error('Pool lifecycle action forbidden.'); } }) as OperatorPoolService;
  const mounted = createOperatorHandler({ auth, pool, inventory: handler });
  function begin(options: { bearer?: string | null; path?: string; method?: string; headers?: Record<string, string>; direct?: boolean } = {}) {
    const req = Readable.from([]) as unknown as IncomingMessage;
    req.method = options.method ?? 'POST'; req.url = options.path ?? '/v1/operator/pool/refresh';
    const bearer = options.bearer === undefined ? token : options.bearer;
    req.headers = { ...(bearer ? { authorization: 'Bearer ' + bearer } : {}), ...options.headers };
    const response = new EventEmitter() as ServerResponse; let status = 0, sent = false, headers: Record<string, string> = {};
    Object.defineProperty(response, 'headersSent', { get: () => sent }); response.destroyed = false;
    let finish!: (value: { status: number; text: string; headers: Record<string, string> }) => void;
    const done = new Promise<{ status: number; text: string; headers: Record<string, string> }>(resolve => { finish = resolve; });
    response.writeHead = ((value: number, input: Record<string, string>) => { status = value; headers = input; sent = true; return response; }) as typeof response.writeHead;
    response.end = ((value: string) => { finish({ status, text: value, headers }); return response; }) as typeof response.end;
    response.destroy = (() => { response.destroyed = true; finish({ status, text: '', headers }); return response; }) as typeof response.destroy;
    (options.direct ? handler : mounted)(req, response);
    return { done, abort: () => req.emit('aborted') };
  }
  t.after(async () => { lifetime.abort(); await gate.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  return { store, gate, state, time, lifetime, begin, request: (options?: Parameters<typeof begin>[0]) => begin(options).done };
}

test('operator auth and exact bodyless dispatch are checked before any account request', async t => {
  const f = await fixture(t);
  for (const direct of [false, true]) for (const bearer of [null, tenantToken, 'synthetic-worker-capability']) assert.equal((await f.request({ bearer, direct })).status, 401);
  for (const options of [{ method: 'GET' }, { path: '/v1/operator/pool/refresh?force=true' }, { headers: { 'content-length': '2' } }, { headers: { 'transfer-encoding': 'chunked' } }]) assert.equal((await f.request(options)).status, 400);
  assert.equal(f.state.pages, 0); assert.equal((await f.store.pool.snapshot()).mode, 'draining');
});

test('explicit refresh while draining publishes only fresh scan-start coverage and never changes pool mode', async t => {
  const f = await fixture(t), started = f.time.now;
  f.state.beforePage = async () => { f.time.now += 100; };
  const result = await f.request(); assert.equal(result.status, 200); assert.equal(result.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(result.text), { schema: 'tee-agents/operator-inventory@1', complete: true, observedAt: started });
  assert.equal(f.state.pages, 2); assert.equal((await f.store.pool.snapshot()).mode, 'draining');
  assert.equal(f.store.pool.accountCoverage().observedAt, started);
  assert(!result.text.includes(workerId)); assert(!result.text.includes(token));
  await f.gate.tick('draining'); assert.equal(f.state.pages, 2);
});

test('operator and scheduler share cadence, failure invalidation and backoff without forced retries', async t => {
  const f = await fixture(t); assert.equal((await f.request()).status, 200);
  for (let i = 0; i < 10; i++) { assert.equal((await f.request()).status, 200); await f.gate.tick('active'); }
  assert.equal(f.state.pages, 2);
  f.time.now += 15_000; f.state.fail = true;
  let response = await f.request(); assert.equal(response.status, 503); assert.equal(JSON.parse(response.text).error.code, 'OPERATOR_INVENTORY_PENDING');
  assert(!response.text.includes('synthetic-private')); assert.equal(f.store.pool.accountCoverage().complete, false); assert.equal(f.state.pages, 3);
  f.state.fail = false; f.time.now += 59_999;
  response = await f.request(); assert.equal(response.status, 503); await f.gate.tick('active'); assert.equal(f.state.pages, 3);
  f.time.now++; assert.equal((await f.request()).status, 200); assert.equal(f.state.pages, 5); assert.equal(f.state.errors.length, 1);
  assert.equal((await f.store.pool.snapshot()).mode, 'draining');
});

test('concurrent callers and scheduler coalesce; one caller cancellation does not detach shared work', async t => {
  const f = await fixture(t), blocked = deferred(); f.state.beforePage = () => blocked.promise;
  const first = f.begin(); await tick(); const second = f.begin(), scheduler = f.gate.tick('active');
  await tick(); assert.equal(f.state.pages, 1); first.abort(); assert.equal((await first.done).status, 409);
  blocked.resolve(); assert.equal((await second.done).status, 200); await scheduler; assert.equal(f.state.pages, 2);
});

test('response timeout retains the shared scan and shutdown waits for its last coverage write', async t => {
  const f = await fixture(t, 10), blocked = deferred(); f.state.beforePage = () => blocked.promise;
  const response = await f.request(); assert.equal(response.status, 409); assert.equal(JSON.parse(response.text).error.code, 'OPERATOR_INVENTORY_CANCELLED');
  let closed = false; const closing = f.gate.close().then(() => { closed = true; }); await tick(); assert.equal(closed, false);
  blocked.resolve(); await closing; assert.equal(f.state.pages, 2); assert.equal(f.store.pool.accountCoverage().complete, true);
  f.time.now += 100000; await f.gate.tick('active'); await f.gate.requestRefresh(); assert.equal(f.state.pages, 2);
});

test('slow or corrupt coverage cannot be retimestamped as complete fresh evidence', async t => {
  const f = await fixture(t); f.state.beforePage = async () => { f.time.now += 16_000; };
  let response = await f.request(); assert.equal(response.status, 503); assert.equal(f.state.pages, 2);
  for (const coverage of [{ complete: true, observedAt: f.time.now + 1 }, { complete: true, observedAt: -1 }, { complete: true, observedAt: Number.NaN }, { complete: 'true', observedAt: f.time.now }]) {
    const mocked = t.mock.method(f.store.pool, 'accountCoverage', () => coverage as { complete: boolean; observedAt: number });
    try { response = await f.request(); assert(response.status >= 400); assert(!response.text.includes('"complete":true')); }
    finally { mocked.mock.restore(); }
  }
  assert.equal(f.state.pages, 2);
});

test('shutdown cancellation before dispatch and during a scan never publishes a success', async t => {
  const f = await fixture(t), blocked = deferred(); f.state.beforePage = () => blocked.promise;
  const pending = f.begin(); await tick(); f.lifetime.abort(); assert.equal((await pending.done).status, 409);
  assert.equal((await f.request()).status, 409); assert.equal(f.state.pages, 1);
  blocked.resolve(); await f.gate.close(); assert.equal(f.store.pool.accountCoverage().complete, false);
});
