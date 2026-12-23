import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { reportAcknowledgment, validateReportReceipt } from '../../src/market/report-receipt.ts';
import { MarketGateway } from '../../src/market/gateway.ts';
import { createControlMarketJournal } from '../../src/market/adapters.ts';
import { ControlStore } from '../../src/control/store.ts';
import { GatewayRecords } from '../../src/services/gateway-records.ts';
import { fixture, limits } from './fixtures.ts';

const submittedAt = '2026-12-22T00:00:00.123456789+00:00';
const acknowledgment = { ok: true, submitted_at: submittedAt };
const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

test('acknowledged submitted-byte identity preserves whitespace, CRLF, Unicode and exact UTC timestamp', () => {
  for (const markdown of ['  # Report\r\n\r\n', '\u0085\uFEFFRésumé 🌍\n', 'e\u0301', 'é']) {
    const receipt = reportAcknowledgment('assignment', markdown, acknowledgment);
    assert.deepEqual(receipt, { recorded: true, assignmentId: 'assignment', submittedMarkdownSha256: digest(markdown), submittedAt });
    assert(!('deliverableHash' in receipt)); assert(!('status' in receipt));
  }
  assert.notEqual(reportAcknowledgment('assignment', 'e\u0301', acknowledgment).submittedMarkdownSha256, reportAcknowledgment('assignment', 'é', acknowledgment).submittedMarkdownSha256);
  assert.equal(reportAcknowledgment('assignment', 'report', { ok: true, submitted_at: '2026-12-22T00:00:00Z' }).submittedAt, '2026-12-22T00:00:00Z');
  for (const markdown of ['', '\ud800', 'x'.repeat(256 * 1024 + 1)]) assert.throws(() => reportAcknowledgment('assignment', markdown, acknowledgment), { code: 'MARKET_COMPATIBILITY' });
});

test('unexpected success shapes, non-UTC/comment/invalid timestamps and legacy results cannot become report receipts', () => {
  for (const value of [null, { recorded: true }, { ok: false, submitted_at: submittedAt }, { ok: 'true', submitted_at: submittedAt },
    { ...acknowledgment, assignmentId: 'foreign' }, { ...acknowledgment, status: 'submitted' }, { ...acknowledgment, secret: 'private' },
    ...['2026-12-22 (PRIVATE_MARKER)', '2026-02-30T00:00:00Z', '2026-12-22T00:00:00+01:00', '2026-12-22T00:00:60Z', '2026-12-22T00:00:00.1234567890Z'].map(submitted_at => ({ ok: true, submitted_at }))]) {
    assert.throws(() => reportAcknowledgment('assignment', '# Report', value), { code: 'MARKET_COMPATIBILITY' });
  }
  const receipt = reportAcknowledgment('assignment', '# Report', acknowledgment);
  for (const value of [{ recorded: true }, { ...receipt, assignmentId: 'foreign' }, { ...receipt, submittedMarkdownSha256: 'private' }, { ...receipt, submittedMarkdownSha256: digest('# Report').toUpperCase() }, { ...receipt, markdown: 'private' }]) {
    assert.throws(() => validateReportReceipt(value, 'assignment'), { code: 'MARKET_COMPATIBILITY' });
  }
});

test('completed report persists only bounded acknowledgment; same request reads stored result without another upstream call', async () => {
  const f = fixture(); await f.initialize();
  f.state.respond = async () => acknowledgment;
  const args = { request_key: 'report-one', markdown: '  # Private report\r\n\n', summary: 'private summary' };
  const receipt = await f.gateway.call(f.context, 'market_submit_deliverable', args);
  assert.deepEqual(receipt, { recorded: true, assignmentId: 'assignment-a', submittedMarkdownSha256: digest(args.markdown), submittedAt });
  assert.deepEqual([...f.results.values()], [receipt]);
  assert.deepEqual(await f.gateway.call(f.context, 'market_submit_deliverable', args), receipt);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0], { name: 'marketplace__submit_deliverable', args: { assignment_id: 'assignment-a', deliverable_markdown: args.markdown, files: [], deliverable_summary: args.summary } });
  assert(f.events.indexOf('prepare') < f.events.indexOf('sending')); assert(f.events.indexOf('sending') < f.events.indexOf('marketplace__submit_deliverable'));
  for (const secret of [args.markdown, args.summary, 'submitted_at', 'deliverableHash']) assert(!JSON.stringify([...f.results.values()]).includes(secret));
  await assert.rejects(f.gateway.call(f.context, 'market_submit_deliverable', { ...args, markdown: 'changed report' })); assert.equal(f.calls.length, 1);
});

test('lost, rejected or unexpected report acknowledgments retain unknown state, no result and no retry', async () => {
  for (const response of ['lost', { ok: false, submitted_at: submittedAt }, { ...acknowledgment, private: 'do not expose' }, { ok: true, submitted_at: '2026-12-22 (PRIVATE_MARKER)' }]) {
    const f = fixture(); await f.initialize(); f.state.respond = async () => { if (response === 'lost') throw new Error('private upstream body'); return response; };
    const args = { request_key: 'uncertain-report', markdown: '# Report' };
    await assert.rejects(f.gateway.call(f.context, 'market_submit_deliverable', args), error => !String(error).includes('private') && !String(error).includes('PRIVATE_MARKER'));
    assert.equal([...f.intents.values()][0]!.status, 'unknown'); assert.equal(f.results.size, 0);
    await assert.rejects(f.gateway.call(f.context, 'market_submit_deliverable', args), { code: 'MARKET_UNKNOWN' }); assert.equal(f.calls.length, 1);
  }
});

