import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, chmod, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { GatewayRecords } from '../../src/services/gateway-records.ts';
import { PlatformError } from '../../src/core/errors.ts';
import type { InferenceEvidence } from '../../src/inference/types.ts';

const scope = { tenantId: 'tenant', threadId: 'thread', assignmentId: 'assignment' };
async function fixture(t: test.TestContext, limits = { maxRecordBytes: 4096, maxThreadBytes: 16384 }) {
  const root = await mkdtemp(join(tmpdir(), 'gateway-records-')); await chmod(root, 0o700);
  const path = join(root, 'gateway.db'); const terminal = new Set<string>(); let deletionAuthorized = false;
  const options = { path, ...limits,
    assertScope(value: { tenantId: string; threadId: string; assignmentId?: string }) {
      assert(!terminal.has(value.tenantId + '/' + value.threadId), 'thread revoked');
      if (value.assignmentId !== undefined) assert(value.assignmentId === 'assignment' || value.assignmentId === 'other-assignment');
    },
    assertDeleted() { assert(deletionAuthorized, 'deletion not authorized'); },
  };
  let records = new GatewayRecords(options);
  t.after(async () => { records.close(); await rm(root, { recursive: true, force: true }); });
  return { root, path, get records() { return records; }, terminal,
    authorizeDeletion() { deletionAuthorized = true; },
    reopen() { records.close(); records = new GatewayRecords(options); return records; },
  };
}
test('gateway payload, result and artifact remain durable and assignment scoped after reopening SQLite', async t => {
  const f = await fixture(t);
  const payload = await f.records.putPayload(scope, '{"body":"private result"}');
  assert.equal(await f.records.putPayload(scope, '{"body":"private result"}'), payload);
  await f.records.putResult(scope, 'intent', { accepted: true, handle: 'opaque' });
  const bytes = Buffer.from('private artifact');
  const artifact = await f.records.register({ scope, filename: 'report.md', contentType: 'text/markdown', byteSize: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), bytes });
  f.reopen();
  assert.equal(await f.records.putPayload(scope, '{"body":"private result"}'), payload);
  assert.deepEqual(await f.records.getResult(scope, 'intent'), { accepted: true, handle: 'opaque' });
  assert.deepEqual((await f.records.get(scope, artifact)).bytes, bytes);
  for (const foreign of [{ ...scope, tenantId: 'other' }, { ...scope, threadId: 'other' }, { ...scope, assignmentId: 'other-assignment' }]) {
    await assert.rejects(f.records.getResult(foreign, 'intent'), { code: 'GATEWAY_RECORD_MISSING' });
    await assert.rejects(f.records.get(foreign, artifact), { code: 'GATEWAY_RECORD_MISSING' });
  }
  await assert.rejects(f.records.getProof(scope, 'intent', 'agent-invented-proof'), { code: 'GATEWAY_RECONCILIATION_REQUIRED' });
});

test('durable results cannot be overwritten and quota failure never publishes a partial record', async t => {
  const f = await fixture(t, { maxRecordBytes: 1024, maxThreadBytes: 1100 });
  await f.records.putResult(scope, 'intent', { result: 'a'.repeat(800) });
  await assert.rejects(f.records.putResult(scope, 'intent', { result: 'different' }), { code: 'GATEWAY_CONFLICT' });
  await assert.rejects(f.records.putResult(scope, 'too-big', { result: 'a'.repeat(1024) }), { code: 'GATEWAY_LIMIT' });
  await assert.rejects(f.records.putResult(scope, 'over-quota', { result: 'a'.repeat(400) }), { code: 'GATEWAY_LIMIT' });
  f.reopen();
  assert.deepEqual(await f.records.getResult(scope, 'intent'), { result: 'a'.repeat(800) });
  await assert.rejects(f.records.getResult(scope, 'over-quota'), { code: 'GATEWAY_RECORD_MISSING' });
  await assert.rejects(f.records.register({ scope, filename: 'x', contentType: 'text/plain', byteSize: 1, sha256: 'a'.repeat(64), bytes: Buffer.from('x') }), { code: 'GATEWAY_ARTIFACT' });
});

