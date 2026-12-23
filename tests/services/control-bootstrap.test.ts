import test, { after, before, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { ControlStore } from '../../src/control/store.ts';
import { TenantAuthenticator } from '../../src/control/auth.ts';
import { ThreadContentStore } from '../../src/control/content.ts';
import { PackageRegistry } from '../../src/build/registry.ts';
import { FileCheckpointStore } from '../../src/storage/checkpoints.ts';
import { RemoteCheckpointStore } from '../../src/storage/transfer.ts';
import { ResticBackups, DirectoryBackupRepository, type ResticRunner } from '../../src/backup/restic.ts';
import { WorkerAuthorityClient } from '../../src/worker/authority-client.ts';
import { createControlBootstrap } from '../../src/services/control-bootstrap.ts';
import { ReadinessProof } from '../../src/pool/readiness.ts';
import { channelReportData } from '../../src/providers/attestation.ts';
import { connectVerifiedDestination } from '../../src/providers/channel.ts';
import { assertControlBootstrapHealth, type ControlBootstrapReceipt } from '../../src/services/control-health.ts';
import { OperatorAuthenticator } from '../../src/control/operator.ts';
import { GatewayRecords } from '../../src/services/gateway-records.ts';
import { FileProvisionJournal, type PhalaTemplate } from '../../src/providers/phala.ts';
import type { CheckpointRef } from '../../src/core/contracts.ts';
import { release, verdict } from '../pool/fixtures.ts';

// Actual SQLite allocator, readiness/channel checks and assembled HTTPS services.
// The verifier verdict, CVM provider and restic process are synthetic fixtures; no live readiness claim.
const tenantToken = 'synthetic-tenant-authentication-token';
const foreignToken = 'synthetic-other-tenant-authentication-token';
const operatorToken = 'synthetic-control-operator-' + 'o'.repeat(43);
let certificateDirectory: string, cert: Buffer, key: Buffer, workerCert: Buffer, workerKey: Buffer;
before(async () => {
  certificateDirectory = await mkdtemp(join(tmpdir(), 'tee-control-bootstrap-certs-'));
  for (const name of ['control', 'worker']) execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(certificateDirectory, `${name}.key`), '-out', join(certificateDirectory, `${name}.pem`)], { stdio: 'ignore' });
  [cert, key, workerCert, workerKey] = await Promise.all(['control.pem', 'control.key', 'worker.pem', 'worker.key'].map(file => readFile(join(certificateDirectory, file)))) as [Buffer, Buffer, Buffer, Buffer];
});
after(async () => { await rm(certificateDirectory, { recursive: true, force: true }); });
async function listen(server: http.Server | https.Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); const address = server.address(); assert(address && typeof address !== 'string');
  return `${server instanceof https.Server ? 'https' : 'http'}://127.0.0.1:${address.port}`;
}
function bundle(profile = 'confidential') {
  return { format: 1, files: [
    { path: 'agent.yaml', content: Buffer.from(`apiVersion: tee-agents/v1\nname: bootstrap-fixture\nruntime: opencode@2.6.7\ninstructions: AGENT.md\nmodelProfile: ${profile}\ninclude: [AGENT.md]\ntools: [files]\n`).toString('base64'), executable: false },
    { path: 'AGENT.md', content: Buffer.from('Synthetic bootstrap agent instructions.').toString('base64'), executable: false },
  ] };
}
async function fixture(t: TestContext, options: { beforeInventory?: () => Promise<void>; workerRpc?: (path: string, response: http.ServerResponse) => void; failBackup?: boolean; bootstrapReceipt?: ControlBootstrapReceipt; operator?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'tee-control-bootstrap-'));
  const store = new ControlStore({ path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'phala' });
  const content = new ThreadContentStore(join(directory, 'content')), registry = new PackageRegistry(join(directory, 'packages'), release.imageDigest), files = new FileCheckpointStore(join(directory, 'snapshots'));
  const built = await registry.publish('tenant', bundle());
  const scope = store.createThread('tenant', store.createDeployment('tenant', built.version, built.manifestRef));
  const events: string[] = [], destroyed: string[] = [], backupCommands: string[][] = [], errors: unknown[] = [];
  const runner: ResticRunner = async args => {
    backupCommands.push(args);
    if (args.includes('backup')) return options.failBackup ? { code: 1, output: '' } : { code: 0, output: JSON.stringify({ message_type: 'summary', snapshot_id: 'ab'.repeat(32) }) };
    return { code: 0, output: '[]' };
  };
  const backups = new ResticBackups({ repository: new DirectoryBackupRepository(join(directory, 'synthetic-backups')), keys: { password: async () => 'synthetic-backup-password-material' }, runner });
  const workerSpki = new X509Certificate(workerCert).publicKey.export({ type: 'spki', format: 'der' });
  const worker = https.createServer({ cert: workerCert, key: workerKey }, (request, response) => {
    const url = new URL(request.url!, 'https://worker.invalid'); response.setHeader('content-type', 'application/json');
    if (url.pathname === '/v1/attestation') response.end(JSON.stringify({ attestation: Buffer.from(JSON.stringify(verdict(channelReportData(Buffer.from(url.searchParams.get('nonce')!, 'hex'), workerSpki)))).toString('hex') }));
    else if (url.pathname === '/v1/health') response.end(JSON.stringify({ schema: 'tee-agents/worker-health@1', workerId: 'cvm-test', instanceId: 'ee'.repeat(20), runtimeVersion: release.runtimeVersion, imageDigest: release.imageDigest, stateFormat: 1, everAssigned: false, threadId: null, phase: 'unassigned', activeOperations: 0, browserReady: true, toolsReady: true }));
    else if (options.workerRpc && url.pathname.startsWith('/v1/worker/')) options.workerRpc(url.pathname, response);
    else response.writeHead(404).end('{}');
  });
  const verifier = http.createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    response.writeHead(200, { 'content-type': 'application/json' }).end(Buffer.from((JSON.parse(body) as { attestation: string }).attestation, 'hex'));
  });
  const workerOrigin = await listen(worker), verifierOrigin = await listen(verifier);
  store.pool.observeAccount([], true, Date.now());
  const intent = await store.pool.reserveWorker({ id: 'reservation', requestId: 'request', releaseId: release.id, now: Date.now(), maxLive: 2, desiredPipeline: 1, maxProvisioning: 1, maxInventoryAgeMs: 30_000 }); assert(intent);
  const booting = await store.pool.update(intent.id, intent.revision, { state: 'booting', workerId: 'cvm-test' }); assert(booting);
  const proof = await ReadinessProof.verify({ workerId: 'cvm-test', status: 'running', appId: 'aa'.repeat(20), instanceId: 'ee'.repeat(20), origin: workerOrigin }, release, { verifierOrigin, ca: workerCert }, AbortSignal.timeout(10_000));
  assert(await store.pool.markReady(booting.id, booting.revision, proof));
  if (options.operator) store.bindApprovedAssignment(scope, scope.deploymentId, { ...built.version, tenantId: 'tenant', assignmentId: 'receipt-assignment', approvalId: 'receipt-approval', approvalDigest: 'sha256:' + '22'.repeat(32), expiresAt: Date.now() + 60_000 });
  const lease = store.allocate(scope);
  const records = new GatewayRecords({ path: join(directory, 'gateway.db'), maxRecordBytes: 16384, maxThreadBytes: 65536,
    assertScope(value) { assert(!store.authority.contains(value)); store.getThread(value); if (value.assignmentId !== undefined) assert.equal(store.assignmentFor(value), value.assignmentId); },
    assertDeleted() { throw new Error('No gateway deletion in this fixture.'); },
  });
  const template: PhalaTemplate = { namePrefix: 'bootstrap-test', dockerCompose: 'services:\n  supervisor:\n    image: synthetic@sha256:' + '11'.repeat(32), instanceType: 'tdx.medium', osImage: 'dstack-0.6.7', approvedOsImageHash: release.osImageHash, approvedComposeHash: release.composeHash, diskSizeGb: 20, kms: 'phala' };
  const control = createControlBootstrap({ store, content, registry, files, backups, stagingDirectory: join(directory, 'staging'),
    ...(options.operator ? { operator: { auth: new OperatorAuthenticator(operatorToken, [tenantToken, foreignToken]), journal: new FileProvisionJournal(join(directory, 'provision')), template, messageReceipts: records, reportReceipts: records, inferenceEvidence: records } } : {}),
    ...(options.bootstrapReceipt === undefined ? {} : { bootstrapReceipt: options.bootstrapReceipt }),
    auth: new TenantAuthenticator([{ tenantId: 'tenant', token: tenantToken }, { tenantId: 'foreign', token: foreignToken }]),
    provider: { mode: 'phala', provision: async () => { throw new Error('No synthetic provisioning expected'); }, destroy: async workerId => { events.push('destroy'); destroyed.push(workerId); } },
    pool: { tick: async () => { events.push('pool'); return { mode: 'active', live: 1, ready: 0, pending: 0, quarantined: 0, capacity: 'available', events: [] }; }, close: async () => { events.push('pool-close'); }, ...{ drainAndRetireUnused: async () => { events.push('operator-drain'); await store.pool.setMode('draining'); return { queued: [], unresolved: [] }; } } },
    refreshInventory: async () => { events.push('inventory'); await options.beforeInventory?.(); }, release, readiness: { verifierOrigin, ca: workerCert },
    identity: { cert, key }, certificatePath: join(certificateDirectory, 'control.pem'), dstackEndpoint: '/synthetic-dstack.sock', modelProfiles: new Set(['confidential']),
    inference: (_request, response) => { events.push('inference-route'); response.writeHead(200, { 'content-type': 'application/json' }).end('{"fixture":"inference"}'); },
    market: (_request, response) => { events.push('market-route'); response.writeHead(200, { 'content-type': 'application/json' }).end('{"fixture":"market"}'); },
    removeGatewayState: async () => { events.push('gateway-remove'); }, onError: error => { errors.push(error); },
  }, { attest: async report => ({ attestation: Buffer.from(JSON.stringify(verdict(report))) }) });
  const origin = await listen(control.server);
  t.after(async () => {
    await control.close();
    for (const server of [worker, verifier]) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
    records.close(); store.close(); await rm(directory, { recursive: true, force: true });
  });
  const connection = { origin, verifierOrigin, ca: cert, clientIdentity: { cert: workerCert, key: workerKey }, policy: { releases: [{ appId: 'aa'.repeat(20), composeHash: release.composeHash, osImageHash: release.osImageHash, keyProviderId: release.keyProviderId, minimumAppEpoch: release.minimumAppEpoch }], expectedInstanceId: 'ee'.repeat(20), allowedAdvisoryIds: [] } };
  async function request(route: string, input: { method?: string; body?: unknown; worker?: boolean; token?: string } = {}) {
    return new Promise<{ status: number; body: Record<string, any> }>((resolve, reject) => {
      const request = https.request(`${origin}${route}`, { ca: cert, agent: false, method: input.method ?? 'POST', headers: { 'content-type': 'application/json', ...(input.token ? { authorization: `Bearer ${input.token}` } : {}) }, ...(input.worker ? { cert: workerCert, key: workerKey } : {}) }, response => {
        let body = ''; response.on('data', chunk => { body += String(chunk); }); response.on('end', () => resolve({ status: response.statusCode!, body: JSON.parse(body) as Record<string, any> })); response.on('error', reject);
      }); request.on('error', reject); request.end(input.body === undefined ? undefined : JSON.stringify(input.body));
    });
  }
  return { directory, control, store, records, files, built, scope, lease, request, connection, events, destroyed, backupCommands, errors };
}

