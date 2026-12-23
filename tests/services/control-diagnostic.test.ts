import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:https';
import { PlatformError } from '../../src/core/errors.ts';
import { channelReportData } from '../../src/providers/attestation.ts';
import { createControlDiagnosticService } from '../../src/services/control-diagnostic.ts';
import { assertControlBootstrapHealth } from '../../src/services/control-health.ts';
import { ControlStartupProgress, controlStartupCode, controlStartupFailure, settleControlStartupCleanup, validateControlStartupFailure } from '../../src/services/control-startup-state.ts';

const receipt = { bootstrapId: 'synthetic-startup', environmentDigest: '12'.repeat(32), instanceId: '34'.repeat(20) };
let directory: string, cert: Buffer, key: Buffer;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'control-diagnostic-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem')], { stdio: 'ignore' });
  [cert, key] = await Promise.all(['cert.pem', 'key.pem'].map(file => readFile(join(directory, file)))) as [Buffer, Buffer];
});
after(async () => { await rm(directory, { recursive: true, force: true }); });

test('only fixed error codes and stages enter a receipt-bound diagnostic; health success remains incompatible', () => {
  const progress = new ControlStartupProgress(); progress.advance('market_discovery');
  const failure = controlStartupFailure(receipt, progress, new PlatformError('MARKET_UNAVAILABLE', 'synthetic-private-upstream-message'));
  assert(Object.isFrozen(failure)); assert.equal(failure.code, 'MARKET_UNAVAILABLE');
  assert.doesNotThrow(() => validateControlStartupFailure(failure, receipt));
  assert.throws(() => assertControlBootstrapHealth(failure, receipt), { code: 'CONTROL_BOOTSTRAP_OBSERVATION' });
  for (const error of [new Error('synthetic-secret'), new PlatformError('synthetic-secret-code', 'synthetic-secret-message'), { get code() { throw new Error('synthetic-secret-getter'); } }, { cause: { code: 'MARKET_UNAVAILABLE' }, message: 'synthetic-secret' }]) assert.equal(controlStartupCode(error), 'STARTUP_FAILED');
  for (const changed of [{ stage: 'synthetic-secret' }, { code: 'synthetic-secret' }, { credentials: 'synthetic-secret' }, { environmentDigest: '56'.repeat(32) }, { diagnosticEligible: 'true' }]) assert.throws(() => validateControlStartupFailure({ ...failure, ...changed }, receipt));
  assert.throws(() => progress.advance('synthetic-secret' as never));
  assert(!JSON.stringify(failure).includes('synthetic-private'));
});

test('cleanup rejection or timeout and any prior admission remain ineligible', async () => {
  const progress = new ControlStartupProgress(); progress.resourcesAcquired(); assert.equal(progress.diagnosticEligible, false);
  let closures = 0;
  assert.equal(await settleControlStartupCleanup([() => { closures++; throw new Error('synthetic-private-error'); }, async () => { closures++; }], 1000), 'rejected');
  assert.equal(closures, 2); assert.equal(progress.diagnosticEligible, false);
  assert.equal(await settleControlStartupCleanup([() => new Promise(() => {})], 10), 'timeout');
  assert.equal(progress.diagnosticEligible, false);
  assert.equal(await settleControlStartupCleanup([async () => undefined], 1000), 'complete'); progress.cleanupConfirmed(); assert.equal(progress.diagnosticEligible, true);
  let persisted = false; progress.admissionFence(async () => { persisted = true; }); await progress.beforeAdmission(); assert(persisted); progress.cleanupConfirmed(); assert.equal(progress.diagnosticEligible, false);
  const refused = new ControlStartupProgress(); refused.admissionFence(async () => { throw new Error('synthetic-publication-failure'); });
  await assert.rejects(refused.beforeAdmission()); assert.equal(refused.diagnosticEligible, false);
  const partial = new ControlStartupProgress(); partial.resourcesAcquired();
  assert.throws(() => partial.construct(() => { throw new Error('synthetic-partial-resource'); }));
  partial.cleanupConfirmed(); assert.equal(partial.diagnosticEligible, false);
  assert.equal(partial.construct(() => 'another-returned-resource'), 'another-returned-resource'); assert.equal(partial.diagnosticEligible, false);
});

test('real local TLS serves only health503 and synthetic nonce-bound evidence, never control routes', async t => {
  const progress = new ControlStartupProgress(); progress.advance('market_discovery');
  const failure = controlStartupFailure(receipt, progress, new PlatformError('MARKET_COMPATIBILITY', 'synthetic-private-catalog'));
  const attestations: Buffer[] = [];
  const service = createControlDiagnosticService({ identity: { cert, key }, certificatePath: join(directory, 'cert.pem'), dstackEndpoint: '/synthetic/dstack.sock', failure }, { async attest(data) { attestations.push(data); return { attestation: Buffer.from('synthetic-only') }; } });
  await new Promise<void>(resolve => service.server.listen(0, '127.0.0.1', resolve)); t.after(() => service.close());
  const address = service.server.address(); assert(address && typeof address !== 'string');
  const port = address.port;
  async function get(path: string, method = 'GET', body?: string) {
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method, ca: cert, agent: false, ...(body ? { headers: { 'content-length': Buffer.byteLength(body) } } : {}) }, response => {
        let value = ''; response.on('data', chunk => { value += String(chunk); }); response.on('end', () => resolve({ status: response.statusCode!, body: value }));
      }); req.once('error', reject); req.end(body);
    });
  }
  const health = await get('/v1/health'); assert.equal(health.status, 503); assert.deepEqual(JSON.parse(health.body), failure);
  assert(!health.body.includes('synthetic-private')); assert.equal(service.server.maxConnections, 8); assert.equal(service.server.requestTimeout, 10000);
  const nonce = 'ab'.repeat(32), evidence = await get('/v1/attestation?nonce=' + nonce); assert.equal(evidence.status, 200);
  assert.deepEqual(attestations, [channelReportData(Buffer.from(nonce, 'hex'), new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' }))]);
  for (const path of ['/v1/threads', '/v1/operator/pool', '/v1/worker-authority/authorize', '/v1/chat/completions', '/mcp', '/v1/worker-package', '/v1/health?expand=credentials']) {
    const response = await get(path); assert.equal(response.status, 503); assert.deepEqual(JSON.parse(response.body), { error: { code: 'CONTROL_STARTUP_FAILED' } });
  }
  assert.equal((await get('/v1/health', 'POST', 'synthetic-private-input')).status, 503);
  assert.equal((await get('/v1/attestation?nonce=invalid')).status, 400);
  assert.equal(attestations.length, 1);
});

test('ineligible cleanup and expanded failure records are rejected before creating a listener', () => {
  const progress = new ControlStartupProgress(); progress.resourcesAcquired();
  const failure = controlStartupFailure(receipt, progress, new Error('synthetic-secret'));
  assert.throws(() => createControlDiagnosticService({ identity: { cert, key }, certificatePath: '/unused', dstackEndpoint: '/unused', failure }), { code: 'CONTROL_STARTUP_RECORD' });
});
