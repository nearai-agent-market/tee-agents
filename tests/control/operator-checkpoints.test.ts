import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { ControlStore } from '../../src/control/store.ts';
import { OperatorAuthenticator } from '../../src/control/operator.ts';
import { createOperatorCheckpointHandler } from '../../src/control/operator-checkpoints.ts';
import { FileCheckpointStore, type MutableRoot } from '../../src/storage/checkpoints.ts';
import type { Lease } from '../../src/core/contracts.ts';

const token = 'synthetic-operator-only-' + 'o'.repeat(43), contents = 'synthetic confidential report bytes';
const version = { packageDigest: 'sha256:' + '11'.repeat(32), imageDigest: 'sha256:' + '22'.repeat(32), runtimeVersion: '2.6.7', stateFormat: 1 as const };
/** Real SQLite, checkpoint capture/restore and HTTP; local workers and backup receipts are synthetic. */
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'operator-checkpoint-')); let now = 1000;
  const store = new ControlStore({ path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'local', clock: { now: () => now } });
  const files = new FileCheckpointStore(join(directory, 'snapshots'));
  const scope = store.createThread('tenant', store.createDeployment('tenant', version, 'package-ref'));
  const register = () => { const workerId = randomUUID(); store.registerReadyWorker({ workerId, endpoint: 'http://127.0.0.1:1234', evidenceRef: 'synthetic-local', validUntil: now + 1000000, mode: 'local' }); return workerId; };
  register(); const lease = store.allocate(scope);
  async function roots(name: string): Promise<MutableRoot[]> {
    const result = [{ name: 'workspace' as const, directory: join(directory, name, 'workspace') }, { name: 'opencode-data' as const, directory: join(directory, name, 'opencode-data') }];
    for (const root of result) await mkdir(root.directory, { recursive: true }); return result;
  }
  const initial = await roots('first');
  await writeFile(join(initial[0]!.directory, 'findings.md'), contents); await writeFile(join(initial[0]!.directory, 'undisclosed-secret.txt'), 'do not enumerate this file');
  await writeFile(join(initial[1]!.directory, 'private-session.json'), 'do not expose OpenCode data');
  async function capture(current: Lease, source: MutableRoot[]) {
    store.beginCheckpoint(current);
    const saved = await files.capture({ lease: current, version, interrupted: false, roots: source, guard: { signal: new AbortController().signal, assertActive: async () => { store.assertLease(current); } } });
    store.putBackupReceipt(saved, { tenantId: scope.tenantId, threadId: scope.threadId, format: 1, snapshotId: 'private-snapshot', sourcePath: '/private/source' }); store.commitCheckpoint(current, saved); return saved;
  }
  const checkpoint = await capture(lease, initial), lifetime = new AbortController(); let reads = 0, afterRead: (() => Promise<void> | void) | undefined;
  const handler = createOperatorCheckpointHandler({ auth: new OperatorAuthenticator(token), store, signal: lifetime.signal,
    files: { parseManifest: files.parseManifest.bind(files), exportManifest: async (ref, guard) => { reads++; const result = await files.exportManifest(ref, guard); await afterRead?.(); return result; } } });
  const server = createServer(handler); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); const address = server.address(); assert(address && typeof address !== 'string');
  const port = address.port;
  t.after(async () => { lifetime.abort(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); store.close(); await rm(directory, { recursive: true, force: true }); });
  const body = (saved = checkpoint, current = lease) => ({ tenantId: scope.tenantId, threadId: scope.threadId, generation: current.generation, checkpointId: saved.id, paths: ['workspace/findings.md'] });
  async function request(input: unknown = body(), bearer: string | null = token) {
    const response = await fetch(`http://127.0.0.1:${port}/v1/operator/checkpoints/observe`, { method: 'POST', headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(input) });
    return { status: response.status, text: await response.text() };
  }
  return { directory, store, files, scope, lease, checkpoint, initial, body, request, roots, register, capture, lifetime,
    reads: () => reads, advance: (ms: number) => { now += ms; }, afterRead: (callback: () => Promise<void> | void) => { afterRead = callback; } };
}

