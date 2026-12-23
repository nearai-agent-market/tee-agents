import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import type { TLSSocket } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { appraiseEvidence, channelReportData, DstackVerifier, type AttestationPolicy } from '../../src/providers/attestation.ts';
import { connectVerifiedDestination } from '../../src/providers/channel.ts';
import { createEvidenceHandler } from '../../src/providers/evidence.ts';

const policy: AttestationPolicy = { releases: [{ appId: 'aa'.repeat(20), composeHash: 'bb'.repeat(32), osImageHash: 'cc'.repeat(32), keyProviderId: 'dd'.repeat(32), minimumAppEpoch: 1 }], expectedInstanceId: 'ee'.repeat(20), allowedAdvisoryIds: [] };
let temporary: string;
let cert: Buffer;
let key: Buffer;
let otherCert: Buffer;
let otherKey: Buffer;
before(async () => {
  temporary = await mkdtemp(join(tmpdir(), 'tee-provider-test-'));
  for (const name of ['first', 'second']) execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(temporary, name + '.key'), '-out', join(temporary, name + '.pem')], { stdio: 'ignore' });
  [cert, key, otherCert, otherKey] = await Promise.all(['first.pem', 'first.key', 'second.pem', 'second.key'].map(file => readFile(join(temporary, file)))) as [Buffer, Buffer, Buffer, Buffer];
});
after(async () => { await rm(temporary, { recursive: true, force: true }); });

function verdict(data: Buffer) {
  return { is_valid: true, details: { quote_verified: true, event_log_verified: true, os_image_hash_verified: true, os_image_is_dev: false, tee_variant: 'dstack-tdx', report_data: data.toString('hex'), tcb_status: 'UpToDate', advisory_ids: [] as string[], app_epoch: 1, key_provider: { name: 'kms', id: 'dd'.repeat(32) }, app_info: { app_id: 'aa'.repeat(20), instance_id: 'ee'.repeat(20), compose_hash: 'bb'.repeat(32), os_image_hash: 'cc'.repeat(32) } } };
}
async function listen(server: http.Server | https.Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `${server instanceof https.Server ? 'https' : 'http'}://127.0.0.1:${address.port}`;
}
async function stop(server: http.Server | https.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
async function fixture(options: { mutate?: (value: ReturnType<typeof verdict>) => void; verifierDelay?: number; wrongPublicKey?: boolean; redirect?: boolean; clientCertificate?: boolean } = {}) {
  const received: { path: string; auth: string | undefined; body: string; clientSpki?: string }[] = [];
  const nonces: string[] = [];
  const spki = new X509Certificate(options.wrongPublicKey ? otherCert : cert).publicKey.export({ type: 'spki', format: 'der' });
  const target = https.createServer({ cert, key, ...(options.clientCertificate ? { requestCert: true, rejectUnauthorized: false } : {}) }, async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const peer = (request.socket as TLSSocket).getPeerCertificate();
    const clientSpki = peer.raw ? createHash('sha256').update(new X509Certificate(peer.raw).publicKey.export({ type: 'spki', format: 'der' })).digest('hex') : undefined;
    received.push({ path: request.url ?? '', auth: request.headers.authorization, body, ...(clientSpki ? { clientSpki } : {}) });
    const url = new URL(request.url ?? '/', 'https://worker.invalid');
    if (url.pathname === '/v1/attestation') {
      const nonce = url.searchParams.get('nonce')!;
      nonces.push(nonce);
      const result = verdict(channelReportData(Buffer.from(nonce, 'hex'), spki));
      options.mutate?.(result);
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ attestation: Buffer.from(JSON.stringify(result)).toString('hex') }));
    } else if (options.redirect) response.writeHead(302, { location: 'https://example.com/steal' }).end();
    else response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  const verifier = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const { attestation } = JSON.parse(body) as { attestation: string };
    if (options.verifierDelay) await sleep(options.verifierDelay);
    response.writeHead(200, { 'content-type': 'application/json' }).end(Buffer.from(attestation, 'hex'));
  });
  const origin = await listen(target);
  const verifierOrigin = await listen(verifier);
  return { target, received, nonces, options: { origin, verifierOrigin, policy, ca: [cert, otherCert] }, async close() { await Promise.all([stop(target), stop(verifier)]); } };
}