test('assembled control routes API, scoped gateways and worker source while preserving tenant and TLS boundaries', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/v1/chat/completions')).body.fixture, 'inference');
  assert.equal((await f.request('/mcp')).body.fixture, 'market');
  assert.equal((await f.request(`/v1/threads/${f.scope.threadId}`, { method: 'GET', token: foreignToken })).status, 404);
  assert.equal((await f.request('/v1/deployments', { token: tenantToken, body: bundle('unapproved') })).body.error.code, 'MODEL_PROFILE_UNAVAILABLE');
  assert.equal((await f.request('/v1/deployments', { token: tenantToken, body: bundle() })).status, 201);
  const source = { lease: f.lease, manifestRef: f.built.manifestRef };
  assert.equal((await f.request('/v1/worker-package', { token: tenantToken, body: source })).body.error.code, 'WORKER_IDENTITY_REQUIRED');
  assert.equal((await f.request('/v1/worker-package', { worker: true, body: source })).body.schema, 'tee-agents/worker-package/v1');
  assert.equal((await f.request('/v1/worker-package', { worker: true, body: { ...source, manifestRef: 'foreign' } })).body.error.code, 'PACKAGE_MISMATCH');
  assert.equal((await f.request('/v1/worker-authority/assert-lease', { token: tenantToken, body: { lease: f.lease } })).status, 401);
  const client = await WorkerAuthorityClient.connect({ connection: f.connection, lease: f.lease }); t.after(() => client.close());
  await client.assertLease(f.lease); assert.equal(typeof await client.gatewayCapability(f.lease, 'inference'), 'string');
  f.store.beginDeletion(f.scope);
  await assert.rejects(client.assertLease(f.lease), { code: 'THREAD_DELETED' });
  assert.equal((await f.request('/v1/worker-package', { worker: true, body: source })).body.error.code, 'THREAD_DELETED');
});

