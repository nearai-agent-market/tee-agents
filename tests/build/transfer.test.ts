import test, { after, before, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { TLSSocket } from 'node:tls';
import { PackageRegistry } from '../../src/build/registry.ts';
import { WorkerPackageService, downloadWorkerPackage, type WorkerPackageResponse } from '../../src/build/transfer.ts';
import { ControlStore } from '../../src/control/store.ts';
import { channelReportData, type AttestationPolicy } from '../../src/providers/attestation.ts';
import type { OperationGuard } from '../../src/core/contracts.ts';
import { invariant, PlatformError } from '../../src/core/errors.ts';

const imageDigest = `sha256:${'b'.repeat(64)}`;
const policy: AttestationPolicy = { releases: [{ appId: 'aa'.repeat(20), composeHash: 'bb'.repeat(32), osImageHash: 'cc'.repeat(32), keyProviderId: 'dd'.repeat(32), minimumAppEpoch: 1 }], expectedInstanceId: 'ee'.repeat(20), allowedAdvisoryIds: [] };
let certificateDirectory: string, cert: Buffer, key: Buffer, clientCert: Buffer, clientKey: Buffer;
before(async () => {
  certificateDirectory = await mkdtemp(join(tmpdir(), 'tee-package-certs-'));
  for (const name of ['server', 'client']) execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(certificateDirectory, `${name}.key`), '-out', join(certificateDirectory, `${name}.pem`)], { stdio: 'ignore' });
  [cert, key, clientCert, clientKey] = await Promise.all(['server.pem', 'server.key', 'client.pem', 'client.key'].map(file => readFile(join(certificateDirectory, file)))) as [Buffer, Buffer, Buffer, Buffer];
});
after(async () => { await rm(certificateDirectory, { recursive: true, force: true }); });
async function listen(server: http.Server | https.Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); const address = server.address();
  assert(address && typeof address !== 'string'); return `${server instanceof https.Server ? 'https' : 'http'}://127.0.0.1:${address.port}`;
}
async function close(server: http.Server | https.Server): Promise<void> {
  server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
function spki(certificate: Buffer): string { return createHash('sha256').update(new X509Certificate(certificate).publicKey.export({ type: 'spki', format: 'der' })).digest('hex'); }
function verdict(data: Buffer) {
  return { is_valid: true, details: { quote_verified: true, event_log_verified: true, os_image_hash_verified: true, os_image_is_dev: false, tee_variant: 'dstack-tdx', report_data: data.toString('hex'), tcb_status: 'UpToDate', advisory_ids: [], app_epoch: 1, key_provider: { name: 'kms', id: 'dd'.repeat(32) }, app_info: { app_id: 'aa'.repeat(20), instance_id: 'ee'.repeat(20), compose_hash: 'bb'.repeat(32), os_image_hash: 'cc'.repeat(32) } } };
}
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tee-package-transfer-'));
  const registry = new PackageRegistry(join(directory, 'source'), imageDigest), guest = new PackageRegistry(join(directory, 'guest'), imageDigest);
  const bytes = Buffer.from([0, 255, 1, 128, 10]);
  const built = await registry.publish('tenant', { format: 1, files: [
    { path: 'agent.yaml', content: Buffer.from('apiVersion: tee-agents/v1\nname: fixture\nruntime: opencode@2.6.7\ninstructions: AGENT.md\nmodelProfile: mock\ninclude: [AGENT.md, asset.bin]\ntools: [files]\n').toString('base64'), executable: false },
    { path: 'AGENT.md', content: Buffer.from('Synthetic package transfer fixture.').toString('base64'), executable: false },
    { path: 'asset.bin', content: bytes.toString('base64'), executable: false },
  ] });
  const store = new ControlStore({ path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'local' });
  const scope = store.createThread('tenant', store.createDeployment('tenant', built.version, built.manifestRef));
  store.registerReadyWorker({ workerId: 'worker', endpoint: 'http://127.0.0.1:1234', evidenceRef: 'synthetic', validUntil: Date.now() + 300_000, mode: 'local' });
  const lease = store.allocate(scope);
  const authenticateWorker = async (request: IncomingMessage) => {
    const peer = (request.socket as TLSSocket).getPeerCertificate();
    invariant(peer.raw && spki(peer.raw) === spki(clientCert), 'UNAUTHORIZED', 'Synthetic supervisor certificate mismatch.', 401);
    return 'worker';
  };
  const service = new WorkerPackageService({ store, registry, authenticateWorker });
  const guard: OperationGuard = { signal: new AbortController().signal, assertActive: async () => { store.assertLease(lease); store.assertWorkerBinding(lease); } };
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, registry, guest, built, bytes, store, lease, service, guard, authenticateWorker };
}
async function network(t: TestContext, f: Awaited<ReturnType<typeof fixture>>, modify?: (result: WorkerPackageResponse) => unknown) {
  const observed: { route: string; client: boolean; bytes: number }[] = [];
  const state = { failEvidence: false, redirect: false };
  const server = https.createServer({ cert, key, requestCert: true, rejectUnauthorized: false }, (request, response) => {
    const peer = (request.socket as TLSSocket).getPeerCertificate();
    observed.push({ route: request.url ?? '', client: Boolean(peer.raw), bytes: Number(request.headers['content-length'] ?? 0) });
    const url = new URL(request.url ?? '/', 'https://service.invalid');
    if (url.pathname === '/v1/attestation') {
      const evidence = verdict(channelReportData(Buffer.from(url.searchParams.get('nonce')!, 'hex'), new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })));
      if (state.failEvidence) evidence.is_valid = false;
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ attestation: Buffer.from(JSON.stringify(evidence)).toString('hex') }));
    } else if (state.redirect) response.writeHead(302, { location: 'https://example.invalid/package' }).end();
    else if (modify) {
      void (async () => {
        const worker = await f.authenticateWorker(request), chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const result = await f.service.execute(JSON.parse(Buffer.concat(chunks).toString()), worker);
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(modify(result)));
      })().catch(() => response.writeHead(500).end());
    } else f.service.handler(request, response);
  });
  const verifier = http.createServer((request, response) => {
    void (async () => { const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk)); const input = JSON.parse(Buffer.concat(chunks).toString()); response.writeHead(200, { 'content-type': 'application/json' }).end(Buffer.from(input.attestation, 'hex')); })();
  });
  const origin = await listen(server), verifierOrigin = await listen(verifier);
  t.after(() => Promise.all([close(server), close(verifier)]));
  return { observed, state, connection: { origin, verifierOrigin, ca: cert, clientIdentity: { cert: clientCert, key: clientKey }, policy } };
}
test('protected package service returns exact source bytes only for the current worker and assigned manifest', async t => {
  const f = await fixture(t), input = { lease: f.lease, manifestRef: f.built.manifestRef };
  const result = await f.service.execute(input, 'worker');
  assert.deepEqual(result.source, f.built.source.bundle); assert.deepEqual(result.version, f.built.version);
  await assert.rejects(f.service.execute(input, 'other-worker'), { code: 'WRONG_WORKER' });
  await assert.rejects(f.service.execute({ ...input, lease: { ...f.lease, tenantId: 'other' } }, 'worker'), { code: 'WORKER_ENROLLMENT_MISMATCH' });
  await assert.rejects(f.service.execute({ ...input, lease: { ...f.lease, generation: 2 } }, 'worker'), { code: 'WORKER_ENROLLMENT_MISMATCH' });
  await assert.rejects(f.service.execute({ ...input, manifestRef: 'another' }, 'worker'), { code: 'PACKAGE_MISMATCH' });
  await assert.rejects(f.service.execute({ ...input, manifestRef: '../tenant' }, 'worker'), { code: 'INVALID_ID' });
  await assert.rejects(f.service.execute({ ...input, path: '/private' }, 'worker'), { code: 'PACKAGE_REQUEST' });
});
test('source delivery rejects tampered packages, registry links and deletion during collection', async t => {
  const tampered = await fixture(t);
  await chmod(join(tampered.built.directory, 'AGENT.md'), 0o600); await writeFile(join(tampered.built.directory, 'AGENT.md'), 'tampered');
  await assert.rejects(tampered.service.execute({ lease: tampered.lease, manifestRef: tampered.built.manifestRef }, 'worker'), { code: 'PACKAGE_MISMATCH' });
  const linked = await fixture(t), alias = join(linked.directory, 'linked'); await symlink(linked.registry.root, alias);
  const linkedService = new WorkerPackageService({ store: linked.store, registry: new PackageRegistry(alias, imageDigest), authenticateWorker: linked.authenticateWorker });
  await assert.rejects(linkedService.execute({ lease: linked.lease, manifestRef: linked.built.manifestRef }, 'worker'), { code: 'PACKAGE_PATH' });
  const raced = await fixture(t), derive = raced.registry.versionFor.bind(raced.registry);
  raced.registry.versionFor = source => { raced.store.beginDeletion(raced.lease); return derive(source); };
  await assert.rejects(raced.service.execute({ lease: raced.lease, manifestRef: raced.built.manifestRef }, 'worker'), { code: 'THREAD_DELETED' });
});
test('real mTLS package download with synthetic attestation preserves binary bytes and source-derived identity', async t => {
  const f = await fixture(t), wire = await network(t, f);
  const downloaded = await downloadWorkerPackage({ connection: wire.connection, lease: f.lease, manifestRef: f.built.manifestRef, version: f.built.version, registry: f.guest, guard: f.guard });
  assert.equal(downloaded.manifestRef, f.built.manifestRef); assert.deepEqual(downloaded.version, f.built.version);
  assert.deepEqual(await readFile(join(downloaded.directory, 'asset.bin')), f.bytes);
  assert.equal(wire.observed.length, 2); assert.equal(wire.observed[0]!.client, false); assert.equal(wire.observed[0]!.bytes, 0);
  assert.equal(wire.observed[1]!.client, true); assert.equal(wire.observed[1]!.route, '/v1/worker-package');
  await downloadWorkerPackage({ connection: wire.connection, lease: f.lease, manifestRef: f.built.manifestRef, version: f.built.version, registry: f.guest, guard: f.guard });
});
test('download requires attestation and an enrolled supervisor certificate before private package delivery', async t => {
  const f = await fixture(t), wire = await network(t, f), options = { connection: wire.connection, lease: f.lease, manifestRef: f.built.manifestRef, version: f.built.version, registry: f.guest, guard: f.guard };
  const { clientIdentity: _identity, ...withoutIdentity } = wire.connection;
  await assert.rejects(downloadWorkerPackage({ ...options, connection: withoutIdentity }), { code: 'SUPERVISOR_IDENTITY_REQUIRED' });
  const { expectedInstanceId: _instance, ...withoutInstance } = policy;
  await assert.rejects(downloadWorkerPackage({ ...options, connection: { ...wire.connection, policy: withoutInstance } }), { code: 'PACKAGE_IDENTITY_REQUIRED' });
  assert.equal(wire.observed.length, 0);
  wire.state.failEvidence = true; await assert.rejects(downloadWorkerPackage(options));
  assert.equal(wire.observed.length, 1); assert.equal(wire.observed[0]!.client, false);
  wire.state.failEvidence = false;
  await assert.rejects(downloadWorkerPackage({ ...options, connection: { ...wire.connection, clientIdentity: { cert, key } } }), { code: 'UNAUTHORIZED' });
  wire.state.redirect = true; await assert.rejects(downloadWorkerPackage(options), { code: 'REDIRECT_REJECTED' });
  await assert.rejects(readdir(f.guest.root), { code: 'ENOENT' });
});
test('download refuses changed bytes, paths, response lease and deployment pins before publication', async t => {
  for (const kind of ['bytes', 'path', 'lease', 'version'] as const) await t.test(kind, async t => {
    const f = await fixture(t), wire = await network(t, f, result => {
      if (kind === 'bytes') result.source.files.find(file => file.path === 'asset.bin')!.content = Buffer.from('changed').toString('base64');
      if (kind === 'path') result.source.files.find(file => file.path === 'asset.bin')!.path = '../outside';
      if (kind === 'lease') result.lease.threadId = 'another';
      if (kind === 'version') result.version.imageDigest = `sha256:${'c'.repeat(64)}`;
      return result;
    });
    await assert.rejects(downloadWorkerPackage({ connection: wire.connection, lease: f.lease, manifestRef: f.built.manifestRef, version: f.built.version, registry: f.guest, guard: f.guard }), { code: kind === 'path' ? 'UNSAFE_SOURCE_PATH' : 'PACKAGE_MISMATCH' });
    await assert.rejects(readdir(f.guest.root), { code: 'ENOENT' });
  });
});
test('download rechecks revocation after receiving bytes and immediately before local publication', async t => {
  const f = await fixture(t), wire = await network(t, f, result => { f.store.beginDeletion(f.lease); return result; });
  await assert.rejects(downloadWorkerPackage({ connection: wire.connection, lease: f.lease, manifestRef: f.built.manifestRef, version: f.built.version, registry: f.guest, guard: f.guard }), { code: 'THREAD_DELETED' });
  await assert.rejects(readdir(f.guest.root), { code: 'ENOENT' });
  const g = await fixture(t); let checks = 0;
  const guard = { signal: new AbortController().signal, assertActive: async () => { if (++checks === 2) throw new PlatformError('STALE_LEASE', 'Synthetic publication fence.'); } };
  await assert.rejects(g.guest.publish(g.lease.tenantId, g.built.source.bundle, guard), { code: 'STALE_LEASE' });
  assert.deepEqual(await readdir(join(g.guest.root, g.lease.tenantId)), []);
});
test('registry never accepts existing corrupt content as an idempotent transfer success', async t => {
  const f = await fixture(t), installed = await f.guest.publish(f.lease.tenantId, f.built.source.bundle);
  await chmod(join(installed.directory, 'AGENT.md'), 0o600); await writeFile(join(installed.directory, 'AGENT.md'), 'existing corrupt source');
  await assert.rejects(f.guest.publish(f.lease.tenantId, f.built.source.bundle, f.guard), { code: 'PACKAGE_CORRUPT' });
  assert.equal(await readFile(join(installed.directory, 'AGENT.md'), 'utf8'), 'existing corrupt source');
  const empty = await fixture(t), target = join(empty.guest.root, empty.lease.tenantId, empty.built.manifestRef);
  await mkdir(target, { recursive: true });
  await assert.rejects(empty.guest.publish(empty.lease.tenantId, empty.built.source.bundle, empty.guard), { code: 'ENOENT' });
  assert.deepEqual(await readdir(target), []);
});
