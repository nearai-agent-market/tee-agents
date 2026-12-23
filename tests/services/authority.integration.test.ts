import test, { after, before, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { TLSSocket } from 'node:tls';
import type { AddressInfo } from 'node:net';
import type { CheckpointRef, RuntimeVersion } from '../../src/core/contracts.ts';
import type { BackupReceipt } from '../../src/backup/restic.ts';
import { ControlStore } from '../../src/control/store.ts';
import { ThreadContentStore, ThreadLocks } from '../../src/control/content.ts';
import { WorkerAuthorityService } from '../../src/control/worker-authority.ts';
import { WorkerAuthorityClient } from '../../src/worker/authority-client.ts';
import { createEvidenceHandler } from '../../src/providers/evidence.ts';
import type { AttestationPolicy } from '../../src/providers/attestation.ts';
import type { PoolEntry, PoolSnapshot } from '../../src/pool/contracts.ts';
import type { ReadyEvidenceRecord } from '../../src/pool/readiness.ts';
import { createTrustedTlsServer, createWorkerPeerAuthenticator } from '../../src/services/tls.ts';

// Real HTTP/TLS and SQLite, with a fabricated verifier verdict, pool record and backup check.
// This validates transport/lifecycle composition only, never live TEE or backup readiness.
const version: RuntimeVersion = { packageDigest: `sha256:${'a'.repeat(64)}`, imageDigest: `sha256:${'b'.repeat(64)}`, runtimeVersion: '2.6.7', stateFormat: 1 };
const policy: AttestationPolicy = { releases: [{ appId: 'aa'.repeat(20), composeHash: 'bb'.repeat(32), osImageHash: 'cc'.repeat(32), keyProviderId: 'dd'.repeat(32), minimumAppEpoch: 1 }], expectedInstanceId: 'ee'.repeat(20), allowedAdvisoryIds: [] };
let certificates: string, cert: Buffer, key: Buffer, workerCert: Buffer, workerKey: Buffer, otherCert: Buffer, otherKey: Buffer;
before(async () => {
  certificates = await mkdtemp(join(tmpdir(), 'tee-authority-tls-'));
  for (const name of ['server', 'worker', 'other']) execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(certificates, `${name}.key`), '-out', join(certificates, `${name}.pem`)], { stdio: 'ignore' });
  [cert, key, workerCert, workerKey, otherCert, otherKey] = await Promise.all(['server.pem', 'server.key', 'worker.pem', 'worker.key', 'other.pem', 'other.key'].map(file => readFile(join(certificates, file)))) as [Buffer, Buffer, Buffer, Buffer, Buffer, Buffer];
});
after(async () => { await rm(certificates, { recursive: true, force: true }); });
async function listen(server: http.Server | https.Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `${server instanceof https.Server ? 'https' : 'http'}://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function fixture(t: TestContext, options: { invalidEvidence?: boolean; dropOutputAcknowledgement?: boolean; stall?: 'gateway-capability' | 'assert-lease' | 'refresh' } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'tee-authority-control-'));
  const store = new ControlStore({ path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'local' });
  const scope = store.createThread('tenant', store.createDeployment('tenant', version, 'manifest'));
  store.registerReadyWorker({ workerId: 'worker', endpoint: 'http://127.0.0.1:1234', evidenceRef: 'synthetic', validUntil: Date.now() + 300_000, mode: 'local' });
  const lease = store.allocate(scope);
  const content = new ThreadContentStore(join(directory, 'content'));
  const checkpoint: CheckpointRef = { tenantId: lease.tenantId, threadId: lease.threadId, generation: lease.generation, ...version, id: 'snapshot', digest: `sha256:${'c'.repeat(64)}`, bytes: 42, createdAt: Date.now(), interrupted: false };
  const receipt: BackupReceipt = { tenantId: lease.tenantId, threadId: lease.threadId, snapshotId: 'd'.repeat(64), sourcePath: '/private/snapshot', format: 1 };
  const spkiSha256 = createHash('sha256').update(new X509Certificate(workerCert).publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  const authenticateWorker = createWorkerPeerAuthenticator({ snapshot: async () => ({ mode: 'active', entries: [{
    id: 'reservation', workerId: 'worker', requestId: 'request', role: 'worker', releaseId: 'release', revision: 1,
    state: store.workerStatus('worker') as PoolEntry['state'], everAssigned: true, attempts: { provision: 0, readiness: 0, destroy: 0 }, nextAttemptAt: 0,
    ready: { workerId: 'worker', spkiSha256 } as ReadyEvidenceRecord,
  }], coverage: { complete: true, observedAt: Date.now() } } satisfies PoolSnapshot) });
  let verifiedBackups = 0;
  const authority = new WorkerAuthorityService({ store, content, locks: new ThreadLocks(), authenticateWorker,
    verifyBackup: async (_lease, ref, saved) => { assert.deepEqual(ref, checkpoint); assert.deepEqual(saved, receipt); verifiedBackups++; },
  });
  const evidence = createEvidenceHandler({ certificatePath: join(certificates, 'server.pem'), dstackEndpoint: '/synthetic-dstack.sock' }, { attest: async report => ({ attestation: Buffer.from(JSON.stringify({ is_valid: !options.invalidEvidence, details: { quote_verified: true, event_log_verified: true, os_image_hash_verified: true, os_image_is_dev: false, tee_variant: 'dstack-tdx', report_data: report.toString('hex'), tcb_status: 'UpToDate', advisory_ids: [], app_epoch: 1, key_provider: { name: 'kms', id: 'dd'.repeat(32) }, app_info: { app_id: 'aa'.repeat(20), instance_id: 'ee'.repeat(20), compose_hash: 'bb'.repeat(32), os_image_hash: 'cc'.repeat(32) } } })) }) });
  const observed: { path: string; peerIdentity: boolean; authorization?: string }[] = [];
  const stalled = deferred(), release = deferred(), closed = deferred();
  let outputRequests = 0;
  const server = createTrustedTlsServer({ identity: { cert, key }, handler: async (request, response) => {
    observed.push({ path: request.url!, peerIdentity: Boolean((request.socket as TLSSocket).getPeerCertificate().raw), ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}) });
    if ((options.stall === 'refresh' && request.url?.startsWith('/v1/attestation') && observed.filter(item => item.path.startsWith('/v1/attestation')).length === 2)
      || (options.stall && request.url === `/v1/worker-authority/${options.stall}`)) {
      response.once('close', closed.resolve); stalled.resolve(); await release.promise;
      if (response.destroyed) return;
    }
    if (await evidence(request, response)) return;
    if (request.url === '/v1/worker-authority/record-output') {
      outputRequests++;
      if (options.dropOutputAcknowledgement) {
        const worker = await authenticateWorker(request); const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
        await authority.execute('record-output', JSON.parse(Buffer.concat(chunks).toString()), worker); response.destroy(); return;
      }
    }
    authority.handler(request, response);
  } });
  const verifier = http.createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    response.writeHead(200, { 'content-type': 'application/json' }).end(Buffer.from((JSON.parse(body) as { attestation: string }).attestation, 'hex'));
  });
  const origin = await listen(server), verifierOrigin = await listen(verifier);
  t.after(async () => {
    release.resolve();
    for (const listener of [server, verifier]) { listener.closeAllConnections(); await new Promise<void>(resolve => listener.close(() => resolve())); }
    store.close(); await rm(directory, { recursive: true, force: true });
  });
  const connection = { origin, verifierOrigin, policy, ca: cert, clientIdentity: { cert: workerCert, key: workerKey } };
  return { store, lease, content, checkpoint, receipt, connection, observed, stalled: stalled.promise, underlyingClosed: closed.promise, release: release.resolve, get outputRequests() { return outputRequests; }, get verifiedBackups() { return verifiedBackups; } };
}

test('real TLS callbacks require admitted supervisor identity after a credential-free evidence preflight', async t => {
  const f = await fixture(t), client = await WorkerAuthorityClient.connect({ connection: f.connection, lease: f.lease }); t.after(() => client.close());
  assert.equal(f.observed.length, 1); assert.equal(f.observed[0]!.peerIdentity, false); assert.equal(f.observed[0]!.authorization, undefined);
  await client.assertLease(f.lease); assert.equal(f.observed[1]!.peerIdentity, true);
  const inferenceCapability = await client.gatewayCapability(f.lease, 'inference');
  assert.equal(f.store.authenticateCapability(inferenceCapability, 'inference').lease.workerId, f.lease.workerId);
  const token = f.store.issueWorkerRpcCapability(f.lease, 'turn', 30_000); await client.authorize(token, 'turn', f.lease);
  await client.assertEnrollment({ operationId: 'enroll', lease: f.lease, version, manifestRef: 'manifest' });
  const message = f.store.acceptMessage(f.lease, 'message', version.packageDigest, 'input'); f.store.nextMessage(f.lease);
  await client.recordOutput(f.lease, message.id, { text: 'synthetic output' }); await client.lifecycle.turnSettled!(f.lease, message.id, { interrupted: false });
  await client.lifecycle.beginCheckpoint(f.lease); await client.receipts.put(f.checkpoint, f.receipt);
  await client.lifecycle.beforeCheckpointCommit!(f.lease, f.checkpoint); await client.lifecycle.commitCheckpoint(f.lease, f.checkpoint);
  f.store.assertCommittedTurn(f.lease, message.id, f.checkpoint); assert.equal(f.verifiedBackups, 3);
  await client.lifecycle.finishSuspend(f.lease, f.checkpoint.id); await client.assertSuspended(f.lease, f.checkpoint);
  await assert.rejects(client.assertLease(f.lease), { code: 'STALE_LEASE' });
  f.store.beginDeletion(f.lease); await client.assertDeleted(f.lease);
  await assert.rejects(client.assertSuspended(f.lease, f.checkpoint), { code: 'THREAD_DELETED' });
});
test('unknown certificate, missing identity, failed evidence and revoked lease cannot authorize callbacks', async t => {
  const f = await fixture(t);
  const wrong = await WorkerAuthorityClient.connect({ connection: { ...f.connection, clientIdentity: { cert: otherCert, key: otherKey } }, lease: f.lease }); t.after(() => wrong.close());
  await assert.rejects(wrong.assertLease(f.lease), { code: 'WORKER_IDENTITY_UNKNOWN' });
  const { clientIdentity: ignored, ...withoutIdentity } = f.connection;
  await assert.rejects(WorkerAuthorityClient.connect({ connection: withoutIdentity, lease: f.lease }), { code: 'SUPERVISOR_IDENTITY_REQUIRED' });
  const good = await WorkerAuthorityClient.connect({ connection: f.connection, lease: f.lease }); t.after(() => good.close());
  f.store.beginDeletion(f.lease); await assert.rejects(good.assertLease(f.lease), { code: 'THREAD_DELETED' });
  const bad = await fixture(t, { invalidEvidence: true });
  await assert.rejects(WorkerAuthorityClient.connect({ connection: bad.connection, lease: bad.lease }), { code: 'ATTESTATION_REJECTED' });
  assert.equal(bad.observed.length, 1); assert.equal(bad.observed[0]!.peerIdentity, false);
});
test('lost callback acknowledgement is reported uncertain without replaying durable output', async t => {
  const f = await fixture(t, { dropOutputAcknowledgement: true });
  const client = await WorkerAuthorityClient.connect({ connection: f.connection, lease: f.lease }); t.after(() => client.close());
  const message = f.store.acceptMessage(f.lease, 'message', version.packageDigest, 'input'); f.store.nextMessage(f.lease);
  await assert.rejects(client.recordOutput(f.lease, message.id, { text: 'synthetic output' }), { code: 'AUTHORITY_UNCERTAIN' });
  assert.equal(f.outputRequests, 1); f.store.assertTurnOutput(f.lease, message.id);
  assert.equal(f.store.getThread(f.lease).checkpointId, null); assert.equal(f.store.workerStatus('worker'), 'leased');
});
test('actual verified supervisor TLS carries only the finite checkpoint diagnostic to durable control state', async t => {
  const f = await fixture(t), client = await WorkerAuthorityClient.connect({ connection: f.connection, lease: f.lease }); t.after(() => client.close());
  const diagnostic = { stage: 'capture' as const, code: 'CHECKPOINT_LINK' };
  await client.lifecycle.checkpointFailed!(f.lease, diagnostic);
  assert.deepEqual(f.store.checkpointFailure(f.lease), { ...diagnostic, recordedAt: f.store.checkpointFailure(f.lease)!.recordedAt });
  assert.equal(f.store.workerStatus(f.lease.workerId), 'quarantined');
  await client.lifecycle.checkpointFailed!(f.lease); assert.equal(f.store.checkpointFailure(f.lease)?.code, 'CHECKPOINT_LINK');
  await assert.rejects(client.lifecycle.checkpointFailed!(f.lease, { ...diagnostic, code: 'PRIVATE_KEY_SYNTHETIC' }), { code: 'CHECKPOINT_DIAGNOSTIC' });
  assert.equal(f.observed.filter(item => item.path === '/v1/worker-authority/checkpoint-failed').length, 2);
});

test('verified supervisor TLS persists original turn failure separately before checkpoint failure', async t => {
  const f = await fixture(t), client = await WorkerAuthorityClient.connect({ connection: f.connection, lease: f.lease }); t.after(() => client.close());
  const message = f.store.acceptMessage(f.lease, 'failed-turn', version.packageDigest, 'input'); f.store.nextMessage(f.lease);
  await client.recordGatewayFailure(f.lease, message.id, { stage: 'upstream', code: 'INFERENCE_UPSTREAM', status: 502 });
  const diagnostic = { stage: 'wait' as const, code: 'OPERATION_TIMEOUT' };
  await assert.rejects(client.lifecycle.turnSettled!(f.lease, message.id, { interrupted: true, diagnostic: { ...diagnostic, code: 'PRIVATE_TOKEN_SYNTHETIC' } }), { code: 'TURN_DIAGNOSTIC' });
  assert.equal(f.observed.filter(item => item.path === '/v1/worker-authority/turn-settled').length, 0);
  await client.lifecycle.turnSettled!(f.lease, message.id, { interrupted: true, diagnostic });
  await client.lifecycle.beginCheckpoint(f.lease);
  await client.lifecycle.checkpointFailed!(f.lease, { stage: 'capture', code: 'BACKUP_CAPACITY' });
  assert.equal(f.store.latestTurnFailure(f.lease)?.code, 'OPERATION_TIMEOUT');
  assert.equal(f.store.latestGatewayFailure(f.lease)?.code, 'INFERENCE_UPSTREAM');
  assert.equal(f.store.checkpointFailure(f.lease)?.code, 'BACKUP_CAPACITY');
  assert.equal(f.observed.filter(item => item.path === '/v1/worker-authority/turn-settled').length, 1);
  await assert.rejects(client.recordGatewayFailure(f.lease, message.id, { stage: 'upstream', code: 'INFERENCE_RESPONSE', status: 502 }), { code: 'WORKER_QUARANTINED' });
});

for (const operation of ['gateway-capability', 'assert-lease'] as const) test(`cancelling ${operation} closes its actual authority TLS request without retry`, async t => {
  const f = await fixture(t, { stall: operation });
  const client = await WorkerAuthorityClient.connect({ connection: f.connection, lease: f.lease }); t.after(() => client.close());
  const controller = new AbortController();
  const pending = operation === 'gateway-capability' ? client.gatewayCapability(f.lease, 'inference', controller.signal) : client.assertLease(f.lease, controller.signal);
  const rejected = assert.rejects(pending, { code: 'AUTHORITY_UNCERTAIN' });
  await f.stalled; controller.abort(); await rejected; await f.underlyingClosed; f.release();
  assert.equal(f.observed.filter(item => item.path === `/v1/worker-authority/${operation}`).length, 1);
});
test('cancelling an expired-identity refresh stops preflight without transmitting a capability request', async t => {
  const f = await fixture(t, { stall: 'refresh' });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const client = await WorkerAuthorityClient.connect({ connection: { ...f.connection, identityLifetimeMs: 10_000 }, lease: f.lease }); t.after(() => client.close());
  // Expire the original identity deterministically. Real TLS remains in use;
  // the fresh request must not depend on completing within a 50 ms wall-clock window.
  t.mock.timers.tick(10_001);
  const controller = new AbortController();
  const rejected = assert.rejects(client.gatewayCapability(f.lease, 'inference', controller.signal));
  await f.stalled; controller.abort(); await rejected; await f.underlyingClosed; f.release();
  assert.equal(f.observed.length, 2); assert(f.observed.every(item => item.path.startsWith('/v1/attestation') && !item.peerIdentity));
  // A cancelled refresh never poisons later requests or forces mutation retries.
  assert.equal(typeof await client.gatewayCapability(f.lease, 'inference'), 'string');
});
