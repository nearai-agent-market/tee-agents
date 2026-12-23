import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { VerifiedChatGateway } from '../../src/inference/gateway.ts';
import { createInferenceHandler } from '../../src/inference/http.ts';
import { chat, deferred, guard, jsonResponse, policy, streamResponse, sse, sseChunks, syntheticClient, tick } from './fixtures.ts';
import type { InferenceReceipt } from '../../src/inference/types.ts';

test('HTTP bridge uses local capability, rejects routing headers, and exposes sanitized errors', async t => {
  let fetches = 0;
  const gateway = new VerifiedChatGateway(policy(), {
    clientFactory: () => syntheticClient(jsonResponse, { fetch: async () => { fetches++; return jsonResponse(); } }),
    recordEvidence: async () => undefined,
  });
  const handler = createInferenceHandler(gateway, async request => {
    assert.equal(request.headers.authorization, 'Bearer synthetic-local-capability');
    return guard();
  });
  const server = createServer((request, response) => { void handler(request, response); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { gateway.close(); server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/v1/chat/completions`;
  const headers = { 'content-type': 'application/json', authorization: 'Bearer synthetic-local-capability' };
  const wrongHeader = await fetch(url, { method: 'POST', headers: { ...headers, 'x-model-pub-key': 'synthetic-override' }, body: JSON.stringify(chat()) });
  assert.equal(wrongHeader.status, 400); assert.equal(fetches, 0);
  const wrongModel = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ ...chat(), model: 'synthetic/wrong' }) });
  assert.equal(wrongModel.status, 400); assert.equal(fetches, 0);
  const wrongCredential = await fetch(url, { method: 'POST', headers: { ...headers, authorization: 'Bearer invalid-synthetic-capability' }, body: JSON.stringify(chat()) });
  assert.equal(wrongCredential.status, 409); assert.equal(fetches, 0);
  const result = await fetch(url, { method: 'POST', headers, body: JSON.stringify(chat()) });
  assert.equal(result.status, 200); assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal((await result.json()).id, 'synthetic-completion'); assert.equal(fetches, 1);
});

test('HTTP stream contains no model/tool bytes when receipt fails after buffering', async t => {
  const receipt = deferred<InferenceReceipt>();
  const gateway = new VerifiedChatGateway(policy(), {
    clientFactory: () => syntheticClient(() => streamResponse(sse(sseChunks(true))), { verifyResponse: () => receipt.promise }),
    recordEvidence: async () => undefined,
  });
  const handler = createInferenceHandler(gateway, async () => guard());
  const server = createServer((request, response) => { void handler(request, response); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { gateway.close(); server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  let receivedHeaders = false;
  const result = fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(chat(true)) }).then(r => { receivedHeaders = true; return r; });
  for (let i = 0; i < 10 && gateway.state.active === 0; i++) await tick();
  assert.equal(receivedHeaders, false);
  receipt.reject(new Error('synthetic untrusted receipt content'));
  const response = await result; const text = await response.text();
  assert.equal(response.status, 502);
  assert.doesNotMatch(text, /read_fixture|synthetic\.txt|untrusted receipt|tool_calls/);
  assert.equal(JSON.parse(text).error.code, 'INFERENCE_VERIFICATION');
});
