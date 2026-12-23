import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlStore } from '../../src/control/store.ts';
import { ThreadContentStore } from '../../src/control/content.ts';
import { FileCheckpointStore } from '../../src/storage/checkpoints.ts';
import type { Lease, OperationGuard, RuntimeVersion } from '../../src/core/contracts.ts';
import { invariant, PlatformError } from '../../src/core/errors.ts';
import { WorkerRpcService, sameRpcLease } from '../../src/worker/rpc.ts';
import type { WorkerRpcOptions, WorkerEnrollment } from '../../src/worker/rpc.ts';

const version: RuntimeVersion = { packageDigest: `sha256:${'a'.repeat(64)}`, imageDigest: `sha256:${'b'.repeat(64)}`, runtimeVersion: '2.6.7', stateFormat: 1 };
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tee-worker-rpc-'));
  let now = Date.now();
  const store = new ControlStore({ path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'local', clock: { now: () => now } });
  const scope = store.createThread('tenant', store.createDeployment('tenant', version, 'manifest'));
  store.registerReadyWorker({ workerId: 'worker-one', endpoint: 'http://127.0.0.1:4096', evidenceRef: 'fixture', validUntil: now + 60_000, mode: 'local' });
  const lease = store.allocate(scope, 60_000);
  const token = store.issueCapability(lease, 'worker', 60_000);
  const terminalToken = 'terminal-delete-test-only-capability';
  const content = new ThreadContentStore(join(directory, 'content'));
  const checkpoints = new FileCheckpointStore(join(directory, 'checkpoints'));
  const roots = [{ name: 'workspace' as const, directory: join(directory, 'workspace') }, { name: 'opencode-data' as const, directory: join(directory, 'data') }];
  for (const root of roots) await mkdir(root.directory);
  const events: string[] = []; let turns = 0;
  let hook: ((guard: OperationGuard) => Promise<void>) | undefined;
  const assertDeleted = async (given: Lease) => { invariant(sameRpcLease(given, lease) && store.authority.contains(given), 'DELETE_NOT_STARTED', 'Deletion is not authorized.'); };
  const options: WorkerRpcOptions = {
    workerId: lease.workerId, journalDirectory: join(directory, 'journal'), checkpoints,
    authorize: async (capability, action, given) => {
      if (action === 'delete' && capability === terminalToken) return assertDeleted(given);
      const verified = store.authenticateCapability(capability, 'worker');
      invariant(sameRpcLease(verified.lease, given), 'SCOPE_MISMATCH', 'Capability is bound to another lease.');
    },
    assertLease: async current => { store.assertLease(current); }, assertDeleted,
    assertEnrollment: async enrollment => {
      const approved = store.deploymentFor(enrollment.lease);
      invariant(enrollment.manifestRef === approved.manifestRef && (['packageDigest', 'imageDigest', 'runtimeVersion', 'stateFormat'] as const).every(key => enrollment.version[key] === approved.version[key]) && enrollment.checkpoint?.id === store.latestCheckpoint(enrollment.lease)?.id, 'ENROLLMENT_MISMATCH', 'Enrollment differs from the authoritative deployment.');
    },
    assertSuspended: async (current, checkpoint) => { const thread = store.getThread(current); invariant(thread.status === 'suspended' && thread.checkpointId === checkpoint.id && store.workerStatus(current.workerId) === 'destroy_pending', 'SUSPEND_REQUIRED', 'Authoritative suspension acknowledgment is absent.'); },
    createWorker: async () => ({ roots,
      runtime: {
        start: async () => { events.push('start'); },
        runTurn: async (_message, text, guard) => { turns++; events.push('turn'); await hook?.(guard); await guard.assertActive(); await writeFile(join(roots[0]!.directory, 'output.txt'), text); },
        quiesce: async () => { events.push('quiesce'); }, stop: async () => { events.push('stop'); },
      },
      collectOutput: async guard => { await guard.assertActive(); events.push('output'); return { text: 'synthetic-result' }; },
    }),
    recordOutput: async (current, id, output) => { events.push('record-output'); const blob = await content.put(current, Buffer.from(JSON.stringify(output))); store.recordOutput(current, id, blob.ref); },
    stopAssignedRuntime: async () => { events.push('stop-assigned-runtime'); },
    lifecycle: {
      beginCheckpoint: async current => { store.beginCheckpoint(current); },
      commitCheckpoint: async (current, ref) => { events.push('commit'); store.commitCheckpoint(current, ref); },
      finishSuspend: async (current, id) => { events.push('suspend'); store.finishSuspend(current, id); },
      recordWorkerDestroyed: async id => { events.push('destroyed'); store.recordWorkerDestroyed(id); },
      turnSettled: async (current, id, outcome) => { store.finishTurn(current, id, outcome.interrupted ? 'interrupted' : 'completed'); },
      checkpointFailed: async current => { store.checkpointFailed(current); },
    },
    deleteSession: async () => { events.push('delete-session'); for (const root of roots) await rm(root.directory, { recursive: true, force: true }); },
  };
  const services: WorkerRpcService[] = [];
  const service = (overrides: Partial<WorkerRpcOptions> = {}) => { const rpc = new WorkerRpcService({ ...options, ...overrides }); services.push(rpc); return rpc; };
  const enrollment: WorkerEnrollment = { operationId: 'enroll-one', lease, version, manifestRef: 'manifest' };
  t.after(async () => { for (const rpc of services) await rpc.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  return {
    directory, store, scope, lease, token, terminalToken, events, options, enrollment, service,
    get turns() { return turns; },
    turnHook(next: typeof hook) { hook = next; },
    advance(ms: number) { now += ms; store.expireLeases(); },
    async message(text = 'synthetic prompt') { const blob = await content.put(scope, Buffer.from(text)); store.acceptMessage(scope, `request-${turns}`, blob.digest, blob.ref); const claimed = store.nextMessage(lease)!; return { operationId: claimed.id, messageId: claimed.id, text, lease }; },
  };
}

test('worker RPC records output and checkpoint before returning; concurrent duplicate turns execute once', async t => {
  const f = await fixture(t); const rpc = f.service();
  assert.equal((await rpc.execute('enroll', f.enrollment, f.token)).status, 'ready');
  const entered = deferred(), release = deferred(); f.turnHook(async () => { entered.resolve(); await release.promise; });
  const message = await f.message(); const first = rpc.execute('turn', message, f.token); await entered.promise;
  const retry = rpc.execute('turn', message, f.token);
  await assert.rejects(rpc.execute('turn', { ...message, operationId: 'another', messageId: 'another' }, f.token), { code: 'WORKER_BUSY' });
  release.resolve(); const [one, two] = await Promise.all([first, retry]);
  assert.deepEqual(one, two); assert.equal(f.turns, 1); assert.equal(one.status, 'completed');
  assert.equal(one.checkpoint?.id, f.store.latestCheckpoint(f.scope)?.id);
  assert.deepEqual(one.output, { text: 'synthetic-result' });
  assert.ok(f.events.indexOf('record-output') < f.events.indexOf('commit'));
  assert.equal(f.store.messages(f.scope)[0]!.status, 'completed');
  await assert.rejects(rpc.execute('turn', { ...message, text: 'different' }, f.token), { code: 'IDEMPOTENCY_CONFLICT' });
});

test('persistent assignment cannot be rebound, and restart cannot claim a new ready runtime', async t => {
  const f = await fixture(t); const first = f.service(); await first.execute('enroll', f.enrollment, f.token);
  await assert.rejects(first.execute('enroll', { ...f.enrollment, operationId: 'new-enroll', lease: { ...f.lease, threadId: 'another-thread' } }, f.token), { code: 'SCOPE_MISMATCH' });
  await first.close(); const restarted = f.service();
  await assert.rejects(restarted.execute('enroll', f.enrollment, f.token), { code: 'RECOVERY_REQUIRED' });
  await assert.rejects(restarted.execute('enroll', { ...f.enrollment, operationId: 'new-enroll' }, f.token), { code: 'RECOVERY_REQUIRED' });
  assert.equal(f.events.filter(event => event === 'start').length, 1);
});

test('restarted worker can return an already committed receipt but never reruns it', async t => {
  const f = await fixture(t); const first = f.service(); await first.execute('enroll', f.enrollment, f.token);
  const message = await f.message(); const original = await first.execute('turn', message, f.token);
  await first.close(); const restarted = f.service();
  assert.deepEqual(await restarted.execute('turn', message, f.token), original); assert.equal(f.turns, 1);
});

test('lease expiry before response prevents output and commit', async t => {
  const f = await fixture(t); const rpc = f.service(); await rpc.execute('enroll', f.enrollment, f.token);
  const entered = deferred(), release = deferred(); f.turnHook(async () => { entered.resolve(); await release.promise; });
  const rejected = assert.rejects(rpc.execute('turn', await f.message(), f.token), { code: 'STALE_LEASE' });
  await entered.promise; f.advance(60_001); release.resolve(); await rejected;
  assert.equal(f.store.latestCheckpoint(f.scope), undefined); assert.equal(f.events.includes('record-output'), false);
  assert.equal(f.store.messages(f.scope)[0]!.status, 'interrupted');
});

test('cancellation stops the active runtime, marks work uncertain and never acknowledges a checkpoint', async t => {
  const f = await fixture(t); const rpc = f.service(); await rpc.execute('enroll', f.enrollment, f.token);
  const entered = deferred(); f.turnHook(async guard => { entered.resolve(); await new Promise<void>((_resolve, reject) => guard.signal.addEventListener('abort', () => reject(guard.signal.reason), { once: true })); });
  const message = await f.message(); const rejected = assert.rejects(rpc.execute('turn', message, f.token));
  await entered.promise; assert.equal((await rpc.execute('cancel', { operationId: 'cancel-one', lease: f.lease }, f.token)).status, 'cancelled'); await rejected;
  assert.ok(f.events.includes('stop')); assert.equal(f.events.includes('commit'), false);
  assert.equal(f.store.workerStatus(f.lease.workerId), 'quarantined');
  const renewedCapability = f.store.issueCapability(f.lease, 'worker', 10_000);
  await assert.rejects(rpc.execute('turn', message, renewedCapability), { code: 'OPERATION_UNCERTAIN' });
  assert.equal(f.turns, 1);
});

test('remote suspension returns a committed receipt and leaves infrastructure destruction to its controller', async t => {
  const f = await fixture(t); const rpc = f.service(); await rpc.execute('enroll', f.enrollment, f.token);
  const result = await rpc.execute('suspend', { operationId: 'suspend-one', lease: f.lease }, f.token);
  assert.equal(result.status, 'suspended'); assert.equal(result.checkpoint?.id, f.store.latestCheckpoint(f.scope)?.id);
  assert.equal(f.store.workerStatus(f.lease.workerId), 'destroy_pending');
  assert.equal(f.events.includes('destroyed'), false);
});

test('terminal delete requires a tombstone, cancels active work and only cleans the local session', async t => {
  const f = await fixture(t); const rpc = f.service(); await rpc.execute('enroll', f.enrollment, f.token);
  const request = { operationId: 'delete-one', lease: f.lease };
  await assert.rejects(rpc.execute('delete', request, f.terminalToken), { code: 'DELETE_NOT_STARTED' });
  const entered = deferred(); f.turnHook(async guard => { entered.resolve(); await new Promise<void>((_resolve, reject) => guard.signal.addEventListener('abort', () => reject(guard.signal.reason), { once: true })); });
  const rejected = assert.rejects(rpc.execute('turn', await f.message(), f.token)); await entered.promise;
  f.store.beginDeletion(f.scope);
  assert.equal((await rpc.execute('delete', request, f.terminalToken)).status, 'deleted'); await rejected;
  assert.equal(f.store.getThread(f.scope).status, 'deleting');
  assert.equal(f.store.workerStatus(f.lease.workerId), 'destroy_pending');
  assert.ok(f.events.includes('delete-session')); assert.equal(f.events.includes('commit'), false);
});

test('request bounds and wrong-worker scope fail before runtime creation', async t => {
  const f = await fixture(t); const rpc = f.service({ maxRequestBytes: 512 });
  await assert.rejects(rpc.execute('enroll', { ...f.enrollment, lease: { ...f.lease, workerId: 'other-worker' } }, f.token), { code: 'WRONG_WORKER' });
  await assert.rejects(rpc.execute('turn', { operationId: 'message', messageId: 'message', lease: f.lease, text: 'x'.repeat(1024) }, f.token), { code: 'RPC_REQUEST_LIMIT' });
  assert.equal(f.events.includes('start'), false);
});

test('enrollment must match authoritative deployment pins before assigning a runtime', async t => {
  const f = await fixture(t); const rpc = f.service();
  await assert.rejects(rpc.execute('enroll', { ...f.enrollment, manifestRef: 'different-package' }, f.token), { code: 'ENROLLMENT_MISMATCH' });
  assert.equal(f.events.includes('start'), false);
});

test('actual TLS RPC handler enrolls and returns a committed turn; plaintext handler refuses admission', async t => {
  const f = await fixture(t); const rpc = f.service();
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(f.directory, 'synthetic.key'), '-out', join(f.directory, 'synthetic.pem')], { stdio: 'ignore' });
  const cert = await readFile(join(f.directory, 'synthetic.pem')), key = await readFile(join(f.directory, 'synthetic.key'));
  const secured = https.createServer({ cert, key }, rpc.handler), plaintext = http.createServer(rpc.handler);
  for (const server of [secured, plaintext]) await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { for (const server of [secured, plaintext]) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } });
  const send = async (action: string, value: unknown): Promise<{ status: number; body: Record<string, unknown> }> => new Promise((resolve, reject) => {
    const request = https.request({ host: '127.0.0.1', port: (secured.address() as AddressInfo).port, path: `/v1/worker/${action}`, method: 'POST', ca: cert, headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json' } }, response => {
      let body = ''; response.on('data', chunk => { body += String(chunk); }); response.on('end', () => resolve({ status: response.statusCode!, body: JSON.parse(body) as Record<string, unknown> })); response.on('error', reject);
    }); request.on('error', reject); request.end(JSON.stringify(value));
  });
  assert.equal((await send('enroll', f.enrollment)).body.status, 'ready');
  const message = await f.message(); const result = await send('turn', message);
  assert.equal(result.status, 200); assert.equal(result.body.status, 'completed'); assert.equal(f.store.messages(f.scope)[0]!.status, 'completed');
  const refused = await fetch(`http://127.0.0.1:${(plaintext.address() as AddressInfo).port}/v1/worker/enroll`, { method: 'POST' });
  assert.equal(refused.status, 400); assert.equal((await refused.json() as { error: { code: string } }).error.code, 'TLS_REQUIRED');
});

