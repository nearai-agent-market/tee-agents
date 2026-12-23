import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, InferenceClient, VerificationError } from '@nearai/inference-sdk/node';
import { InferenceError } from '../../src/inference/errors.ts';
import { sdkFetchInferenceError } from '../../src/inference/sdk-errors.ts';
import { isSdkInferenceErrorCode, sdkFetchCodeMap, sdkInferenceErrorCodes } from '../../src/inference/sdk-error-codes.ts';
import { createNearClientFactory } from '../../src/inference/near-client.ts';
import { gatewayResponseFailure, validateGatewayFailureDiagnostic } from '../../src/worker/gateway-diagnostics.ts';
import { chat, policy } from './fixtures.ts';

const secret = 'SYNTHETIC_PRIVATE_URL_TOKEN_BODY';
const imageFailure = () => new VerificationError({ code: 'provenance.image_request_failed', details: { imageRepository: secret, digest: secret }, retryable: true });
const apiStatus = (status: number) => new ApiError({ code: 'api.http_status', details: { resource: 'image_provenance', status }, retryable: true });

test('official SDK constructors retain distinct finite fetch, provenance and binding failures without details', () => {
  const cases = [
    [imageFailure(), 'INFERENCE_SDK_PROVENANCE_IMAGE_REQUEST_FAILED'],
    [new VerificationError({ code: 'provenance.compose_file_request_failed', details: { repository: secret, commit: secret, file: secret, status: 429 }, retryable: true }), 'INFERENCE_SDK_PROVENANCE_COMPOSE_FILE_REQUEST_FAILED'],
    [new VerificationError({ code: 'provenance.image_verification_failed', details: { digest: secret, reasons: [] }, retryable: false }), 'INFERENCE_SDK_PROVENANCE_IMAGE_VERIFICATION_FAILED'],
    [new VerificationError({ code: 'binding.report_data_mismatch', details: { source: 'signerTlsBinding' } }), 'INFERENCE_SDK_BINDING_REPORT_DATA_MISMATCH'],
    [new VerificationError({ code: 'policy.debug_enabled' }), 'INFERENCE_SDK_POLICY_DEBUG_ENABLED'],
    [new ApiError({ code: 'api.transport_failed', details: { resource: 'image_provenance', reason: 'request' }, retryable: true }), 'INFERENCE_SDK_API_TRANSPORT_FAILED'],
    [apiStatus(401), 'INFERENCE_SDK_API_HTTP_AUTH'], [apiStatus(403), 'INFERENCE_SDK_API_HTTP_AUTH'],
    [apiStatus(429), 'INFERENCE_SDK_API_HTTP_RATE_LIMIT'], [apiStatus(500), 'INFERENCE_SDK_API_HTTP_STATUS'],
  ] as const;
  for (const [failure, code] of cases) {
    const result = sdkFetchInferenceError(new Error(secret, { cause: failure }));
    assert.equal(result.code, code); assert.equal(result.status, 502);
    assert.equal(result.message, 'The inference SDK request failed.');
    assert.equal(result.cause, undefined); assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_PRIVATE|retryable|details/);
  }
  // An outer image-fetch diagnosis is not reinterpreted from an inner HTTP error.
  const outer = imageFailure(); Object.defineProperty(outer, 'cause', { value: apiStatus(429) });
  assert.equal(sdkFetchInferenceError(outer).code, 'INFERENCE_SDK_PROVENANCE_IMAGE_REQUEST_FAILED');
});

test('every explicitly registered code is HTTP 502 and accepted by the exact worker envelope vocabulary', () => {
  for (const [sdkCode, code] of Object.entries(sdkFetchCodeMap)) {
    const failure = imageFailure(); Object.defineProperty(failure, 'failure', { value: { code: sdkCode } });
    assert.equal(sdkFetchInferenceError(failure).code, code);
  }
  for (const code of sdkInferenceErrorCodes) {
    const error = new InferenceError(code);
    assert.equal(error.status, 502);
    const body = Buffer.from(JSON.stringify({ error: { code, message: error.message } }));
    assert.deepEqual(gatewayResponseFailure(502, body), { stage: 'upstream', code, status: 502 });
  }
  for (const code of ['INFERENCE_SDK_PRIVATE', 'INFERENCE_SDK_API_HTTP_STATUS_' + secret, '__proto__']) {
    assert.equal(isSdkInferenceErrorCode(code), false);
    assert.throws(() => validateGatewayFailureDiagnostic({ stage: 'upstream', code, status: 502 }), { code: 'GATEWAY_DIAGNOSTIC' });
    assert.equal(gatewayResponseFailure(502, Buffer.from(JSON.stringify({ error: { code } }))).code, 'UPSTREAM_REJECTED');
  }
});

