import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, chmod, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { GatewayRecords } from '../../src/services/gateway-records.ts';
import { PlatformError } from '../../src/core/errors.ts';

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