test('real TLS evidence preflight sends no auth or source; sensitive request uses verified connection', async () => {
  const f = await fixture();
  try {
    const destination = await connectVerifiedDestination(f.options);
    assert.equal(f.received.length, 1);
    assert.equal(f.received[0]!.auth, undefined);
    assert.equal(f.received[0]!.body, '');
    assert.equal(destination.identity.instanceId, policy.expectedInstanceId);
    const response = await destination.request('/upload', { method: 'POST', headers: { authorization: 'Bearer test-only' }, body: 'private source' });
    assert.equal(response.status, 200);
    assert.equal(f.received[1]!.body, 'private source');
    assert.equal(f.received[1]!.auth, 'Bearer test-only');
    await connectVerifiedDestination(f.options);
    assert.notEqual(f.nonces[0], f.nonces[1]);
    destination.close();
    await assert.rejects(destination.request('/upload', { body: 'must not send' }), /Reverify/);
  } finally { await f.close(); }
});

test('mutual TLS identity is withheld until evidence passes and copied before async verification', async () => {
  const f = await fixture({ clientCertificate: true });
  const identity = { cert: Buffer.from(otherCert), key: Buffer.from(otherKey) };
  try {
    const connected = connectVerifiedDestination({ ...f.options, clientIdentity: identity });
    identity.cert.fill(0); identity.key.fill(0);
    const destination = await connected;
    assert.equal(f.received.length, 1);
    assert.equal(f.received[0]!.clientSpki, undefined);
    await destination.request('/protected-callback', { method: 'POST', body: 'private checkpoint metadata' });
    const expected = createHash('sha256').update(new X509Certificate(otherCert).publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
    assert.equal(f.received[1]!.clientSpki, expected);
    assert.equal(f.received[1]!.body, 'private checkpoint metadata');
    destination.close();
  } finally { await f.close(); }
});

test('failed attestation never receives a configured client certificate', async () => {
  const f = await fixture({ clientCertificate: true, mutate: value => { value.is_valid = false; } });
  try {
    await assert.rejects(connectVerifiedDestination({ ...f.options, clientIdentity: { cert: otherCert, key: otherKey } }));
    assert.equal(f.received.length, 1);
    assert.equal(f.received[0]!.clientSpki, undefined);
  } finally { await f.close(); }
});

test('mismatched client identity fails with a bounded error before network I/O', async () => {
  const f = await fixture({ clientCertificate: true });
  try {
    await assert.rejects(connectVerifiedDestination({ ...f.options, clientIdentity: { cert, key: otherKey } }), { code: 'CLIENT_IDENTITY_INVALID' });
    assert.equal(f.received.length, 0);
  } finally { await f.close(); }
});

for (const [name, mutate] of [
  ['hardware verdict', (r: ReturnType<typeof verdict>) => { r.is_valid = false; }],
  ['TCB', (r: ReturnType<typeof verdict>) => { r.details.tcb_status = 'OutOfDate'; }],
  ['OS evidence', (r: ReturnType<typeof verdict>) => { r.details.os_image_hash_verified = false; }],
  ['development OS', (r: ReturnType<typeof verdict>) => { r.details.os_image_is_dev = true; }],
  ['unknown release', (r: ReturnType<typeof verdict>) => { r.details.app_info.compose_hash = 'ff'.repeat(32); }],
  ['another instance', (r: ReturnType<typeof verdict>) => { r.details.app_info.instance_id = 'ff'.repeat(20); }],
  ['stale nonce', (r: ReturnType<typeof verdict>) => { r.details.report_data = '00'.repeat(64); }],
  ['unknown advisory', (r: ReturnType<typeof verdict>) => { r.details.advisory_ids = ['unapproved']; }],
] as const) test(`rejects ${name} before any authentication or payload`, async () => {
  const f = await fixture({ mutate });
  try {
    await assert.rejects(connectVerifiedDestination(f.options));
    assert.equal(f.received.length, 1);
    assert.equal(f.received[0]!.auth, undefined);
    assert.equal(f.received[0]!.body, '');
  } finally { await f.close(); }
});

test('rejects quote for a different key even when envelope is from a trusted CA', async () => {
  const f = await fixture({ wrongPublicKey: true });
  try { await assert.rejects(connectVerifiedDestination(f.options), /challenge and TLS key/); }
  finally { await f.close(); }
});

test('a later TLS key change prevents the HTTP request reaching the server', async () => {
  const f = await fixture();
  try {
    const destination = await connectVerifiedDestination(f.options);
    f.target.setSecureContext({ cert: otherCert, key: otherKey });
    await assert.rejects(destination.request('/upload', { method: 'POST', headers: { authorization: 'Bearer test-only' }, body: 'never delivered' }), /TLS key changed/);
    assert.equal(f.received.length, 1);
  } finally { await f.close(); }
});

test('rejects cross-origin paths, header overrides and redirects', async () => {
  const f = await fixture({ redirect: true });
  try {
    const destination = await connectVerifiedDestination(f.options);
    for (const path of ['//example.com/upload', 'https://example.com/upload', '/\\example.com/upload']) await assert.rejects(destination.request(path), /verified origin/);
    await assert.rejects(destination.request('/upload', { headers: { Host: 'example.com' } }), /transport-controlled/);
    assert.equal(f.received.length, 1);
    await assert.rejects(destination.request('/redirect'), /Redirects/);
    assert.equal(f.received.length, 2);
  } finally { await f.close(); }
});

test('identity expiry and a verifier timeout both prevent authenticated requests', async () => {
  const f = await fixture();
  try {
    const destination = await connectVerifiedDestination({ ...f.options, identityLifetimeMs: 5 });
    await sleep(15);
    await assert.rejects(destination.request('/upload', { body: 'never delivered' }), /Reverify/);
    assert.equal(f.received.length, 1);
  } finally { await f.close(); }
  const delayed = await fixture({ verifierDelay: 200 });
  try { await assert.rejects(connectVerifiedDestination({ ...delayed.options, evidenceTimeoutMs: 50 })); assert.equal(delayed.received.every(r => !r.auth && !r.body), true); }
  finally { await delayed.close(); }
});

test('empty release policy and arbitrary plaintext verifier URLs are rejected', async () => {
  assert.throws(() => appraiseEvidence({}, Buffer.alloc(64), { releases: [], allowedAdvisoryIds: [] }), /reviewed release/);
  assert.throws(() => new DstackVerifier('http://untrusted.example'), /local verifier/);
  assert.throws(() => new DstackVerifier('https://user:pass@verifier.example'), /fixed origin/);
});

test('worker evidence handler accepts only a nonce and binds the configured certificate', async () => {
  const reports: Buffer[] = [];
  assert.throws(() => createEvidenceHandler({ certificatePath: join(temporary, 'first.pem'), dstackEndpoint: 'http://remote.invalid' }), /local dstack Unix socket/);
  const handler = createEvidenceHandler({ certificatePath: join(temporary, 'first.pem') }, { async attest(data) { reports.push(data); return { attestation: Buffer.from('abcd', 'hex') }; } });
  const server = http.createServer((request, response) => { void handler(request, response); });
  const origin = await listen(server);
  try {
    assert.equal((await fetch(origin + '/v1/attestation?nonce=' + '12'.repeat(32) + '&spki=attacker')).status, 400);
    assert.equal((await fetch(origin + '/v1/attestation?nonce=short')).status, 400);
    assert.equal(reports.length, 0);
    const response = await fetch(origin + '/v1/attestation?nonce=' + '12'.repeat(32));
    assert.deepEqual(await response.json(), { attestation: 'abcd' });
    const spki = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' });
    assert.equal(reports[0]!.toString('hex'), '12'.repeat(32) + createHash('sha256').update(spki).digest('hex'));
  } finally { await stop(server); }
});

function signalGate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

// Generated extension by gstack ship coverage audit.
// Value: protects=subsequent protected requests use the renewed destination and close fences it;
// fails_when=cached renewal is ignored or requests survive destination close;
// why_new=original rotation test sends one request only; seam=none;
// no_claim=live TEE validation (local TLS and fixture verifier).
for (const mode of ['valid', 'wrong-instance', 'unknown-mutation'] as const) test(`control key rotation: ${mode}`, async () => {
  let changed = false, uploads = 0;
  const preflightAuth: (string | undefined)[] = [];
  const handler = createEvidenceHandler({ certificatePath: join(temporary, 'first.pem') }, {
    async attest(data) {
      const value = verdict(data);
      if (changed && mode === 'wrong-instance') value.details.app_info.instance_id = 'ff'.repeat(20);
      return { attestation: Buffer.from(JSON.stringify(value)) };
    },
  });
  const server = https.createServer({ cert, key }, (request, response) => {
    void (async () => {
      if (request.url?.startsWith('/v1/attestation')) preflightAuth.push(request.headers.authorization);
      if (await handler(request, response)) return;
      uploads++;
      for await (const _chunk of request) { /* Consume the one protected request. */ }
      if (mode === 'unknown-mutation') response.destroy();
      else response.end('stored');
    })();
  });
  const verifier = http.createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    response.writeHead(200, { 'content-type': 'application/json' }).end(Buffer.from(JSON.parse(body).attestation, 'hex'));
  });
  const origin = await listen(server), verifierOrigin = await listen(verifier);
  try {
    const destination = await connectVerifiedDestination({ origin, verifierOrigin, policy, ca: [cert, otherCert], renewControlIdentity: true });
    assert.equal(destination.certificateExpiresAt, Date.parse(new X509Certificate(cert).validTo));
    server.setSecureContext({ cert: otherCert, key: otherKey }); changed = true;
    const request = () => destination.request('/upload', { method: 'POST', headers: { authorization: 'Bearer fixture-only' }, body: 'fixture' });
    if (mode === 'valid') assert.equal(await (await request()).text(), 'stored');
    else await assert.rejects(request);
    assert.equal(uploads, mode === 'wrong-instance' ? 0 : 1, 'No replay after an unknown HTTP outcome');
    if (mode === 'valid') {
      assert.equal(await (await request()).text(), 'stored');
      assert.equal(uploads, 2);
    }
    assert.deepEqual(preflightAuth, [undefined, undefined], 'Both initial and renewed evidence requests withhold credentials');
    destination.close();
    await assert.rejects(request, { code: 'IDENTITY_EXPIRED' });
  } finally { await Promise.all([stop(server), stop(verifier)]); }
});

