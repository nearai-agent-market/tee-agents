import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { ControlStore } from '../../src/control/store.ts';
import { OperatorAuthenticator, OperatorPoolService, createOperatorHandler } from '../../src/control/operator.ts';
import { WarmPoolController } from '../../src/pool/controller.ts';
import { ReadinessProof } from '../../src/pool/readiness.ts';
import { FileProvisionJournal, PhalaWorkerProvider, type PhalaApi, type PhalaTemplate, type CloudWorker } from '../../src/providers/phala.ts';
import { release, workerFixture } from '../pool/fixtures.ts';
import type { PoolEntry } from '../../src/pool/contracts.ts';

const token = 'synthetic-operator-' + 'o'.repeat(43), tenantToken = 'synthetic-tenant-' + 't'.repeat(43);
const template: PhalaTemplate = { namePrefix: 'owned-test', dockerCompose: 'services:\n  supervisor:\n    image: registry.example/supervisor@sha256:' + '11'.repeat(32),
  instanceType: 'tdx.medium', osImage: 'dstack-0.6.7', approvedOsImageHash: release.osImageHash, approvedComposeHash: release.composeHash, diskSizeGb: 20, kms: 'phala', node: 'prod9' };

/** Durable real control/pool/provider journals; all cloud and evidence responses are synthetic. */
async function fixture(t: TestContext, desiredReady = 2) {
  const directory = await mkdtemp(join(tmpdir(), 'operator-pool-'));
  const store = new ControlStore({ path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'phala', maxWorkers: 10 });
  const journal = new FileProvisionJournal(join(directory, 'provision'));
  const workers = new Map<string, CloudWorker>(), preparedNames = new Map<string, string>();
  const calls = { prepared: 0, committed: 0, destroyed: [] as string[] };
  const api: PhalaApi = {
    async prepare(input) { calls.prepared++; const key = randomUUID(); preparedNames.set(key, input.name); return { appId: 'aa'.repeat(20), composeHash: release.composeHash, osImageHash: release.osImageHash, token: key }; },
    async commit(input) { calls.committed++; const worker = { id: randomUUID().replaceAll('-', ''), name: preparedNames.get(input.token!)!, appId: 'aa'.repeat(20), status: 'running' }; workers.set(worker.id, worker); return worker; },
    async findByName(name) { return [...workers.values()].find(worker => worker.name === name) ?? null; },
    async findById(id) { return workers.get(id) ?? null; },
    async destroy(id) { calls.destroyed.push(id); workers.delete(id); },
  };
  const provider = new PhalaWorkerProvider({ api, journal, template });
  store.pool.observeAccount(['99999999999949998999999999999999'], true, Date.now());
  const pool = new WarmPoolController({ provider, inventory: store.pool, discover: async () => undefined, release,
    readiness: { verifierOrigin: 'http://127.0.0.1:8080' }, config: { maxLive: 10, desiredReady, maxProvisionConcurrency: 2, retryBaseMs: 1, retryMaxMs: 1 } });
  const operator = new OperatorPoolService({ store, pool, journal, template, release });
  t.after(async () => { await pool.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  return { store, journal, pool, operator, workers, calls, api };
}
async function httpFixture(t: TestContext, operator: OperatorPoolService, assignments?: Parameters<typeof createOperatorHandler>[0]['assignments']) {
  const server = createServer(createOperatorHandler({ auth: new OperatorAuthenticator(token, [tenantToken]), pool: operator, ...(assignments ? { assignments } : {}) }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return (path: string, method = 'GET', bearer: string | null = token, body?: string) => fetch(`http://127.0.0.1:${address.port}${path}`, { method,
    headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body }) });
}

test('operator auth is separate, covers every route family, and never accepts tenant or worker tokens', async t => {
  const f = await fixture(t); let assignments = 0;
  const request = await httpFixture(t, f.operator, (_req, response) => { assignments++; response.writeHead(204).end(); });
  for (const bearer of [null, tenantToken, 'synthetic-worker-capability']) for (const path of ['/v1/operator/pool', '/v1/operator/pool/drain', '/v1/operator/assignments']) {
    assert.equal((await request(path, path.endsWith('pool') ? 'GET' : 'POST', bearer)).status, 401);
  }
  assert.equal(assignments, 0); assert.equal((await f.store.pool.snapshot()).mode, 'active');
  assert.equal((await request('/v1/operator/assignments', 'POST')).status, 204); assert.equal(assignments, 1);
  assert.throws(() => new OperatorAuthenticator(tenantToken, [tenantToken]), { code: 'OPERATOR_CONFIG' });
  for (const value of ['', 'short', 'x'.repeat(257), 'invalid token ' + 'x'.repeat(43)]) assert.throws(() => new OperatorAuthenticator(value), { code: 'OPERATOR_CONFIG' });
});

test('snapshot exposes finite durable owned identities and complete account counts, never commit tokens or private configuration', async t => {
  const f = await fixture(t); await f.pool.tick();
  const page = await f.operator.snapshot({ limit: 1 });
  assert.equal(page.account.live, 3); assert.equal(page.account.ownedLive, 2); assert.equal(page.account.externalLive, 1);
  assert.equal(page.entries.length, 1); assert(page.nextCursor);
  const next = await f.operator.snapshot({ cursor: page.nextCursor, limit: 1 }); assert.equal(next.entries.length, 1); assert.equal(next.nextCursor, null);
  assert.notEqual(page.entries[0]!.workerId, next.entries[0]!.workerId);
  for (const row of [...page.entries, ...next.entries]) {
    const record = await f.journal.get(row.requestId); assert(record?.prepared);
    assert.equal(row.workerId, record.worker!.id); assert.equal(row.provision.appId, record.prepared.appId); assert.equal(row.provision.phase, 'committed');
    const encoded = JSON.stringify(row); assert(!encoded.includes(record.prepared.token)); assert(!encoded.includes(template.dockerCompose)); assert(!encoded.includes(token));
    assert.equal(row.assignment, null);
  }
  const request = await httpFixture(t, f.operator);
  for (const path of ['/v1/operator/pool?limit=101', '/v1/operator/pool?cursor=../other', '/v1/operator/pool?limit=1&limit=2', '/v1/operator/pool?unexpected=1']) assert((await request(path)).status >= 400);
  assert.equal((await request('/v1/operator/pool/drain', 'POST', token, '{}')).status, 400);
  assert.equal(f.calls.committed, 2); assert.equal(f.calls.destroyed.length, 0);
});

test('operator diagnostics expose actual boot retries and distinguish a known verification failure', async t => {
  const f = await fixture(t, 1); await f.pool.tick();
  const allocated = (await f.operator.snapshot()).entries[0]!;
  assert.equal(allocated.lastErrorCode, null); assert.deepEqual(allocated.attempts, { provision: 1, readiness: 0, destroy: 0 });
  await f.pool.tick(); // The real controller observes the synthetic discovery adapter still booting.
  const booting = (await f.operator.snapshot()).entries[0]!;
  assert.equal(booting.state, 'booting'); assert.equal(booting.lastErrorCode, 'WORKER_BOOTING');
  assert.deepEqual(booting.attempts, { provision: 1, readiness: 1, destroy: 0 });
  const stored = (await f.store.pool.snapshot()).entries.find(row => row.id === booting.id)!;
  assert.equal(booting.nextAttemptAt, stored.nextAttemptAt);
  await f.store.pool.update(stored.id, stored.revision, { state: 'quarantined', lastErrorCode: 'HEALTH_BOOTSTRAP_MISMATCH', attempts: { ...stored.attempts, readiness: 2 } });
  const request = await httpFixture(t, f.operator), response = await request('/v1/operator/pool'); assert.equal(response.status, 200);
  const verified = (await response.json()).entries[0];
  assert.equal(verified.state, 'quarantined'); assert.equal(verified.lastErrorCode, 'HEALTH_BOOTSTRAP_MISMATCH'); assert.equal(verified.attempts.readiness, 2);
});

test('unknown secret-like diagnostic codes are redacted and extra attempt fields are never projected', async t => {
  const f = await fixture(t, 1); await f.pool.tick(); const request = await httpFixture(t, f.operator);
  for (const secret of ['PHALA_API_KEY_SYNTHETIC_SECRET_VALUE', 'BOOTSTRAP_TARGET_EXTRA_SECRET', 'Bearer synthetic-account-credential', '{"AWS_SECRET_ACCESS_KEY":"synthetic-value"}']) {
    const stored = (await f.store.pool.snapshot()).entries.find(row => row.role === 'worker')!;
    await f.store.pool.update(stored.id, stored.revision, { lastErrorCode: secret, attempts: { ...stored.attempts, environment: secret } as PoolEntry['attempts'] });
    const response = await request('/v1/operator/pool'), text = await response.text(); assert.equal(response.status, 200);
    assert.equal(JSON.parse(text).entries[0].lastErrorCode, 'UNKNOWN'); assert.equal(text.includes(secret), false);
    assert.deepEqual(Object.keys(JSON.parse(text).entries[0].attempts).sort(), ['destroy', 'provision', 'readiness']);
    for (const forbidden of [token, tenantToken, template.dockerCompose]) assert.equal(text.includes(forbidden), false);
    const record = await f.journal.get(stored.requestId); assert(record?.prepared); assert.equal(text.includes(record.prepared.token), false);
  }
});

test('invalid diagnostic counters or retry deadlines fail the bounded metadata response', async t => {
  const f = await fixture(t, 1); await f.pool.tick(); const snapshot = await f.store.pool.snapshot(), own = snapshot.entries.find(row => row.role === 'worker')!;
  for (const field of ['provision', 'readiness', 'destroy', 'nextAttemptAt'] as const) for (const value of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const altered = { ...own, ...(field === 'nextAttemptAt' ? { nextAttemptAt: value } : { attempts: { ...own.attempts, [field]: value } }) };
    const mock = t.mock.method(f.store.pool, 'snapshot', async () => ({ ...snapshot, entries: [altered] }));
    try { await assert.rejects(f.operator.snapshot(), { code: 'OPERATOR_METADATA' }); } finally { mock.mock.restore(); }
  }
  const stored = (await f.store.pool.snapshot()).entries.find(row => row.id === own.id)!;
  await f.store.pool.update(stored.id, stored.revision, { nextAttemptAt: Number.MAX_SAFE_INTEGER });
  assert.equal((await f.operator.snapshot()).entries[0]!.nextAttemptAt, Number.MAX_SAFE_INTEGER);
});

test('drain retires only owned unused workers, confirms deletion, persists draining and never refills', async t => {
  const f = await fixture(t); await f.pool.tick(); const children = [...f.workers.keys()].sort();
  assert.deepEqual(await f.operator.drain(), { settled: true });
  const snapshot = await f.operator.snapshot(); assert.equal(snapshot.mode, 'draining'); assert.equal(snapshot.account.ownedLive, 0); assert.equal(snapshot.account.externalLive, 1);
  assert.deepEqual(f.calls.destroyed.sort(), children); assert(snapshot.entries.every(row => row.state === 'destroyed' && row.deletionAuthorization?.kind === 'never_assigned'));
  await f.operator.drain(); await f.pool.tick(); assert.equal(f.calls.committed, 2); assert.equal(f.calls.destroyed.length, 2);
});

test('missing or changed provider ownership fails observation without exposing a mismatched child', async t => {
  const f = await fixture(t); await f.pool.tick(); const entry = (await f.store.pool.snapshot()).entries.find(row => row.role === 'worker')!;
  const record = await f.journal.get(entry.requestId); assert(record);
  await f.journal.put({ ...record, templateHash: '00'.repeat(32) });
  await assert.rejects(f.operator.snapshot(), { code: 'OPERATOR_OWNERSHIP' }); assert.equal(f.calls.destroyed.length, 0);
});

test('unknown creates and quarantined unassigned workers remain owned unresolved entries after drain', async t => {
  const f = await fixture(t); await f.pool.tick();
  const first = (await f.store.pool.snapshot()).entries.find(row => row.role === 'worker')!;
  await f.store.pool.update(first.id, first.revision, { state: 'quarantined' });
  const unknown = await f.store.pool.reserveWorker({ id: 'unknown', requestId: 'unknown-request', releaseId: release.id, now: Date.now(), maxLive: 10, desiredPipeline: 3, maxProvisioning: 3, maxInventoryAgeMs: 30000 }); assert(unknown);
  await f.operator.drain(); const snapshot = await f.operator.snapshot();
  assert.equal(snapshot.account.ownedLive, 2); assert.equal(snapshot.entries.find(row => row.id === first.id)!.state, 'quarantined');
  assert.equal(snapshot.entries.find(row => row.id === 'unknown')!.provision.phase, 'not_started'); assert.equal(f.calls.committed, 2); assert.equal(f.calls.destroyed.length, 1);
});

test('assigned worker and failed checkpoint survive drain with sanitized checkpoint provenance', async t => {
  const f = await fixture(t, 1); await f.pool.tick();
  const entry = (await f.store.pool.snapshot()).entries.find(row => row.role === 'worker')!; assert(entry.workerId);
  const worker = await workerFixture({ health: { workerId: entry.workerId } }); t.after(() => worker.close());
  const proof = await ReadinessProof.verify({ ...worker.discovery, workerId: entry.workerId }, release, worker.readiness, AbortSignal.timeout(10000));
  assert(await f.store.pool.markReady(entry.id, entry.revision, proof));
  const version = { packageDigest: 'sha256:' + '11'.repeat(32), imageDigest: release.imageDigest, runtimeVersion: release.runtimeVersion, stateFormat: 1 as const };
  const deployment = f.store.createDeployment('tenant', version, 'package-ref'), thread = f.store.createThread('tenant', deployment), lease = f.store.allocate(thread);
  const checkpoint = { ...version, tenantId: thread.tenantId, threadId: thread.threadId, id: 'saved-checkpoint', digest: 'sha256:' + '22'.repeat(32), bytes: 1, createdAt: Date.now(), generation: lease.generation, interrupted: false };
  f.store.beginCheckpoint(lease); f.store.putBackupReceipt(checkpoint, { tenantId: thread.tenantId, threadId: thread.threadId, format: 1, snapshotId: 'synthetic-private-snapshot-id', sourcePath: '/private/checkpoint/source' }); f.store.commitCheckpoint(lease, checkpoint);
  const message = f.store.acceptMessage(lease, 'failure', version.packageDigest, 'input'); f.store.nextMessage(lease);
  f.store.recordGatewayFailure(lease, message.id, { stage: 'upstream', code: 'INFERENCE_RESPONSE', status: 502 });
  f.store.finishTurn(lease, message.id, 'interrupted', { stage: 'wait', code: 'OPERATION_TIMEOUT' });
  f.store.beginCheckpoint(lease); f.store.checkpointFailed(lease, { stage: 'capture', code: 'TRANSFER_UNCERTAIN', transfer: { action: 'commit', cause: 'timeout' } });
  await f.operator.drain(); const snapshot = await f.operator.snapshot(), row = snapshot.entries[0]!;
  assert.equal(row.state, 'quarantined'); assert.equal(row.everAssigned, true); assert.equal(row.assignment?.threadStatus, 'checkpointing');
  assert.equal(row.assignment?.latestThreadCheckpoint?.id, checkpoint.id); assert.equal(row.assignment?.latestThreadCheckpoint?.backupReceiptPresent, true);
  assert.deepEqual(row.assignment?.checkpointFailure, f.store.checkpointFailure(lease));
  assert.equal(row.assignment?.checkpointFailure?.stage, 'capture'); assert.equal(row.assignment?.checkpointFailure?.code, 'TRANSFER_UNCERTAIN');
  assert.deepEqual(row.assignment?.checkpointFailure?.transfer, { action: 'commit', cause: 'timeout' });
  assert.deepEqual(row.assignment?.latestTurnFailure, f.store.latestTurnFailure(lease));
  assert.equal(row.assignment?.latestTurnFailure?.messageId, message.id); assert.equal(row.assignment?.latestTurnFailure?.stage, 'wait');
  assert.deepEqual(row.assignment?.latestGatewayFailure, f.store.latestGatewayFailure(lease));
  assert.equal(row.assignment?.latestGatewayFailure?.code, 'INFERENCE_RESPONSE');
  assert.equal(row.deletionAuthorization, null); assert.equal(f.calls.destroyed.length, 0); assert.equal(f.store.getThread(thread).workerId, lease.workerId);
  const encoded = JSON.stringify(snapshot); for (const secret of [lease.epoch, 'synthetic-private-snapshot-id', '/private/checkpoint/source']) assert(!encoded.includes(secret));
});

test('drain response deadline leaves unfinished operation fenced and concurrent callers share its execution', async t => {
  const f = await fixture(t, 0); let finish!: () => void, drains = 0, ticks = 0;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const operator = new OperatorPoolService({ store: f.store, journal: f.journal, template, release, timeoutMs: 10, pool: {
    async drainAndRetireUnused() { drains++; await f.store.pool.setMode('draining'); await pending; return { queued: [], unresolved: [] }; },
    async tick() { ticks++; return { mode: 'draining', live: 0, ready: 0, pending: 0, quarantined: 0, capacity: 'available', events: [] }; },
  } });
  assert.deepEqual(await Promise.all([operator.drain(), operator.drain()]), [{ settled: false }, { settled: false }]); assert.equal(drains, 1); assert.equal(ticks, 0);
  const waiting = operator.drain(); finish(); assert.deepEqual(await waiting, { settled: true }); assert.equal(drains, 1); assert.equal(ticks, 1); assert.equal((await f.store.pool.snapshot()).mode, 'draining');
});