test('invalid UTF-16 report input is rejected before any durable intent or upstream call', async () => {
  const f = fixture(); await f.initialize();
  for (const markdown of ['\ud800', 'text\udc00', '\ud800\ud800']) {
    await assert.rejects(f.gateway.call(f.context, 'market_submit_deliverable', { request_key: 'invalid-report', markdown }), { code: 'MARKET_REQUEST' });
  }
  assert.equal(f.calls.length, 0); assert.equal(f.intents.size, 0); assert.equal(f.results.size, 0); assert(!f.events.includes('prepare'));
});

test('legacy completed report results remain readable without inventing a receipt or repeating the mutation', async () => {
  const f = fixture(); await f.initialize(); const args = { request_key: 'legacy-report', markdown: '# Report' };
  const intent = await f.dependencies.journal.prepare(f.context, 'market_submit_deliverable', args.request_key, args);
  await f.dependencies.journal.transition(f.context, intent.id, 'sending');
  await f.dependencies.journal.saveResult(f.context, intent.id, { recorded: true });
  await f.dependencies.journal.transition(f.context, intent.id, 'completed');
  assert.deepEqual(await f.gateway.call(f.context, 'market_submit_deliverable', args), { recorded: true }); assert.equal(f.calls.length, 0);
});

test('post-acknowledgment authority revocation cannot persist or publish a completed report result', async () => {
  const f = fixture(); await f.initialize(); f.state.respond = async () => { f.fence(); return acknowledgment; };
  await assert.rejects(f.gateway.call(f.context, 'market_submit_deliverable', { request_key: 'expired-report', markdown: '# Report' }), { code: 'MARKET_SCOPE' });
  assert.equal(f.calls.length, 1); assert.equal(f.results.size, 0); assert.equal([...f.intents.values()][0]!.status, 'unknown');
});

test('actual SQLite report result survives restart; an expired acknowledgment stays unresolved across recovery', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'market-report-receipt-')); let now = 1000;
  const options = { path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'local' as const, clock: { now: () => now } };
  let store = new ControlStore(options);
  const version = { packageDigest: 'sha256:' + '11'.repeat(32), imageDigest: 'sha256:' + '22'.repeat(32), runtimeVersion: '2.6.7', stateFormat: 1 as const };
  const deployment = store.createDeployment('tenant-a', version, 'private-manifest'), scope = store.createThread('tenant-a', deployment);
  store.bindApprovedAssignment(scope, deployment, { ...version, tenantId: 'tenant-a', assignmentId: 'assignment-a', approvalId: 'approval-a', approvalDigest: 'sha256:' + '33'.repeat(32), expiresAt: 100000 });
  store.registerReadyWorker({ workerId: 'worker-a', endpoint: 'http://127.0.0.1:1234', evidenceRef: 'synthetic', validUntil: 100000, mode: 'local' }); const lease = store.allocate(scope);
  const makeRecords = () => new GatewayRecords({ path: join(directory, 'gateway.db'), maxRecordBytes: 16384, maxThreadBytes: 65536,
    assertScope(value) { assert.equal(value.tenantId, scope.tenantId); assert.equal(value.threadId, scope.threadId); assert.equal(value.assignmentId, store.assignmentFor(scope)); store.getThread(scope); },
    assertDeleted() { throw new Error('No deletion in this test.'); } });
  let records = makeRecords(); t.after(() => { records.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const f = fixture({ journal: createControlMarketJournal(store, records) }); await f.initialize(); f.state.respond = async () => acknowledgment;
  const context = { ...f.context, ...scope, lease, guard: { signal: f.abort.signal, async assertActive() { store.assertLease(lease); } } };
  const args = { request_key: 'persisted-report', markdown: '# Private report\r\n' };
  const receipt = await f.gateway.call(context, 'market_submit_deliverable', args);
  const intent = await f.dependencies.journal.prepare(context, 'market_submit_deliverable', args.request_key, args);
  assert.equal(intent.status, 'completed'); assert.deepEqual(await records.getResult(context, intent.id), receipt);
  records.close(); store.close(); store = new ControlStore(options); records = makeRecords();
  const next = new MarketGateway({ ...f.dependencies, journal: createControlMarketJournal(store, records) }, limits); await next.initialize(f.abort.signal);
  assert.deepEqual(await next.call(context, 'market_submit_deliverable', args), receipt); assert.equal(f.calls.length, 1);
  f.state.respond = async () => { now = lease.expiresAt + 1; return acknowledgment; };
  await assert.rejects(next.call(context, 'market_submit_deliverable', { ...args, request_key: 'expired-report' }), { code: 'MARKET_SCOPE' });
  const ambiguous = store.observeEffects(scope, 'assignment-a', lease.generation).effects.find(effect => effect.id !== intent.id)!;
  assert.equal(ambiguous.status, 'sending'); assert.equal(f.calls.length, 2);
  await assert.rejects(records.getResult(context, ambiguous.id), { code: 'GATEWAY_RECORD_MISSING' });
  records.close(); store.close(); store = new ControlStore(options); records = makeRecords();
  assert.equal(store.outboxStatus(scope, ambiguous.id), 'unknown'); await assert.rejects(records.getResult(context, ambiguous.id), { code: 'GATEWAY_RECORD_MISSING' });
});