test('operator routes are optional and require their distinct credential on the assembled TLS service', async t => {
  const disabled = await fixture(t);
  assert.equal((await disabled.request('/v1/operator/pool', { method: 'GET', token: operatorToken })).body.error.code, 'OPERATOR_UNAVAILABLE');
  const f = await fixture(t, { operator: true });
  for (const token of [undefined, tenantToken, foreignToken]) {
    assert.equal((await f.request('/v1/operator/pool/drain', { ...(token ? { token } : {}), worker: true })).status, 401);
    assert.equal((await f.request('/v1/operator/checkpoints/observe', { ...(token ? { token } : {}), worker: true, body: {} })).status, 401);
    assert.equal((await f.request('/v1/operator/effects/observe', { ...(token ? { token } : {}), worker: true, body: {} })).status, 401);
    assert.equal((await f.request('/v1/operator/effects/message-receipt', { ...(token ? { token } : {}), worker: true, body: {} })).status, 401);
    assert.equal((await f.request('/v1/operator/effects/report-receipt', { ...(token ? { token } : {}), worker: true, body: {} })).status, 401);
    assert.equal((await f.request('/v1/operator/inference/observe', { ...(token ? { token } : {}), worker: true, body: {} })).status, 401);
  }
  assert.equal(f.events.includes('operator-drain'), false);
  assert.equal((await f.request('/v1/operator/checkpoints/observe', { token: operatorToken, body: {} })).body.error.code, 'INVALID_REQUEST');
  assert.equal((await f.request('/v1/operator/effects/observe', { token: operatorToken, body: {} })).body.error.code, 'INVALID_REQUEST');
  assert.equal((await f.request('/v1/operator/effects/message-receipt', { token: operatorToken, body: {} })).body.error.code, 'INVALID_REQUEST');
  assert.equal((await f.request('/v1/operator/effects/report-receipt', { token: operatorToken, body: {} })).body.error.code, 'INVALID_REQUEST');
  assert.equal((await f.request('/v1/operator/inference/observe', { token: operatorToken, body: {} })).body.error.code, 'INVALID_REQUEST');
  const observedScope = f.store.createThread('tenant', f.scope.deploymentId);
  f.store.bindApprovedAssignment(observedScope, observedScope.deploymentId, { ...f.built.version, tenantId: 'tenant', assignmentId: 'observed-assignment', approvalId: 'observed-approval', approvalDigest: 'sha256:' + '11'.repeat(32), expiresAt: Date.now() + 60_000 });
  const observation = await f.request('/v1/operator/effects/observe', { token: operatorToken, body: { tenantId: 'tenant', threadId: observedScope.threadId, assignmentId: 'observed-assignment', generation: 0 } });
  assert.equal(observation.status, 200); assert.equal(observation.body.schema, 'tee-agents/operator-effects@1'); assert.equal(observation.body.complete, true); assert.deepEqual(observation.body.effects, []);
  // Receipt observation needs the existing active lease, not merely an effects scope.
  const effect = f.store.prepareOutbox(f.lease, 'market_send_message', 'receipt-key', 'private-payload-ref');
  f.store.transitionOutbox(f.lease, effect.id, 'sending');
  const receipt = { recorded: true, messageId: '00000000-0000-4000-8000-000000000001', assignmentId: 'receipt-assignment', createdAt: '2026-12-22T00:00:00Z' };
  await f.records.putResult({ ...f.scope, assignmentId: 'receipt-assignment' }, effect.id, receipt); f.store.transitionOutbox(f.lease, effect.id, 'completed');
  const acknowledged = await f.request('/v1/operator/effects/message-receipt', { token: operatorToken, body: { tenantId: 'tenant', threadId: f.scope.threadId, assignmentId: 'receipt-assignment', generation: f.lease.generation, effectId: effect.id } });
  assert.equal(acknowledged.status, 200); assert.equal(acknowledged.body.schema, 'tee-agents/operator-message-receipt@1'); assert.deepEqual(acknowledged.body.receipt, receipt);
  const reportEffect = f.store.prepareOutbox(f.lease, 'market_submit_deliverable', 'report-receipt-key', 'private-report-ref');
  f.store.transitionOutbox(f.lease, reportEffect.id, 'sending');
  const reportReceipt = { recorded: true, assignmentId: 'receipt-assignment', submittedMarkdownSha256: 'ab'.repeat(32), submittedAt: '2026-12-22T00:00:00+00:00' };
  await f.records.putResult({ ...f.scope, assignmentId: 'receipt-assignment' }, reportEffect.id, reportReceipt); f.store.transitionOutbox(f.lease, reportEffect.id, 'completed');
  const reportObserved = await f.request('/v1/operator/effects/report-receipt', { token: operatorToken, body: { tenantId: 'tenant', threadId: f.scope.threadId, assignmentId: 'receipt-assignment', generation: f.lease.generation, effectId: reportEffect.id } });
  assert.equal(reportObserved.status, 200); assert.equal(reportObserved.body.schema, 'tee-agents/operator-report-receipt@1'); assert.deepEqual(reportObserved.body.receipt, reportReceipt);

  await f.records.recordEvidence({ tenantId: 'tenant', threadId: f.scope.threadId }, { signatureKind: 'provider_tee', completionId: 'private-completion-id', model: 'private/model', policyVersion: 'private-policy', completionTokens: 7, totalTokens: 11, outputBytes: 123 });
  const inference = await f.request('/v1/operator/inference/observe', { token: operatorToken, body: { tenantId: 'tenant', threadId: f.scope.threadId } });
  assert.equal(inference.status, 200); assert.equal(inference.body.schema, 'tee-agents/operator-inference@1'); assert.equal(inference.body.complete, true);
  assert.equal(inference.body.verifiedReceipts, 1); assert.equal(inference.body.totalTokens, 11); assert.equal(inference.body.outputRelease, 'not_recorded');
  assert(!JSON.stringify(inference.body).includes('private-completion-id'));
  const drained = await f.request('/v1/operator/pool/drain', { token: operatorToken });
  assert.equal(drained.status, 202); assert.equal(drained.body.operationSettled, true);
  assert.equal(f.events.filter(value => value === 'operator-drain').length, 1); assert.equal((await f.store.pool.snapshot()).mode, 'draining');
  assert.equal(f.store.getThread(f.scope).workerId, f.lease.workerId); assert.equal(f.destroyed.length, 0);
});