// Generated by gstack ship coverage audit.
// Value: protects=control renewal requires explicit boolean opt-in and exact instance;
// fails_when=invalid renewal policy reaches the network; why_new=rotation fixtures provide valid policy;
// seam=none; no_claim=live attestation acceptance (local fixture endpoint).
test('renewal rejects malformed opt-in and missing exact instance before network access', async () => {
  const f = await fixture();
  try {
    for (const renewControlIdentity of [null, 1, 'true', {}]) {
      await assert.rejects(connectVerifiedDestination({ ...f.options, renewControlIdentity } as unknown as Parameters<typeof connectVerifiedDestination>[0]), { code: 'INVALID_ORIGIN' });
    }
    const { expectedInstanceId: _instance, ...unbound } = policy;
    await assert.rejects(connectVerifiedDestination({ ...f.options, policy: unbound, renewControlIdentity: true }), { code: 'WRONG_INSTANCE' });
    assert.deepEqual(f.received, []);
  } finally { await f.close(); }
});

test('attestation on a keep-alive connection uses its negotiated certificate after listener rotation', async () => {
  const reports: Buffer[] = [];
  const handler = createEvidenceHandler({ certificatePath: join(temporary, 'first.pem') }, {
    async attest(data) { reports.push(data); return { attestation: Buffer.from('abcd', 'hex') }; },
  });
  const server = https.createServer({ cert, key }, (request, response) => { void handler(request, response); });
  const origin = await listen(server);
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1, ca: [cert, otherCert] });
  const call = () => new Promise<void>((resolve, reject) => {
    const request = https.get(origin + '/v1/attestation?nonce=' + '12'.repeat(32), { agent }, response => { response.resume(); response.once('end', resolve); });
    request.once('error', reject);
  });
  try {
    await call(); server.setSecureContext({ cert: otherCert, key: otherKey }); await call();
    assert.deepEqual(reports[0], reports[1]);
    agent.destroy(); await call();
    assert.notDeepEqual(reports[1], reports[2]);
  } finally { agent.destroy(); await stop(server); }
});