test('observation returns only validated manifest and explicitly selected workspace digests', async t => {
  const f = await fixture(t), result = await f.request(); assert.equal(result.status, 200);
  const receipt = JSON.parse(result.text);
  assert.deepEqual(receipt.requestedFiles, [{ path: 'workspace/findings.md', digest: 'sha256:' + createHash('sha256').update(contents).digest('hex'), bytes: Buffer.byteLength(contents) }]);
  assert.deepEqual(receipt.checkpoint, { id: f.checkpoint.id, digest: f.checkpoint.digest, generation: 1, packageDigest: version.packageDigest, imageDigest: version.imageDigest, bytes: f.checkpoint.bytes });
  for (const excluded of [contents, 'undisclosed-secret', 'private-session', 'private-snapshot', '/private/source', f.lease.epoch, token]) assert(!result.text.includes(excluded));
  const empty = await f.request({ ...f.body(), paths: [] }); assert.equal(empty.status, 200); assert.deepEqual(JSON.parse(empty.text).requestedFiles, []);
  const absent = await f.request({ ...f.body(), paths: ['workspace/absent.txt'] }); assert.equal(absent.status, 404); assert(!absent.text.includes('undisclosed-secret'));
});

test('distinct authentication, exact scope and bounded literal path selection precede snapshot reads', async t => {
  const f = await fixture(t);
  for (const bearer of [null, 'synthetic-tenant-' + 't'.repeat(43)]) assert.equal((await f.request(f.body(), bearer)).status, 401);
  const changes = [{ tenantId: 'other' }, { generation: 2 }, { checkpointId: 'other' }, { extra: 'unapproved' },
    { paths: ['opencode-data/private-session.json'] }, { paths: ['workspace/../private'] }, { paths: ['workspace/*.md'] },
    { paths: ['workspace//findings.md'] }, { paths: ['workspace/findings.md', 'workspace/findings.md'] }, { paths: Array.from({ length: 17 }, (_, n) => `workspace/${n}`) }];
  for (const change of changes) assert((await f.request({ ...f.body(), ...change })).status >= 400);
  assert.equal(f.reads(), 0);
});

test('suspension and fresh local restore retain file digests while new committed snapshot proves its new generation', async t => {
  const f = await fixture(t), first = JSON.parse((await f.request()).text);
  f.store.finishSuspend(f.lease, f.checkpoint.id); assert.equal((await f.request()).status, 200);
  f.store.recordWorkerDestroyed(f.lease.workerId); f.register(); const second = f.store.allocate(f.scope), target = await f.roots('second');
  assert.equal(f.store.enrollmentCheckpoint(second)!.digest, f.checkpoint.digest); assert.notEqual(second.workerId, f.lease.workerId);
  await f.files.restore({ checkpoint: f.checkpoint, expectedScope: f.scope, expectedVersion: version, targets: target, guard: { signal: new AbortController().signal, assertActive: async () => { f.store.assertLease(second); } } });
  const saved = await f.capture(second, target), observed = await f.request(f.body(saved, second)); assert.equal(observed.status, 200);
  const after = JSON.parse(observed.text); assert.equal(after.threadGeneration, 2); assert.equal(after.checkpoint.generation, 2); assert.notEqual(after.checkpoint.id, first.checkpoint.id); assert.deepEqual(after.requestedFiles, first.requestedFiles);
  assert.equal((await f.request()).status, 409);
});

test('deletion racing a manifest read prevents the final metadata response', async t => {
  const f = await fixture(t); f.afterRead(() => { f.store.beginDeletion(f.scope); });
  const result = await f.request(); assert.equal(result.status, 410); assert(!result.text.includes(f.checkpoint.digest)); assert(!result.text.includes('requestedFiles'));
});

for (const kind of ['epoch', 'lease', 'checkpoint'] as const) test(`a ${kind} change after manifest read invalidates the response`, async t => {
  const f = await fixture(t);
  f.afterRead(async () => {
    if (kind === 'epoch') Object.defineProperty(f.store.authority, 'epoch', { value: 'synthetic-next-epoch' });
    else if (kind === 'lease') f.advance(300001);
    else await f.capture(f.lease, f.initial);
  });
  const result = await f.request(); assert.equal(f.reads(), 1); assert(result.status >= 400); assert(!result.text.includes(f.checkpoint.digest)); assert(!result.text.includes('requestedFiles'));
});

test('tampered manifest and unsettled failed-checkpoint state cannot be observations', async t => {
  const f = await fixture(t);
  await writeFile(join(f.files.root, f.scope.tenantId, f.scope.threadId, f.checkpoint.id, 'manifest.json'), '{"fake":true}');
  const corrupt = await f.request(); assert(corrupt.status >= 400); assert.equal(JSON.parse(corrupt.text).error.code, 'CHECKPOINT_DIGEST');
  f.store.beginCheckpoint(f.lease); f.store.checkpointFailed(f.lease); const failed = await f.request(); assert(failed.status >= 400); assert(!failed.text.includes('requestedFiles'));
});