test('verified control health publishes only the immutable sealed receipt over the attested TLS channel', async t => {
  const receipt = { bootstrapId: 'synthetic-control-bootstrap', environmentDigest: '12'.repeat(32), instanceId: 'ee'.repeat(20) }, expected = { ...receipt };
  const f = await fixture(t, { bootstrapReceipt: receipt });
  receipt.bootstrapId = 'changed-after-startup'; receipt.environmentDigest = '34'.repeat(32);
  const { clientIdentity: _workerIdentity, ...publicConnection } = f.connection;
  const channel = await connectVerifiedDestination({ ...publicConnection, maxResponseBytes: 16 * 1024 }); t.after(() => channel.close());
  const response = await channel.request('/v1/health'); assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
  const health = await response.json();
  assert.deepEqual(health, { schema: 'tee-agents/control-health@1', ...expected });
  assert.equal(channel.identity.instanceId, expected.instanceId); assertControlBootstrapHealth(health, expected);
  for (const mismatch of [{ ...expected, bootstrapId: 'other' }, { ...expected, environmentDigest: '56'.repeat(32) }, { ...expected, instanceId: 'ff'.repeat(20) }]) assert.throws(() => assertControlBootstrapHealth(health, mismatch), { code: 'CONTROL_BOOTSTRAP_OBSERVATION' });
  assert.equal(JSON.stringify(health).includes(tenantToken), false); assert.equal(JSON.stringify(health).includes(f.scope.threadId), false); assert.equal(JSON.stringify(health).includes(f.directory), false);
  const body = await channel.request('/v1/health', { body: 'synthetic confidential input' }); assert.equal(body.status, 400);
  const post = await channel.request('/v1/health', { method: 'POST' }); assert.equal(post.status, 400);
  assert.equal((await channel.request('/v1/health?include=config')).status, 401);
});

