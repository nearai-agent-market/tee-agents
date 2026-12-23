import test, { after, before, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import https from 'node:https';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkerBootstrap, type BootstrapAuthority, type WorkerBootstrapDependencies, type WorkerBootstrapOptions } from '../../src/services/worker-bootstrap.ts';
import type { GuestRelayOptions } from '../../src/services/relay.ts';
import type { GuestWorkerFactoryOptions } from '../../src/worker/guest.ts';
import { PackageRegistry } from '../../src/build/registry.ts';
import { FileCheckpointStore } from '../../src/storage/checkpoints.ts';
import type { CheckpointRef, Lease } from '../../src/core/contracts.ts';
import { PlatformError } from '../../src/core/errors.ts';
import { sameRpcLease, type WorkerEnrollment } from '../../src/worker/rpc.ts';
import type { AttestationPolicy } from '../../src/providers/attestation.ts';
import { workerEnvironmentDigest } from '../../src/services/worker-config.ts';
import type { GatewayFailureDiagnostic } from '../../src/worker/gateway-diagnostics.ts';

let certs: string, cert: Buffer, key: Buffer;
before(async () => {
  certs = await mkdtemp(join(tmpdir(), 'tee-worker-bootstrap-certs-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(certs, 'key.pem'), '-out', join(certs, 'cert.pem')], { stdio: 'ignore' });
  [cert, key] = await Promise.all(['cert.pem', 'key.pem'].map(file => readFile(join(certs, file)))) as [Buffer, Buffer];
});
after(() => rm(certs, { recursive: true, force: true }));
const imageDigest = `sha256:${'b'.repeat(64)}`, instanceId = 'ee'.repeat(20);
const policy: AttestationPolicy = { releases: [{ appId: 'aa'.repeat(20), composeHash: 'bb'.repeat(32), osImageHash: 'cc'.repeat(32), keyProviderId: 'dd'.repeat(32), minimumAppEpoch: 1 }], expectedInstanceId: 'ff'.repeat(20), allowedAdvisoryIds: [] };
async function fixture(t: TestContext, restore = false) {
  const root = await mkdtemp(join(tmpdir(), 'tee-worker-bootstrap-')); t.after(() => rm(root, { recursive: true, force: true }));
  const source = new PackageRegistry(join(root, 'source'), imageDigest);
  const built = await source.publish('tenant', { format: 1, files: [
    { path: 'agent.yaml', content: Buffer.from('apiVersion: tee-agents/v1\nname: fixture\nruntime: opencode@2.6.7\ninstructions: AGENT.md\nmodelProfile: approved\ninclude: [AGENT.md]\ntools: [files, market-mcp, browser-local]\n').toString('base64'), executable: false },
    { path: 'AGENT.md', content: Buffer.from('Synthetic bootstrap composition test.').toString('base64'), executable: false },
  ] });
  const destination = { origin: 'https://control.invalid', verifierOrigin: 'https://verifier.invalid', policy };
  const options: WorkerBootstrapOptions = {
    workerId: 'worker', expectedInstanceId: instanceId, imageDigest, network: 'test-internal', identity: { cert, key }, certificatePath: join(certs, 'cert.pem'), dstackEndpoint: '/synthetic-dstack.sock',
    paths: { registryRoot: join(root, 'registry'), stateRoot: join(root, 'state'), rpcJournalDirectory: join(root, 'rpc'), factoryJournalDirectory: join(root, 'factory'), checkpointRoot: join(root, 'snapshots') },
    connections: { authority: destination, packages: destination, storage: destination, gateway: destination }, relay: { host: '172.31.0.1', port: 19497, origin: 'http://172.31.0.1:19497' },
    modelProfiles: { approved: { model: 'approved-model', contextTokens: 32768, outputTokens: 4096 } },
  };
  const lease: Lease = { tenantId: 'tenant', threadId: 'thread', workerId: 'worker', generation: restore ? 2 : 1, epoch: 'epoch', expiresAt: Date.now() + 60000 };
  let checkpoint: CheckpointRef | undefined;
  if (restore) {
    const workspace = join(root, 'old-workspace'), data = join(root, 'old-data'); await mkdir(workspace); await mkdir(data);
    await writeFile(join(workspace, 'remembered.txt'), 'preserved workspace'); await writeFile(join(data, 'conversation.txt'), 'preserved conversation');
    checkpoint = await new FileCheckpointStore(options.paths.checkpointRoot).capture({ lease: { ...lease, workerId: 'old-worker', generation: 1 }, version: built.version, interrupted: false, roots: [{ name: 'workspace', directory: workspace }, { name: 'opencode-data', directory: data }], guard: { signal: new AbortController().signal, assertActive: async () => {} } });
  }
  const enrollment: WorkerEnrollment = { operationId: 'enroll', lease, version: built.version, manifestRef: built.manifestRef, ...(checkpoint ? { checkpoint } : {}) };
  const state = { connects: 0, closedAuthorities: 0, preflight: 0, downloads: 0, storageConnects: 0, storageClosed: 0, relayClosed: 0, starts: 0, stops: 0, suspended: false, deleted: false, committed: undefined as CheckpointRef | undefined, fullEnrollments: 0, factoryOptions: undefined as GuestWorkerFactoryOptions | undefined, relay: undefined as GuestRelayOptions | undefined, failDownload: false,
    gatewayFailures: [] as { messageId: string; diagnostic: GatewayFailureDiagnostic }[], turnHook: undefined as (() => Promise<void>) | undefined };
  const dependencies: WorkerBootstrapDependencies = {
    readInstanceId: async () => instanceId,
    attester: { attest: async () => ({ attestation: new Uint8Array([0]) }) },
    connectAuthority: async config => {
      state.connects++; assert.deepEqual(config.connection.clientIdentity, { cert, key });
      const current = config.lease;
      const active = async (value: Lease) => { if (!sameRpcLease(value, lease) || !sameRpcLease(value, current)) throw new PlatformError('STALE_LEASE', 'Synthetic wrong binding.'); if (state.deleted) throw new PlatformError('THREAD_DELETED', 'Synthetic terminal deletion.'); if (state.suspended) throw new PlatformError('STALE_LEASE', 'Synthetic suspended lease.'); };
      const client: BootstrapAuthority = {
        authorize: async (token, _action, value) => { if (token !== 'valid-controller-token-123' || !sameRpcLease(value, lease)) throw new PlatformError('UNAUTHORIZED', 'Synthetic rejected authorization.', 401); },
        assertLease: active,
        assertEnrollment: async value => { await active(value.lease); assert.deepEqual(value, enrollment); state.fullEnrollments++; },
        assertSuspended: async (value, ref) => { assert.ok(sameRpcLease(value, lease)); assert.equal(state.suspended, true); assert.equal(ref.id, state.committed?.id); },
        assertDeleted: async value => { assert.ok(sameRpcLease(value, lease)); if (!state.deleted) throw new PlatformError('DELETE_NOT_STARTED', 'Synthetic absent deletion fence.'); },
        recordOutput: async value => active(value),
        recordGatewayFailure: async (value, messageId, diagnostic, signal) => { signal?.throwIfAborted(); await active(value); state.gatewayFailures.push({ messageId, diagnostic }); },
        gatewayCapability: async (value, _purpose, signal) => { signal?.throwIfAborted(); await active(value); return 'a'.repeat(43); },
        lifecycle: {
          beginCheckpoint: active, beforeCheckpointCommit: async value => active(value), commitCheckpoint: async (value, ref) => { await active(value); state.committed = ref; },
          finishSuspend: async (value, id) => { await active(value); assert.equal(id, state.committed?.id); state.suspended = true; },
          recordWorkerDestroyed: async () => { throw new Error('Guest must never destroy CVMs'); },
          checkpointFailed: async () => {}, turnSettled: async value => active(value),
        }, close: () => { state.closedAuthorities++; },
      };
      return client;
    },
    downloadPackage: async config => { state.downloads++; if (state.failDownload) throw new PlatformError('PACKAGE_UNAVAILABLE', 'Synthetic transfer failure.'); await config.guard.assertActive(); assert.deepEqual(config.connection.clientIdentity, { cert, key }); return config.registry.publish(config.lease.tenantId, built.source.bundle, config.guard); },
    connectCheckpoints: async config => { state.storageConnects++; assert.deepEqual(config.lease, lease); return { capture: request => config.files.capture(request), restore: request => config.files.restore(request), removeThread: async () => { throw new Error('Guest must not delete canonical storage'); }, close: () => { state.storageClosed++; } }; },
    startRelay: async (config, address) => { state.relay = config; assert.deepEqual(address, options.relay); return { close: async () => { state.relayClosed++; } }; },
    createFactory: config => {
      state.factoryOptions = config;
      return {
        preflight: async () => { state.preflight++; return { browserReady: true, toolsReady: true }; },
        createWorker: async context => {
          await config.assertEnrollment(context);
          const policy = await config.policy(context, built.source.manifest);
          assert.equal(policy.gatewayURL, options.relay.origin + '/v1'); assert.equal(policy.market?.url, options.relay.origin + '/mcp'); assert.equal(policy.model, 'approved-model'); assert.deepEqual(policy.browser?.command, ['/opt/tee-agents/bin/browser-mcp']);
          const workspace = join(config.stateRoot, 'workspace'), data = join(config.stateRoot, 'data'); await mkdir(workspace, { recursive: true }); await mkdir(data, { recursive: true });
          return { roots: [{ name: 'workspace', directory: workspace }, { name: 'opencode-data', directory: data }], collectOutput: async () => [{ text: 'synthetic result' }], runtime: {
            start: async () => { state.starts++; }, stop: async () => { state.stops++; }, quiesce: async () => { state.stops++; },
            runTurn: async () => { await state.turnHook?.(); await writeFile(join(workspace, 'new-turn.txt'), 'continued'); },
          } };
        },
        stopAssignedRuntime: async () => { state.stops++; },
        deleteSession: async value => { await config.assertDeleted(value); await rm(config.stateRoot, { recursive: true, force: true }); },
      };
    },
  };
  return { root, options, dependencies, state, lease, enrollment, built };
}
test('bootstrap binds authority only after authorization, then composes package, scoped relay and checkpoint clients', async t => {
  const f = await fixture(t), worker = await createWorkerBootstrap(f.options, f.dependencies); t.after(() => worker.close());
  assert.equal(f.state.preflight, 1); assert.equal(f.state.connects, 0); assert.equal((await worker.rpc.health()).everAssigned, false);
  await assert.rejects(worker.rpc.execute('enroll', { ...f.enrollment, lease: { ...f.lease, tenantId: 'other' } }, 'invalid-controller-token'), { code: 'UNAUTHORIZED' });
  assert.equal(f.state.closedAuthorities, 1); assert.equal(f.state.downloads, 0);
  assert.equal((await worker.rpc.execute('enroll', f.enrollment, 'valid-controller-token-123')).status, 'ready');
  assert.equal(f.state.connects, 2); assert.equal(f.state.downloads, 1); assert.equal(f.state.storageConnects, 1); assert.ok(f.state.fullEnrollments >= 3);
  assert.equal(f.state.factoryOptions?.workerId, f.options.workerId); assert.equal(f.state.factoryOptions?.imageDigest, f.options.imageDigest);
  assert.equal(f.state.factoryOptions?.turnTimeoutMs, 120000);
  assert.notEqual(f.state.factoryOptions?.journalDirectory, f.options.paths.rpcJournalDirectory);
  assert.equal(f.state.relay?.capabilities.inference.length, 43); assert.equal(f.state.relay?.capabilities.market?.length, 43);
  const turn = await worker.rpc.execute('turn', { operationId: 'message', messageId: 'message', text: 'synthetic turn', lease: f.lease }, 'valid-controller-token-123');
  assert.equal(turn.status, 'completed'); assert.equal(turn.checkpoint?.id, f.state.committed?.id); assert.equal(f.state.starts, 2);
  const suspended = await worker.rpc.execute('suspend', { operationId: 'suspend', lease: f.lease }, 'valid-controller-token-123');
  assert.equal(suspended.status, 'suspended'); assert.equal((await worker.rpc.health()).everAssigned, true);
});
test('bootstrap passes the explicit trusted whole-turn timeout to the guest factory', async t => {
  const f = await fixture(t); f.options.turnTimeoutMs = 180000; f.options.requestTimeoutMs = 1000;
  const worker = await createWorkerBootstrap(f.options, f.dependencies); t.after(() => worker.close());
  assert.equal(f.state.factoryOptions?.turnTimeoutMs, 180000);
  f.options.turnTimeoutMs = 1000;
  assert.equal(f.state.factoryOptions?.turnTimeoutMs, 180000);
});

test('direct bootstrap rejects invalid whole-turn settings before identity reads or dependency effects', async t => {
  const f = await fixture(t);
  for (const turnTimeoutMs of [0, 999, 180001, 1000.5, NaN, Infinity]) {
    await assert.rejects(createWorkerBootstrap({ ...f.options, certificatePath: '/absent-synthetic-certificate', turnTimeoutMs }, f.dependencies), { code: 'TURN_TIMEOUT_CONFIG' });
  }
  assert.equal(f.state.factoryOptions, undefined); assert.equal(f.state.preflight, 0); assert.equal(f.state.connects, 0);
});
test('bootstrap retains full restore enrollment and restores files before runtime start', async t => {
  const f = await fixture(t, true), worker = await createWorkerBootstrap(f.options, f.dependencies); t.after(() => worker.close());
  await worker.rpc.execute('enroll', f.enrollment, 'valid-controller-token-123');
  assert.ok(f.state.fullEnrollments >= 3);
  assert.equal(await readFile(join(f.options.paths.stateRoot, 'workspace', 'remembered.txt'), 'utf8'), 'preserved workspace');
  assert.equal(await readFile(join(f.options.paths.stateRoot, 'data', 'conversation.txt'), 'utf8'), 'preserved conversation');
  await worker.rpc.execute('turn', { operationId: 'continued', messageId: 'continued', text: 'continue', lease: f.lease }, 'valid-controller-token-123');
  assert.equal(await readFile(join(f.options.paths.stateRoot, 'workspace', 'new-turn.txt'), 'utf8'), 'continued');
});

test('relay message capture is bound before runtime I/O and cleared on success and failed turn', async t => {
  const f = await fixture(t), worker = await createWorkerBootstrap(f.options, f.dependencies); t.after(() => worker.close());
  await worker.rpc.execute('enroll', f.enrollment, 'valid-controller-token-123');
  const diagnostics = f.state.relay?.diagnostics; assert(diagnostics); assert.equal(diagnostics.captureMessageId(), undefined);
  let captured: string | undefined;
  f.state.turnHook = async () => {
    captured = diagnostics.captureMessageId(); assert.equal(captured, 'first');
    await diagnostics.record(captured, { stage: 'upstream', code: 'INFERENCE_RESPONSE', status: 502 }, new AbortController().signal);
  };
  await worker.rpc.execute('turn', { operationId: 'first', messageId: 'first', text: 'synthetic', lease: f.lease }, 'valid-controller-token-123');
  assert.equal(diagnostics.captureMessageId(), undefined); assert.equal(captured, 'first');
  assert.deepEqual(f.state.gatewayFailures, [{ messageId: 'first', diagnostic: { stage: 'upstream', code: 'INFERENCE_RESPONSE', status: 502 } }]);
  f.state.turnHook = async () => { assert.equal(diagnostics.captureMessageId(), 'second'); assert.equal(captured, 'first'); throw new PlatformError('RUNTIME_TURN', 'synthetic runtime failure'); };
  await assert.rejects(worker.rpc.execute('turn', { operationId: 'second', messageId: 'second', text: 'synthetic', lease: f.lease }, 'valid-controller-token-123'), { code: 'RUNTIME_TURN' });
  assert.equal(diagnostics.captureMessageId(), undefined);
});
test('bootstrap restart health preserves spent assignment and does not replay a failed package enrollment', async t => {
  const f = await fixture(t); f.state.failDownload = true;
  const first = await createWorkerBootstrap(f.options, f.dependencies);
  await assert.rejects(first.rpc.execute('enroll', f.enrollment, 'valid-controller-token-123'), { code: 'PACKAGE_UNAVAILABLE' });
  assert.equal(f.state.storageConnects, 0); await first.close();
  f.state.failDownload = false;
  const second = await createWorkerBootstrap(f.options, f.dependencies); t.after(() => second.close());
  const health = await second.rpc.health(); assert.equal(health.everAssigned, true); assert.equal(health.phase, 'recovery-required');
  await assert.rejects(second.rpc.execute('enroll', f.enrollment, 'valid-controller-token-123'), { code: 'OPERATION_UNCERTAIN' });
  assert.equal(f.state.downloads, 1);
});
test('bootstrap validates bridge origin, private root separation and actual dstack instance identity', async t => {
  const f = await fixture(t);
  await assert.rejects(createWorkerBootstrap({ ...f.options, relay: { ...f.options.relay, origin: 'http://elsewhere:19497' } }, f.dependencies), { code: 'RELAY_ADDRESS' });
  await assert.rejects(createWorkerBootstrap({ ...f.options, relay: { host: '0.0.0.0', port: 19497, origin: 'http://0.0.0.0:19497' } }, f.dependencies), { code: 'RELAY_ADDRESS' });
  await assert.rejects(createWorkerBootstrap({ ...f.options, paths: { ...f.options.paths, factoryJournalDirectory: join(f.options.paths.stateRoot, 'journal') } }, f.dependencies), { code: 'BOOTSTRAP_PATH' });
  await assert.rejects(createWorkerBootstrap({ ...f.options, expectedInstanceId: 'ab'.repeat(20) }, f.dependencies), { code: 'WORKER_IDENTITY_MISMATCH' });
  assert.equal(f.state.connects, 0); assert.equal(f.state.preflight, 0);
});

test('TLS health binds bootstrap receipt to the exact received environment bytes', async t => {
  const f = await fixture(t), bootstrapId = 'bootstrap-receipt';
  const original = '{"setting":1}', changed = '{"setting": 1}';
  assert.deepEqual(JSON.parse(original), JSON.parse(changed));
  const digests = [workerEnvironmentDigest(bootstrapId, original), workerEnvironmentDigest(bootstrapId, changed)];
  assert.notEqual(digests[0], digests[1]);
  for (const environmentDigest of digests) {
    const worker = await createWorkerBootstrap({ ...f.options, bootstrapId, environmentDigest }, f.dependencies);
    try {
      await new Promise<void>(resolve => worker.server.listen(0, '127.0.0.1', resolve));
      const address = worker.server.address(); assert.ok(address && typeof address !== 'string');
      const health = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const request = https.get({ hostname: '127.0.0.1', port: address.port, path: '/v1/health', ca: cert, agent: false }, response => {
          let body = ''; response.on('data', chunk => { body += String(chunk); }); response.on('error', reject);
          response.on('end', () => { try { assert.equal(response.statusCode, 200); resolve(JSON.parse(body) as Record<string, unknown>); } catch (error) { reject(error); } });
        }); request.on('error', reject);
      });
      assert.equal(health.bootstrapId, bootstrapId); assert.equal(health.environmentDigest, environmentDigest);
      assert.equal(JSON.stringify(health).includes('setting'), false);
    } finally { await worker.close(); }
  }
  for (const incomplete of [{ bootstrapId }, { environmentDigest: digests[0]! }, { bootstrapId, environmentDigest: 'not-a-digest' }]) {
    await assert.rejects(createWorkerBootstrap({ ...f.options, ...incomplete }, f.dependencies), { code: 'BOOTSTRAP_CONFIG' });
  }
});
