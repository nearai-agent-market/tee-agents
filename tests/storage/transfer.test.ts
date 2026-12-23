import test, { before, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { TLSSocket } from 'node:tls';
import type { AddressInfo } from 'node:net';
import type { CheckpointRef, Lease, OperationGuard, RuntimeVersion } from '../../src/core/contracts.ts';
import { invariant } from '../../src/core/errors.ts';
import { channelReportData, type AttestationPolicy } from '../../src/providers/attestation.ts';
import type { ConnectionOptionsVerified } from '../../src/providers/channel.ts';
import { FileCheckpointStore, type MutableRoot } from '../../src/storage/checkpoints.ts';
import { CheckpointTransferService, RemoteCheckpointStore, type CheckpointTransferOptions } from '../../src/storage/transfer.ts';
import { sameRpcLease } from '../../src/worker/rpc.ts';
import { checkpointFailureDiagnostic } from '../../src/worker/checkpoint-diagnostics.ts';
import { WorkerSupervisor } from '../../src/worker/supervisor.ts';
import { ControlStore } from '../../src/control/store.ts';
import { WorkerAuthorityService } from '../../src/control/worker-authority.ts';
import { ThreadContentStore, ThreadLocks } from '../../src/control/content.ts';

const version: RuntimeVersion = { packageDigest: `sha256:${'a'.repeat(64)}`, imageDigest: `sha256:${'b'.repeat(64)}`, runtimeVersion: '2.6.7', stateFormat: 1 };
const policy: AttestationPolicy = { releases: [{ appId: 'aa'.repeat(20), composeHash: 'bb'.repeat(32), osImageHash: 'cc'.repeat(32), keyProviderId: 'dd'.repeat(32), minimumAppEpoch: 1 }], expectedInstanceId: 'ee'.repeat(20), allowedAdvisoryIds: [] };
let certificateDirectory: string;
const identities = new Map<string, { cert: Buffer; key: Buffer }>();
before(async () => {
  certificateDirectory = await mkdtemp(join(tmpdir(), 'tee-transfer-cert-'));
  for (const name of ['storage', 'worker-a', 'worker-b']) {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(certificateDirectory, `${name}.key`), '-out', join(certificateDirectory, `${name}.pem`)], { stdio: 'ignore' });
    identities.set(name, { cert: await readFile(join(certificateDirectory, `${name}.pem`)), key: await readFile(join(certificateDirectory, `${name}.key`)) });
  }
});
after(async () => { await rm(certificateDirectory, { recursive: true, force: true }); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
async function listen(server: http.Server | https.Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `${server instanceof https.Server ? 'https' : 'http'}://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function fixture(t: TestContext, overrides: Partial<CheckpointTransferOptions> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'tee-transfer-'));
  const files = overrides.files ?? new FileCheckpointStore(join(directory, 'trusted-snapshots'));
  let lease: Lease = { tenantId: 'tenant', threadId: 'thread', workerId: 'worker-a', generation: 1, epoch: 'epoch', expiresAt: Date.now() + 60_000 };
  let approved: CheckpointRef | undefined, live = true, terminal = false, failBackup = false, dropCommit = false;
  let backupHook: (() => Promise<void>) | undefined;
  const backups: string[] = [], requests: { path: string; peer: boolean; bytes: number }[] = [];
  const guard = (): OperationGuard => ({ signal: new AbortController().signal, assertActive: async () => { invariant(live && !terminal, 'STALE_LEASE', 'Lease revoked.'); } });
  const assertCurrent = async (requested: Lease) => { await guard().assertActive(); invariant(sameRpcLease(requested, lease), 'STALE_LEASE', 'Wrong assigned worker.'); };
  const service = new CheckpointTransferService({ files, stagingDirectory: join(directory, 'staging'),
    authenticateWorker: async request => {
      invariant(request.socket instanceof TLSSocket, 'TLS_REQUIRED', 'TLS required.');
      const peer = request.socket.getPeerCertificate(); invariant(peer.raw, 'UNAUTHORIZED', 'Worker TLS identity required.', 401);
      const fingerprint = new X509Certificate(peer.raw).fingerprint256;
      const found = ['worker-a', 'worker-b'].find(name => new X509Certificate(identities.get(name)!.cert).fingerprint256 === fingerprint);
      invariant(found, 'UNAUTHORIZED', 'Unknown worker TLS identity.', 401); return found;
    },
    authorizeUpload: async (requested, checkpoint) => {
      await assertCurrent(requested); assert.deepEqual({ packageDigest: checkpoint.packageDigest, imageDigest: checkpoint.imageDigest, runtimeVersion: checkpoint.runtimeVersion, stateFormat: checkpoint.stateFormat }, version);
      return { signal: guard().signal, assertActive: () => assertCurrent(requested) };
    },
    authorizeRestore: async (requested, checkpoint) => {
      await assertCurrent(requested); invariant(approved && JSON.stringify(checkpoint) === JSON.stringify(approved) && checkpoint.generation < requested.generation, 'CHECKPOINT_UNCOMMITTED', 'Checkpoint is not the assigned restore point.');
      return { signal: guard().signal, assertActive: () => assertCurrent(requested) };
    },
    durableCommit: async (_lease, checkpoint) => { await backupHook?.(); if (failBackup) throw new Error('Independent backup unavailable'); backups.push(checkpoint.id); },
    deletionGuard: () => ({ signal: new AbortController().signal, assertActive: async () => { invariant(terminal, 'DELETE_NOT_STARTED', 'Deletion must be terminal.'); } }),
    removeDurable: async (_scope, deletionGuard) => { await deletionGuard.assertActive(); backups.length = 0; },
    ...overrides,
  });
  const storage = identities.get('storage')!, spki = new X509Certificate(storage.cert).publicKey.export({ type: 'spki', format: 'der' });
  const server = https.createServer({ ...storage, requestCert: true, rejectUnauthorized: false }, (request, response) => {
    const observed = { path: request.url ?? '', peer: Boolean((request.socket as TLSSocket).getPeerCertificate().raw), bytes: Number(request.headers['content-length'] ?? 0) }; requests.push(observed);
    const url = new URL(request.url!, 'https://storage.invalid');
    if (url.pathname === '/v1/attestation') {
      const report = channelReportData(Buffer.from(url.searchParams.get('nonce')!, 'hex'), spki);
      const evidence = { is_valid: true, details: { quote_verified: true, event_log_verified: true, os_image_hash_verified: true, os_image_is_dev: false, tee_variant: 'dstack-tdx', report_data: report.toString('hex'), tcb_status: 'UpToDate', advisory_ids: [], app_epoch: 1, key_provider: { name: 'kms', id: 'dd'.repeat(32) }, app_info: { app_id: 'aa'.repeat(20), instance_id: 'ee'.repeat(20), compose_hash: 'bb'.repeat(32), os_image_hash: 'cc'.repeat(32) } } };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ attestation: Buffer.from(JSON.stringify(evidence)).toString('hex') })); return;
    }
    if (url.pathname.endsWith('/commit') && dropCommit) response.end = (() => { response.destroy(); return response; }) as typeof response.end;
    service.handler(request, response);
  });
  const verifier = http.createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    response.writeHead(200, { 'content-type': 'application/json' }).end(Buffer.from((JSON.parse(body) as { attestation: string }).attestation, 'hex'));
  });
  const origin = await listen(server), verifierOrigin = await listen(verifier), clients: RemoteCheckpointStore[] = [];
  async function local(worker: string) {
    const roots: MutableRoot[] = [{ name: 'opencode-data', directory: join(directory, worker, 'data') }, { name: 'workspace', directory: join(directory, worker, 'workspace') }];
    for (const root of roots) await mkdir(root.directory, { recursive: true });
    return { roots, files: new FileCheckpointStore(join(directory, worker, 'snapshots')) };
  }
  const first = await local('worker-a');
  t.after(async () => {
    for (const client of clients) client.close(); await service.close();
    for (const target of [server, verifier]) { target.closeAllConnections(); await new Promise<void>(resolve => target.close(() => resolve())); }
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory, files, service, requests, backups, first, guard,
    get lease() { return lease; },
    assign(value: Lease) { lease = value; },
    async client(localFiles = first.files, limits: Pick<ConnectionOptionsVerified, 'identityLifetimeMs' | 'requestTimeoutMs'> = {}) { const client = await RemoteCheckpointStore.connect({ files: localFiles, lease, connection: { origin, verifierOrigin, policy, ca: storage.cert, clientIdentity: identities.get(lease.workerId)!, ...limits } }); clients.push(client); return client; },
    async next(checkpoint: CheckpointRef) { approved = checkpoint; lease = { ...lease, workerId: 'worker-b', generation: 2 }; return local('worker-b'); },
    revoke() { live = false; }, terminal() { terminal = true; live = false; },
    failBackup() { failBackup = true; }, dropCommit() { dropCommit = true; },
    backupHook(hook: () => Promise<void>) { backupHook = hook; },
    async snapshot() { return first.files.capture({ lease, version, interrupted: false, roots: first.roots, guard: guard() }); },
    async begin(checkpoint: CheckpointRef) { const manifest = await first.files.exportManifest(checkpoint, guard()); return service.execute('begin', { lease, checkpoint, manifest: manifest.toString('base64') }, lease.workerId); },
  };
}

test('real HTTPS transfers bounded chunks to trusted storage and a fresh worker restores conversation and files', async t => {
  const f = await fixture(t), payload = Buffer.alloc(1024 * 1024 + 71, 0x53);
  await writeFile(join(f.first.roots[0]!.directory, 'conversation.json'), '{"messages":["remember this"]}');
  await writeFile(join(f.first.roots[1]!.directory, 'source.bin'), payload);
  await mkdir(join(f.first.roots[1]!.directory, 'empty'));
  const client = await f.client();
  const ref = await client.capture({ lease: f.lease, version, roots: f.first.roots, interrupted: false, guard: f.guard() });
  assert.deepEqual(f.backups, [ref.id]);
  const second = await f.next(ref), restored = await f.client(second.files);
  await restored.restore({ checkpoint: ref, expectedScope: f.lease, expectedVersion: version, targets: second.roots, guard: f.guard() });
  assert.deepEqual(await readFile(join(second.roots[1]!.directory, 'source.bin')), payload);
  assert.equal(await readFile(join(second.roots[0]!.directory, 'conversation.json'), 'utf8'), '{"messages":["remember this"]}');
  assert.deepEqual(await readdir(join(second.roots[1]!.directory, 'empty')), []);
  assert.ok(f.requests.filter(request => request.path.endsWith('/chunk')).length >= 3);
  assert.ok(f.requests.filter(request => !request.path.startsWith('/v1/attestation')).every(request => request.peer && request.bytes < 1_500_000));
  assert.ok(f.requests.filter(request => request.path.startsWith('/v1/attestation')).every(request => !request.peer && request.bytes === 0));
});

test('capture acknowledgement waits for independent durability and failed backup preserves the local snapshot', async t => {
  const f = await fixture(t), entered = deferred(), release = deferred();
  f.backupHook(async () => { entered.resolve(); await release.promise; }); f.failBackup();
  const client = await f.client(); let settled = false;
  const operation = assert.rejects(client.capture({ lease: f.lease, version, roots: f.first.roots, interrupted: false, guard: f.guard() })).then(() => { settled = true; });
  await entered.promise; assert.equal(settled, false); release.resolve(); await operation;
  assert.equal(f.backups.length, 0);
  const snapshots = await readdir(join(f.first.files.root, f.lease.tenantId, f.lease.threadId));
  assert.equal(snapshots.filter(name => !name.startsWith('.')).length, 1);
});

test('lost commit response never retries a mutation or reports successful capture', async t => {
  const f = await fixture(t); f.dropCommit(); const client = await f.client();
  await assert.rejects(client.capture({ lease: f.lease, version, roots: f.first.roots, interrupted: false, guard: f.guard() }), error => {
    assert.deepEqual(checkpointFailureDiagnostic('capture', error), { stage: 'capture', code: 'TRANSFER_UNCERTAIN', transfer: { action: 'commit', cause: 'ECONNRESET' } }); return true;
  });
  assert.equal(f.requests.filter(request => request.path.endsWith('/commit')).length, 1);
  assert.equal(f.backups.length, 1);
});

test('real TLS commit timeout persists exact finite diagnostics without replay or deleting uncertain state', async t => {
  const f = await fixture(t), entered = deferred(), release = deferred(), committed = deferred();
  const options = { path: join(f.directory, 'control.db'), authorityDirectory: join(f.directory, 'authority'), mode: 'local' as const };
  let store = new ControlStore(options);
  store.registerReadyWorker({ workerId: 'worker-a', endpoint: 'http://127.0.0.1:1234', evidenceRef: 'synthetic', validUntil: Date.now() + 60_000, mode: 'local' });
  const scope = store.createThread('tenant', store.createDeployment('tenant', version, 'package')), lease = store.allocate(scope);
  f.assign(lease);
  const message = store.acceptMessage(scope, 'request', version.packageDigest, 'private-input'); store.nextMessage(lease);
  const authority = new WorkerAuthorityService({ store, content: new ThreadContentStore(join(f.directory, 'content')), locks: new ThreadLocks(), authenticateWorker: async () => lease.workerId, verifyBackup: async () => {} });
  f.backupHook(async () => { entered.resolve(); await release.promise; });
  const execute = f.service.execute.bind(f.service);
  t.mock.method(f.service, 'execute', async (...args: Parameters<typeof execute>) => { try { return await execute(...args); } finally { if (args[0] === 'commit') committed.resolve(); } });
  const client = await f.client(f.first.files, { requestTimeoutMs: 2000, identityLifetimeMs: 10_000 });
  let destroys = 0, turns = 0, authoritativeCommits = 0;
  const supervisor = new WorkerSupervisor({ lease, version, roots: f.first.roots,
    guard: { signal: new AbortController().signal, assertActive: async () => { store.assertLease(lease); } },
    runtime: { start: async () => {}, stop: async () => {}, quiesce: async () => {}, runTurn: async () => { turns++; store.recordOutput(lease, message.id, 'private-output'); } },
    provider: { mode: 'local', provision: async () => ({ workerId: 'never' }), destroy: async () => { destroys++; } },
    checkpoints: client,
    lifecycle: {
      turnSettled: async (lease, messageId, outcome) => { await authority.execute('turn-settled', { lease, messageId, ...outcome }, lease.workerId); },
      beginCheckpoint: async lease => { await authority.execute('begin-checkpoint', { lease }, lease.workerId); },
      checkpointFailed: async (lease, diagnostic) => { await authority.execute('checkpoint-failed', JSON.parse(JSON.stringify({ lease, diagnostic })), lease.workerId); },
      commitCheckpoint: async () => { authoritativeCommits++; }, finishSuspend: async () => {}, recordWorkerDestroyed: async () => {},
    },
  });
  try {
    await supervisor.start();
    const failed = assert.rejects(supervisor.runTurn(message.id, 'public fixture'), { code: 'TRANSFER_UNCERTAIN' });
    await entered.promise; await failed;
    const expected = { stage: 'capture', code: 'TRANSFER_UNCERTAIN', transfer: { action: 'commit', cause: 'timeout' } };
    const observed = store.checkpointFailure(lease)!; assert.deepEqual(observed, { ...expected, recordedAt: observed.recordedAt });
    assert.equal(supervisor.phase, 'quarantined'); assert.equal(store.workerStatus(lease.workerId), 'quarantined');
    assert.equal(store.getThread(scope).needsCheckpoint, true); assert.equal(store.getThread(scope).checkpointId, null);
    assert.equal(store.messages(scope)[0]?.status, 'awaiting_checkpoint');
    assert.equal(authoritativeCommits, 0); assert.equal(destroys, 0); assert.equal(turns, 1);
    assert.equal(f.requests.filter(request => request.path.endsWith('/commit')).length, 1);
    assert.equal((await readdir(join(f.first.files.root, lease.tenantId, lease.threadId))).filter(name => !name.startsWith('.')).length, 1);
    // The remote operation may still finish after its response deadline. This is
    // retained uncertainty, never permission to replay or claim a checkpoint.
    release.resolve(); await committed.promise; assert.equal(f.backups.length, 1);
    store.close(); store = new ControlStore(options);
    assert.deepEqual(store.checkpointFailure(lease), observed); assert.equal(store.getThread(scope).checkpointId, null);
    await assert.rejects(supervisor.runTurn('another', 'no replay'), { code: 'WORKER_BUSY' });
    assert.equal(turns, 1); assert.equal(destroys, 0);
  } finally { release.resolve(); store.close(); }
});

/** Hold the initial POST response using real elapsed time. The old identity
 * then has >1s left, but less than the next commit's configured request budget. */
function delayBegin(t: TestContext, service: CheckpointTransferService): void {
  const execute = service.execute.bind(service);
  t.mock.method(service, 'execute', async (...args: Parameters<typeof execute>) => {
    const result = await execute(...args);
    if (args[0] === 'begin') await new Promise(resolve => setTimeout(resolve, 1800));
    return result;
  });
}
function assertFreshCommit(requests: { path: string; peer: boolean; bytes: number }[]): void {
  const begin = requests.findIndex(request => request.path.endsWith('/begin'));
  const commit = requests.findIndex(request => request.path.endsWith('/commit'));
  assert(begin >= 0 && commit > begin);
  assert(requests.slice(begin + 1, commit).some(request => request.path.startsWith('/v1/attestation') && !request.peer && request.bytes === 0));
  assert.equal(requests.filter(request => request.path.endsWith('/begin')).length, 1);
  assert.equal(requests.filter(request => request.path.endsWith('/commit')).length, 1);
}

test('real TLS refreshes attestation before commit when the remaining identity cannot cover its request window', async t => {
  const f = await fixture(t); delayBegin(t, f.service);
  f.backupHook(async () => { await new Promise(resolve => setTimeout(resolve, 2800)); });
  const client = await f.client(f.first.files, { identityLifetimeMs: 4000, requestTimeoutMs: 3500 });
  const checkpoint = await client.capture({ lease: f.lease, version, roots: f.first.roots, interrupted: false, guard: f.guard() });
  assertFreshCommit(f.requests); assert.deepEqual(f.backups, [checkpoint.id]);
  assert.equal((await f.first.files.exportManifest(checkpoint, f.guard())).length > 0, true);
});

test('a refreshed commit with lost acknowledgement or cancellation is never sent twice', async t => {
  for (const mode of ['lost-ack', 'cancel'] as const) await t.test(mode, async t => {
    const f = await fixture(t); delayBegin(t, f.service);
    const controller = new AbortController(), guard = { ...f.guard(), signal: controller.signal }, release = deferred(), entered = deferred();
    if (mode === 'lost-ack') f.dropCommit();
    else f.backupHook(async () => { entered.resolve(); await release.promise; });
    const client = await f.client(f.first.files, { identityLifetimeMs: 4000, requestTimeoutMs: 3500 });
    const failed = assert.rejects(client.capture({ lease: f.lease, version, roots: f.first.roots, interrupted: false, guard }), error => {
      assert.deepEqual(checkpointFailureDiagnostic('capture', error), { stage: 'capture', code: 'TRANSFER_UNCERTAIN', transfer: { action: 'commit', cause: mode === 'cancel' ? 'cancelled' : 'ECONNRESET' } }); return true;
    });
    try {
      if (mode === 'cancel') { await entered.promise; controller.abort(); }
      await failed;
      assertFreshCommit(f.requests);
      const snapshots = await readdir(join(f.first.files.root, f.lease.tenantId, f.lease.threadId));
      assert.equal(snapshots.filter(name => !name.startsWith('.')).length, 1);
    } finally { release.resolve(); }
  });
});

test('lease revocation during refreshed attestation prevents the commit POST', async t => {
  const f = await fixture(t); delayBegin(t, f.service);
  const capture = f.first.files.capture.bind(f.first.files);
  t.mock.method(f.first.files, 'capture', async (...args: Parameters<typeof capture>) => {
    const checkpoint = await capture(...args);
    // Reproduce slow local capture: a legitimate refresh may precede BEGIN too.
    await new Promise(resolve => setTimeout(resolve, 1800));
    return checkpoint;
  });
  const client = await f.client(f.first.files, { identityLifetimeMs: 4000, requestTimeoutMs: 3500 });
  const guard = f.guard(), assertActive = guard.assertActive;
  guard.assertActive = async () => {
    const begin = f.requests.findIndex(request => request.path.endsWith('/begin'));
    // Empty roots need no chunks: the first attestation after BEGIN is for COMMIT.
    if (begin >= 0 && f.requests.slice(begin + 1).some(request => request.path.startsWith('/v1/attestation'))) f.revoke();
    await assertActive();
  };
  await assert.rejects(client.capture({ lease: f.lease, version, roots: f.first.roots, interrupted: false, guard }), { code: 'STALE_LEASE' });
  const begin = f.requests.findIndex(request => request.path.endsWith('/begin'));
  assert(begin >= 0);
  assert.equal(f.requests.filter(request => request.path.endsWith('/begin')).length, 1);
  assert.equal(f.requests.slice(0, begin).filter(request => request.path.startsWith('/v1/attestation')).length, 2);
  const refreshed = f.requests.slice(begin + 1).filter(request => request.path.startsWith('/v1/attestation'));
  assert.equal(refreshed.length, 1); assert.equal(refreshed[0]!.peer, false); assert.equal(refreshed[0]!.bytes, 0);
  assert.equal(f.requests.filter(request => request.path.endsWith('/chunk')).length, 0);
  assert.equal(f.requests.filter(request => request.path.endsWith('/commit')).length, 0);
  assert.equal(f.backups.length, 0);
});

test('missing chunks, replayed offsets and altered bytes cannot publish a snapshot', async t => {
  for (const mode of ['incomplete', 'replay', 'digest'] as const) {
    const f = await fixture(t); await writeFile(join(f.first.roots[1]!.directory, 'file'), 'original');
    const checkpoint = await f.snapshot(), started = await f.begin(checkpoint), base = { lease: f.lease, checkpoint, uploadId: started.uploadId };
    if (mode === 'incomplete') await assert.rejects(f.service.execute('commit', base, f.lease.workerId), { code: 'TRANSFER_INCOMPLETE' });
    else {
      const chunk = { ...base, fileIndex: 0, offset: 0, data: Buffer.from(mode === 'digest' ? 'tampered' : 'original').toString('base64') };
      await f.service.execute('chunk', chunk, f.lease.workerId);
      await assert.rejects(f.service.execute(mode === 'replay' ? 'chunk' : 'commit', mode === 'replay' ? chunk : base, f.lease.workerId), { code: mode === 'replay' ? 'TRANSFER_ORDER' : 'CHECKPOINT_DIGEST' });
    }
    await assert.rejects(readFile(join(f.files.root, f.lease.tenantId, f.lease.threadId, checkpoint.id, 'manifest.json')), { code: 'ENOENT' });
    assert.deepEqual(await readdir(join(f.directory, 'staging')), []); assert.equal(f.backups.length, 0);
  }
});

test('malicious paths, manifest quotas and worker-scope mismatches fail before staging publication', async t => {
  const f = await fixture(t); await writeFile(join(f.first.roots[1]!.directory, 'file'), 'original');
  const checkpoint = await f.snapshot(), original = await f.first.files.exportManifest(checkpoint, f.guard());
  const manifest = JSON.parse(original.toString()); manifest.files[0].path = '../outside';
  const encoded = Buffer.from(JSON.stringify(manifest)), changed = { ...checkpoint, digest: `sha256:${createHash('sha256').update(encoded).digest('hex')}` };
  await assert.rejects(f.service.execute('begin', { lease: f.lease, checkpoint: changed, manifest: encoded.toString('base64') }, f.lease.workerId), { code: 'CHECKPOINT_PATH' });
  await assert.rejects(f.service.execute('begin', { lease: f.lease, checkpoint, manifest: original.toString('base64') }, 'worker-b'), { code: 'WRONG_WORKER' });
  await assert.rejects(f.service.execute('begin', { lease: f.lease, checkpoint: { ...checkpoint, tenantId: 'other' }, manifest: original.toString('base64') }, f.lease.workerId), { code: 'CHECKPOINT_SCOPE' });
  const limited = new FileCheckpointStore(join(f.directory, 'limited'), { limits: { maxFiles: 1 } });
  manifest.files.push({ ...manifest.files[0], path: 'other' });
  const oversized = Buffer.from(JSON.stringify(manifest));
  assert.throws(() => limited.parseManifest(oversized, { ...checkpoint, digest: `sha256:${createHash('sha256').update(oversized).digest('hex')}` }), { code: 'CHECKPOINT_QUOTA' });
});

test('revocation during independent backup prevents acknowledgement and unauthorized restore never releases bytes', async t => {
  const f = await fixture(t); f.backupHook(async () => f.revoke()); const client = await f.client();
  await assert.rejects(client.capture({ lease: f.lease, version, roots: f.first.roots, interrupted: false, guard: f.guard() }), { code: 'STALE_LEASE' });
  const separate = await fixture(t), checkpoint = await separate.snapshot();
  await assert.rejects(separate.service.execute('manifest', { lease: separate.lease, checkpoint }, separate.lease.workerId), { code: 'CHECKPOINT_UNCOMMITTED' });
});

test('staging admission is bounded and snapshot deletion requires terminal authorization', async t => {
  const f = await fixture(t, { maxUploads: 1 }); const first = await f.snapshot(); await f.begin(first);
  const second = await f.snapshot(); await assert.rejects(f.begin(second), { code: 'TRANSFER_CAPACITY' });
  await assert.rejects(f.service.removeThread(f.lease), { code: 'DELETE_NOT_STARTED' });
  const client = await f.client(); await assert.rejects(client.removeThread(f.lease), { code: 'CONTROLLER_ONLY' });
  f.terminal(); await f.service.removeThread(f.lease);
  assert.deepEqual(await readdir(join(f.directory, 'staging')), []);
});

test('snapshot import rejects symlink ancestors and failed fsync before canonical visibility', async t => {
  const f = await fixture(t); const ref = await f.snapshot(), manifest = await f.first.files.exportManifest(ref, f.guard());
  await mkdir(join(f.directory, 'outside')); await symlink(join(f.directory, 'outside'), join(f.directory, 'linked'));
  const linked = new FileCheckpointStore(join(f.directory, 'linked', 'snapshots'));
  await assert.rejects(linked.importSnapshot({ checkpoint: ref, manifest, guard: f.guard(), readChunk: async () => Buffer.alloc(0) }), { code: 'CHECKPOINT_LINK' });
  const failed = new FileCheckpointStore(join(f.directory, 'failed'), { durability: { file: async () => { throw new Error('fsync failed'); }, directory: async () => {} } });
  await assert.rejects(failed.importSnapshot({ checkpoint: ref, manifest, guard: f.guard(), readChunk: async () => Buffer.alloc(0) }), /fsync failed/);
  await assert.rejects(readFile(join(failed.root, ref.tenantId, ref.threadId, ref.id, 'manifest.json')), { code: 'ENOENT' });
});

test('startup discards abandoned private uploads before accepting new staging and refuses unknown linked entries', async t => {
  const f = await fixture(t), old = join(f.directory, 'staging', 'transfer-stage-Ab123c');
  await mkdir(old, { recursive: true, mode: 0o700 }); await writeFile(join(old, '0'), Buffer.alloc(4096));
  const ref = await f.snapshot(); await f.begin(ref);
  await assert.rejects(readFile(join(old, '0')), { code: 'ENOENT' });
  assert.equal((await readdir(join(f.directory, 'staging'))).length, 1);
  const other = await fixture(t); await mkdir(join(other.directory, 'staging'), { mode: 0o700 });
  await mkdir(join(other.directory, 'outside')); await writeFile(join(other.directory, 'outside', 'keep'), 'keep');
  await symlink(join(other.directory, 'outside'), join(other.directory, 'staging', 'transfer-stage-Ab123c'));
  await assert.rejects(other.begin(await other.snapshot()), { code: 'TRANSFER_RECOVERY_REQUIRED' });
  assert.equal(await readFile(join(other.directory, 'outside', 'keep'), 'utf8'), 'keep');
});

test('terminal deletion waits for in-flight publication and removes both canonical and independently backed data', async t => {
  const f = await fixture(t), entered = deferred(), release = deferred();
  f.backupHook(async () => { entered.resolve(); await release.promise; });
  const client = await f.client();
  const upload = assert.rejects(client.capture({ lease: f.lease, version, roots: f.first.roots, interrupted: false, guard: f.guard() }));
  await entered.promise; f.terminal(); let deleted = false;
  const deletion = f.service.removeThread(f.lease).then(() => { deleted = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(deleted, false);
  release.resolve(); await Promise.all([upload, deletion]);
  assert.deepEqual(f.backups, []);
  await assert.rejects(readdir(join(f.files.root, f.lease.tenantId, f.lease.threadId)), { code: 'ENOENT' });
  assert.deepEqual(await readdir(join(f.directory, 'staging')), []);
});

test('terminal deletion during import fsync prevents primary publication and waits for staging cleanup', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tee-transfer-import-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entered = deferred(), release = deferred(); let waiting = true;
  const files = new FileCheckpointStore(join(root, 'snapshots'), { durability: {
    file: async handle => handle.sync(),
    directory: async directory => {
      if (waiting && directory.includes('.pending-import-')) { waiting = false; entered.resolve(); await release.promise; }
    },
  } });
  const f = await fixture(t, { files }), client = await f.client();
  const upload = assert.rejects(client.capture({ lease: f.lease, version, roots: f.first.roots, interrupted: false, guard: f.guard() }));
  await entered.promise; f.terminal(); const deletion = f.service.removeThread(f.lease);
  release.resolve(); await Promise.all([upload, deletion]);
  assert.deepEqual(f.backups, []);
  await assert.rejects(readdir(join(files.root, f.lease.tenantId, f.lease.threadId)), { code: 'ENOENT' });
  assert.deepEqual(await readdir(join(f.directory, 'staging')), []);
});

test('one thread deletion does not wait for an unrelated stalled upload authorization', async t => {
  const entered = deferred(), release = deferred();
  const f = await fixture(t, { authorizeUpload: async () => { entered.resolve(); await release.promise; throw new Error('Rejected unrelated request'); } });
  const checkpoint = await f.snapshot(), manifest = await f.first.files.exportManifest(checkpoint, f.guard());
  const unrelated = { ...f.lease, threadId: 'other-thread' };
  const request = assert.rejects(f.service.execute('begin', { lease: unrelated, checkpoint: { ...checkpoint, threadId: unrelated.threadId }, manifest: manifest.toString('base64') }, unrelated.workerId));
  await entered.promise; f.terminal(); await f.service.removeThread(f.lease);
  release.resolve(); await request;
});
