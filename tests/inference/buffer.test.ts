import assert from 'node:assert/strict';
import test from 'node:test';
import { VerifiedChatGateway } from '../../src/inference/gateway.ts';
import type { InferenceEvidence, InferenceReceipt } from '../../src/inference/types.ts';
import { MODEL, chat, deferred, guard, policy, sse, syntheticClient, tick } from './fixtures.ts';

const envelope = { id: 'synthetic-progress-completion', object: 'chat.completion.chunk', model: MODEL };
const usage = (completion: number, prompt = 17) => ({ prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion });
const part = (completion: number | null, delta: Record<string, unknown> = {}) => ({ ...envelope, choices: [{ index: 0, delta, finish_reason: null }], ...(completion === null ? {} : { usage: usage(completion) }) });
const terminal = (completion: number | null, reason = 'stop') => ({ ...envelope, choices: [{ index: 0, delta: {}, finish_reason: reason }], ...(completion === null ? {} : { usage: usage(completion) }) });
const final = (completion: number) => ({ ...envelope, choices: [], usage: usage(completion) });
const progress = (): Record<string, unknown>[] => [
  part(0, { role: 'assistant' }), part(1, { content: 'Synthetic ' }),
  part(4, { content: 'public 🦉 response.' }), terminal(7), final(7),
];

