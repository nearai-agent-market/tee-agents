import assert from 'node:assert/strict';
import test, { after, before, type TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { ControlStore } from '../../src/control/store.ts';
import { TenantAuthenticator } from '../../src/control/auth.ts';
import { ThreadContentStore } from '../../src/control/content.ts';
import { PackageRegistry } from '../../src/build/registry.ts';
import { FileCheckpointStore, type CheckpointManifest } from '../../src/storage/checkpoints.ts';
import { DirectoryBackupRepository, ResticBackups } from '../../src/backup/restic.ts';
import { createControlBootstrap, type ControlBootstrapOptions } from '../../src/services/control-bootstrap.ts';
import { ReadinessProof } from '../../src/pool/readiness.ts';
import { channelReportData } from '../../src/providers/attestation.ts';
import { connectVerifiedDestination, type VerifiedDestination } from '../../src/providers/channel.ts';
import type { CheckpointRef, Lease } from '../../src/core/contracts.ts';
import { release, verdict } from '../pool/fixtures.ts';

// Real SQLite, readiness appraisals, TLS peer admission and assembled checkpoint routes.
// Generated attestation verdicts and local manifests are synthetic; no provider/model/backup calls.
let certificates: string;
const identities: { cert: Buffer; key: Buffer }[] = [];
before(async () => {
  certificates = await mkdtemp(join(tmpdir(), 'tee-capacity-cert-'));
  for (let index = 0; index <= 12; index++) {
    const key = join(certificates, `${index}.key`), cert = join(certificates, `${index}.pem`);
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    identities.push({ key: await readFile(key), cert: await readFile(cert) });
  }
});
after(async () => { await rm(certificates, { recursive: true, force: true }); });

async function listen(server: http.Server | https.Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  return `${server instanceof https.Server ? 'https' : 'http'}://127.0.0.1:${address.port}`;
}
async function stop(server: http.Server | https.Server): Promise<void> {
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
}
async function fixture(t: TestContext, count: number, maxConcurrentCheckpointUploads?: number) {
  const directory = await mkdtemp(join(tmpdir(), 'tee-control-capacity-'));
  const store = new ControlStore({ path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'phala' });
  const registry = new PackageRegistry(join(directory, 'packages'), release.imageDigest), files = new FileCheckpointStore(join(directory, 'snapshots'));
  const published = await registry.publish('tenant', { format: 1, files: [
    { path: 'agent.yaml', content: Buffer.from('apiVersion: tee-agents/v1\nname: capacity-fixture\nruntime: opencode@2.6.7\ninstructions: AGENT.md\nmodelProfile: confidential\ninclude: [AGENT.md]\ntools: [files]\n').toString('base64'), executable: false },
    { path: 'AGENT.md', content: Buffer.from('Synthetic checkpoint capacity fixture.').toString('base64'), executable: false },
  ] });
  const deployment = store.createDeployment('tenant', published.version, published.manifestRef), leases: Lease[] = [], workers: https.Server[] = [], clients: VerifiedDestination[] = [];
  let effects = 0;
  const verifier = http.createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    response.writeHead(200, { 'content-type': 'application/json' }).end(Buffer.from((JSON.parse(body) as { attestation: string }).attestation, 'hex'));
  });
  const verifierOrigin = await listen(verifier);
  let control: ReturnType<typeof createControlBootstrap> | undefined;
  t.after(async () => {
    for (const client of clients) client.close();
    if (control) await control.close();
    await Promise.all([...workers, verifier].map(stop)); store.close(); await rm(directory, { recursive: true, force: true });
  });
  for (let index = 0; index < count; index++) {
    const identity = identities[index + 1]!, workerId = `capacity-worker-${index}`, spki = new X509Certificate(identity.cert).publicKey.export({ type: 'spki', format: 'der' });
    const worker = https.createServer(identity, (request, response) => {
      const url = new URL(request.url!, 'https://worker.invalid'); response.setHeader('content-type', 'application/json');
      if (url.pathname === '/v1/attestation') response.end(JSON.stringify({ attestation: Buffer.from(JSON.stringify(verdict(channelReportData(Buffer.from(url.searchParams.get('nonce')!, 'hex'), spki)))).toString('hex') }));
      else if (url.pathname === '/v1/health') response.end(JSON.stringify({ schema: 'tee-agents/worker-health@1', workerId, instanceId: 'ee'.repeat(20), runtimeVersion: release.runtimeVersion, imageDigest: release.imageDigest, stateFormat: 1, everAssigned: false, threadId: null, phase: 'unassigned', activeOperations: 0, browserReady: true, toolsReady: true }));
      else response.writeHead(404).end('{}');
    });
    workers.push(worker); const origin = await listen(worker);
    store.pool.observeAccount([], true, Date.now());
    const reservation = await store.pool.reserveWorker({ id: `reservation-${index}`, requestId: `request-${index}`, releaseId: release.id, now: Date.now(), maxLive: 20, desiredPipeline: 12, maxProvisioning: 12, maxInventoryAgeMs: 30000 }); assert(reservation);
    const booting = await store.pool.update(reservation.id, reservation.revision, { state: 'booting', workerId }); assert(booting);
    const proof = await ReadinessProof.verify({ workerId, status: 'running', appId: 'aa'.repeat(20), instanceId: 'ee'.repeat(20), origin }, release, { verifierOrigin, ca: identity.cert }, AbortSignal.timeout(10000));
    assert(await store.pool.markReady(booting.id, booting.revision, proof));
    const lease = store.allocate(store.createThread('tenant', deployment)); assert.equal(lease.workerId, workerId); store.beginCheckpoint(lease); leases.push(lease);
  }
  const identity = identities[0]!;
  const backups = new ResticBackups({ repository: new DirectoryBackupRepository(join(directory, 'backups')), keys: { password: async () => { effects++; throw new Error('No backup key read expected.'); } }, runner: async () => { effects++; throw new Error('No backup process expected.'); } });
  control = createControlBootstrap({ store, registry, files, backups, content: new ThreadContentStore(join(directory, 'content')), stagingDirectory: join(directory, 'staging'),
    ...(maxConcurrentCheckpointUploads === undefined ? {} : { maxConcurrentCheckpointUploads }),
    auth: new TenantAuthenticator([{ tenantId: 'tenant', token: 'synthetic-capacity-tenant-authentication-token' }]),
    provider: { mode: 'phala', provision: async () => { effects++; throw new Error('No provider call expected.'); }, destroy: async () => { effects++; throw new Error('No provider call expected.'); } },
    pool: { tick: async () => { effects++; throw new Error('No pool tick expected.'); }, close: async () => {} },
    refreshInventory: async () => { effects++; throw new Error('No account scan expected.'); }, release, readiness: { verifierOrigin, ca: identities[1]!.cert }, identity,
    certificatePath: join(certificates, '0.pem'), dstackEndpoint: '/synthetic-unused.sock', modelProfiles: new Set(['confidential']),
    inference: (_request, response) => { effects++; response.writeHead(503).end(); }, market: (_request, response) => { effects++; response.writeHead(503).end(); }, removeGatewayState: async () => { effects++; }, onError: error => { throw error; },
  }, { attest: async report => ({ attestation: Buffer.from(JSON.stringify(verdict(report))) }) });
  const origin = await listen(control.server);
  for (let index = 0; index < count; index++) clients.push(await connectVerifiedDestination({ origin, verifierOrigin, ca: identity.cert, clientIdentity: identities[index + 1]!, requestTimeoutMs: 10000,
    policy: { expectedInstanceId: 'ee'.repeat(20), allowedAdvisoryIds: [], releases: [{ appId: 'aa'.repeat(20), composeHash: release.composeHash, osImageHash: release.osImageHash, keyProviderId: release.keyProviderId, minimumAppEpoch: release.minimumAppEpoch }] } }));
  function payload(index: number, bytes = 0) {
    const lease = leases[index]!;
    const checkpointWithoutDigest: Omit<CheckpointRef, 'digest'> = { ...published.version, id: `checkpoint-${index}`, tenantId: lease.tenantId, threadId: lease.threadId, generation: lease.generation, bytes, createdAt: Date.now(), interrupted: false };
    const manifest: CheckpointManifest = { format: 1, checkpoint: checkpointWithoutDigest, roots: ['opencode-data', 'workspace'], directories: [], files: [] };
    for (let remaining = bytes, file = 0; remaining > 0; file++) {
      const size = Math.min(256 * 1024 ** 2, remaining); remaining -= size;
      manifest.files.push({ root: 'workspace', path: `synthetic-${file}.bin`, bytes: size, mode: 0o600, digest: '0'.repeat(64) });
    }
    const encoded = Buffer.from(JSON.stringify(manifest)), checkpoint = { ...checkpointWithoutDigest, digest: 'sha256:' + createHash('sha256').update(encoded).digest('hex') };
    files.parseManifest(encoded, checkpoint); // Real bounded parser; large bodies are only declared, never allocated or sent.
    return { lease, checkpoint, manifest: encoded.toString('base64') };
  }
  async function begin(index: number, body = payload(index)) {
    const response = await clients[index]!.request('/v1/checkpoints/begin', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as { uploadId?: string; error?: { code: string } } };
  }
  return { directory, store, leases, clients, begin, payload, get effects() { return effects; } };
}

