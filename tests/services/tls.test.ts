import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, after, test } from 'node:test';
import { createTrustedTlsServer, createWorkerPeerAuthenticator, closeTrustedServer } from '../../src/services/tls.ts';
import type { PoolSnapshot, PoolEntry } from '../../src/pool/contracts.ts';
import type { ReadyEvidenceRecord } from '../../src/pool/readiness.ts';

let directory: string;
let cert: Buffer, key: Buffer, clientCert: Buffer, clientKey: Buffer;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'tee-tls-services-'));
  for (const name of ['server', 'client']) execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(directory, `${name}.key`), '-out', join(directory, `${name}.pem`)], { stdio: 'ignore' });
  [cert, key, clientCert, clientKey] = await Promise.all(['server.pem', 'server.key', 'client.pem', 'client.key'].map(file => readFile(join(directory, file)))) as [Buffer, Buffer, Buffer, Buffer];
});
after(async () => { await rm(directory, { recursive: true, force: true }); });

// Fabricated pool record tests TLS principal binding only; it is not Phala evidence.
function admitted(): PoolEntry {
  const spkiSha256 = createHash('sha256').update(new X509Certificate(clientCert).publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  return { id: 'reservation', workerId: 'worker-one', requestId: 'request', role: 'worker', releaseId: 'release', revision: 1,
    state: 'leased', everAssigned: true, attempts: { provision: 0, readiness: 0, destroy: 0 }, nextAttemptAt: 0,
    ready: { workerId: 'worker-one', spkiSha256 } as ReadyEvidenceRecord };
}
async function fixture(entries: PoolEntry[], now?: () => number) {
  const snapshot: PoolSnapshot = { mode: 'active', entries, coverage: { complete: true, observedAt: Date.now() } };
  const authenticate = createWorkerPeerAuthenticator({ snapshot: async () => snapshot }, now);
  const server = createTrustedTlsServer({ identity: { cert, key }, handler: (request, response) => {
    if (request.url === '/public') { response.end('public'); return; }
    void authenticate(request).then(worker => response.end(worker), () => response.writeHead(401).end('unauthorized'));
  } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  const port = address.port;
  async function request(path: string, withIdentity = false, headers: Record<string, string> = {}) {
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = https.request(`https://127.0.0.1:${port}${path}`, { ca: cert, agent: false, headers, ...(withIdentity ? { cert: clientCert, key: clientKey } : {}) }, response => {
        let body = ''; response.on('data', chunk => { body += String(chunk); }); response.on('end', () => resolve({ status: response.statusCode!, body }));
      });
      req.on('error', reject); req.end();
    });
  }
  return { request, close: () => closeTrustedServer(server, async () => undefined, 1000) };
}

test('public preflight works without a certificate; callback requires exact admitted worker key', async () => {
  const f = await fixture([admitted()]);
  try {
    assert.deepEqual(await f.request('/public'), { status: 200, body: 'public' });
    assert.equal((await f.request('/callback', false, { 'x-worker-id': 'worker-one', authorization: 'Bearer agent-token-only' })).status, 401);
    assert.deepEqual(await f.request('/callback', true), { status: 200, body: 'worker-one' });
  } finally { await f.close(); }
});

for (const state of ['ready', 'destroyed'] as const) test(`an admitted key in ${state} state cannot authenticate a supervisor`, async () => {
  const entry = admitted(); entry.state = state; if (state === 'ready') entry.everAssigned = false;
  const f = await fixture([entry]);
  try { assert.equal((await f.request('/callback', true)).status, 401); } finally { await f.close(); }
});
test('duplicate, missing and contradictory worker key bindings fail closed', async () => {
  const original = admitted();
  for (const entries of [[], [original, { ...original, workerId: 'other-worker' }], [{ ...original, ready: { ...original.ready!, workerId: 'different-worker' } }]]) {
    const f = await fixture(entries);
    try { assert.equal((await f.request('/callback', true)).status, 401); } finally { await f.close(); }
  }
});
test('an expired certificate cannot retain an admitted worker identity', async () => {
  const expiry = Date.parse(new X509Certificate(clientCert).validTo);
  const f = await fixture([admitted()], () => expiry + 1);
  try { assert.equal((await f.request('/callback', true)).status, 401); } finally { await f.close(); }
});
test('invalid TLS configuration fails before opening a listener', () => {
  assert.throws(() => createTrustedTlsServer({ identity: { cert, key: clientKey }, handler: () => undefined }), { code: 'TLS_IDENTITY_INVALID' });
});
