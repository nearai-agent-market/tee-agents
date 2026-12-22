import assert from 'node:assert/strict';
import test from 'node:test';
import { VerifiedChatGateway } from '../../src/inference/gateway.ts';
import type { InferenceEvidence, InferenceReceipt, VerifiedInferenceClient } from '../../src/inference/types.ts';
import { chat, deferred, guard, jsonCompletion, jsonResponse, policy, sse, sseChunks, streamResponse, syntheticClient, tick } from './fixtures.ts';

function harness(client: VerifiedInferenceClient, configured = policy()) {
  const output: Buffer[] = [];
  const evidence: InferenceEvidence[] = [];
  const gateway = new VerifiedChatGateway(configured, { clientFactory: () => client, recordEvidence: async e => { evidence.push(e); } });
  return { gateway, output, evidence, release: ({ body }: { body: Uint8Array }) => { output.push(Buffer.from(body)); } };
}

for (const stream of [false, true]) test(`failed receipt releases zero ${stream ? 'SSE tool-call' : 'JSON text'} bytes`, async () => {
  let cleared = 0;
  const h = harness(syntheticClient(stream ? () => streamResponse(sse(sseChunks(true))) : jsonResponse, {
    verifyResponse: async () => { throw new Error('synthetic internal details that must not escape'); }, clear: () => { cleared++; },
  }));
  await assert.rejects(h.gateway.request({ body: chat(stream), guard: guard(), release: h.release }), { code: 'INFERENCE_VERIFICATION' });
  assert.equal(h.output.length, 0); assert.equal(h.evidence.length, 0); assert.equal(cleared, 1);
});

test('complete fragmented Unicode/tool stream is withheld until receipt then replayed verbatim', async () => {
  const receipt = deferred<InferenceReceipt>();
  const text = sse(sseChunks(true)).replace('synthetic.txt', 'synthetic🦉.txt');
  const bytes = new TextEncoder().encode(text);
  const h = harness(syntheticClient(() => new Response(new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += 3) c.enqueue(bytes.slice(i, i + 3)); c.close(); } }), { headers: { 'content-type': 'text/event-stream' } }), { verifyResponse: () => receipt.promise }));
  const operation = h.gateway.request({ body: chat(true), guard: guard(), release: h.release });
  await tick(); assert.equal(h.output.length, 0);
  receipt.resolve({ id: 'synthetic-completion', signatureKind: 'provider_tee' });
  const evidence = await operation;
  assert.equal(h.output[0]?.toString(), text); assert.equal(evidence.completionTokens, 3); assert.equal(h.evidence.length, 1);
});

test('cancellation after buffering releases no output or evidence', async () => {
  const controller = new AbortController();
  const h = harness(syntheticClient(jsonResponse, { verifyResponse: async id => { controller.abort(); return { id, signatureKind: 'provider_tee' }; } }));
  await assert.rejects(h.gateway.request({ body: chat(), guard: guard(controller), release: h.release }), { code: 'INFERENCE_CANCELLED' });
  await h.gateway.whenRequestsSettled();
  assert.equal(h.output.length, 0); assert.equal(h.evidence.length, 0);
});

test('authoritative fence is checked again after verification and evidence persistence', async () => {
  let checks = 0;
  const h = harness(syntheticClient(jsonResponse));
  const active = guard(); active.assertActive = async () => { if (++checks === 2) throw new Error('stale lease'); };
  await assert.rejects(h.gateway.request({ body: chat(), guard: active, release: h.release }), { code: 'INFERENCE_CANCELLED' });
  assert.equal(checks, 2); assert.equal(h.output.length, 0);
});

test('cancellation inside final guard prevents synchronous release', async () => {
  const controller = new AbortController(); let checks = 0;
  const active = guard(controller); active.assertActive = async () => { if (++checks === 2) controller.abort(); };
  const h = harness(syntheticClient(jsonResponse));
  await assert.rejects(h.gateway.request({ body: chat(), guard: active, release: h.release }), { code: 'INFERENCE_CANCELLED' });
  assert.equal(h.output.length, 0);
});