test('unsealed manual control startup does not invent a bootstrap receipt', async t => {
  const f = await fixture(t);
  const result = await f.request('/v1/health', { method: 'GET' });
  assert.equal(result.status, 503); assert.equal(result.body.error.code, 'CONTROL_BOOTSTRAP_UNAVAILABLE');
  assert.deepEqual((await f.request('/healthz', { method: 'GET' })).body, { status: 'ok', mode: 'phala' });
});

test('assembled checkpoint authority rejects invented backup receipts and accepts only trusted transfer durability', async t => {
  const f = await fixture(t), authority = await WorkerAuthorityClient.connect({ connection: f.connection, lease: f.lease }); t.after(() => authority.close());
  const invented: CheckpointRef = { tenantId: f.lease.tenantId, threadId: f.lease.threadId, generation: f.lease.generation, ...f.built.version, id: 'invented', digest: 'sha256:' + 'cd'.repeat(32), bytes: 42, createdAt: Date.now(), interrupted: false };
  await authority.lifecycle.beginCheckpoint(f.lease);
  await assert.rejects(authority.receipts.put(invented, { tenantId: f.lease.tenantId, threadId: f.lease.threadId, snapshotId: 'ab'.repeat(32), sourcePath: '/private/unverified', format: 1 }), { code: 'BACKUP_UNVERIFIED' });
  assert.throws(() => f.store.getBackupReceipt(invented), { code: 'BACKUP_RECEIPT_MISSING' }); assert.equal(f.backupCommands.length, 0);
  const roots = [{ name: 'workspace' as const, directory: join(f.directory, 'guest-workspace') }, { name: 'opencode-data' as const, directory: join(f.directory, 'guest-data') }];
  for (const root of roots) await mkdir(root.directory);
  await writeFile(join(roots[0]!.directory, 'source.txt'), 'synthetic persistent source');
  const remote = await RemoteCheckpointStore.connect({ files: new FileCheckpointStore(join(f.directory, 'guest-snapshots')), connection: f.connection, lease: f.lease }); t.after(() => remote.close());
  const guard = { signal: new AbortController().signal, assertActive: async () => { f.store.assertLease(f.lease); } };
  const checkpoint = await remote.capture({ lease: f.lease, version: f.built.version, interrupted: false, roots, guard });
  assert(f.backupCommands.some(args => args.includes('backup'))); assert(f.backupCommands.some(args => args.includes('check')));
  await authority.lifecycle.beforeCheckpointCommit!(f.lease, checkpoint); await authority.lifecycle.commitCheckpoint(f.lease, checkpoint);
  assert.equal(f.store.latestCheckpoint(f.scope)?.id, checkpoint.id);
  const read = await f.request('/v1/checkpoints/manifest', { worker: true, body: { lease: f.lease, checkpoint } });
  assert.equal(read.body.error.code, 'CHECKPOINT_MISMATCH', 'a writer cannot promote an arbitrary snapshot to its assigned restore checkpoint');
  const removed = await f.request(`/v1/threads/${f.scope.threadId}`, { method: 'DELETE', token: tenantToken });
  assert.equal(removed.status, 200); assert.equal(removed.body.status, 'deleted'); assert.deepEqual(f.destroyed, ['cvm-test']);
  assert(f.events.indexOf('destroy') < f.events.indexOf('gateway-remove'));
});

