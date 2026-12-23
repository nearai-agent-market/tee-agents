import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { ControlStore } from '../../src/control/store.ts';
import { TenantAuthenticator } from '../../src/control/auth.ts';
import { ThreadContentStore } from '../../src/control/content.ts';
import { PackageRegistry } from '../../src/build/registry.ts';
import { FileCheckpointStore } from '../../src/storage/checkpoints.ts';
import { DirectoryBackupRepository, ResticBackups } from '../../src/backup/restic.ts';
import { ReadinessProof, type PoolRelease } from '../../src/pool/readiness.ts';
import type { AttestationPolicy } from '../../src/providers/attestation.ts';
import type { EvidenceAttester } from '../../src/providers/evidence.ts';
import { createControlBootstrap } from '../../src/services/control-bootstrap.ts';
import { createWorkerBootstrap, type WorkerBootstrap } from '../../src/services/worker-bootstrap.ts';
import { runBoundedCommand } from '../../src/worker/processes.ts';
import { checkpointFailureDiagnostic } from '../../src/worker/checkpoint-diagnostics.ts';
import { PlatformError } from '../../src/core/errors.ts';
import type { ThreadScope, WorkerProvider } from '../../src/core/contracts.ts';

// Actual TLS + Docker/OpenCode + source/checkpoint transfer + restic, with synthetic
// attestation, inference and provider. Never evidence of live benchmark readiness.
const imageDigest = process.argv[2]!; assert.match(imageDigest ?? '', /^sha256:[a-f0-9]{64}$/);
assert.ok(process.argv.length === 3 || (process.argv.length === 4 && process.argv[3] === '--sessions=11'), 'Usage: platform.integration.ts IMAGE_ID [--sessions=11]');
const sessionCount = process.argv[3] === '--sessions=11' ? 11 : 2;
const workerCount = sessionCount + 1; // One fresh worker for continuation; assigned workers are never recycled.
const runId = `platform-${Date.now()}-${randomUUID().slice(0, 8)}`;
const directory = path.resolve('.research/runtime-probe/runs', runId); await mkdir(directory, { recursive: true, mode: 0o700 });
const certDirectory = path.join(directory, 'certificates'); await mkdir(certDirectory, { mode: 0o700 });
const identities: { cert: Buffer; key: Buffer; certificatePath: string }[] = [];
for (let index = 0; index <= workerCount; index++) {
  const certificatePath = path.join(certDirectory, `${index}.pem`), keyPath = path.join(certDirectory, `${index}.key`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyPath, '-out', certificatePath], { stdio: 'ignore' });
  identities.push({ cert: await readFile(certificatePath), key: await readFile(keyPath), certificatePath });
}
const ca = identities.map(value => value.cert);
const instance = (index: number) => index.toString(16).padStart(40, '0');
const release: PoolRelease = { id: 'synthetic-release', composeHash: 'bb'.repeat(32), osImageHash: 'cc'.repeat(32), keyProviderId: 'dd'.repeat(32), minimumAppEpoch: 1, allowedAdvisoryIds: [], runtimeVersion: '2.6.7', stateFormat: 1, imageDigest };
const policy = (id: string): AttestationPolicy => ({ releases: [{ appId: 'aa'.repeat(20), composeHash: release.composeHash, osImageHash: release.osImageHash, keyProviderId: release.keyProviderId, minimumAppEpoch: 1 }], expectedInstanceId: id, allowedAdvisoryIds: [] });
const attester = (id: string): EvidenceAttester => ({ attest: async report => ({ attestation: Buffer.from(JSON.stringify({ is_valid: true, details: { quote_verified: true, event_log_verified: true, os_image_hash_verified: true, os_image_is_dev: false, tee_variant: 'dstack-tdx', report_data: report.toString('hex'), tcb_status: 'UpToDate', advisory_ids: [], app_epoch: 1, key_provider: { name: 'kms', id: release.keyProviderId }, app_info: { app_id: 'aa'.repeat(20), instance_id: id, compose_hash: release.composeHash, os_image_hash: release.osImageHash } } })) }) });
const docker = async (args: string[]) => {
  const result = await runBoundedCommand('docker', ['--host=unix:///var/run/docker.sock', ...args], 60000);
  assert.equal(result.code, 0, `Disposable integration Docker ${args[0]} failed`); return result.stdout.trim();
};
async function listen(server: http.Server | https.Server): Promise<string> {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return `${server instanceof https.Server ? 'https' : 'http'}://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function freePort(host: string): Promise<number> {
  const server = net.createServer(); await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, host, resolve); });
  const port = (server.address() as AddressInfo).port; await new Promise<void>(resolve => server.close(() => resolve())); return port;
}
const verifier = http.createServer((request, response) => {
  void (async () => { const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk)); const value = JSON.parse(Buffer.concat(chunks).toString()); response.writeHead(200, { 'content-type': 'application/json' }).end(Buffer.from(value.attestation, 'hex')); })().catch(() => response.writeHead(500).end());
});
const verifierOrigin = await listen(verifier);
const store = new ControlStore({ path: path.join(directory, 'control.db'), authorityDirectory: path.join(directory, 'authority'), mode: 'phala' });
const content = new ThreadContentStore(path.join(directory, 'content'));
const files = new FileCheckpointStore(path.join(directory, 'canonical-snapshots'));
const registry = new PackageRegistry(path.join(directory, 'registry'), imageDigest);
const backupPassword = randomBytes(32).toString('hex');
const token = randomBytes(32).toString('hex');
const workers = new Map<string, { guest: WorkerBootstrap; root: string; network: string }>();
const createdNetworks = new Set<string>();
const scopes: ThreadScope[] = [], errors: string[] = [];
const requests: { threadId: string; priorUser: boolean; priorAssistant: boolean; pinnedInstruction: boolean }[] = [];
let maxActiveThreads = 0;
const diagnosticStart = performance.now(), diagnosticEvents: Record<string, unknown>[] = [];
let phase = 'setup', droppedDiagnosticEvents = 0;
const finiteCode = (error: unknown) => checkpointFailureDiagnostic('capture', error).code;
function diagnostic(event: string, values: Record<string, string | number | boolean | null> = {}) {
  if (sessionCount !== 11) return;
  const row = { elapsedMs: Math.round(performance.now() - diagnosticStart), phase, event, ...values };
  if (diagnosticEvents.length < 512) diagnosticEvents.push(row); else droppedDiagnosticEvents++;
  console.log(JSON.stringify({ kind: 'local-platform-diagnostic', ...row }));
}
interface BackupTiming { threadId: string; session: number; operation: 'save' | 'restore' | 'remove'; startedMs: number; admittedMs: number | null; settledMs: number | null; outcome: 'pending' | 'completed' | 'failed'; code: string | null }
const backupTimings: BackupTiming[] = [];
const backups = new ResticBackups({ repository: new DirectoryBackupRepository(path.join(directory, 'independent-backup')), keys: { password: async scope => {
  // This callback runs after the production scheduler admits the operation. It
  // observes queue time without replacing the production restic command runner.
  const row = backupTimings.find(value => value.threadId === scope.threadId && value.admittedMs === null && value.outcome === 'pending');
  if (row) { row.admittedMs = Math.round(performance.now() - diagnosticStart); diagnostic('backup-admitted', { session: row.session, operation: row.operation, queueMs: row.admittedMs - row.startedMs }); }
  return backupPassword;
} }, binary: path.resolve('.tools/bin/restic'), timeoutMs: 120000, maxParallel: sessionCount === 11 ? 3 : 1 });
async function observeBackup<T>(scope: ThreadScope, operation: BackupTiming['operation'], action: () => Promise<T>): Promise<T> {
  if (sessionCount !== 11) return action();
  assert.ok(backupTimings.length < 100, 'Finite integration backup observation limit');
  const row: BackupTiming = { threadId: scope.threadId, session: scopes.findIndex(value => value.threadId === scope.threadId), operation, startedMs: Math.round(performance.now() - diagnosticStart), admittedMs: null, settledMs: null, outcome: 'pending', code: null };
  backupTimings.push(row); diagnostic('backup-requested', { session: row.session, operation });
  try { const result = await action(); row.outcome = 'completed'; return result; }
  catch (error) { row.outcome = 'failed'; row.code = finiteCode(error); throw error; }
  finally {
    row.settledMs = Math.round(performance.now() - diagnosticStart);
    diagnostic('backup-settled', { session: row.session, operation, outcome: row.outcome, code: row.code, totalMs: row.settledMs - row.startedMs, admittedDurationMs: row.admittedMs === null ? null : row.settledMs - row.admittedMs });
  }
}
const saveBackup = backups.save.bind(backups), restoreBackup = backups.restore.bind(backups), removeBackup = backups.removeThread.bind(backups);
backups.save = (scope, source, guard) => observeBackup(scope, 'save', () => saveBackup(scope, source, guard));
backups.restore = (scope, receipt, target, guard) => observeBackup(scope, 'restore', () => restoreBackup(scope, receipt, target, guard));
backups.removeThread = (scope, guard) => observeBackup(scope, 'remove', () => removeBackup(scope, guard));
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
if (sessionCount === 11) loopDelay.enable();
function progress() {
  if (sessionCount !== 11) return;
  for (const [session, scope] of scopes.entries()) {
    try {
      const thread = store.getThread(scope), terminal = thread.status === 'deleting' || thread.status === 'deleted';
      const messages = terminal ? [] : store.messages(scope);
      const failure = thread.workerId ? store.checkpointFailure(store.workerEnrollment(thread.workerId).lease) : undefined;
      diagnostic('thread-phase', { session, status: thread.status, activeOperations: thread.activeOperations, needsCheckpoint: thread.needsCheckpoint, hasCheckpoint: thread.checkpointId !== null,
        completed: messages.filter(value => value.status === 'completed').length, awaitingCheckpoint: messages.filter(value => value.status === 'awaiting_checkpoint').length,
        failureStage: failure?.stage ?? null, failureCode: failure?.code ?? null, transferAction: failure?.transfer?.action ?? null, transferCause: failure?.transfer?.cause ?? null });
    } catch (error) { diagnostic('diagnostic-read-failed', { session, code: finiteCode(error) }); }
  }
  diagnostic('event-loop', { maxDelayMs: Math.round(loopDelay.max / 1e6), meanDelayMs: Number.isFinite(loopDelay.mean) ? Math.round(loopDelay.mean / 1e6) : 0 }); loopDelay.reset();
}
const transferTimings = new Map<string, { requests: number; pending: number; finished: number; closed: number; totalMs: number; maximumMs: number }>();
async function saveDiagnostics() {
  if (sessionCount !== 11) return;
  await writeFile(path.join(directory, 'diagnostics.json'), JSON.stringify({ schema: 'tee-agents/local-platform-diagnostics@1', targetSessions: sessionCount,
    historyPollMs: 1000, completionTimeoutMs: 150000, backupTimeoutMs: 120000, backupParallel: 3, checkpointUploads: 11, phase, droppedDiagnosticEvents,
    backups: backupTimings.map(({ threadId: _id, ...value }) => value), transfers: Object.fromEntries(transferTimings), events: diagnosticEvents }, null, 2), { mode: 0o600 });
}
// This adapter only destroys this script's local fixtures. It never calls Phala.
const provider: WorkerProvider = { mode: 'phala', provision: async () => { throw new Error('Synthetic integration capacity is prepared explicitly'); }, destroy: async id => {
  const worker = workers.get(id); assert.ok(worker, 'Only this run owns the requested disposable worker');
  if (store.workerStatus(id) === 'destroyed') return;
  assert.equal(store.workerStatus(id), 'destroy_pending');
  await worker.guest.close(); await rm(worker.root, { recursive: true, force: true });
} };
const controlIdentity = identities[0]!;
const control = createControlBootstrap({ store, content, registry, files, backups, stagingDirectory: path.join(directory, 'transfer-staging'), provider,
  ...(sessionCount === 11 ? { maxConcurrentCheckpointUploads: 11 } : {}),
  auth: new TenantAuthenticator([{ tenantId: 'fixture', token }]), pool: { tick: async () => ({ mode: 'active', live: workers.size, ready: 0, pending: 0, quarantined: 0, capacity: 'available', events: [] }), close: async () => {} },
  refreshInventory: async () => store.pool.observeAccount([...workers.keys()], true, Date.now()), release, readiness: { verifierOrigin, ca },
  identity: controlIdentity, certificatePath: controlIdentity.certificatePath, dstackEndpoint: '/synthetic-dstack.sock', modelProfiles: new Set(['mock']),
  removeGatewayState: async () => {}, onError: error => { errors.push(finiteCode(error)); },
  inference: (request, response) => {
    void (async () => {
      assert.equal(request.method, 'POST'); const authorization = request.headers.authorization; assert.ok(typeof authorization === 'string' && authorization.startsWith('Bearer '));
      const { lease } = store.authenticateCapability(authorization.slice(7), 'inference');
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { model: string; stream: boolean; messages: { role: string; content: unknown }[] };
      assert.equal(body.model, 'approved-model'); assert.equal(body.stream, true); store.assertLease(lease);
      maxActiveThreads = Math.max(maxActiveThreads, scopes.filter(scope => store.getThread(scope).activeOperations > 0).length);
      const priorUser = body.messages.filter(message => message.role === 'user').length > 1;
      const priorAssistant = body.messages.some(message => message.role === 'assistant' && JSON.stringify(message.content).includes('mock-adapter-ok'));
      requests.push({ threadId: lease.threadId, priorUser, priorAssistant, pinnedInstruction: JSON.stringify(body.messages).includes('PINNED_AGENT_INSTRUCTION_123') });
      diagnostic('synthetic-inference', { session: scopes.findIndex(scope => scope.threadId === lease.threadId), priorUser, priorAssistant, activeThreads: maxActiveThreads });
      store.assertLease(lease); response.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      response.end(chunk({ role: 'assistant' }) + chunk({ content: `mock-adapter-ok prior_user=${priorUser} prior_assistant=${priorAssistant}` }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
    })().catch(() => { if (!response.headersSent) response.writeHead(500).end('{"error":"synthetic inference rejected"}'); else response.destroy(); });
  },
  market: (_request, response) => response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"Market is outside this synthetic integration"}'),
}, attester(instance(0)));
if (sessionCount === 11) control.server.on('request', (request, response) => {
  const action = /^\/v1\/checkpoints\/(begin|chunk|commit|manifest|read)$/.exec(request.url ?? '')?.[1];
  if (!action) return;
  const timing = transferTimings.get(action) ?? { requests: 0, pending: 0, finished: 0, closed: 0, totalMs: 0, maximumMs: 0 };
  transferTimings.set(action, timing); timing.requests++; timing.pending++;
  const started = performance.now(); let settled = false;
  const finish = (event: 'finished' | 'closed') => {
    if (settled) return; settled = true; timing.pending--; timing[event]++;
    const durationMs = Math.round(performance.now() - started); timing.totalMs += durationMs; timing.maximumMs = Math.max(timing.maximumMs, durationMs);
    if (action !== 'chunk' && action !== 'read') diagnostic('checkpoint-http', { action, outcome: event, status: response.statusCode, durationMs });
  };
  response.once('finish', () => finish('finished')); response.once('close', () => finish('closed'));
});
const endpoint = await listen(control.server);
const request = async (route: string, method = 'GET', body?: unknown, idempotencyKey?: string): Promise<any> => {
  const encoded = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const call = https.request(endpoint + route, { ca, method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(encoded ? { 'content-length': Buffer.byteLength(encoded) } : {}), ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}) } }, response => {
      const chunks: Buffer[] = []; response.on('data', chunk => chunks.push(Buffer.from(chunk))); response.on('error', reject); response.on('end', () => {
        try { const result = JSON.parse(Buffer.concat(chunks).toString()); assert.ok(response.statusCode! >= 200 && response.statusCode! < 300, `HTTP ${response.statusCode}`); resolve(result); } catch (error) { reject(error); }
      });
    }); call.on('error', reject); call.end(encoded);
  });
};
async function completed(scope: ThreadScope, count: number) {
  const deadline = Date.now() + 150000;
  while (Date.now() < deadline) {
    assert.deepEqual(errors, []);
    const thread = store.getThread(scope);
    const failure = thread.workerId ? store.checkpointFailure(store.workerEnrollment(thread.workerId).lease) : undefined;
    // needsCheckpoint with no active operation is normal during a save. Only a
    // persisted failure for this exact enrollment is a terminal observation.
    if (failure) {
      diagnostic('checkpoint-failed', { session: scopes.findIndex(value => value.threadId === scope.threadId), stage: failure.stage, code: failure.code });
      progress(); await saveDiagnostics();
      throw new PlatformError(failure.code, 'A persisted checkpoint failure prevents integration completion.');
    }
    const result = await request(`/v1/threads/${scope.threadId}/messages`);
    if (result.messages.filter((message: { status: string }) => message.status === 'completed').length === count) return result.messages as { status: string; output?: unknown }[];
    if (result.messages.some((message: { status: string }) => ['interrupted', 'failed'].includes(message.status))) throw new Error('Synthetic integration turn was interrupted');
    await new Promise(resolve => setTimeout(resolve, sessionCount === 11 ? 1000 : 100));
  }
  diagnostic('completion-deadline', { session: scopes.findIndex(value => value.threadId === scope.threadId), expectedCompleted: count }); progress();
  throw new PlatformError('OPERATION_TIMEOUT', 'Cross-service integration completion deadline exceeded');
}
const progressTimer = sessionCount === 11 ? setInterval(progress, 5000) : undefined; progressTimer?.unref();
try {
  phase = 'preparing-workers'; diagnostic('phase-start');
  for (let index = 1; index <= workerCount; index++) {
    const workerId = `fixture-${runId}-${index}`, network = `tee-${runId}-${index}`, root = path.join(directory, `worker-${index}`);
    await mkdir(root, { mode: 0o700 }); await docker(['network', 'create', '--internal', '--driver', 'bridge', network]); createdNetworks.add(network);
    const host = JSON.parse(await docker(['network', 'inspect', '--format', '{{json .IPAM.Config}}', network]))[0].Gateway as string;
    const port = await freePort(host), identity = identities[index]!;
    const destination = { origin: endpoint, verifierOrigin, ca, policy: policy(instance(0)), requestTimeoutMs: 120000 };
    const guest = await createWorkerBootstrap({ workerId, expectedInstanceId: instance(index), imageDigest, network, identity, certificatePath: identity.certificatePath, dstackEndpoint: '/synthetic-dstack.sock',
      paths: { registryRoot: path.join(root, 'registry'), stateRoot: path.join(root, 'state'), rpcJournalDirectory: path.join(root, 'rpc'), factoryJournalDirectory: path.join(root, 'factory'), checkpointRoot: path.join(root, 'snapshots') },
      connections: { authority: destination, packages: destination, storage: destination, gateway: destination }, relay: { host, port, origin: `http://${host}:${port}` },
      modelProfiles: { mock: { model: 'approved-model', contextTokens: 32768, outputTokens: 4096 } },
    }, { readInstanceId: async () => instance(index), attester: attester(instance(index)) });
    workers.set(workerId, { guest, root, network }); const origin = await listen(guest.server);
    store.pool.observeAccount([...workers.keys()], true, Date.now());
    const reserved = await store.pool.reserveWorker({ id: randomUUID(), requestId: randomUUID(), releaseId: release.id, now: Date.now(), maxLive: Math.max(10, workerCount + 1), desiredPipeline: workerCount, maxProvisioning: 3, maxInventoryAgeMs: 60000 });
    assert.ok(reserved); const booting = await store.pool.update(reserved.id, reserved.revision, { state: 'booting', workerId }); assert.ok(booting);
    const proof = await ReadinessProof.verify({ workerId, status: 'running', appId: 'aa'.repeat(20), instanceId: instance(index), origin }, release, { verifierOrigin, ca }, new AbortController().signal);
    assert.ok(await store.pool.markReady(booting.id, booting.revision, proof));
  }
  const manifest = 'apiVersion: tee-agents/v1\nname: fixture\nruntime: opencode@2.6.7\ninstructions: AGENT.md\nmodelProfile: mock\ninclude: [AGENT.md]\ntools: [shell, files]\n';
  const deployment = await request('/v1/deployments', 'POST', { format: 1, files: [
    { path: 'agent.yaml', content: Buffer.from(manifest).toString('base64'), executable: false },
    { path: 'AGENT.md', content: Buffer.from('PINNED_AGENT_INSTRUCTION_123: deterministic synthetic inference fixture.').toString('base64'), executable: false },
  ] });
  phase = 'admitting-sessions'; diagnostic('phase-start');
  for (let index = 0; index < sessionCount; index++) {
    const created = await request('/v1/threads', 'POST', { deploymentId: deployment.deploymentId }, `create-${index}`);
    const scope = { tenantId: 'fixture', threadId: created.threadId as string }; scopes.push(scope);
    await request(`/v1/threads/${scope.threadId}/resume`, 'POST');
    const worker = workers.get(store.getThread(scope).workerId!)!;
    await writeFile(path.join(worker.root, 'state', 'workspace', 'preserved.txt'), `saved workspace ${index}`);
  }
  phase = 'first-turns'; diagnostic('phase-start');
  await Promise.all(scopes.map((scope, index) => request(`/v1/threads/${scope.threadId}/messages`, 'POST', { text: `First synthetic turn ${index}.` }, `first-${index}`)));
  const firstResults = await Promise.all(scopes.map(scope => completed(scope, 1)));
  assert.ok(firstResults.every(messages => JSON.stringify(messages[0]!.output).includes('mock-adapter-ok'))); assert.equal(maxActiveThreads, sessionCount);
  phase = 'fresh-worker-recovery'; diagnostic('phase-start');
  const original = store.getThread(scopes[0]!).workerId;
  await request(`/v1/threads/${scopes[0]!.threadId}/suspend`, 'POST');
  await request(`/v1/threads/${scopes[0]!.threadId}/resume`, 'POST');
  const restored = store.getThread(scopes[0]!).workerId!; assert.notEqual(restored, original);
  assert.equal(await readFile(path.join(workers.get(restored)!.root, 'state', 'workspace', 'preserved.txt'), 'utf8'), 'saved workspace 0');
  phase = 'continuation'; diagnostic('phase-start');
  await request(`/v1/threads/${scopes[0]!.threadId}/messages`, 'POST', { text: 'Continue after fresh guest restoration.' }, 'continued');
  const continued = await completed(scopes[0]!, 2); assert.match(JSON.stringify(continued[1]!.output), /prior_user=true prior_assistant=true/);
  phase = 'deleting-threads'; diagnostic('phase-start');
  await Promise.all(scopes.map(scope => request(`/v1/threads/${scope.threadId}/suspend`, 'POST')));
  for (const scope of scopes) assert.equal((await request(`/v1/threads/${scope.threadId}`, 'DELETE')).status, 'deleted');
  assert.equal(requests.length, sessionCount + 1); assert.ok(requests.every(value => value.pinnedInstruction));
  const result = { status: 'passed', kind: 'local functional integration; synthetic attestation, inference and cloud provider; no live TEE, network-isolation or benchmark-readiness claim', imageDigest, targetSessions: sessionCount, parallelThreads: maxActiveThreads, freshWorkerRecovery: true, independentResticBackup: true, sourceAndCheckpointTransport: 'attestation-contract-checked mTLS with synthetic verifier', requests: requests.map(({ threadId: _id, ...value }) => value) };
  await writeFile(path.join(directory, 'result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ ...result, directory }, null, 2));
} catch (error) {
  diagnostic('failed', { code: finiteCode(error) }); progress(); await saveDiagnostics();
  await writeFile(path.join(directory, 'failure.json'), JSON.stringify({ code: finiteCode(error), phase, errors }, null, 2), { mode: 0o600 });
  throw new Error('Local platform integration failed; inspect finite diagnostics.');
} finally {
  if (progressTimer) clearInterval(progressTimer); loopDelay.disable(); phase = 'owned-cleanup'; diagnostic('phase-start');
  for (const scope of scopes) if (store.getThread(scope).status !== 'deleted') await control.runner.delete(scope).catch(() => undefined);
  await control.close().catch(() => undefined);
  for (const [workerId, worker] of workers) {
    await worker.guest.close().catch(() => undefined);
    const container = `guest-${createHash('sha256').update(workerId).digest('hex').slice(0, 48)}`;
    const owned = await runBoundedCommand('docker', ['--host=unix:///var/run/docker.sock', 'inspect', '--format', '{{index .Config.Labels "io.tee-agents.worker"}}', container], 30000);
    if (owned.code === 0 && owned.stdout.trim() === container) await runBoundedCommand('docker', ['--host=unix:///var/run/docker.sock', 'rm', '--force', container], 30000);
  }
  for (const network of createdNetworks) await runBoundedCommand('docker', ['--host=unix:///var/run/docker.sock', 'network', 'rm', network], 30000);
  store.close(); verifier.closeAllConnections(); await new Promise<void>(resolve => verifier.close(() => resolve()));
  await rm(certDirectory, { recursive: true, force: true });
  await saveDiagnostics();
}