test('terminal deletion durably fences late writes, removes only the target thread and never accepts an agent proof', async t => {
  const f = await fixture(t); const other = { ...scope, threadId: 'other' };
  await f.records.putResult(scope, 'intent', { private: true }); await f.records.putResult(other, 'intent', { keep: true });
  await assert.rejects(f.records.removeThread(scope), /deletion not authorized/);
  f.terminal.add('tenant/thread');
  await assert.rejects(f.records.putPayload(scope, '{}'), /thread revoked/);
  f.authorizeDeletion(); await f.records.removeThread(scope);
  f.terminal.clear(); f.reopen(); // Independent local tombstone also fences a stale caller.
  await assert.rejects(f.records.putResult(scope, 'late', {}), { code: 'THREAD_DELETED' });
  await assert.rejects(f.records.getResult(scope, 'intent'), { code: 'THREAD_DELETED' });
  assert.deepEqual(await f.records.getResult(other, 'intent'), { keep: true });
  const db = new DatabaseSync(f.path);
  try { assert.equal((db.prepare('SELECT count(*) AS n FROM records WHERE thread=?').get('thread') as { n: number }).n, 0); }
  finally { db.close(); }
});

test('record integrity, private files and metadata-only inference scope are enforced', async t => {
  const f = await fixture(t);
  await f.records.recordEvidence(scope, { completionId: 'completion', model: 'provider/model', policyVersion: 'approved', signatureKind: 'provider_tee', completionTokens: 1, totalTokens: 2, outputBytes: 10 });
  await f.records.putResult(scope, 'intent', { result: true });
  const db = new DatabaseSync(f.path);
  try {
    assert.equal((db.prepare("SELECT count(*) AS n FROM records WHERE tenant='tenant' AND thread='thread' AND kind='inference'").get() as { n: number }).n, 1);
    db.prepare("UPDATE records SET body='{}' WHERE kind='result'").run();
  } finally { db.close(); }
  await assert.rejects(f.records.getResult(scope, 'intent'), { code: 'GATEWAY_RECORD_MISSING' });
  f.records.close();
  await symlink(f.path, join(f.root, 'linked.db'));
  assert.throws(() => new GatewayRecords({ path: join(f.root, 'linked.db'), maxRecordBytes: 1024, maxThreadBytes: 4096, assertScope() {}, assertDeleted() {} }), (error: unknown) => error instanceof PlatformError && error.code === 'GATEWAY_PATH');
});

const inferenceScope = { tenantId: 'tenant', threadId: 'thread' };
const inferenceEvidence: InferenceEvidence = { completionId: 'private-completion-id', model: 'provider/private-model', policyVersion: 'private-policy', signatureKind: 'provider_tee', completionTokens: 7, totalTokens: 19, outputBytes: 123 };
function inferenceRows(path: string, values: unknown[], change: { assignment?: string; id?: string; digest?: string } = {}) {
  const db = new DatabaseSync(path);
  try {
    db.exec("BEGIN; DELETE FROM records WHERE kind='inference';");
    const insert = db.prepare('INSERT INTO records VALUES (?,?,?,?,?,?,?)');
    for (const [index, value] of values.entries()) {
      const body = JSON.stringify(value), id = 'completion-' + createHash('sha256').update(String((value as Partial<InferenceEvidence> | null)?.completionId ?? index)).digest('hex');
      insert.run(inferenceScope.tenantId, inferenceScope.threadId, change.assignment ?? '', 'inference', change.id ?? id, body, change.digest ?? createHash('sha256').update(body).digest('hex'));
    }
    db.exec('COMMIT');
  } finally { db.close(); }
}

test('inference summaries are durable exact-thread aggregates without stored identifiers or metadata', async t => {
  const f = await fixture(t);
  await f.records.recordEvidence(inferenceScope, inferenceEvidence);
  await f.records.recordEvidence(inferenceScope, { ...inferenceEvidence, completionId: 'another-private-id', completionTokens: 2, totalTokens: 5 });
  await f.records.recordEvidence({ ...inferenceScope, threadId: 'other' }, { ...inferenceEvidence, completionTokens: 99, totalTokens: 100 });
  await f.records.putResult(scope, 'unrelated-record', { completionTokens: 999 });
  f.reopen();
  const summary = await f.records.summarizeInferenceEvidence(inferenceScope);
  assert.deepEqual({ ...summary, observedAt: 0 }, { observedAt: 0, verifiedReceipts: 2, completionTokens: 9, totalTokens: 24 });
  assert(Number.isSafeInteger(summary.observedAt));
  for (const value of ['completionId', 'model', 'policy', 'outputBytes', 'private', 'release']) assert(!JSON.stringify(summary).includes(value));
  assert.equal((await f.records.summarizeInferenceEvidence({ ...inferenceScope, tenantId: 'other' })).verifiedReceipts, 0);
  assert.equal((await f.records.summarizeInferenceEvidence({ ...inferenceScope, threadId: 'missing' })).totalTokens, 0);
  f.terminal.add('tenant/thread'); await assert.rejects(f.records.summarizeInferenceEvidence(inferenceScope), /thread revoked/);
  f.terminal.clear(); f.authorizeDeletion(); await f.records.removeThread(inferenceScope); f.reopen();
  await assert.rejects(f.records.summarizeInferenceEvidence(inferenceScope), { code: 'THREAD_DELETED' });
});

