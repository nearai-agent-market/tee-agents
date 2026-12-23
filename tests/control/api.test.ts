import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { ControlStore } from '../../src/control/store.ts';
import { TenantAuthenticator } from '../../src/control/auth.ts';
import { ThreadContentStore, ThreadLocks } from '../../src/control/content.ts';
import { createControlServer, MAX_HISTORY_RESPONSE_BYTES } from '../../src/control/api.ts';
import type { ThreadScope } from '../../src/core/contracts.ts';
import { randomUUID } from 'node:crypto';

async function fixture(t: TestContext, maxContentBytes?: number) {
  const directory = await mkdtemp(join(tmpdir(), 'tee-api-'));
  const tokenA = randomBytes(32).toString('hex'); const tokenB = randomBytes(32).toString('hex');
  const store = new ControlStore({ path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'local' });
  const deployment = store.createDeployment('tenant-a', { packageDigest: `sha256:${'a'.repeat(64)}`, imageDigest: `sha256:${'b'.repeat(64)}`, runtimeVersion: '2.6.7', stateFormat: 1 }, 'manifest');
  const content = new ThreadContentStore(join(directory, 'content'), maxContentBytes);
  const server = createControlServer({ store, content, auth: new TenantAuthenticator([{ tenantId: 'tenant-a', token: tokenA }, { tenantId: 'tenant-b', token: tokenB }]) });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); store.close(); await rm(directory, { recursive: true, force: true }); });
  const request = (path: string, method = 'GET', body?: unknown, tenant: 'a' | 'b' = 'a', key?: string) => fetch(endpoint + path, { method, headers: { authorization: `Bearer ${tenant === 'a' ? tokenA : tokenB}`, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { request, store, content, directory, deployment, endpoint };
}

test('API persists protected content before acknowledgment and keeps it out of metadata', async t => {
  const f = await fixture(t);
  const created = await f.request('/v1/threads', 'POST', { deploymentId: f.deployment }, 'a', 'create-a');
  assert.equal(created.status, 201); const thread = await created.json() as { threadId: string };
  const phrase = `private-fixture-${randomBytes(12).toString('hex')}`;
  const result = await f.request(`/v1/threads/${thread.threadId}/messages`, 'POST', { text: phrase }, 'a', 'request-a');
  assert.equal(result.status, 202); const first = await result.json() as { messageId: string };
  const retry = await f.request(`/v1/threads/${thread.threadId}/messages`, 'POST', { text: phrase }, 'a', 'request-a');
  assert.equal((await retry.json() as { messageId: string }).messageId, first.messageId);
  const metadata = await readFile(join(f.directory, 'control.db'));
  assert.equal(metadata.includes(Buffer.from(phrase)), false);
  assert.equal((await f.request(`/v1/threads/${thread.threadId}`, 'GET', undefined, 'b')).status, 404);
  assert.equal((await f.request(`/v1/threads/${thread.threadId}/messages`, 'POST', { text: phrase }, 'b', 'request-a')).status, 404);
});

test('terminal deletion releases the shared content lock before waiting for remote worker callbacks', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const scope = f.store.createThread('tenant-a', f.deployment);
  const locks = new ThreadLocks(); const token = randomBytes(32).toString('hex'); let observedFence = false;
  const server = createControlServer({ store: f.store, content: f.content, locks,
    auth: new TenantAuthenticator([{ tenantId: 'tenant-a', token }]),
    removeContent: async () => {
      // Simulate worker shutdown waiting for a callback that must take this lock.
      await locks.run(scope, async () => { observedFence = f.store.authority.contains(scope); });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${address.port}/v1/threads/${scope.threadId}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200); assert.equal(observedFence, true);
  assert.equal(f.store.getThread(scope).status, 'deleted');
});

test('conflicting retry is rejected before retaining any rejected content', async t => {
  const f = await fixture(t);
  const thread = f.store.createThread('tenant-a', f.deployment);
  const route = `/v1/threads/${thread.threadId}/messages`;
  assert.equal((await f.request(route, 'POST', { text: 'accepted' }, 'a', 'retry')).status, 202);
  const before = await readdir(join(f.directory, 'content', 'tenant-a', thread.threadId));
  for (const text of ['rejected-one', 'rejected-two']) {
    assert.equal((await f.request(route, 'POST', { text }, 'a', 'retry')).status, 409);
  }
  assert.deepEqual(await readdir(join(f.directory, 'content', 'tenant-a', thread.threadId)), before);
  assert.equal(f.store.messages(thread).length, 1);
});

test('message history is paged without losing later or concurrently accepted messages', async t => {
  const f = await fixture(t);
  const scope = f.store.createThread('tenant-a', f.deployment);
  const digest = `sha256:${'c'.repeat(64)}`;
  const expected = Array.from({ length: 103 }, (_, i) => f.store.acceptMessage(scope, `request-${i}`, digest, `blob-${i}`).id);
  const route = `/v1/threads/${scope.threadId}/messages`;
  const first = await (await f.request(route)).json() as { messages: { id: string }[]; nextCursor: string };
  assert.equal(first.messages.length, 100);
  expected.push(f.store.acceptMessage(scope, 'appended', digest, 'blob-appended').id);
  const second = await (await f.request(`${route}?cursor=${first.nextCursor}&limit=10`)).json() as { messages: { id: string }[]; nextCursor?: string };
  assert.deepEqual([...first.messages, ...second.messages].map(message => message.id), expected);
  assert.equal(second.nextCursor, undefined);
  for (const query of ['limit=0', 'limit=101', 'limit=1&limit=2', 'cursor=missing', 'offset=1']) {
    assert.equal((await f.request(`${route}?${query}`)).status, 400);
  }
  const other = f.store.createThread('tenant-a', f.deployment);
  assert.equal((await f.request(`/v1/threads/${other.threadId}/messages?cursor=${first.nextCursor}`)).status, 400);
  assert.equal((await f.request(`${route}?cursor=${first.nextCursor}`, 'GET', undefined, 'b')).status, 404);
});

async function completedOutput(f: Awaited<ReturnType<typeof fixture>>, scope: ThreadScope, output: unknown, key: string): Promise<string> {
  const lease = f.store.allocate(scope);
  const message = f.store.acceptMessage(scope, key, `sha256:${'d'.repeat(64)}`, `blob-${key}`);
  assert.equal(f.store.nextMessage(lease)!.id, message.id);
  const saved = await f.content.put(scope, Buffer.from(JSON.stringify(output)));
  f.store.recordOutput(lease, message.id, saved.ref);
  f.store.finishTurn(lease, message.id, 'completed');
  f.store.beginCheckpoint(lease);
  f.store.commitCheckpoint(lease, { ...lease, ...f.store.deploymentFor(scope).version, id: randomUUID(), digest: `sha256:${'e'.repeat(64)}`, bytes: 42, createdAt: Date.now(), interrupted: false });
  return message.id;
}

test('history bounds response bytes and simultaneous content reads while preserving continuation', async t => {
  const f = await fixture(t, 4 * 1024 * 1024);
  const scope = f.store.createThread('tenant-a', f.deployment);
  f.store.registerReadyWorker({ workerId: 'history-worker', endpoint: 'http://127.0.0.1:1234', evidenceRef: 'local-fixture', validUntil: Date.now() + 60_000, mode: 'local' });
  const expected: string[] = [];
  const output = 'x'.repeat(3 * 1024 * 1024);
  for (let i = 0; i < 3; i++) expected.push(await completedOutput(f, scope, output, `output-${i}`));
  const originalRead = f.content.read.bind(f.content); let active = 0; let high = 0;
  f.content.read = async (...args) => { active++; high = Math.max(high, active); try { return await originalRead(...args); } finally { active--; } };
  const route = `/v1/threads/${scope.threadId}/messages`;
  const firstResponse = await f.request(route); assert.equal(firstResponse.status, 200);
  const firstRaw = await firstResponse.text(); assert.ok(Buffer.byteLength(firstRaw) <= MAX_HISTORY_RESPONSE_BYTES);
  const first = JSON.parse(firstRaw) as { messages: { id: string; output: string }[]; nextCursor: string };
  assert.equal(first.messages.length, 2); assert.equal(high, 1);
  const second = await (await f.request(`${route}?cursor=${first.nextCursor}`)).json() as { messages: { id: string; output: string }[]; nextCursor?: string };
  assert.deepEqual([...first.messages, ...second.messages].map(message => message.id), expected);
  assert.equal(second.messages[0]!.output, output); assert.equal(second.nextCursor, undefined);
});

test('missing adapters never claim a successful runtime or complete deletion', async t => {
  const f = await fixture(t);
  const thread = f.store.createThread('tenant-a', f.deployment);
  assert.equal((await f.request(`/v1/threads/${thread.threadId}/resume`, 'POST')).status, 503);
  const deleted = await f.request(`/v1/threads/${thread.threadId}`, 'DELETE');
  assert.equal(deleted.status, 202);
  assert.equal((await deleted.json() as { status: string }).status, 'deleting');
  assert.equal((await f.request(`/v1/threads/${thread.threadId}/messages`, 'POST', { text: 'late' }, 'a', 'request-late')).status, 410);
});

test('API rejects missing authentication, caller-selected tenant and missing retry key', async t => {
  const f = await fixture(t);
  assert.equal((await fetch(f.endpoint + '/v1/threads')).status, 401);
  assert.equal((await f.request('/v1/threads', 'POST', { deploymentId: f.deployment, tenantId: 'tenant-b' })).status, 400);
  assert.equal((await f.request('/v1/threads', 'POST', { deploymentId: f.deployment })).status, 400);
  const thread = f.store.createThread('tenant-a', f.deployment);
  assert.equal((await f.request(`/v1/threads/${thread.threadId}/messages`, 'POST', { text: 'hello' })).status, 400);
  assert.equal((await f.request(`/v1/threads/${thread.threadId}/messages`, 'POST', { text: 'hello', model: 'direct' }, 'a', 'request-a')).status, 400);
});

test('concurrent creates and exact lookup reconcile one durable tenant-owned thread without resurrection', async t => {
  const f = await fixture(t);
  const responses = await Promise.all(Array.from({ length: 8 }, () => f.request('/v1/threads', 'POST', { deploymentId: f.deployment }, 'a', 'lost-create')));
  assert.ok(responses.every(response => response.status === 201));
  const threads = await Promise.all(responses.map(response => response.json() as Promise<{ threadId: string }>));
  assert.equal(new Set(threads.map(thread => thread.threadId)).size, 1);
  const thread = threads[0]!;
  const lookup = '/v1/thread-requests/lost-create';
  assert.equal((await (await f.request(lookup)).json() as { threadId: string }).threadId, thread.threadId);
  assert.equal((await f.request(lookup, 'GET', undefined, 'b')).status, 404);
  assert.equal((await f.request('/v1/thread-requests/unknown')).status, 404);
  assert.equal((await f.request(lookup + '?tenantId=tenant-a')).status, 400);
  assert.equal((await f.request('/v1/threads', 'POST', { deploymentId: 'other' }, 'a', 'lost-create')).status, 409);
  await f.request(`/v1/threads/${thread.threadId}`, 'DELETE');
  const replay = await f.request('/v1/threads', 'POST', { deploymentId: f.deployment }, 'a', 'lost-create');
  const terminal = await replay.json() as { threadId: string; status: string };
  assert.equal(terminal.threadId, thread.threadId); assert.equal(terminal.status, 'deleting');
});

test('exact message request lookup recovers the original ID without replaying or disclosing prompt storage', async t => {
  const f = await fixture(t), scope = f.store.createThread('tenant-a', f.deployment);
  const posted = await f.request(`/v1/threads/${scope.threadId}/messages`, 'POST', { text: 'private-input' }, 'a', 'unknown-submit');
  const first = await posted.json() as { messageId: string };
  const route = `/v1/threads/${scope.threadId}/message-requests/unknown-submit`;
  const found = await (await f.request(route)).json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(found).sort(), ['createdAt', 'id', 'status']); assert.equal(found.id, first.messageId); assert.equal(found.status, 'accepted');
  assert.equal((await f.request(route, 'GET', undefined, 'b')).status, 404);
  assert.equal((await f.request(route + '?digest=anything')).status, 400);
  assert.equal((await f.request(`/v1/threads/${scope.threadId}/message-requests/missing`)).status, 404);
  f.store.registerReadyWorker({ workerId: 'message-worker', endpoint: 'http://127.0.0.1:1234', evidenceRef: 'local-fixture', validUntil: Date.now() + 60_000, mode: 'local' });
  f.store.nextMessage(f.store.allocate(scope));
  assert.equal((await (await f.request(route)).json() as { status: string }).status, 'inflight');
  assert.equal(f.store.messages(scope).length, 1);
  f.store.beginDeletion(scope); assert.equal((await f.request(route)).status, 410);
});
