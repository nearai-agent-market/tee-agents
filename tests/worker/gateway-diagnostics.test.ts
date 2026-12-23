import test from 'node:test';
import assert from 'node:assert/strict';
import { gatewayFailureDiagnostic, gatewayResponseFailure, validateGatewayFailureDiagnostic } from '../../src/worker/gateway-diagnostics.ts';

test('gateway diagnostics project finite identities without exception text or hostile getters', () => {
  assert.deepEqual(gatewayFailureDiagnostic('connect', { code: 'ECONNRESET', message: 'private' }), { stage: 'connect', code: 'ECONNRESET' });
  assert.deepEqual(gatewayFailureDiagnostic('connect', { get code() { throw new Error('private'); } }), { stage: 'connect', code: 'UNKNOWN' });
  assert.deepEqual(gatewayFailureDiagnostic('upstream', new DOMException('private', 'TimeoutError')), { stage: 'upstream', code: 'OPERATION_TIMEOUT' });
});
test('gateway error responses exclude raw text and reject invented or oversized codes', () => {
  const project = (value: unknown) => gatewayResponseFailure(502, Buffer.from(JSON.stringify(value)));
  assert.deepEqual(project({ error: { code: 'INFERENCE_LIMIT', message: 'private' } }), { stage: 'upstream', code: 'INFERENCE_LIMIT', status: 502 });
  for (const value of [{ error: { code: 'private-secret' } }, { error: { code: 'INFERENCE_LIMIT', cause: 'private' } }, { error: { code: 'INFERENCE_LIMIT' }, extra: true }, { error: { code: 'INFERENCE_LIMIT', message: 'x'.repeat(4096) } }]) {
    assert.deepEqual(project(value), { stage: 'upstream', code: 'UPSTREAM_REJECTED', status: 502 });
  }
  assert.equal(gatewayResponseFailure(502, Buffer.from('not-json')).code, 'UPSTREAM_REJECTED');
});
test('remote diagnostic validation accepts only bounded finite stage/code/status fields', () => {
  for (const value of [{ stage: 'private', code: 'UNKNOWN' }, { stage: 'connect', code: 'private' }, { stage: 'connect', code: 'UNKNOWN', status: 502 }, { stage: 'upstream', code: 'UNKNOWN', status: 200 }, { stage: 'upstream', code: 'UNKNOWN', status: 600 }, { stage: 'upstream', code: 'UNKNOWN', message: 'private' }]) assert.throws(() => validateGatewayFailureDiagnostic(value));
  assert.deepEqual(validateGatewayFailureDiagnostic({ stage: 'upstream', code: 'UNKNOWN', status: 503 }), { stage: 'upstream', code: 'UNKNOWN', status: 503 });
});
