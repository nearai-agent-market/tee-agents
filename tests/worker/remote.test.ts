import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AddressInfo } from 'node:net';
import type { CheckpointRef, Lease, RuntimeVersion } from '../../src/core/contracts.ts';
import { invariant } from '../../src/core/errors.ts';
import { channelReportData } from '../../src/providers/attestation.ts';
import type { AttestationPolicy } from '../../src/providers/attestation.ts';
import { RemoteWorkerClient } from '../../src/worker/remote.ts';

const policy: AttestationPolicy = { releases: [{ appId: 'aa'.repeat(20), composeHash: 'bb'.repeat(32), osImageHash: 'cc'.repeat(32), keyProviderId: 'dd'.repeat(32), minimumAppEpoch: 1 }], expectedInstanceId: 'ee'.repeat(20), allowedAdvisoryIds: [] };
const version: RuntimeVersion = { packageDigest: `sha256:${'a'.repeat(64)}`, imageDigest: `sha256:${'b'.repeat(64)}`, runtimeVersion: '2.6.7', stateFormat: 1 };
let temporary: string, cert: Buffer, key: Buffer;
before(async () => {
  temporary = await mkdtemp(join(tmpdir(), 'tee-remote-tls-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(temporary, 'synthetic.key'), '-out', join(temporary, 'synthetic.pem')], { stdio: 'ignore' });
  [cert, key] = await Promise.all(['synthetic.pem', 'synthetic.key'].map(file => readFile(join(temporary, file)))) as [Buffer, Buffer];
});
after(async () => { await rm(temporary, { recursive: true, force: true }); });
async function listen(server: http.Server | https.Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `${server instanceof https.Server ? 'https' : 'http'}://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function fixture(options: { invalidEvidence?: boolean; mutateCheckpoint?: (ref: CheckpointRef) => void; beforeReply?: () => void; delay?: number; lifetime?: number } = {}) {
  let active = true, suspended = false, deleted = false, issued = 0;
  const controller = new AbortController();
  const lease: Lease = { tenantId: 'tenant', threadId: 'thread', workerId: 'worker', generation: 1, epoch: 'epoch', expiresAt: Date.now() + 60_000 };
  const checkpoint: CheckpointRef = { tenantId: lease.tenantId, threadId: lease.threadId, generation: lease.generation, ...version, id: 'snapshot', digest: `sha256:${'c'.repeat(64)}`, bytes: 42, createdAt: Date.now(), interrupted: false };
  const requests: { path: string; auth: string | undefined; body: string }[] = [];
  const spki = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' });
  const target = https.createServer({ cert, key }, async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    requests.push({ path: request.url ?? '', auth: request.headers.authorization, body });
    const url = new URL(request.url!, 'https://worker.invalid');
    if (url.pathname === '/v1/attestation') {
      const report = channelReportData(Buffer.from(url.searchParams.get('nonce')!, 'hex'), spki);
      const evidence = { is_valid: !options.invalidEvidence, details: { quote_verified: true, event_log_verified: true, os_image_hash_verified: true, os_image_is_dev: false, tee_variant: 'dstack-tdx', report_data: report.toString('hex'), tcb_status: 'UpToDate', advisory_ids: [], app_epoch: 1, key_provider: { name: 'kms', id: 'dd'.repeat(32) }, app_info: { app_id: 'aa'.repeat(20), instance_id: 'ee'.repeat(20), compose_hash: 'bb'.repeat(32), os_image_hash: 'cc'.repeat(32) } } };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ attestation: Buffer.from(JSON.stringify(evidence)).toString('hex') })); return;
    }
    if (options.delay) await sleep(options.delay);
    options.beforeReply?.();
    const ref = { ...checkpoint }; options.mutateCheckpoint?.(ref);
    let result: unknown;
    if (url.pathname.endsWith('/turn')) result = { status: 'completed', checkpoint: ref, output: { text: 'synthetic output' } };
    else if (url.pathname.endsWith('/suspend')) { suspended = true; active = false; result = { status: 'suspended', checkpoint: ref }; }
    else if (url.pathname.endsWith('/delete')) result = { status: 'deleted' };
    else result = { status: 'ready' };
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
  });
  const verifier = http.createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    response.writeHead(200, { 'content-type': 'application/json' }).end(Buffer.from((JSON.parse(body) as { attestation: string }).attestation, 'hex'));
  });
  const origin = await listen(target), verifierOrigin = await listen(verifier);
  const clientOptions = {
    connection: { origin, verifierOrigin, policy, ca: cert, ...(options.lifetime ? { identityLifetimeMs: options.lifetime } : {}) }, lease, version,
    guard: { signal: controller.signal, assertActive: async () => { invariant(active, 'STALE_LEASE', 'Lease revoked.'); } },
    authorization: async () => { issued++; return 'synthetic-scoped-controller-capability'; },
    assertSuspended: async (_lease: Lease, ref: CheckpointRef) => { invariant(suspended && ref.id === checkpoint.id, 'SUSPEND_REQUIRED', 'Suspension is not committed.'); },
    assertDeleted: async () => { invariant(deleted, 'DELETE_NOT_STARTED', 'Deletion is not committed.'); },
  };
  return { requests, clientOptions, controller, get issued() { return issued; }, invalidateEvidence() { options.invalidEvidence = true; }, revoke() { active = false; }, tombstone() { deleted = true; active = false; }, async close() { for (const server of [target, verifier]) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } } };
}

test('real verified TLS preflight precedes capability issuance and prompt transmission', async () => {
  const f = await fixture();
  try {
    const client = await RemoteWorkerClient.connect(f.clientOptions);
    assert.equal(f.issued, 0); assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0]!.auth, undefined); assert.equal(f.requests[0]!.body, '');
    assert.equal((await client.turn('message', 'synthetic private prompt')).status, 'completed');
    assert.equal(f.issued, 1); assert.equal(f.requests[1]!.auth, 'Bearer synthetic-scoped-controller-capability');
    assert.match(f.requests[1]!.body, /synthetic private prompt/); client.close();
  } finally { await f.close(); }
});

test('failed attestation or missing instance pin sends neither capability nor prompt', async () => {
  const f = await fixture({ invalidEvidence: true });
  try {
    await assert.rejects(RemoteWorkerClient.connect(f.clientOptions), { code: 'ATTESTATION_REJECTED' });
    assert.equal(f.issued, 0); assert.equal(f.requests.length, 1); assert.equal(f.requests[0]!.body, '');
    const { expectedInstanceId: ignored, ...withoutInstance } = policy;
    await assert.rejects(RemoteWorkerClient.connect({ ...f.clientOptions, connection: { ...f.clientOptions.connection, policy: withoutInstance } }), { code: 'WORKER_IDENTITY_REQUIRED' });
    assert.equal(f.requests.length, 1);
  } finally { await f.close(); }
});

test('stale lease after a remote reply prevents exposing its output', async () => {
  let revoke = () => {};
  const f = await fixture({ beforeReply: () => revoke() }); revoke = () => f.revoke();
  try { const client = await RemoteWorkerClient.connect(f.clientOptions); await assert.rejects(client.turn('message', 'prompt'), { code: 'STALE_LEASE' }); client.close(); }
  finally { await f.close(); }
});

test('remote checkpoint scope and deployment pins are checked before output is returned', async () => {
  const f = await fixture({ mutateCheckpoint: checkpoint => { checkpoint.packageDigest = `sha256:${'d'.repeat(64)}`; } });
  try { const client = await RemoteWorkerClient.connect(f.clientOptions); await assert.rejects(client.turn('message', 'prompt'), { code: 'CHECKPOINT_MISMATCH' }); client.close(); }
  finally { await f.close(); }
});

test('bounded requests fail before I/O and expired identity is reattested before another prompt', async () => {
  const f = await fixture({ lifetime: 100 });
  try {
    const client = await RemoteWorkerClient.connect({ ...f.clientOptions, maxRequestBytes: 512 });
    await assert.rejects(client.turn('large', 'x'.repeat(1024)), { code: 'RPC_REQUEST_LIMIT' });
    assert.equal(f.requests.length, 1);
    await sleep(120); assert.equal((await client.turn('renewed', 'prompt')).status, 'completed');
    assert.equal(f.requests.length, 3); assert.ok(f.requests[1]!.path.startsWith('/v1/attestation'));
    assert.equal(f.requests[1]!.body, ''); assert.equal(f.requests[1]!.auth, undefined);
    assert.equal(f.issued, 1); client.close();
    await assert.rejects(client.turn('closed', 'prompt'), { code: 'RPC_CLOSED' });
  } finally { await f.close(); }
});

test('failed identity renewal prevents a fresh capability or prompt and does not retry the operation', async () => {
  const f = await fixture({ lifetime: 100 });
  try {
    const client = await RemoteWorkerClient.connect(f.clientOptions);
    f.invalidateEvidence(); await sleep(120);
    await assert.rejects(client.turn('message', 'must remain private'), { code: 'ATTESTATION_REJECTED' });
    assert.equal(f.issued, 0); assert.equal(f.requests.length, 2);
    assert.ok(f.requests.every(request => request.body === '' && request.auth === undefined));
    client.close();
  } finally { await f.close(); }
});

test('cancellation aborts an outstanding verified worker request', async () => {
  const f = await fixture({ delay: 500 });
  try {
    const client = await RemoteWorkerClient.connect(f.clientOptions);
    const pending = assert.rejects(client.turn('message', 'prompt'));
    await sleep(30); f.controller.abort(new Error('cancelled')); await pending; client.close();
  } finally { await f.close(); }
});

test('suspension and terminal deletion replies use authoritative postconditions after lease revocation', async () => {
  const f = await fixture();
  try {
    const client = await RemoteWorkerClient.connect(f.clientOptions);
    assert.equal((await client.suspend('suspend')).status, 'suspended');
    f.tombstone(); assert.equal((await client.delete('delete')).status, 'deleted'); client.close();
  } finally { await f.close(); }
});

test('a fresh terminal connection reattests after lease revocation and cannot run new work', async () => {
  const f = await fixture();
  try {
    f.tombstone(); f.controller.abort(new Error('thread deleted'));
    const client = await RemoteWorkerClient.connectForDeletion(f.clientOptions);
    assert.equal(f.issued, 0); assert.equal(f.requests[0]!.auth, undefined);
    await assert.rejects(client.turn('message', 'forbidden'), { code: 'THREAD_DELETED' });
    assert.equal((await client.delete('delete')).status, 'deleted'); client.close();
  } finally { await f.close(); }
});