test('backup failure keeps the checkpoint uncommitted and worker preserved', async t => {
  const f = await fixture(t, { failBackup: true }); f.store.beginCheckpoint(f.lease);
  const roots = [{ name: 'workspace' as const, directory: join(f.directory, 'workspace') }, { name: 'opencode-data' as const, directory: join(f.directory, 'data') }];
  for (const root of roots) await mkdir(root.directory);
  const remote = await RemoteCheckpointStore.connect({ files: new FileCheckpointStore(join(f.directory, 'guest-snapshots')), connection: f.connection, lease: f.lease }); t.after(() => remote.close());
  await assert.rejects(remote.capture({ lease: f.lease, version: f.built.version, interrupted: false, roots, guard: { signal: new AbortController().signal, assertActive: async () => { f.store.assertLease(f.lease); } } }), { code: 'BACKUP_FAILED' });
  assert.equal(f.store.getThread(f.scope).checkpointId, null); assert.equal(f.store.workerStatus('cvm-test'), 'leased'); assert.deepEqual(f.destroyed, []);
});

test('scheduler coalesces inventory work and shutdown is idempotent without destroying unsaved workers', async t => {
  let releaseInventory!: () => void;
  const blocked = new Promise<void>(resolve => { releaseInventory = resolve; });
  const f = await fixture(t, { beforeInventory: () => blocked });
  const first = f.control.tick(), second = f.control.tick();
  await new Promise<void>(resolve => setImmediate(resolve)); assert.deepEqual(f.events, ['inventory']);
  releaseInventory(); await Promise.all([first, second]); assert.deepEqual(f.events, ['inventory', 'pool']);
  f.control.startScheduler(); assert.throws(() => f.control.startScheduler(), { code: 'SCHEDULER_STATE' });
  f.store.acceptMessage(f.scope, 'interrupted', f.built.version.packageDigest, 'synthetic-input'); f.store.nextMessage(f.lease);
  await Promise.all([f.control.close(), f.control.close()]); assert.equal(f.control.server.listening, false);
  assert.equal(f.events.filter(value => value === 'pool-close').length, 1); assert.deepEqual(f.destroyed, []);
  assert.equal(f.store.getThread(f.scope).needsCheckpoint, true); assert.equal(f.store.workerStatus('cvm-test'), 'leased');
  await f.control.tick(); assert.equal(f.events.filter(value => value === 'inventory').length, 1);
});