test('deletion before enrollment permanently retires the worker across RPC-process restart', async t => {
  const f = await fixture(t); const first = f.service(); f.store.beginDeletion(f.scope);
  await first.execute('delete', { operationId: 'delete-unused', lease: f.lease }, f.terminalToken);
  await first.close();
  const restarted = f.service({ authorize: async () => {}, assertLease: async () => {} });
  await assert.rejects(restarted.execute('enroll', { ...f.enrollment, lease: { ...f.lease, threadId: 'another-thread', generation: 2 } }, f.token), { code: 'WORKER_SPENT' });
  await assert.rejects(restarted.execute('enroll', f.enrollment, f.token), { code: 'OPERATION_CANCELLED' });
  assert.equal(f.events.includes('start'), false); assert.ok(f.events.includes('stop-assigned-runtime'));
});

test('failure to verify the restarted process barrier prevents terminal cleanup acknowledgment', async t => {
  const f = await fixture(t); const first = f.service(); await first.execute('enroll', f.enrollment, f.token); await first.close();
  f.store.beginDeletion(f.scope);
  const restarted = f.service({ stopAssignedRuntime: async () => { throw new Error('process termination uncertain'); } });
  await assert.rejects(restarted.execute('delete', { operationId: 'delete-restarted', lease: f.lease }, f.terminalToken), /termination uncertain/);
  assert.equal(f.events.includes('delete-session'), false); assert.equal(f.store.getThread(f.scope).status, 'deleting');
});