test('assembled explicit upload capacity admits eleven distinct authenticated leases and refuses the twelfth', async t => {
  const f = await fixture(t, 12, 11);
  const accepted = await Promise.all(Array.from({ length: 11 }, (_, index) => f.begin(index)));
  assert.ok(accepted.every(reply => reply.status === 200), JSON.stringify(accepted)); assert.equal(new Set(accepted.map(reply => reply.body.uploadId)).size, 11);
  const rejected = await f.begin(11); assert.equal(rejected.status, 429); assert.equal(rejected.body.error?.code, 'TRANSFER_CAPACITY');
  assert.equal((await readdir(join(f.directory, 'staging'))).length, 11);
  const wrongWorker = await f.begin(11, f.payload(0)); assert.equal(wrongWorker.status, 403); assert.equal(wrongWorker.body.error?.code, 'WRONG_WORKER');
  assert.ok(f.leases.every(lease => f.store.getThread(lease).status === 'checkpointing' && f.store.getThread(lease).checkpointId === null && f.store.workerStatus(lease.workerId) === 'leased')); assert.equal(f.effects, 0);
});

test('assembled omitted upload capacity preserves eight slots and rejects the ninth', async t => {
  const f = await fixture(t, 9);
  const accepted = await Promise.all(Array.from({ length: 8 }, (_, index) => f.begin(index)));
  assert.ok(accepted.every(reply => reply.status === 200), JSON.stringify(accepted)); assert.equal(new Set(accepted.map(reply => reply.body.uploadId)).size, 8);
  const rejected = await f.begin(8); assert.equal(rejected.status, 429); assert.equal(rejected.body.error?.code, 'TRANSFER_CAPACITY'); assert.equal(f.effects, 0);
});

test('eleven upload slots do not expand the unchanged aggregate four-GiB staged-byte budget', async t => {
  const f = await fixture(t, 6, 11);
  for (let index = 0; index < 4; index++) assert.equal((await f.begin(index, f.payload(index, 1024 ** 3))).status, 200);
  const rejected = await f.begin(4, f.payload(4, 1)); assert.equal(rejected.status, 429); assert.equal(rejected.body.error?.code, 'TRANSFER_CAPACITY');
  assert.equal((await f.begin(5)).status, 200, 'a zero-byte upload proves the refusal was the byte budget, not the eleven-slot limit');
  assert.equal((await readdir(join(f.directory, 'staging'))).length, 5); assert.equal(f.effects, 0);
});

test('malformed explicit upload capacity fails before reading or acquiring service dependencies', () => {
  for (const value of [undefined, null, 0, -1, 1.5, 1001, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '11', true]) {
    let touched = 0;
    const options = { maxConcurrentCheckpointUploads: value, get store() { touched++; throw new Error('Dependency acquisition must not happen.'); } } as unknown as ControlBootstrapOptions;
    assert.throws(() => createControlBootstrap(options), { code: 'INVALID_LIMIT' }); assert.equal(touched, 0);
  }
});
