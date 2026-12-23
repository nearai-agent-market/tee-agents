import test from 'node:test';
import assert from 'node:assert/strict';
import { checkpointFailureDiagnostic, validateCheckpointFailureDiagnostic } from '../../src/worker/checkpoint-diagnostics.ts';
import { CheckpointTransferUncertain, checkpointTransferActions } from '../../src/storage/transfer-diagnostics.ts';
import { verifiedRequestFailureCause } from '../../src/providers/channel.ts';

test('trusted transfer wrappers preserve public uncertainty and project only finite action and native code', () => {
  for (const action of checkpointTransferActions) {
    const native = Object.assign(new Error('private endpoint and response'), { code: 'ECONNRESET', cause: { secret: 'private' } });
    const error = new CheckpointTransferUncertain(action, native);
    const expected = { stage: 'capture', code: 'TRANSFER_UNCERTAIN', transfer: { action, cause: 'ECONNRESET' } };
    assert.equal(error.code, 'TRANSFER_UNCERTAIN'); assert.equal(error.status, 503);
    assert.deepEqual(checkpointFailureDiagnostic('capture', error), expected);
    assert.deepEqual(validateCheckpointFailureDiagnostic(JSON.parse(JSON.stringify(expected))), expected);
    assert.equal(JSON.stringify(error).includes('private'), false);
    assert.equal(Object.hasOwn(error, 'cause'), false);
  }
});

test('arbitrary errors cannot manufacture trusted transfer detail or timeout attribution', () => {
  assert.deepEqual(checkpointFailureDiagnostic('capture', { code: 'TRANSFER_UNCERTAIN', transfer: { action: 'commit', cause: 'timeout' } }), { stage: 'capture', code: 'TRANSFER_UNCERTAIN' });
  for (const error of [{ code: 'ABORT_ERR' }, { code: 'timeout' }, { code: 'cancelled' }, new DOMException('private', 'AbortError'), { code: 'secret'.repeat(100_000) }]) {
    assert.equal(verifiedRequestFailureCause(error), 'unknown');
    assert.deepEqual(checkpointFailureDiagnostic('capture', new CheckpointTransferUncertain('commit', error)), { stage: 'capture', code: 'TRANSFER_UNCERTAIN', transfer: { action: 'commit', cause: 'unknown' } });
  }
});

test('diagnostic extraction does not execute hostile error getters or traverse causes', () => {
  let reads = 0;
  const error = Object.defineProperties({}, { code: { get() { reads++; throw new Error('private'); } }, cause: { get() { reads++; return error; } }, transfer: { get() { reads++; return {}; } } });
  assert.deepEqual(checkpointFailureDiagnostic('capture', error), { stage: 'capture', code: 'UNKNOWN' });
  assert.equal(verifiedRequestFailureCause(error), 'unknown');
  assert.deepEqual(checkpointFailureDiagnostic('capture', new CheckpointTransferUncertain('commit', error)), { stage: 'capture', code: 'TRANSFER_UNCERTAIN', transfer: { action: 'commit', cause: 'unknown' } });
  assert.equal(reads, 0);
  const hostile = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('private'); } });
  assert.equal(verifiedRequestFailureCause(hostile), 'unknown');
});

test('wire validation rejects missing, extra, unbounded and accessor fields without executing them', () => {
  const base = { stage: 'capture', code: 'TRANSFER_UNCERTAIN' }, transfer = { action: 'commit', cause: 'timeout' };
  let reads = 0;
  const accessor = (value: object, key: string) => Object.defineProperty({ ...value }, key, { enumerable: true, get() { reads++; return 'private'; } });
  for (const value of [
    { ...base, transfer: undefined }, { ...base, transfer: null }, { ...base, transfer: {} },
    { ...base, transfer: { ...transfer, message: 'private' } }, { ...base, transfer: { ...transfer, cause: 'private'.repeat(100_000) } },
    { ...base, transfer: { ...transfer, action: 'delete' } }, { ...base, code: 'UNKNOWN', transfer },
    accessor({ ...base, transfer }, 'transfer'), accessor(base, 'stage'), accessor(base, 'code'),
    { ...base, transfer: accessor(transfer, 'action') }, { ...base, transfer: accessor(transfer, 'cause') },
    { ...base, transfer: { ...transfer, [Symbol('private')]: true } },
  ]) assert.throws(() => validateCheckpointFailureDiagnostic(value), { code: 'CHECKPOINT_DIAGNOSTIC' });
  assert.equal(reads, 0);
  assert.deepEqual(validateCheckpointFailureDiagnostic(base), base);
});