for (const receipt of [{ id: 'other', signatureKind: 'provider_tee' }, { id: 'synthetic-completion', signatureKind: 'gateway' }] as const) test(`reject receipt ${receipt.id}/${receipt.signatureKind}`, async () => {
  const h = harness(syntheticClient(jsonResponse, { verifyResponse: async () => receipt }));
  await assert.rejects(h.gateway.request({ body: chat(), guard: guard(), release: h.release }), { code: 'INFERENCE_VERIFICATION' });
  assert.equal(h.output.length, 0);
});

const invalidStreams: Array<[string, () => string]> = [
  ['missing DONE', () => sse(sseChunks(), false)],
  ['missing finish reason', () => sse(sseChunks().filter((_, i) => i !== 1))],
  ['mismatched ID', () => { const chunks = sseChunks(); chunks[1] = { ...chunks[1], id: 'different' }; return sse(chunks); }],
  ['mismatched model', () => { const chunks = sseChunks(); chunks[0] = { ...chunks[0], model: 'synthetic/unapproved' }; return sse(chunks); }],
  ['truncated tool arguments', () => { const chunks = sseChunks(true); chunks.splice(1, 1); return sse(chunks); }],
  ['data after DONE', () => sse() + 'data: {"id":"extra"}\n\n'],
  ['malformed JSON', () => 'data: {\n\ndata: [DONE]\n\n'],
  ['missing usage', () => sse(sseChunks().slice(0, -1))],
];
for (const [name, content] of invalidStreams) test(`${name} releases no stream`, async () => {
  let verifyCalls = 0;
  const h = harness(syntheticClient(() => streamResponse(content()), { verifyResponse: async id => { verifyCalls++; return { id, signatureKind: 'provider_tee' }; } }));
  await assert.rejects(h.gateway.request({ body: chat(true), guard: guard(), release: h.release }), { code: 'INFERENCE_RESPONSE' });
  assert.equal(h.output.length, 0); assert.equal(verifyCalls, 0);
});

test('output and token limits fail before verification/release', async () => {
  const p = policy(); p.limits.responseBytes = 20;
  const h = harness(syntheticClient(jsonResponse), p);
  await assert.rejects(h.gateway.request({ body: chat(), guard: guard(), release: h.release }), { code: 'INFERENCE_LIMIT' });
  const h2 = harness(syntheticClient(() => new Response(JSON.stringify(jsonCompletion({ usage: { prompt_tokens: 10, completion_tokens: 513, total_tokens: 523 } })), { headers: { 'content-type': 'application/json' } })));
  await assert.rejects(h2.gateway.request({ body: chat(), guard: guard(), release: h2.release }), { code: 'INFERENCE_LIMIT' });
  assert.equal(h.output.length + h2.output.length, 0);
});

test('upstream error body is discarded', async () => {
  const h = harness(syntheticClient(() => new Response('synthetic prompt and secret echo', { status: 500 })));
  await assert.rejects(h.gateway.request({ body: chat(), guard: guard(), release: h.release }), { code: 'INFERENCE_UPSTREAM', message: 'The inference provider request failed.' });
  assert.equal(h.output.length, 0);
});

test('receipt retry never regenerates inference', async () => {
  let fetches = 0; let verifications = 0;
  const p = policy(); p.limits.receiptAttempts = 2;
  const h = harness(syntheticClient(jsonResponse, {
    fetch: async () => { fetches++; return jsonResponse(); },
    verifyResponse: async id => { if (++verifications === 1) throw new Error('synthetic retryable receipt'); return { id, signatureKind: 'provider_tee' }; },
    retryableReceiptError: () => true,
  }), p);
  await h.gateway.request({ body: chat(), guard: guard(), release: h.release });
  assert.equal(fetches, 1); assert.equal(verifications, 2); assert.equal(h.output.length, 1);
});

