import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, request } from 'node:https';
import { createServer } from 'node:net';
import { PlatformError } from '../../src/core/errors.ts';
import { channelReportData } from '../../src/providers/attestation.ts';
import { closeTrustedServer, createTrustedTlsServer } from '../../src/services/tls.ts';
import { startWorkerWithDiagnostics, validateWorkerStartupStatus, workerStartupCode } from '../../src/services/worker-startup.ts';

const receipt = { workerId: 'test-worker', bootstrapId: 'test-bootstrap', environmentDigest: '12'.repeat(32), instanceId: '34'.repeat(20), imageDigest: `sha256:${'56'.repeat(32)}` };
let directory: string, cert: Buffer, key: Buffer;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'worker-diagnostic-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem')], { stdio: 'ignore' });
  [cert, key] = await Promise.all(['cert.pem', 'key.pem'].map(file => readFile(join(directory, file)))) as [Buffer, Buffer];
});
after(async () => rm(directory, { recursive: true, force: true }));
const syntheticAttester = { async attest() { return { attestation: Buffer.from('synthetic-only') }; } };
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
async function unusedPort(): Promise<number> {
  const server = createServer(); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  await new Promise<void>(resolve => server.close(() => resolve())); return address.port;
}
function get(port: number, path = '/v1/health', agent?: Agent, method = 'GET', body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, ca: cert, agent: agent ?? false, method, ...(body ? { headers: { 'content-length': Buffer.byteLength(body) } } : {}) }, response => {
      let value = ''; response.on('data', chunk => { value += String(chunk); }); response.on('end', () => resolve({ status: response.statusCode!, body: value }));
    }); req.once('error', reject); req.end(body);
  });
}
function config(port: number) { return { receipt, identity: { cert, key }, certificatePath: join(directory, 'cert.pem'), dstackEndpoint: '/synthetic/dstack.sock', port, host: '127.0.0.1', signal: new AbortController().signal }; }

test('startup records accept only exact receipt, finite stage and code, and never an error message', () => {
  const status = { schema: 'tee-agents/worker-startup@1', ...receipt, stage: 'runtime_image', state: 'starting', code: null };
  assert(Object.isFrozen(validateWorkerStartupStatus(status, receipt)));
  for (const change of [{ workerId: 'other-worker' }, { bootstrapId: 'other-bootstrap' }, { environmentDigest: '78'.repeat(32) }, { instanceId: '78'.repeat(20) }, { imageDigest: `sha256:${'78'.repeat(32)}` }, { stage: 'private-value' }, { state: 'ready' }, { code: 'RUNTIME_IMAGE' }, { message: 'private-value' }, { state: 'failed', code: 'private-value' }]) {
    assert.throws(() => validateWorkerStartupStatus({ ...status, ...change }, receipt), { code: 'WORKER_STARTUP_RECORD' });
  }
  for (const error of [new Error('private-value'), { code: 'private-value' }, { get code() { throw new Error('private-value'); } }, { cause: { code: 'RUNTIME_IMAGE' } }]) assert.equal(workerStartupCode(error), 'STARTUP_FAILED');
  assert.equal(workerStartupCode(new PlatformError('RUNTIME_BOUNDARY_TIMEOUT', 'private-value')), 'RUNTIME_BOUNDARY_TIMEOUT');
});