test('inference summaries reject legacy, corrupt, mispartitioned and malformed evidence without partial totals', async t => {
  const f = await fixture(t);
  const invalid = [null, {}, { signatureKind: 'provider_tee' }, { ...inferenceEvidence, extra: 'private-prompt' },
    { ...inferenceEvidence, signatureKind: 'unverified' }, { ...inferenceEvidence, completionId: '' },
    { ...inferenceEvidence, model: 'not-a-model' }, { ...inferenceEvidence, policyVersion: 'arbitrary private text' },
    { ...inferenceEvidence, completionTokens: -1 }, { ...inferenceEvidence, totalTokens: 1 },
    { ...inferenceEvidence, totalTokens: 1.5 }, { ...inferenceEvidence, outputBytes: Number.MAX_SAFE_INTEGER + 1 }];
  for (const value of invalid) {
    inferenceRows(f.path, [value]);
    await assert.rejects(f.records.summarizeInferenceEvidence(inferenceScope), { code: 'INFERENCE_EVIDENCE_INVALID' });
  }
  for (const change of [{ digest: '0'.repeat(64) }, { id: 'completion-' + '0'.repeat(64) }, { assignment: 'assignment' }]) {
    inferenceRows(f.path, [inferenceEvidence], change);
    await assert.rejects(f.records.summarizeInferenceEvidence(inferenceScope), { code: 'INFERENCE_EVIDENCE_INVALID' });
  }
  inferenceRows(f.path, [inferenceEvidence]);
  const db = new DatabaseSync(f.path);
  try { const body = '{broken'; db.prepare("UPDATE records SET body=?,digest=? WHERE kind='inference'").run(body, createHash('sha256').update(body).digest('hex')); }
  finally { db.close(); }
  await assert.rejects(f.records.summarizeInferenceEvidence(inferenceScope), { code: 'INFERENCE_EVIDENCE_INVALID' });
});

test('inference enumeration rejects count, aggregate byte, single-record and integer-sum overflow', async t => {
  const f = await fixture(t, { maxRecordBytes: 16384, maxThreadBytes: 4 * 1024 * 1024 });
  const rows = Array.from({ length: 1000 }, (_, index) => ({ ...inferenceEvidence, completionId: `completion-${index}` }));
  inferenceRows(f.path, rows); assert.equal((await f.records.summarizeInferenceEvidence(inferenceScope)).verifiedReceipts, 1000);
  inferenceRows(f.path, [...rows, { ...inferenceEvidence, completionId: 'overflow' }]);
  await assert.rejects(f.records.summarizeInferenceEvidence(inferenceScope), { code: 'INFERENCE_EVIDENCE_INCOMPLETE' });
  inferenceRows(f.path, rows.slice(0, 400).map(value => ({ ...value, model: 'provider/' + 'a'.repeat(3000) })));
  await assert.rejects(f.records.summarizeInferenceEvidence(inferenceScope), { code: 'INFERENCE_EVIDENCE_INCOMPLETE' });
  inferenceRows(f.path, [{ ...inferenceEvidence, model: 'provider/' + 'a'.repeat(5000) }]);
  await assert.rejects(f.records.summarizeInferenceEvidence(inferenceScope), { code: 'INFERENCE_EVIDENCE_INVALID' });
  inferenceRows(f.path, [{ ...inferenceEvidence, totalTokens: Number.MAX_SAFE_INTEGER }, { ...inferenceEvidence, completionId: 'overflow' }]);
  await assert.rejects(f.records.summarizeInferenceEvidence(inferenceScope), { code: 'INFERENCE_EVIDENCE_INCOMPLETE' });
});