test('bounded FIFO queue rejects overflow and serializes auxiliary calls', async () => {
  const firstReceipt = deferred<InferenceReceipt>(); const order: string[] = []; let clients = 0;
  const p = policy(); p.limits.queueDepth = 1;
  const gateway = new VerifiedChatGateway(p, {
    clientFactory: () => { const index = clients++; return syntheticClient(jsonResponse, {
      fetch: async body => { order.push(JSON.parse(body).messages[0].content); return jsonResponse(); },
      verifyResponse: id => index === 0 ? firstReceipt.promise : Promise.resolve({ id, signatureKind: 'provider_tee' }),
    }); }, recordEvidence: async () => undefined,
  });
  const first = gateway.request({ body: { ...chat(), messages: [{ role: 'user', content: 'first' }] }, guard: guard(), release: () => undefined });
  await tick();
  const second = gateway.request({ body: { ...chat(), messages: [{ role: 'user', content: 'second' }] }, guard: guard(), release: () => undefined });
  await assert.rejects(gateway.request({ body: chat(), guard: guard(), release: () => undefined }), { code: 'INFERENCE_QUEUE_FULL' });
  assert.deepEqual(order, ['first']);
  firstReceipt.resolve({ id: 'synthetic-completion', signatureKind: 'provider_tee' });
  await Promise.all([first, second]); assert.deepEqual(order, ['first', 'second']); assert.equal(clients, 2);
});

test('queued cancellation and deadline do not create an SDK request', async () => {
  const receipt = deferred<InferenceReceipt>(); let clients = 0;
  const p = policy(); p.limits.queueTimeoutMs = 20;
  const gateway = new VerifiedChatGateway(p, { clientFactory: () => { clients++; return syntheticClient(jsonResponse, { verifyResponse: () => receipt.promise }); }, recordEvidence: async () => undefined });
  const first = gateway.request({ body: chat(), guard: guard(), release: () => undefined }); await tick();
  const controller = new AbortController();
  const second = gateway.request({ body: chat(), guard: guard(controller), release: () => undefined });
  controller.abort(); await assert.rejects(second, { code: 'INFERENCE_CANCELLED' });
  await assert.rejects(gateway.request({ body: chat(), guard: guard(), release: () => undefined }), { code: 'INFERENCE_QUEUE_TIMEOUT' });
  assert.equal(clients, 1); receipt.resolve({ id: 'synthetic-completion', signatureKind: 'provider_tee' }); await first;
});

test('unsettled receipt keeps active slot after caller deadline', async () => {
  const receipt = deferred<InferenceReceipt>();
  const p = policy(); p.limits.receiptTimeoutMs = 20;
  const h = harness(syntheticClient(jsonResponse, { verifyResponse: () => receipt.promise }), p);
  await assert.rejects(h.gateway.request({ body: chat(), guard: guard(), release: h.release }), { code: 'INFERENCE_VERIFICATION' });
  assert.equal(h.gateway.state.active, 1); assert.equal(h.output.length, 0);
  h.gateway.close(); receipt.resolve({ id: 'synthetic-completion', signatureKind: 'provider_tee' });
  await h.gateway.whenRequestsSettled(); assert.equal(h.gateway.state.active, 0); assert.equal(h.output.length, 0);
});

test('model/endpoint options and oversized requests fail before constructing client', async () => {
  let created = 0;
  const gateway = new VerifiedChatGateway(policy(), { clientFactory: () => { created++; return syntheticClient(jsonResponse); }, recordEvidence: async () => undefined });
  for (const body of [{ ...chat(), model: 'synthetic/not-approved' }, { ...chat(), baseURL: 'https://example.invalid' }, { ...chat(), max_completion_tokens: 1025 }, { ...chat(), messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.invalid/image' } }] }] }]) {
    await assert.rejects(gateway.request({ body, guard: guard(), release: () => undefined }));
  }
  assert.equal(created, 0);
});

test('failed evidence persistence prevents output release', async () => {
  let released = false;
  const gateway = new VerifiedChatGateway(policy(), { clientFactory: () => syntheticClient(jsonResponse), recordEvidence: async () => { throw new Error('synthetic storage failure'); } });
  await assert.rejects(gateway.request({ body: chat(), guard: guard(), release: () => { released = true; } }));
  assert.equal(released, false);
});