test('actual TLS reports each startup stage as503, binds synthetic evidence, then fully hands off the port', async t => {
  const port = await unusedPort(), pull = deferred(), entered = deferred();
  const attestations: Buffer[] = [], stages: string[] = [];
  const agent = new Agent({ keepAlive: true }); t.after(() => agent.destroy());
  let closed = 0;
  const worker = createTrustedTlsServer({ identity: { cert, key }, handler: (_req, response) => response.writeHead(200).end('synthetic-worker') });
  const readStage = async (stage: string) => {
    const response = await get(port, '/v1/health', agent); assert.equal(response.status, 503);
    const status = validateWorkerStartupStatus(JSON.parse(response.body), receipt); assert.equal(status.state, 'starting'); assert.equal(status.stage, stage); stages.push(status.stage);
    assert.equal('browserReady' in status, false); assert.equal('everAssigned' in status, false);
  };
  const running = startWorkerWithDiagnostics({ ...config(port), pullImage: async () => { entered.resolve(); await pull.promise; },
    checkNetwork: () => readStage('network_boundary'),
    createWorker: async () => { await readStage('runtime_services'); return { server: worker, close: async () => { closed++; await closeTrustedServer(worker, async () => undefined); } }; },
  }, { async attest(data) { attestations.push(data); return { attestation: Buffer.from('synthetic-only') }; } });
  t.after(async () => { pull.resolve(); const handle = await running; await handle.close(); });
  await entered.promise; await readStage('runtime_image');
  const nonce = 'ab'.repeat(32);
  assert.equal((await get(port, '/v1/attestation?nonce=' + nonce)).status, 200);
  assert.deepEqual(attestations, [channelReportData(Buffer.from(nonce, 'hex'), new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' }))]);
  for (const path of ['/v1/enroll', '/v1/turn', '/v1/worker-authority/authorize', '/mcp', '/v1/health?expand=credentials']) {
    const response = await get(port, path); assert.equal(response.status, 503); assert.deepEqual(JSON.parse(response.body), { error: { code: 'WORKER_STARTING' } });
  }
  assert.equal((await get(port, '/v1/health', undefined, 'POST', 'private-value')).status, 503);
  assert.equal((await get(port, '/v1/attestation?nonce=invalid')).status, 400);
  pull.resolve(); const handle = await running; assert.equal(handle.ready, true);
  assert.deepEqual(stages, ['runtime_image', 'network_boundary', 'runtime_services']);
  assert.deepEqual(await get(port), { status: 200, body: 'synthetic-worker' });
  await Promise.all([handle.close(), handle.close()]); assert.equal(closed, 1);
});

for (const stage of ['runtime_image', 'network_boundary', 'runtime_services'] as const) test(`failure at ${stage} remains503 without retry or later effects`, async t => {
  const port = await unusedPort(), effects: string[] = [];
  const step = async (value: string) => { effects.push(value); if (value === stage) throw new PlatformError('RUNTIME_IMAGE', 'private-output-never-exported'); };
  const handle = await startWorkerWithDiagnostics({ ...config(port), pullImage: () => step('runtime_image'), checkNetwork: () => step('network_boundary'),
    createWorker: async () => { await step('runtime_services'); throw new Error('unreachable'); },
  }, syntheticAttester);
  t.after(() => handle.close()); assert.equal(handle.ready, false);
  for (let i = 0; i < 2; i++) {
    const response = await get(port); assert.equal(response.status, 503);
    const status = validateWorkerStartupStatus(JSON.parse(response.body), receipt); assert.equal(status.state, 'failed'); assert.equal(status.stage, stage); assert.equal(status.code, 'RUNTIME_IMAGE'); assert(!response.body.includes('private-output'));
  }
  assert.deepEqual(effects, ['runtime_image', 'network_boundary', 'runtime_services'].slice(0, ['runtime_image', 'network_boundary', 'runtime_services'].indexOf(stage) + 1));
});

test('shutdown during image loading stops later stages and closes the diagnostic listener', async () => {
  const port = await unusedPort(), controller = new AbortController(); let later = false;
  await assert.rejects(startWorkerWithDiagnostics({ ...config(port), signal: controller.signal,
    pullImage: async () => { assert.equal((await get(port)).status, 503); controller.abort(); },
    checkNetwork: async () => { later = true; }, createWorker: async () => { later = true; throw new Error('unreachable'); },
  }, syntheticAttester), { name: 'AbortError' });
  assert.equal(later, false); await assert.rejects(get(port), { code: 'ECONNREFUSED' });
});

test('shutdown after construction closes the unexposed worker and never admits on its port', async () => {
  const port = await unusedPort(), controller = new AbortController(); let closed = 0;
  const server = createTrustedTlsServer({ identity: { cert, key }, handler: () => assert.fail('must never admit') });
  await assert.rejects(startWorkerWithDiagnostics({ ...config(port), signal: controller.signal, pullImage: async () => undefined, checkNetwork: async () => undefined,
    createWorker: async () => { controller.abort(); return { server, close: async () => { assert.equal(server.listening, false); closed++; } }; },
  }, syntheticAttester), { name: 'AbortError' });
  assert.equal(closed, 1); await assert.rejects(get(port), { code: 'ECONNREFUSED' });
});