test('eleven simultaneous TLS clients obtain distinct verified evidence with four quote slots', async () => {
  let active = 0, peak = 0, received = 0;
  const allReceived = signalGate(), firstFour = signalGate(), release = signalGate();
  const reports: string[] = [];
  const handler = createEvidenceHandler({ certificatePath: join(temporary, 'first.pem'), maxConcurrent: 4, maxQueued: 16, queueTimeoutMs: 5000 }, {
    async attest(data) {
      active++; peak = Math.max(peak, active); reports.push(data.toString('hex'));
      if (reports.length === 4) firstFour.resolve();
      try { await release.promise; return { attestation: Buffer.from(JSON.stringify(verdict(data))) }; }
      finally { active--; }
    },
  });
  const target = https.createServer({ cert, key }, (request, response) => {
    void handler(request, response);
    if (++received === 11) allReceived.resolve();
  });
  const verifier = http.createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    response.writeHead(200, { 'content-type': 'application/json' }).end(Buffer.from(JSON.parse(body).attestation, 'hex'));
  });
  const origin = await listen(target), verifierOrigin = await listen(verifier);
  try {
    const pending = Promise.allSettled(Array.from({ length: 11 }, () => connectVerifiedDestination({ origin, verifierOrigin, policy, ca: cert })));
    await Promise.all([allReceived.promise, firstFour.promise]); release.resolve();
    const results = await pending;
    for (const result of results) if (result.status === 'fulfilled') result.value.close();
    assert.equal(results.every(result => result.status === 'fulfilled' && result.value.identity.instanceId === policy.expectedInstanceId), true);
    assert.equal(peak, 4); assert.equal(active, 0); assert.equal(reports.length, 11); assert.equal(new Set(reports).size, 11);
  } finally { release.resolve(); await Promise.all([stop(target), stop(verifier)]); }
});