test('scheduler does not repeat healthy account scans on each tick or scan while draining', async t => {
  const f = await fixture(t);
  await f.control.tick(); for (let i = 0; i < 10; i++) await f.control.tick();
  assert.equal(f.events.filter(value => value === 'inventory').length, 1);
  assert.equal(f.events.filter(value => value === 'pool').length, 11);
  await f.store.pool.setMode('draining'); for (let i = 0; i < 10; i++) await f.control.tick();
  assert.equal(f.events.filter(value => value === 'inventory').length, 1);
  assert.equal(f.events.filter(value => value === 'pool').length, 21);
});

test('inventory outage closes coverage without blocking lease fencing and authorized pool maintenance', async t => {
  const failure = new Error('synthetic management outage');
  const f = await fixture(t, { beforeInventory: async () => { throw failure; } });
  f.store.acceptMessage(f.scope, 'uncertain-turn', f.built.version.packageDigest, 'synthetic-input'); f.store.nextMessage(f.lease);
  f.store.renew(f.lease, 1); await new Promise(resolve => setTimeout(resolve, 10));
  await f.control.tick();
  assert.equal(f.store.getThread(f.scope).status, 'interrupted'); assert.equal(f.store.getThread(f.scope).needsCheckpoint, true);
  assert.equal(f.store.workerStatus('cvm-test'), 'quarantined'); assert.deepEqual(f.destroyed, []);
  assert.equal((await f.store.pool.snapshot()).coverage.complete, false);
  assert.deepEqual(f.events, ['inventory', 'pool']); assert.deepEqual(f.errors, [failure]);
  for (let i = 0; i < 10; i++) await f.control.tick();
  assert.equal(f.events.filter(value => value === 'inventory').length, 1);
  assert.equal(f.events.filter(value => value === 'pool').length, 11);
  assert.equal(f.errors.length, 1);
});

