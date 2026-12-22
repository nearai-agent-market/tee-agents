import assert from 'node:assert/strict';
import test from 'node:test';
import { AssignmentPolicy, type AssignmentApproval } from '../../src/services/gateway-policy.ts';
import type { MarketContext } from '../../src/market/types.ts';

const scope = { tenantId: 'tenant', threadId: 'thread', assignmentId: 'assignment' };
const digest = 'sha256:' + 'a'.repeat(64);
const approval = (): AssignmentApproval => ({ ...scope, packageDigest: digest, expiresAt: 200, tools: ['market_get_assignment', 'market_submit_deliverable'], outputKinds: ['report'] });
function context(): MarketContext { return { ...scope, lease: { ...scope, workerId: 'worker', generation: 1, epoch: 'epoch', expiresAt: 200 }, guard: { signal: new AbortController().signal, assertActive: async () => {} }, allowedTools: new Set(['market_submit_deliverable']) }; }

test('operator output approval is bound to exact assignment, package, output kind and expiration', async () => {
  let now = 100; let currentPackage = digest;
  const raw = approval(); const policy = new AssignmentPolicy([raw], () => currentPackage, () => now);
  raw.outputKinds.push('cancel'); // Caller mutation cannot grant more output kinds.
  assert.deepEqual([...policy.allowedTools(scope)], ['market_get_assignment', 'market_submit_deliverable']);
  await policy.approveOutput(context(), 'report', { markdown: 'authorized report' });
  await assert.rejects(policy.approveOutput(context(), 'cancel', {}), { code: 'MARKET_OUTPUT_DENIED' });
  for (const foreign of [{ ...scope, tenantId: 'other' }, { ...scope, threadId: 'other' }, { ...scope, assignmentId: 'other' }]) assert.throws(() => policy.allowedTools(foreign), { code: 'MARKET_POLICY' });
  currentPackage = 'sha256:' + 'b'.repeat(64);
  assert.throws(() => policy.allowedTools(scope), { code: 'MARKET_POLICY' });
  currentPackage = digest; now = 200;
  await assert.rejects(policy.approveOutput(context(), 'report', {}), { code: 'MARKET_POLICY' });
});

test('policy never provides a default output grant and respects final lease cancellation', async () => {
  const readOnly = { ...approval(), outputKinds: [] };
  const policy = new AssignmentPolicy([readOnly], () => digest, () => 100);
  await assert.rejects(policy.approveOutput(context(), 'report', {}), { code: 'MARKET_OUTPUT_DENIED' });
  const cancelled = context(); cancelled.guard = { signal: AbortSignal.abort(), assertActive: async () => {} };
  await assert.rejects(policy.approveOutput(cancelled, 'report', {}));
  const revoked = context(); revoked.guard.assertActive = async () => { throw new Error('revoked'); };
  await assert.rejects(policy.approveOutput(revoked, 'report', {}), /revoked/);
  for (const invalid of [undefined, [approval(), approval()], [{ ...approval(), tools: ['arbitrary_http'] }], [{ ...approval(), expiresAt: 99 }], [{ ...approval(), outputKinds: undefined }]]) {
    assert.throws(() => new AssignmentPolicy(invalid, () => digest, () => 100));
  }
});
