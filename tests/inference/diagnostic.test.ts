import assert from 'node:assert/strict';
import test from 'node:test';
import { VerifiedChatGateway } from '../../src/inference/gateway.ts';
import type { InferenceResponseDiagnostic } from '../../src/inference/types.ts';
import { chat, guard, jsonCompletion, jsonResponse, policy, syntheticClient } from './fixtures.ts';

async function failure(body: unknown, responseOptions?: ResponseInit) {
  const diagnostics: Readonly<InferenceResponseDiagnostic>[] = []; let receipts = 0; let evidence = 0; let releases = 0;
  const gateway = new VerifiedChatGateway(policy(), {
    clientFactory: () => syntheticClient(() => new Response(typeof body === 'string' ? body : JSON.stringify(body), responseOptions ?? { headers: { 'content-type': 'application/json' } }), { verifyResponse: async id => { receipts++; return { id, signatureKind: 'provider_tee' }; } }),
    recordEvidence: async () => { evidence++; }, onResponseFailure: diagnostic => { diagnostics.push(diagnostic); },
  });
  await assert.rejects(gateway.request({ body: chat(), guard: guard(), release: () => { releases++; } }), { code: 'INFERENCE_RESPONSE' });
  assert.equal(receipts, 0); assert.equal(evidence, 0); assert.equal(releases, 0); assert.equal(diagnostics.length, 1);
  const diagnostic = diagnostics[0]!;
  assert(Object.isFrozen(diagnostic)); assert.equal(diagnostic.verification, 'unverified'); assert.equal(diagnostic.schemaVersion, 1);
  assert.equal(Object.values(diagnostic).some(value => value !== null && typeof value === 'object'), false);
  assert(Buffer.byteLength(JSON.stringify(diagnostic)) < 2048);
  return diagnostic;
}

test('diagnostic distinguishes unsupported finish reason without releasing or recording unverified content', async () => {
  const body = jsonCompletion({ choices: [{ index: 0, message: { role: 'assistant', content: 'synthetic-private-model-content', reasoning_content: 'synthetic-private-reasoning' }, finish_reason: 'length' }] });
  const diagnostic = await failure(body);
  assert.equal(diagnostic.stage, 'completion'); assert.equal(diagnostic.finishReason, 'length');
  assert.equal(diagnostic.json, 'object'); assert.equal(diagnostic.objectMatches, true); assert.equal(diagnostic.modelMatches, true);
  assert.equal(diagnostic.usageCountsValid, true); assert.equal(diagnostic.usageTotalMatches, true);
  assert.equal(diagnostic.completionTokens, 3); assert.equal(diagnostic.totalTokens, 13);
  assert.equal(diagnostic.toolCount, 0); assert.doesNotMatch(JSON.stringify(diagnostic), /synthetic-private|synthetic-completion/);
});

test('only fixed enum labels and known-field booleans cross the diagnostic boundary', async () => {
  const secret = 'synthetic-secret-provider-payload';
  const diagnostic = await failure({ id: secret, object: secret, model: secret, [secret]: secret,
    choices: [{ index: 9, message: { role: secret, content: { private: secret }, tool_calls: [{ id: secret, type: 'function', function: { name: secret, arguments: JSON.stringify({ private: secret }) } }] }, finish_reason: secret }],
    usage: { prompt_tokens: secret, completion_tokens: -1, total_tokens: 1e100 },
  });
  assert.equal(diagnostic.finishReason, 'other'); assert.equal(diagnostic.modelMatches, false); assert.equal(diagnostic.objectMatches, false);
  assert.equal(diagnostic.messageRoleValid, false); assert.equal(diagnostic.textFieldsValid, false); assert.equal(diagnostic.toolNamesDeclared, false);
  assert.equal(diagnostic.toolArgumentsObject, true); assert.equal(diagnostic.toolIdsValid, true);
  assert.equal(diagnostic.usageCountsValid, false); assert.equal(diagnostic.completionTokens, null); assert.equal(diagnostic.totalTokens, null);
  assert(!JSON.stringify(diagnostic).includes(secret));
});

test('header and JSON failure metadata never copies the raw MIME value or response bytes', async () => {
  const header = await failure('private-response', { headers: { 'content-type': 'private-mime' } });
  assert.equal(header.stage, 'headers'); assert.equal(header.contentType, 'other'); assert.equal(header.bodyBytes, null); assert.equal(header.json, 'unread');
  const invalid = await failure('{private-invalid-json');
  assert.equal(invalid.stage, 'completion'); assert.equal(invalid.json, 'invalid'); assert.equal(invalid.bodyBytes, 21);
  assert.doesNotMatch(JSON.stringify([header, invalid]), /private-/);
});

test('missing usage and inconsistent totals stay rejected with distinguishable metadata', async () => {
  const missing = await failure(jsonCompletion({ usage: null }));
  assert.equal(missing.usagePresent, false); assert.equal(missing.usageCountsValid, null);
  const wrong = await failure(jsonCompletion({ usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 99 } }));
  assert.equal(wrong.usagePresent, true); assert.equal(wrong.usageCountsValid, true); assert.equal(wrong.usageTotalMatches, false);
});

test('optional diagnostic observer failure cannot alter rejection or release bytes', async () => {
  let releases = 0;
  const gateway = new VerifiedChatGateway(policy(), {
    clientFactory: () => syntheticClient(() => new Response('{}', { headers: { 'content-type': 'application/json' } })),
    recordEvidence: async () => assert.fail('No evidence for invalid response'),
    onResponseFailure: () => { throw new Error('synthetic-secret-observer-error'); },
  });
  await assert.rejects(gateway.request({ body: chat(), guard: guard(), release: () => { releases++; } }), { code: 'INFERENCE_RESPONSE' });
  assert.equal(releases, 0);
});

test('no compatibility diagnostic runs for successful responses or receipt verification failure', async () => {
  for (const verified of [true, false]) {
    let diagnostics = 0;
    const gateway = new VerifiedChatGateway(policy(), {
      clientFactory: () => syntheticClient(jsonResponse, { verifyResponse: async id => { if (!verified) throw new Error('synthetic receipt error'); return { id, signatureKind: 'provider_tee' }; } }),
      recordEvidence: async () => {}, onResponseFailure: () => { diagnostics++; },
    });
    const operation = gateway.request({ body: chat(), guard: guard(), release: () => {} });
    if (verified) await operation; else await assert.rejects(operation, { code: 'INFERENCE_VERIFICATION' });
    assert.equal(diagnostics, 0);
  }
});