test('unknown and hostile errors cannot invoke getters or export arbitrary fields', () => {
  let reads = 0;
  const getter = () => { reads++; throw new Error(secret); };
  const causeGetter = new Error(secret); Object.defineProperty(causeGetter, 'cause', { get: getter });
  const failureGetter = imageFailure(); Object.defineProperty(failureGetter, 'failure', { get: getter });
  const codeGetter = imageFailure(); Object.defineProperty(codeGetter.failure, 'code', { get: getter });
  const inherited = new Error(secret); Object.setPrototypeOf(inherited, Object.assign(Object.create(Error.prototype), { cause: imageFailure() }));
  const hostileProxy = new Proxy({}, { getPrototypeOf: getter });
  for (const value of [undefined, secret, new Error(secret), { failure: { code: 'provenance.image_request_failed' } }, causeGetter, failureGetter, codeGetter, inherited, hostileProxy]) {
    assert.equal(sdkFetchInferenceError(value).code, 'INFERENCE_UPSTREAM');
  }
  const unknownCode = imageFailure(); Object.defineProperty(unknownCode, 'failure', { value: { code: secret } });
  assert.equal(sdkFetchInferenceError(unknownCode).code, 'INFERENCE_UPSTREAM');
  for (const field of ['details', 'status']) {
    const value = apiStatus(429);
    Object.defineProperty(field === 'details' ? value.failure : (value.failure as { details: object }).details, field, { get: getter });
    assert.equal(sdkFetchInferenceError(value).code, 'INFERENCE_SDK_API_HTTP_STATUS');
  }
  const sdk = imageFailure();
  for (const field of ['cause', 'message', 'retryable', 'toJSON']) Object.defineProperty(sdk, field, { get: getter });
  assert.equal(sdkFetchInferenceError(sdk).code, 'INFERENCE_SDK_PROVENANCE_IMAGE_REQUEST_FAILED');
  assert.equal(reads, 1); // Only Proxy's instanceof trap is unavoidable; no property accessor is evaluated.
});

test('cause extraction is cycle-safe, bounded, and preserves explicit platform inference failures', () => {
  const exact = new InferenceError('INFERENCE_POLICY'); assert.equal(sdkFetchInferenceError(exact), exact);
  const cyclic = new Error(secret); cyclic.cause = cyclic;
  assert.equal(sdkFetchInferenceError(cyclic).code, 'INFERENCE_UPSTREAM');
  let nested: Error = imageFailure();
  for (let i = 0; i < 15; i++) nested = new Error(secret, { cause: nested });
  assert.equal(sdkFetchInferenceError(nested).code, 'INFERENCE_SDK_PROVENANCE_IMAGE_REQUEST_FAILED');
  assert.equal(sdkFetchInferenceError(new Error(secret, { cause: nested })).code, 'INFERENCE_UPSTREAM');
});

test('production SDK fetch boundary maps once with fixed routing and preserves cancellation precedence', async t => {
  let calls = 0; let aborted: AbortController | undefined; let failure: unknown = imageFailure();
  // The pinned SDK owns fetch on each instance; fail its verification-start method
  // while exercising the real SDK fetch/parser, with all network access forbidden.
  t.mock.method(InferenceClient.prototype as unknown as { startVerification(model: string): Promise<never> }, 'startVerification', async (model: string) => {
    calls++; assert.equal(model, policy().model);
    await new Promise<void>(resolve => setImmediate(resolve));
    aborted?.abort(new InferenceError('INFERENCE_DEADLINE')); throw failure;
  });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request'); });
  const client = createNearClientFactory(policy(), 'synthetic-key')();
  await assert.rejects(client.fetch(JSON.stringify(chat()), new AbortController().signal), { code: 'INFERENCE_SDK_PROVENANCE_IMAGE_REQUEST_FAILED', status: 502 });
  assert.equal(calls, 1);
  const explicit = new InferenceError('INFERENCE_MODEL'); failure = explicit;
  await assert.rejects(client.fetch(JSON.stringify(chat()), new AbortController().signal), error => error === explicit);
  aborted = new AbortController(); failure = imageFailure();
  await assert.rejects(client.fetch(JSON.stringify(chat()), aborted.signal), { code: 'INFERENCE_DEADLINE' });
  assert.equal(calls, 3);
  await assert.rejects(client.fetch(JSON.stringify(chat()), AbortSignal.abort(secret)), { code: 'INFERENCE_CANCELLED' });
  assert.equal(calls, 3); client.clear();
});

test('receipt verification retains its existing SDK error and retry policy rather than fetch classification', async t => {
  const failure = imageFailure();
  t.mock.method(InferenceClient.prototype, 'verifyResponse', async () => { throw failure; });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request'); });
  const client = createNearClientFactory(policy(), 'synthetic-key')();
  await assert.rejects(client.verifyResponse('synthetic-completion'), error => error === failure);
  assert.equal(client.retryableReceiptError(failure), true); client.clear();
});