function harness(frames: Record<string, unknown>[], options: { receipt?: Promise<InferenceReceipt>; maxTotalTokens?: number } = {}) {
  const text = sse(frames).replaceAll('\n', '\r\n'), bytes = Buffer.from(text);
  const p = policy(); if (options.maxTotalTokens !== undefined) p.limits.maxTotalTokens = options.maxTotalTokens;
  let fetches = 0, receipts = 0;
  const released: Buffer[] = [], evidence: InferenceEvidence[] = [];
  const gateway = new VerifiedChatGateway(p, { clientFactory: () => syntheticClient(() => new Response(), {
    fetch: async () => {
      fetches++;
      return new Response(new ReadableStream({ start(controller) {
        // Also split inside UTF-8 code points and SSE lines; validation must not rewrite them.
        for (let offset = 0; offset < bytes.length; offset += 3) controller.enqueue(bytes.subarray(offset, offset + 3));
        controller.close();
      } }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
    },
    verifyResponse: async id => { receipts++; return options.receipt ?? { id, signatureKind: 'provider_tee' }; },
  }), recordEvidence: async value => { evidence.push(value); } });
  return { gateway, bytes, released, evidence, counts: () => ({ fetches, receipts }),
    request: () => gateway.request({ body: chat(true), guard: guard(), release: value => { released.push(Buffer.from(value.body)); } }) };
}

test('cumulative usage is withheld until receipt then releases exact original stream with final counts', async () => {
  const receipt = deferred<InferenceReceipt>(), h = harness(progress(), { receipt: receipt.promise });
  const request = h.request(); await tick();
  assert.deepEqual(h.counts(), { fetches: 1, receipts: 1 }); assert.equal(h.released.length, 0); assert.equal(h.evidence.length, 0);
  receipt.resolve({ id: envelope.id, signatureKind: 'provider_tee' });
  const evidence = await request;
  assert.equal(evidence.completionTokens, 7); assert.equal(evidence.totalTokens, 24);
  assert.deepEqual(h.released, [h.bytes]); assert.equal(h.evidence.length, 1);
});

test('equal progress usage and terminal-only final usage are valid', async () => {
  const h = harness([part(0), part(0, { content: 'Synthetic text.' }), part(2), part(2), terminal(4)]);
  const receipt = await h.request(); assert.equal(receipt.completionTokens, 4); assert.equal(receipt.totalTokens, 21); assert.deepEqual(h.released, [h.bytes]);
});

test('first authoritative final usage may follow terminal when terminal omitted usage', async () => {
  const h = harness([part(0), part(2, { content: 'Synthetic text.' }), terminal(null), final(4), final(4)]);
  const receipt = await h.request(); assert.equal(receipt.completionTokens, 4); assert.deepEqual(h.released, [h.bytes]);
});

test('progress usage preserves fragmented tool assembly and strict tool finish validation', async () => {
  const h = harness([
    part(0, { role: 'assistant' }),
    part(2, { tool_calls: [{ index: 0, id: 'call_progress', type: 'function', function: { name: 'read_', arguments: '{"pa' } }] }),
    part(5, { tool_calls: [{ index: 0, function: { name: 'fixture', arguments: 'th":"synthetic.txt"}' } }] }),
    terminal(8, 'tool_calls'), final(8),
  ]);
  const receipt = await h.request(); assert.equal(receipt.completionTokens, 8); assert.deepEqual(h.released, [h.bytes]);
});

const invalid: { name: string; frames(): Record<string, unknown>[]; code?: string; maxTotalTokens?: number }[] = [
  { name: 'completion count decreases between progress chunks', frames: () => [part(3), part(2), terminal(4), final(4)] },
  { name: 'prompt count changes despite nondecreasing total', frames: () => [part(0), { ...part(1), usage: usage(1, 18) }, terminal(3), final(3)] },
  { name: 'prompt count changes only at final', frames: () => [part(0), terminal(null), { ...final(3), usage: usage(3, 18) }] },
  { name: 'progress usage cannot substitute for missing final usage', frames: () => [part(0), part(2, { content: 'Synthetic text.' }), terminal(null)] },
  { name: 'null terminal usage cannot promote previous progress usage to final', frames: () => [part(2), { ...terminal(null), usage: null }] },
  { name: 'postterminal usage cannot increase already final completion count', frames: () => [part(0), terminal(3), final(4)] },
  { name: 'postterminal usage cannot decrease already final completion count', frames: () => [part(0), terminal(4), final(3)] },
  { name: 'later postterminal chunk cannot replace first postterminal final', frames: () => [part(0), terminal(null), final(3), final(4)] },
  { name: 'empty choices before terminal remain invalid even with valid progress usage', frames: () => [part(0), final(1), terminal(3), final(3)] },
  { name: 'choices after terminal remain invalid with repeated final usage', frames: () => [part(0), terminal(3), part(3), final(3)] },
  { name: 'malformed intermediate usage total cannot be repaired by valid final usage', frames: () => [part(0), { ...part(1), usage: { prompt_tokens: 17, completion_tokens: 1, total_tokens: 17 } }, terminal(3), final(3)] },
  { name: 'fractional intermediate usage remains invalid', frames: () => [part(0.5), terminal(3), final(3)] },
  { name: 'negative intermediate usage remains invalid', frames: () => [part(-1), terminal(3), final(3)] },
  { name: 'intermediate completion over request cap fails before later lower final', frames: () => [part(513), terminal(3), final(3)], code: 'INFERENCE_LIMIT' },
  { name: 'intermediate total over policy cap fails before final', frames: () => [{ ...part(4), usage: usage(4, 1022) }, terminal(4), final(4)], maxTotalTokens: 1024, code: 'INFERENCE_LIMIT' },
  { name: 'unsupported terminal length remains rejected with valid cumulative usage', frames: () => [part(0), terminal(3, 'length'), final(3)] },
];
for (const fixture of invalid) test(`${fixture.name}: no receipt lookup, evidence or release`, async () => {
  const h = harness(fixture.frames(), fixture.maxTotalTokens === undefined ? {} : { maxTotalTokens: fixture.maxTotalTokens });
  await assert.rejects(h.request(), { code: fixture.code ?? 'INFERENCE_RESPONSE' });
  assert.deepEqual(h.counts(), { fetches: 1, receipts: 0 }); assert.equal(h.evidence.length, 0); assert.equal(h.released.length, 0);
});

test('valid cumulative usage still releases nothing when provider receipt verification fails', async () => {
  const receipt = deferred<InferenceReceipt>(), h = harness(progress(), { receipt: receipt.promise });
  const request = h.request(); await tick();
  receipt.reject(new Error('Synthetic private verifier detail.'));
  await assert.rejects(request, { code: 'INFERENCE_VERIFICATION' });
  assert.deepEqual(h.counts(), { fetches: 1, receipts: 1 }); assert.equal(h.evidence.length, 0); assert.equal(h.released.length, 0);
});
