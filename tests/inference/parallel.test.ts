import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import test from 'node:test';
import { VerifiedChatGateway } from '../../src/inference/gateway.ts';
import { validatePolicy } from '../../src/inference/policy.ts';
import type { InferenceReceipt } from '../../src/inference/types.ts';
import { chat, deferred, guard, jsonCompletion, jsonResponse, policy, syntheticClient, tick } from './fixtures.ts';

test('50 synthetic concurrent clients preserve per-thread evidence and output; queued 51st can cancel without starting', async () => {
  // Synthetic SDK adapter responses exercise application admission, never live TEE readiness.
  const configured = policy(); configured.limits.maxConcurrentRequests = 50; configured.limits.queueDepth = 1;
  const context = new AsyncLocalStorage<string>();
  const receipts = Array.from({ length: 50 }, () => deferred<InferenceReceipt>());
  const evidence = new Set<string>(), outputs = new Map<string, string>(); let clients = 0;
  const gateway = new VerifiedChatGateway(configured, {
    clientFactory: () => {
      const owner = context.getStore(); assert(owner); const index = Number(owner.slice('thread-'.length)); clients++;
      return syntheticClient(() => new Response(JSON.stringify(jsonCompletion({ id: owner, choices: [{ index: 0, message: { role: 'assistant', content: 'private-' + owner }, finish_reason: 'stop' }] })), { headers: { 'content-type': 'application/json' } }), {
        verifyResponse: async id => { assert.equal(id, owner); assert.equal(context.getStore(), owner); return receipts[index]!.promise; },
      });
    },
    recordEvidence: async value => { assert.equal(value.completionId, context.getStore()); assert(!evidence.has(value.completionId)); evidence.add(value.completionId); },
  });
  const work = Array.from({ length: 50 }, (_unused, i) => {
    const owner = 'thread-' + i;
    return context.run(owner, () => gateway.request({ body: chat(), guard: guard(), release: value => {
      assert.equal(context.getStore(), owner);
      const result = JSON.parse(Buffer.from(value.body).toString()); assert.equal(result.id, owner);
      outputs.set(owner, result.choices[0].message.content);
    } }));
  });
  await tick(); assert.equal(clients, 50); assert.deepEqual(gateway.state, { active: 50, queued: 0 });
  const controller = new AbortController();
  const queued = context.run('queued', () => gateway.request({ body: chat(), guard: guard(controller), release: () => assert.fail('Cancelled queued output') }));
  assert.equal(gateway.state.queued, 1);
  await assert.rejects(gateway.request({ body: chat(), guard: guard(), release: () => assert.fail('Overflow output') }), { code: 'INFERENCE_QUEUE_FULL' });
  controller.abort(); await assert.rejects(queued, { code: 'INFERENCE_CANCELLED' });
  assert.equal(clients, 50); assert.equal(gateway.state.queued, 0);
  // Reverse completion order exercises isolation independently of admission order.
  for (let i = 49; i >= 0; i--) { receipts[i]!.resolve({ id: 'thread-' + i, signatureKind: 'provider_tee' }); await tick(); }
  await Promise.all(work); await gateway.whenRequestsSettled();
  assert.equal(evidence.size, 50); assert.equal(outputs.size, 50);
  for (let i = 0; i < 50; i++) assert.equal(outputs.get('thread-' + i), 'private-thread-' + i);
  assert.deepEqual(gateway.state, { active: 0, queued: 0 });
});

test('parallel cancellation retains its active slot until the underlying receipt settles', async () => {
  const configured = policy(); configured.limits.maxConcurrentRequests = 2; configured.limits.queueDepth = 1;
  const receipts = [deferred<InferenceReceipt>(), deferred<InferenceReceipt>()]; let clients = 0, outputs = 0;
  const gateway = new VerifiedChatGateway(configured, {
    clientFactory: () => {
      const index = clients++;
      return syntheticClient(jsonResponse, { verifyResponse: id => receipts[index]?.promise ?? Promise.resolve({ id, signatureKind: 'provider_tee' }) });
    }, recordEvidence: async () => {},
  });
  const controller = new AbortController();
  const first = gateway.request({ body: chat(), guard: guard(controller), release: () => assert.fail('Cancelled output') });
  const second = gateway.request({ body: chat(), guard: guard(), release: () => { outputs++; } });
  await tick();
  controller.abort(); await assert.rejects(first, { code: 'INFERENCE_CANCELLED' });
  assert.equal(gateway.state.active, 2);
  const third = gateway.request({ body: chat(), guard: guard(), release: () => { outputs++; } });
  await tick(); assert.equal(clients, 2); assert.equal(gateway.state.queued, 1);
  receipts[0]!.resolve({ id: 'synthetic-completion', signatureKind: 'provider_tee' });
  await tick(); assert.equal(clients, 3);
  receipts[1]!.resolve({ id: 'synthetic-completion', signatureKind: 'provider_tee' });
  await Promise.all([second, third]); await gateway.whenRequestsSettled();
  assert.equal(outputs, 2); assert.equal(gateway.state.active, 0);
});

test('parallelism and aggregate response-buffer ceilings fail closed while legacy policies remain serial', () => {
  assert.equal(validatePolicy(policy()).limits.maxConcurrentRequests, 1);
  for (const maximum of [0, -1, 51, 1.5, '50', null]) {
    const configured = policy(); (configured.limits as unknown as Record<string, unknown>).maxConcurrentRequests = maximum;
    assert.throws(() => validatePolicy(configured), { code: 'INFERENCE_POLICY' });
  }
  const excessive = policy(); excessive.limits.maxConcurrentRequests = 50; excessive.limits.responseBytes = 16 * 1024 * 1024;
  assert.throws(() => validatePolicy(excessive), { code: 'INFERENCE_POLICY' });
  excessive.limits.responseBytes = 1024 * 1024; assert.equal(validatePolicy(excessive).limits.maxConcurrentRequests, 50);
});