test('worker RPC preserves the supervisor capture diagnostic through outer reasonless quarantine', async t => {
  const f = await fixture(t);
  const rpc = f.service({
    checkpoints: {
      capture: async () => { throw new PlatformError('CHECKPOINT_LINK', 'private workspace path must not be copied'); },
      restore: request => f.options.checkpoints.restore(request), removeThread: scope => f.options.checkpoints.removeThread(scope),
    },
    lifecycle: { ...f.options.lifecycle, checkpointFailed: async (lease, diagnostic) => { f.store.checkpointFailed(lease, diagnostic); } },
  });
  await rpc.execute('enroll', f.enrollment, f.token);
  const message = f.store.acceptMessage(f.scope, 'capture-failure-message', version.packageDigest, 'input'); f.store.nextMessage(f.lease);
  await assert.rejects(rpc.execute('turn', { operationId: message.id, messageId: message.id, text: 'synthetic input', lease: f.lease }, f.token), { code: 'CHECKPOINT_LINK' });
  const diagnostic = f.store.checkpointFailure(f.lease); assert(diagnostic);
  assert.deepEqual({ stage: diagnostic.stage, code: diagnostic.code }, { stage: 'capture', code: 'CHECKPOINT_LINK' });
  assert.equal(f.store.workerStatus(f.lease.workerId), 'quarantined'); assert.equal(f.store.latestCheckpoint(f.scope), undefined);
  assert.equal(f.turns, 1); assert.equal(f.events.includes('destroyed'), false); assert.equal(JSON.stringify(diagnostic).includes('private workspace'), false);
});