test('attestation queue is bounded and disconnect removes a waiter without generating its quote', async () => {
  const entered = signalGate(), release = signalGate(), queued = signalGate(), disconnected = signalGate();
  let calls = 0;
  const handler = createEvidenceHandler({ certificatePath: join(temporary, 'first.pem'), maxConcurrent: 1, maxQueued: 1 }, {
    async attest() { calls++; if (calls === 1) { entered.resolve(); await release.promise; } return { attestation: Buffer.from('abcd', 'hex') }; },
  });
  const server = http.createServer((request, response) => {
    if (request.url?.includes('22'.repeat(32))) response.once('close', disconnected.resolve);
    void handler(request, response);
    if (request.url?.includes('22'.repeat(32))) queued.resolve();
  });
  const origin = await listen(server), url = (nonce: string) => origin + '/v1/attestation?nonce=' + nonce.repeat(32);
  const controller = new AbortController();
  try {
    const first = fetch(url('11')); await entered.promise;
    const cancelled = assert.rejects(fetch(url('22'), { signal: controller.signal })); await queued.promise;
    assert.equal((await fetch(url('33'))).status, 429);
    controller.abort(); await cancelled; await disconnected.promise;
    const next = fetch(url('44')); release.resolve();
    assert.equal((await first).status, 200); assert.equal((await next).status, 200); assert.equal(calls, 2);
  } finally { release.resolve(); controller.abort(); await stop(server); }
});

test('expired attestation waiters never invoke the attester or release an occupied slot', async () => {
  const entered = signalGate(), release = signalGate(); let calls = 0;
  const handler = createEvidenceHandler({ certificatePath: join(temporary, 'first.pem'), maxConcurrent: 1, maxQueued: 1, queueTimeoutMs: 30 }, {
    async attest() { calls++; if (calls === 1) { entered.resolve(); await release.promise; } return { attestation: Buffer.from('abcd', 'hex') }; },
  });
  const server = http.createServer((request, response) => { void handler(request, response); });
  const origin = await listen(server), url = origin + '/v1/attestation?nonce=';
  try {
    const first = fetch(url + '11'.repeat(32)); await entered.promise;
    assert.equal((await fetch(url + '22'.repeat(32))).status, 503); assert.equal(calls, 1);
    assert.equal((await fetch(url + '33'.repeat(32))).status, 503); assert.equal(calls, 1);
    release.resolve(); assert.equal((await first).status, 200);
    assert.equal((await fetch(url + '44'.repeat(32))).status, 200); assert.equal(calls, 2);
  } finally { release.resolve(); await stop(server); }
});
