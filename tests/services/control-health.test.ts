import assert from 'node:assert/strict';
import test from 'node:test';
import { validateControlBootstrapReceipt, assertControlBootstrapHealth } from '../../src/services/control-health.ts';
import { createControlService } from '../../src/services/control.ts';
import { createControlBootstrap } from '../../src/services/control-bootstrap.ts';
import { startControl } from '../../src/services/control-startup.ts';

const receipt = () => ({ bootstrapId: 'synthetic-control-bootstrap', environmentDigest: '12'.repeat(32), instanceId: 'ee'.repeat(20) });
test('receipt snapshots exact public fields and rejects incomplete, malformed or credential-bearing objects before service effects', async () => {
  const original = receipt(), copied = validateControlBootstrapReceipt(original); original.bootstrapId = 'changed';
  assert.equal(copied.bootstrapId, 'synthetic-control-bootstrap'); assert(Object.isFrozen(copied));
  for (const raw of [null, {}, { bootstrapId: 'only-one' }, { ...receipt(), token: 'synthetic-private-value' }, { ...receipt(), instanceId: 'invalid' }, { ...receipt(), environmentDigest: 'not-a-digest' }, { ...receipt(), bootstrapId: 'bad\nvalue' }]) {
    assert.throws(() => validateControlBootstrapReceipt(raw));
    assert.throws(() => createControlService({ bootstrapReceipt: raw } as never));
    assert.throws(() => createControlBootstrap({ bootstrapReceipt: raw } as never));
    await assert.rejects(startControl('/nonexistent-no-file-read-expected', raw as never), error => (error as { code?: string }).code !== 'ENOENT');
  }
});
test('observer contract refuses extra fields, stale schema and secret/config response expansion', () => {
  const expected = receipt(), health = { schema: 'tee-agents/control-health@1', ...expected };
  assert.doesNotThrow(() => assertControlBootstrapHealth(health, expected));
  for (const raw of [null, { ...health, schema: 'tee-agents/worker-health@1' }, { ...health, credentials: {} }, { ...health, configuration: {} }, { ...health, environmentDigest: '34'.repeat(32) }]) assert.throws(() => assertControlBootstrapHealth(raw, expected), { code: 'CONTROL_BOOTSTRAP_OBSERVATION' });
});
