/** Synthetic responses/receipts exercise format compatibility, not live inference. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { VerifiedChatGateway } from '../../src/inference/gateway.ts';
import { validatePolicy } from '../../src/inference/policy.ts';
import { validateChat } from '../../src/inference/request.ts';
import type { InferencePolicy, InferenceReceipt, VerifiedInferenceClient } from '../../src/inference/types.ts';
import { chat, deferred, guard, jsonCompletion, MODEL, policy, sse, syntheticClient } from './fixtures.ts';

const compatiblePolicy = (): InferencePolicy => ({ ...policy(), responseCompatibility: { allowStopForForcedToolCalls: true } });
const namedRequest = (stream = false) => ({ ...chat(stream), tool_choice: { type: 'function', function: { name: 'read_fixture' } } });
const tool = (name = 'read_fixture', args = '{"path":"synthetic🦉.txt"}', id = 'synthetic-tool') => ({ id, type: 'function', function: { name, arguments: args } });

function responseText(stream: boolean, tools = [tool()], reason = 'stop', refusal?: string): string {
  if (!stream) return JSON.stringify(jsonCompletion({ choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: tools, ...(refusal === undefined ? {} : { refusal }) }, finish_reason: reason }] }), null, 2);
  const base = { id: 'synthetic-completion', object: 'chat.completion.chunk', model: MODEL };
  return sse([
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: tools.map((t, index) => ({ ...t, index, function: { name: t.function.name.slice(0, 4), arguments: t.function.arguments.slice(0, 5) } })) }, finish_reason: null }] },
    // Refusal fragments must remain visible to the terminal check across chunks.
    { ...base, choices: [{ index: 0, delta: { ...(refusal === undefined ? {} : { refusal }), tool_calls: tools.map((t, index) => ({ index, function: { name: t.function.name.slice(4), arguments: t.function.arguments.slice(5) } })) }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: reason }] },
    { ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } },
  ]);
}

function harness(stream: boolean, text = responseText(stream), configured = compatiblePolicy(), overrides: Partial<VerifiedInferenceClient> = {}) {
  let fetches = 0, receipts = 0, evidence = 0;
  const output: Buffer[] = [];
  const gateway = new VerifiedChatGateway(configured, {
    clientFactory: () => syntheticClient(() => new Response(text, { headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' } }), {
      fetch: async body => {
        fetches++;
        assert.equal('responseCompatibility' in JSON.parse(body), false);
        assert.equal('stopToolCallName' in JSON.parse(body), false);
        return new Response(text, { headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' } });
      },
      verifyResponse: async id => { receipts++; return { id, signatureKind: 'provider_tee' }; }, ...overrides,
    }), recordEvidence: async () => { evidence++; },
  });
  return { gateway, output, counts: () => ({ fetches, receipts, evidence }),
    run: (body: unknown = namedRequest(stream), active = guard()) => gateway.request({ body, guard: active, release: ({ body }) => { output.push(Buffer.from(body)); } }) };
}

test('operator compatibility is explicit, detached, typed and never accepted from request fields', () => {
  for (const value of [null, true, {}, { allowStopForForcedToolCalls: 'true' }, { allowStopForForcedToolCalls: true, extra: true }]) {
    assert.throws(() => validatePolicy({ ...policy(), responseCompatibility: value }), { code: 'INFERENCE_POLICY' });
  }
  const input = compatiblePolicy(); const snapshot = validatePolicy(input);
  input.responseCompatibility!.allowStopForForcedToolCalls = false;
  assert.equal(snapshot.responseCompatibility?.allowStopForForcedToolCalls, true);
  assert.equal(validateChat(namedRequest(), snapshot).stopToolCallName, 'read_fixture');
  assert.equal(validateChat(namedRequest(), policy()).stopToolCallName, undefined);
  assert.equal(validateChat(chat(), snapshot).stopToolCallName, undefined);
  for (const field of ['responseCompatibility', 'stopToolCallName']) assert.throws(() => validateChat({ ...namedRequest(), [field]: true }, snapshot), { code: 'INFERENCE_REQUEST' });
});

for (const stream of [false, true]) {
  const format = stream ? 'SSE' : 'JSON';
  for (const enabled of [undefined, false]) test(`${format}: omitted/false compatibility rejects stop with tools before receipt`, async () => {
    const configured = policy();
    if (enabled === false) configured.responseCompatibility = { allowStopForForcedToolCalls: false };
    const h = harness(stream, responseText(stream), configured);
    await assert.rejects(h.run(), { code: 'INFERENCE_RESPONSE' });
    assert.deepEqual(h.counts(), { fetches: 1, receipts: 0, evidence: 0 }); assert.equal(h.output.length, 0);
  });

  test(`${format}: exact forced call waits for provider receipt then releases original bytes`, async () => {
    const entered = deferred<void>(); const receipt = deferred<InferenceReceipt>(); const text = responseText(stream);
    const h = harness(stream, text, compatiblePolicy(), { verifyResponse: () => { entered.resolve(); return receipt.promise; } });
    const operation = h.run(); await entered.promise;
    assert.equal(h.output.length, 0); assert.equal(h.counts().evidence, 0);
    receipt.resolve({ id: 'synthetic-completion', signatureKind: 'provider_tee' });
    const result = await operation;
    assert.deepEqual(h.output, [Buffer.from(text)]); assert.equal(result.completionTokens, 3); assert.equal(h.counts().evidence, 1);
    assert.match(h.output[0]!.toString(), /"finish_reason"\s*:\s*"stop"/);
  });

  for (const choice of [undefined, 'auto', 'required', 'none']) test(`${format}: opt-in cannot permit stop tools for ${choice ?? 'omitted'} choice`, async () => {
    const h = harness(stream); const body = { ...chat(stream), ...(choice === undefined ? {} : { tool_choice: choice }) };
    await assert.rejects(h.run(body), { code: 'INFERENCE_RESPONSE' }); assert.equal(h.output.length, 0); assert.equal(h.counts().receipts, 0);
  });

  const rejected: Array<[string, ReturnType<typeof tool>[], string, string?]> = [
    ['truncated arguments', [tool('read_fixture', '{"path":')], 'stop'],
    ['array arguments', [tool('read_fixture', '[]')], 'stop'],
    ['null arguments', [tool('read_fixture', 'null')], 'stop'],
    ['undeclared tool', [tool('unapproved')], 'stop'],
    ['empty ID', [tool('read_fixture', '{}', '')], 'stop'],
    ['multiple calls', [tool(), tool('read_fixture', '{}', 'second')], 'stop'],
    ['duplicate IDs', [tool(), tool()], 'stop'],
    ['length termination', [tool()], 'length'],
    ['filtered termination', [tool()], 'content_filter'],
    ['refusal with tools', [tool()], 'stop', 'Synthetic refusal'],
  ];
  for (const [label, tools, reason, refusal] of rejected) test(`${format}: compatibility rejects ${label}`, async () => {
    const h = harness(stream, responseText(stream, tools, reason, refusal));
    await assert.rejects(h.run(), { code: 'INFERENCE_RESPONSE' }); assert.equal(h.output.length, 0); assert.equal(h.counts().receipts, 0);
  });

  test(`${format}: declared but different tool does not satisfy the forced choice`, async () => {
    const h = harness(stream, responseText(stream, [tool('other_declared')])); const body = namedRequest(stream);
    body.tools.push({ type: 'function', function: { name: 'other_declared', parameters: { type: 'object', properties: { path: { type: 'string' } } } } });
    await assert.rejects(h.run(body), { code: 'INFERENCE_RESPONSE' }); assert.equal(h.output.length, 0);
  });

  for (const receipt of ['wrong-id', 'gateway', 'failed'] as const) test(`${format}: compatible format cannot bypass ${receipt} receipt`, async () => {
    const h = harness(stream, responseText(stream), compatiblePolicy(), { verifyResponse: async id => {
      if (receipt === 'failed') throw new Error('Synthetic receipt rejection');
      return { id: receipt === 'wrong-id' ? 'different' : id, signatureKind: receipt === 'gateway' ? 'gateway' : 'provider_tee' };
    } });
    await assert.rejects(h.run(), { code: 'INFERENCE_VERIFICATION' }); assert.equal(h.output.length, 0); assert.equal(h.counts().evidence, 0);
  });

  test(`${format}: final revoked lease blocks compatible output after receipt`, async () => {
    const controller = new AbortController(); let checks = 0;
    const active = guard(controller); active.assertActive = async () => { if (++checks === 2) controller.abort(); };
    const h = harness(stream);
    await assert.rejects(h.run(namedRequest(stream), active), { code: 'INFERENCE_CANCELLED' }); assert.equal(h.output.length, 0);
  });
}
