import test, { after, before, type TestContext } from 'node:test';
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
import type { Lease } from '../../src/core/contracts.ts';
import { invariant } from '../../src/core/errors.ts';
import { channelReportData, type AttestationPolicy } from '../../src/providers/attestation.ts';
import { ApiError, InferenceClient, VerificationError } from '@nearai/inference-sdk/node';
import { ControlStore } from '../../src/control/store.ts';
import { VerifiedChatGateway } from '../../src/inference/gateway.ts';
import { createInferenceHandler } from '../../src/inference/http.ts';
import { createNearClientFactory } from '../../src/inference/near-client.ts';
import { chat, guard, policy as inferencePolicy } from '../inference/fixtures.ts';
import { createGuestRelay, type GuestRelayOptions } from '../../src/services/relay.ts';

// Real local HTTP -> verified TLS transport, with a synthetic verifier verdict only.
// No live Phala, inference, Market service or account credential is used.
const policy: AttestationPolicy = { releases: [{ appId: 'aa'.repeat(20), composeHash: 'bb'.repeat(32), osImageHash: 'cc'.repeat(32), keyProviderId: 'dd'.repeat(32), minimumAppEpoch: 1 }], expectedInstanceId: 'ee'.repeat(20), allowedAdvisoryIds: [] };
const lease: Lease = { tenantId: 'tenant', threadId: 'thread', workerId: 'worker', generation: 1, epoch: 'epoch', expiresAt: Date.now() + 300_000 };
const capabilities = { inference: 'synthetic-guest-inference-capability', market: 'synthetic-guest-market-capability' };
let temporary: string, cert: Buffer, key: Buffer;
before(async () => {
  temporary = await mkdtemp(join(tmpdir(), 'tee-relay-tls-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(temporary, 'synthetic.key'), '-out', join(temporary, 'synthetic.pem')], { stdio: 'ignore' });
  [cert, key] = await Promise.all(['synthetic.pem', 'synthetic.key'].map(file => readFile(join(temporary, file)))) as [Buffer, Buffer];
});
after(async () => { await rm(temporary, { recursive: true, force: true }); });
async function listen(server: http.Server | https.Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `${server instanceof https.Server ? 'https' : 'http'}://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function fixture(t: TestContext, options: {
  invalidEvidence?: boolean; dropMarket?: boolean; maxRequestBytes?: number; maxResponseBytes?: number; maxConcurrent?: number; timeoutMs?: number;
  beforeReply?: () => Promise<void>; beforeEvidence?: () => Promise<void>; reply?: string; capability?: () => Promise<string>;
  status?: number; diagnostics?: GuestRelayOptions['diagnostics']; assignedLease?: Lease; inferenceHandler?: ReturnType<typeof createInferenceHandler>;
} = {}) {
  const activeLease = options.assignedLease ?? lease;
  const spki = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' });
  const requests: { path: string; headers: http.IncomingHttpHeaders; body: string }[] = [], events: string[] = [];
  const reached = deferred(), evidenceReached = deferred(), capabilityReached = deferred(); let alive = true; const controller = new AbortController();
  const target = https.createServer({ cert, key }, async (request, response) => {
    if (request.url === '/v1/chat/completions' && options.inferenceHandler) {
      requests.push({ path: request.url, headers: request.headers, body: '' }); events.push('protected'); reached.resolve();
      await options.inferenceHandler(request, response); return;
    }
    let body = ''; for await (const chunk of request) body += String(chunk);
    requests.push({ path: request.url!, headers: request.headers, body });
    const url = new URL(request.url!, 'https://synthetic.invalid');
    if (url.pathname === '/v1/attestation') {
      events.push('evidence'); evidenceReached.resolve(); await options.beforeEvidence?.();
      const report = channelReportData(Buffer.from(url.searchParams.get('nonce')!, 'hex'), spki);
      const verdict = { is_valid: !options.invalidEvidence, details: { quote_verified: true, event_log_verified: true, os_image_hash_verified: true, os_image_is_dev: false, tee_variant: 'dstack-tdx', report_data: report.toString('hex'), tcb_status: 'UpToDate', advisory_ids: [], app_epoch: 1, key_provider: { name: 'kms', id: 'dd'.repeat(32) }, app_info: { app_id: 'aa'.repeat(20), instance_id: 'ee'.repeat(20), compose_hash: 'bb'.repeat(32), os_image_hash: 'cc'.repeat(32) } } };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ attestation: Buffer.from(JSON.stringify(verdict)).toString('hex') })); return;
    }
    events.push('protected'); reached.resolve();
    if (options.dropMarket && url.pathname === '/mcp') { response.destroy(); return; }
    await options.beforeReply?.();
    response.writeHead(options.status ?? 200, { 'content-type': 'application/json', 'x-upstream-private': 'must-not-forward' }).end(options.reply ?? '{"result":"synthetic private output"}');
  });
  const verifier = http.createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    response.writeHead(200, { 'content-type': 'application/json' }).end(Buffer.from((JSON.parse(body) as { attestation: string }).attestation, 'hex'));
  });
  const origin = await listen(target), verifierOrigin = await listen(verifier);
  let issued = 0;
  const relay = createGuestRelay({ connection: { origin, verifierOrigin, policy, ca: cert }, lease: activeLease, capabilities,
    guard: { signal: controller.signal, assertActive: async () => { invariant(alive, 'STALE_LEASE', 'Lease is no longer active.'); } },
    gatewayCapability: async (actual, purpose) => { assert.deepEqual(actual, activeLease); issued++; events.push(`capability:${purpose}`); capabilityReached.resolve(); return options.capability ? options.capability() : `synthetic-upstream-capability-${issued}`; },
    ...(options.maxRequestBytes === undefined ? {} : { maxRequestBytes: options.maxRequestBytes }), ...(options.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.maxResponseBytes }),
    ...(options.maxConcurrent === undefined ? {} : { maxConcurrent: options.maxConcurrent }), ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
  });
  const local = await listen(relay.server);
  t.after(async () => {
    await relay.close();
    for (const server of [target, verifier]) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });
  async function send(path = '/v1/chat/completions', input: { method?: string; body?: string; headers?: Record<string, string>; token?: string } = {}) {
    return new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      const request = http.request(`${local}${path}`, { method: input.method ?? 'POST', headers: { authorization: `Bearer ${input.token ?? capabilities.inference}`, 'content-type': 'application/json', ...input.headers } }, response => {
        let body = ''; response.on('data', chunk => { body += String(chunk); }); response.on('end', () => resolve({ status: response.statusCode!, body, headers: response.headers })); response.on('error', reject);
      });
      request.on('error', reject); request.end(input.body ?? '{"message":"synthetic private input"}');
    });
  }
  return { local, send, requests, events, reached: reached.promise, evidenceReached: evidenceReached.promise, capabilityReached: capabilityReached.promise, controller, relay, revoke: () => { alive = false; }, get issued() { return issued; } };
}

test('relay serves fixed routes only and obtains a fresh scoped capability after verified preflight', async t => {
  const f = await fixture(t);
  for (const route of ['/v1/worker-authority/gateway-capability', '/v1/worker/delete', '/mcp?url=https://other.invalid', '//other.invalid/path']) assert.equal((await f.send(route)).status, 404);
  assert.equal((await f.send('/mcp')).status, 401);
  assert.equal((await f.send('/v1/chat/completions', { method: 'GET', body: '' })).status, 405);
  assert.equal((await f.send('/v1/chat/completions', { headers: { origin: 'https://other.invalid' } })).status, 400);
  assert.equal(f.requests.length, 0); assert.equal(f.issued, 0);
  const first = await f.send('/v1/chat/completions', { headers: { 'x-upstream-url': 'https://other.invalid', 'x-worker-id': 'other-worker' } });
  assert.equal(first.status, 200); assert.equal(first.headers['x-upstream-private'], undefined);
  assert.equal((await f.send('/mcp', { token: capabilities.market, headers: { 'mcp-protocol-version': '2025-06-18' } })).status, 200);
  assert.deepEqual(f.events, ['evidence', 'capability:inference', 'protected', 'evidence', 'capability:market', 'protected']);
  const preflights = f.requests.filter(request => request.path.startsWith('/v1/attestation'));
  assert(preflights.every(request => request.body === '' && request.headers.authorization === undefined));
  const protectedRequests = f.requests.filter(request => !request.path.startsWith('/v1/attestation'));
  assert.deepEqual(protectedRequests.map(request => request.headers.authorization), ['Bearer synthetic-upstream-capability-1', 'Bearer synthetic-upstream-capability-2']);
  assert(protectedRequests.every(request => request.headers['x-upstream-url'] === undefined && request.headers['x-worker-id'] === undefined));
  assert.equal(protectedRequests[1]!.headers['mcp-protocol-version'], '2025-06-18');
});
test('invalid evidence never obtains a capability or sends private request bytes', async t => {
  const f = await fixture(t, { invalidEvidence: true });
  const result = await f.send(); assert.equal(JSON.parse(result.body).error.code, 'ATTESTATION_REJECTED');
  assert.equal(f.issued, 0); assert.equal(f.requests.length, 1); assert.equal(f.requests[0]!.body, '');
});
test('final lease revocation suppresses an otherwise valid upstream response', async t => {
  let revoke = () => {};
  const f = await fixture(t, { beforeReply: async () => revoke() }); revoke = f.revoke;
  const result = await f.send(); assert.equal(JSON.parse(result.body).error.code, 'STALE_LEASE');
  assert.equal(result.body.includes('synthetic private output'), false); assert.equal(f.issued, 1);
});
test('unknown Market acknowledgement is never retried and unexpected errors are sanitized', async t => {
  const f = await fixture(t, { dropMarket: true });
  const result = await f.send('/mcp', { token: capabilities.market }); assert.equal(result.status, 500);
  assert.equal(f.requests.filter(request => request.path === '/mcp').length, 1); assert.equal(f.issued, 1);
  const failed = await fixture(t, { capability: async () => { throw new Error('synthetic private account detail'); } });
  assert.equal((await failed.send()).body.includes('private account detail'), false);
  assert.equal(failed.requests.filter(request => request.path === '/v1/chat/completions').length, 0);
});
test('request and response byte limits fail closed without leaking oversized output', async t => {
  const small = await fixture(t, { maxRequestBytes: 64 });
  assert.equal((await small.send('/v1/chat/completions', { body: 'x'.repeat(128) })).status, 413);
  assert.equal(small.issued, 0);
  const large = await fixture(t, { maxResponseBytes: 64, reply: JSON.stringify({ result: 'synthetic private output'.repeat(20) }) });
  const response = await large.send(); assert.equal(response.status, 413); assert.equal(response.body.includes('synthetic private output'), false);
});
test('concurrency admission rejects excess work and cancellation prevents response release', async t => {
  const release = deferred(), f = await fixture(t, { maxConcurrent: 1, beforeReply: () => release.promise });
  const running = f.send(); await f.reached;
  assert.equal((await f.send()).status, 503); assert.equal(f.issued, 1);
  f.controller.abort(new Error('synthetic cancellation'));
  const cancelled = await running; assert.equal(cancelled.body.includes('synthetic private output'), false);
  release.resolve();
});
test('a slow partial request cannot keep its slot beyond the relay deadline', async t => {
  const f = await fixture(t, { maxConcurrent: 1, timeoutMs: 100 });
  let request!: http.ClientRequest;
  const done = new Promise<string>(resolve => {
    request = http.request(`${f.local}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${capabilities.inference}`, 'content-type': 'application/json', 'content-length': '100' } }, response => { response.resume(); response.on('end', () => resolve('response')); });
    request.on('error', () => resolve('closed')); request.write('{');
  });
  const outcome = await Promise.race([done, sleep(750).then(() => 'timeout')]); request.destroy();
  assert.notEqual(outcome, 'timeout', 'a stalled body must be interrupted by its deadline');
  assert.equal(f.issued, 0);
});
test('cancellation interrupts evidence preflight before requesting upstream authority', async t => {
  const release = deferred(), f = await fixture(t, { beforeEvidence: () => release.promise });
  const running = f.send(); await f.evidenceReached; f.controller.abort();
  const result = await Promise.race([running, sleep(750).then(() => undefined)]);
  release.resolve(); assert(result, 'cancelled evidence preflight must settle promptly');
  assert.equal(f.issued, 0); assert.equal(f.requests.filter(request => request.path === '/v1/chat/completions').length, 0);
});
test('late capability acknowledgement cannot forward a cancelled request', async t => {
  const release = deferred<string>(), f = await fixture(t, { capability: () => release.promise });
  const running = f.send(); await f.capabilityReached; f.controller.abort();
  const result = await Promise.race([running, sleep(750).then(() => undefined)]);
  assert(result, 'cancelled capability request must settle promptly');
  assert.equal(JSON.parse(result.body).error.code, 'RELAY_CANCELLED');
  release.resolve('synthetic-late-upstream-capability'); await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.requests.filter(request => request.path === '/v1/chat/completions').length, 0);
});

test('gateway failure captures the runtime message before evidence I/O and excludes error text', async t => {
  let current = 'original-message', captures = 0;
  const observations: unknown[] = [];
  const f = await fixture(t, { status: 502, reply: JSON.stringify({ error: { code: 'INFERENCE_VERIFICATION', message: 'synthetic private upstream detail' } }),
    beforeEvidence: async () => { current = 'next-message'; },
    diagnostics: { captureMessageId: () => { captures++; return current; }, record: async (id, value) => { observations.push({ id, ...value }); } },
  });
  assert.equal((await f.send()).status, 502); assert.equal(captures, 1);
  assert.deepEqual(observations, [{ id: 'original-message', stage: 'upstream', code: 'INFERENCE_VERIFICATION', status: 502 }]);
  assert.equal(f.requests.filter(request => request.path === '/v1/chat/completions').length, 1);
});
test('failed evidence records only the finite connection failure without requesting a capability', async t => {
  const observations: unknown[] = [];
  const f = await fixture(t, { invalidEvidence: true, diagnostics: { captureMessageId: () => 'message', record: async (id, value) => { observations.push({ id, ...value }); } } });
  assert.equal((await f.send()).status, 409);
  assert.deepEqual(observations, [{ id: 'message', stage: 'connect', code: 'ATTESTATION_REJECTED' }]); assert.equal(f.issued, 0);
});
test('successful, unbound and Market requests do not create inference failure observations', async t => {
  let captures = 0, records = 0;
  const diagnostics = { captureMessageId: () => { captures++; return undefined; }, record: async () => { records++; } };
  const success = await fixture(t, { diagnostics }); assert.equal((await success.send()).status, 200);
  const failed = await fixture(t, { status: 502, diagnostics }); assert.equal((await failed.send()).status, 502);
  assert.equal((await failed.send('/mcp', { token: capabilities.market })).status, 502);
  assert.equal(captures, 2); assert.equal(records, 0);
});
test('a rejected diagnostic write preserves the primary gateway failure and is never retried', async t => {
  let records = 0;
  const f = await fixture(t, { status: 429, reply: '{"error":{"code":"INFERENCE_QUEUE_FULL"}}',
    diagnostics: { captureMessageId: () => 'message', record: async () => { records++; throw new Error('private callback detail'); } },
  });
  const response = await f.send(); assert.equal(response.status, 429); assert.equal(JSON.parse(response.body).error.code, 'INFERENCE_QUEUE_FULL');
  assert.equal(records, 1); assert.equal(response.body.includes('callback'), false);
});
test('lease revocation during diagnostic persistence prevents forwarding the upstream body', async t => {
  let revoke = () => {}, records = 0;
  const f = await fixture(t, { status: 502, reply: '{"error":{"code":"INFERENCE_UPSTREAM","message":"synthetic private upstream detail"}}',
    diagnostics: { captureMessageId: () => 'message', record: async () => { records++; revoke(); } },
  }); revoke = f.revoke;
  const response = await f.send(); assert.equal(JSON.parse(response.body).error.code, 'STALE_LEASE');
  assert.equal(response.body.includes('upstream detail'), false); assert.equal(records, 1);
});
test('a stalled diagnostic callback is bounded independently of a longer relay deadline', async t => {
  let signal: AbortSignal | undefined, records = 0;
  const entered = deferred();
  const f = await fixture(t, { timeoutMs: 5000, status: 502, reply: '{"error":{"code":"INFERENCE_UPSTREAM"}}',
    diagnostics: { captureMessageId: () => 'message', record: async (_id, _value, supplied) => { records++; signal = supplied; entered.resolve(); await new Promise(() => {}); } },
  });
  const running = f.send(); await entered.promise;
  const response = await Promise.race([running, sleep(3000).then(() => undefined)]);
  assert(response); assert.equal(records, 1); assert.equal(signal?.aborted, true);
  assert.equal(response.status, 502); assert.equal(JSON.parse(response.body).error.code, 'INFERENCE_UPSTREAM');
});


test('official SDK fetch failure crosses actual HTTP/TLS relay into exact scoped durable diagnostic without private details', async t => {
  const privateDetail = 'SYNTHETIC_SECRET_REPOSITORY_URL_BODY'; let calls = 0;
  t.mock.method(InferenceClient.prototype as unknown as { startVerification(model: string): Promise<never> }, 'startVerification', async () => {
    calls++;
    throw new VerificationError({ code: 'provenance.image_request_failed', details: { imageRepository: privateDetail, digest: privateDetail }, retryable: true },
      { cause: new ApiError({ code: 'api.http_status', details: { resource: 'image_provenance', status: 429 }, retryable: true }) });
  });
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.hostname, '127.0.0.1'); assert.equal(url.protocol, 'http:');
    return nativeFetch(input, init); // Synthetic local attestation verifier only.
  });
  const directory = await mkdtemp(join(tmpdir(), 'tee-relay-sdk-'));
  const store = new ControlStore({ path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'local' });
  const version = { packageDigest: 'sha256:' + 'a'.repeat(64), imageDigest: 'sha256:' + 'b'.repeat(64), runtimeVersion: '2.6.7', stateFormat: 1 as const };
  const scope = store.createThread('tenant', store.createDeployment('tenant', version, 'package'));
  store.registerReadyWorker({ workerId: 'worker', endpoint: 'http://127.0.0.1:1234', evidenceRef: 'synthetic', validUntil: Date.now() + 60_000, mode: 'local' });
  const assignedLease = store.allocate(scope), message = store.acceptMessage(scope, 'synthetic-request', version.packageDigest, 'synthetic-content');
  store.nextMessage(assignedLease);
  let records = 0, evidence = 0;
  const gateway = new VerifiedChatGateway(inferencePolicy(), { clientFactory: createNearClientFactory(inferencePolicy(), 'synthetic-account-key'), recordEvidence: async () => { evidence++; } });
  const handler = createInferenceHandler(gateway, async () => guard());
  const f = await fixture(t, { assignedLease, inferenceHandler: handler, diagnostics: {
    captureMessageId: () => message.id,
    record: async (id, value, signal) => { signal.throwIfAborted(); store.recordGatewayFailure(assignedLease, id, value); records++; },
  } });
  t.after(async () => { gateway.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  const result = await f.send('/v1/chat/completions', { body: JSON.stringify(chat()) });
  assert.equal(result.status, 502);
  assert.deepEqual(JSON.parse(result.body), { error: { code: 'INFERENCE_SDK_PROVENANCE_IMAGE_REQUEST_FAILED', message: 'The inference SDK request failed.' } });
  assert.equal(calls, 1); assert.equal(records, 1); assert.equal(evidence, 0);
  assert.equal(f.requests.filter(row => row.path === '/v1/chat/completions').length, 1);
  const diagnostic = store.messageRequest(scope, 'synthetic-request')!.gatewayFailure;
  assert.deepEqual(diagnostic, { stage: 'upstream', code: 'INFERENCE_SDK_PROVENANCE_IMAGE_REQUEST_FAILED', status: 502, generation: assignedLease.generation, recordedAt: diagnostic!.recordedAt });
  assert.equal(store.messages(scope)[0]!.status, 'inflight');
  assert.doesNotMatch(JSON.stringify({ result, diagnostic }), /SYNTHETIC_SECRET|synthetic-account-key|retryable|imageRepository|cause/);
});