test('assembled operator refresh reaches the shared gate while draining without pool lifecycle effects', async t => {
  const f = await fixture(t, { operator: true }); await f.store.pool.setMode('draining');
  for (const token of [tenantToken, foreignToken]) assert.equal((await f.request('/v1/operator/pool/refresh', { token })).status, 401);
  assert.equal(f.events.length, 0);
  const response = await f.request('/v1/operator/pool/refresh', { token: operatorToken });
  assert.equal(response.status, 200); assert.equal(response.body.schema, 'tee-agents/operator-inventory@1'); assert.equal(response.body.complete, true);
  assert.deepEqual(f.events, ['inventory']); assert.equal((await f.store.pool.snapshot()).mode, 'draining'); assert.deepEqual(f.destroyed, []);
  assert.equal((await f.request('/v1/operator/pool/refresh', { token: operatorToken })).status, 200);
  assert.deepEqual(f.events, ['inventory']);
});

test('service shutdown retains ownership of a shared operator and scheduler inventory scan until settlement', async t => {
  let finish!: () => void, began!: () => void;
  const blocked = new Promise<void>(resolve => { finish = resolve; }), started = new Promise<void>(resolve => { began = resolve; });
  const f = await fixture(t, { operator: true, beforeInventory: () => { began(); return blocked; } });
  const refresh = f.request('/v1/operator/pool/refresh', { token: operatorToken });
  await started;
  assert.deepEqual(f.events, ['inventory']); const scheduler = f.control.tick(); await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, ['inventory']);
  let closed = false; const closing = f.control.close().then(() => { closed = true; });
  assert.equal((await refresh).status, 409); await new Promise<void>(resolve => setImmediate(resolve)); assert.equal(closed, false);
  finish(); await Promise.all([closing, scheduler]); assert.equal(closed, true);
  assert.deepEqual(f.events, ['inventory', 'pool-close']); assert.deepEqual(f.destroyed, []);
});

// Generated by gstack ship coverage audit.
// Value: protects=expiry scheduling reaches suspension and retains work after failed checkpoint;
// fails_when=expiry is ignored or failed suspension authorizes destruction;
// why_new=existing backup-failure tests do not enter through the expiry scheduler; seam=none;
// no_claim=real worker checkpoint persistence (local TLS RPC fixture reports BACKUP_FAILED).
test('expiry scheduler requests suspension and preserves the worker when checkpoint persistence fails', async t => {
  const calls: string[] = [];
  const f = await fixture(t, { workerRpc(path, response) {
    calls.push(path);
    if (path === '/v1/worker/enroll') response.end(JSON.stringify({ status: 'ready' }));
    else {
      f.store.beginCheckpoint(f.lease); response.writeHead(503).end(JSON.stringify({ error: { code: 'BACKUP_FAILED' } })); }
  } });
  await f.control.tick(); await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [], 'a non-expiring active worker is not suspended');
  await f.control.runner.resume(f.scope);
  const message = f.store.acceptMessage(f.scope, 'dirty-turn', f.built.version.packageDigest, 'synthetic-content');
  assert.equal(f.store.nextMessage(f.lease)?.id, message.id);
  f.store.finishTurn(f.lease, message.id, 'interrupted');
  assert.equal(f.store.getThread(f.scope).needsCheckpoint, true);
  const db = new DatabaseSync(join(f.directory, 'control.db'));
  try {
    const row = (await f.store.pool.snapshot()).entries.find(entry => entry.workerId === f.lease.workerId)!;
    db.prepare('UPDATE pool_entries SET record=? WHERE id=?').run(JSON.stringify({ ...row, ready: { ...row.ready!, certificateExpiresAt: Date.now() + 60_000 } }), row.id);
  } finally { db.close(); }
  await f.control.tick();
  const deadline = Date.now() + 5000;
  while (f.errors.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(calls, ['/v1/worker/enroll', '/v1/worker/suspend']);
  assert.equal((f.errors[0] as { code?: string })?.code, 'BACKUP_FAILED');
  assert.equal(f.store.getThread(f.scope).checkpointId, null);
  assert.equal(f.store.getThread(f.scope).needsCheckpoint, true);
  assert.deepEqual(f.destroyed, []);
  assert.notEqual(f.store.workerStatus(f.lease.workerId), 'destroyed');
  await f.control.tick(); assert.deepEqual(calls, ['/v1/worker/enroll', '/v1/worker/suspend']);
});
