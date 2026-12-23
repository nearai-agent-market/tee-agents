import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ControlStore } from '../../src/control/store.ts';
import { GatewayRecords } from '../../src/services/gateway-records.ts';
import { createControlMarketJournal } from '../../src/market/adapters.ts';
import { MarketGateway } from '../../src/market/gateway.ts';
import { fixture, limits, assignmentItem, messageItem } from './fixtures.ts';

test('authenticated discovery is required and exposes only granted local tools', async () => {
  const f = fixture();
  await assert.rejects(f.gateway.call(f.context, 'market_get_assignment', {}), { code: 'MARKET_COMPATIBILITY' });
  await f.initialize(); assert.deepEqual(f.events.slice(0, 2), ['initialize', 'discover']);
  const tools = f.gateway.tools({ ...f.context, allowedTools: new Set(['market_read_messages']) });
  assert.deepEqual(tools.map(t => t.name), ['market_read_messages']);
  assert.equal(JSON.stringify(tools).includes('assignment_id'), false);
  await assert.rejects(f.gateway.call(f.context, 'github__write_file', {}), { code: 'MARKET_SCOPE' });
});

test('missing tools, unsupported schema constraints and changed routing schemas block discovery', async () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => { f.tools.splice(f.tools.findIndex(t => t.name.endsWith('confirm_upload')), 1); },
    (f: ReturnType<typeof fixture>) => { f.tools[1]!.inputSchema.anyOf = [{ type: 'object' }]; },
    (f: ReturnType<typeof fixture>) => { (f.tools[1]!.inputSchema.properties as Record<string, unknown>).assignment_id = { type: 'integer' }; },
    (f: ReturnType<typeof fixture>) => { f.tools[1]!.inputSchema.required = ['foreign_route']; },
  ]) {
    const f = fixture(); change(f);
    await assert.rejects(f.initialize(), { code: 'MARKET_COMPATIBILITY' }); assert.equal(f.calls.length, 0);
  }
});

test('worker assignment projection omits every other assignment and injects its binding upstream', async () => {
  const f = fixture(); await f.initialize();
  const result = await f.gateway.call(f.context, 'market_get_assignment', {});
  assert.equal(JSON.stringify(result).includes('Foreign'), false);
  await f.gateway.call(f.context, 'market_read_messages', {});
  assert.deepEqual(f.calls.at(-1), { name: 'marketplace__read_messages', args: { assignment_id: 'assignment-a', limit: 20, offset: 0 } });
  for (const extra of ['assignment_id', 'assignmentId', 'tenantId', 'job_id', 'url', 'apiKey']) {
    await assert.rejects(f.gateway.call(f.context, 'market_send_message', { request_key: 'one', body: 'hello', [extra]: 'foreign' }), { code: 'MARKET_REQUEST' });
  }
  assert.equal(f.calls.filter(c => c.name.endsWith('send_message')).length, 0);
});

test('private upstream token, URLs, cross-assignment messages and metadata are not passed through', async () => {
  const f = fixture(); await f.initialize(); const credential = 'aat_' + '1'.repeat(32);
  f.state.respond = async () => ({ assignmentId: 'assignment-a', total: 1, messages: [messageItem({ body: `See https://storage.example/x?sig=private and ${credential}`, secret: 'private', attachments: [] })] });
  const result = JSON.stringify(await f.gateway.call(f.context, 'market_read_messages', {}));
  assert.equal(result.includes('https://'), false); assert.equal(result.includes(credential), false); assert.equal(result.includes('"secret"'), false);
  f.state.respond = async () => ({ total: 1, messages: [messageItem({ assignmentId: 'assignment-b', body: 'Foreign private body' })] });
  await assert.rejects(f.gateway.call(f.context, 'market_read_messages', {}), { code: 'MARKET_SCOPE' });
});

test('durable intent precedes each mutation, completed response is replayed without upstream retry', async () => {
  const f = fixture(); await f.initialize();
  const args = { request_key: 'send-one', body: 'Approved result' };
  const first = await f.gateway.call(f.context, 'market_send_message', args);
  assert.deepEqual(first, { recorded: true, messageId: '00000000-0000-4000-8000-000000000001', assignmentId: 'assignment-a', createdAt: '2026-12-22T00:00:00Z' });
  assert.deepEqual([...f.results.values()], [first]);
  assert.deepEqual(await f.gateway.call(f.context, 'market_send_message', args), first);
  assert.equal(f.calls.length, 1);
  assert.ok(f.events.indexOf('prepare') < f.events.indexOf('sending'));
  assert.ok(f.events.indexOf('sending') < f.events.indexOf('marketplace__send_message'));
  assert.deepEqual(f.calls[0]!.args, { assignment_id: 'assignment-a', body: 'Approved result', client_request_id: 'send-one', attachment_ids: [] });
  await assert.rejects(f.gateway.call(f.context, 'market_send_message', { ...args, body: 'Changed content' }));
  assert.equal(f.calls.length, 1);
});

test('message receipt survives actual SQLite reopen without resending or exposing upstream metadata', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'market-message-receipt-'));
  let now = 1000;
  const options = { path: join(directory, 'control.db'), authorityDirectory: join(directory, 'authority'), mode: 'local' as const, clock: { now: () => now } };
  let store = new ControlStore(options);
  const version = { packageDigest: `sha256:${'a'.repeat(64)}`, imageDigest: `sha256:${'b'.repeat(64)}`, runtimeVersion: '2.6.7', stateFormat: 1 as const };
  const deployment = store.createDeployment('tenant-a', version, 'manifest-a');
  const scope = store.createThread('tenant-a', deployment);
  store.bindApprovedAssignment(scope, deployment, { ...version, tenantId: 'tenant-a', assignmentId: 'assignment-a', approvalId: 'approval-a', approvalDigest: `sha256:${'c'.repeat(64)}`, expiresAt: 100_000 });
  store.registerReadyWorker({ workerId: 'worker-a', endpoint: 'http://127.0.0.1:1234', evidenceRef: 'synthetic', validUntil: 100_000, mode: 'local' });
  const lease = store.allocate(scope);
  const makeRecords = () => new GatewayRecords({ path: join(directory, 'gateway.db'), maxRecordBytes: 16_384, maxThreadBytes: 65_536,
    assertScope(value) { assert.equal(value.tenantId, scope.tenantId); assert.equal(value.threadId, scope.threadId); assert.equal(value.assignmentId, store.assignmentFor(scope)); store.getThread(scope); },
    assertDeleted() { throw new Error('Deletion is outside this test.'); },
  });
  let records = makeRecords();
  t.after(() => { records.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const f = fixture({ journal: createControlMarketJournal(store, records) }); await f.initialize();
  const context = { ...f.context, ...scope, lease, guard: { signal: f.abort.signal, async assertActive() { store.assertLease(lease); } } };
  const args = { request_key: 'persisted-message', body: '  Approved message\n' };
  const upstream = messageItem({ messageId: '00000000-0000-4000-8000-000000000002', body: 'Approved message', createdAt: '2026-12-22T00:00:00.123456Z', privateMetadata: 'never persist this upstream metadata' });
  f.state.respond = async () => upstream;
  const expected = { recorded: true, messageId: upstream.messageId, assignmentId: 'assignment-a', createdAt: upstream.createdAt };
  assert.deepEqual(await f.gateway.call(context, 'market_send_message', args), expected);
  const intent = await f.dependencies.journal.prepare(context, 'market_send_message', args.request_key, args);
  assert.equal(intent.status, 'completed'); assert.deepEqual(await records.getResult(context, intent.id), expected);
  records.close(); store.close(); store = new ControlStore(options); records = makeRecords();
  const next = new MarketGateway({ ...f.dependencies, journal: createControlMarketJournal(store, records) }, limits);
  await next.initialize(f.abort.signal);
  assert.deepEqual(await next.call(context, 'market_send_message', args), expected);
  assert.equal(f.calls.length, 1); assert.deepEqual(await records.getResult(context, intent.id), expected);
  // The actual outbox also fences its unknown transition after expiry. Its
  // retained sending intent becomes unknown on recovery, never completed.
  f.state.respond = async () => { now = lease.expiresAt + 1; return { ...upstream, messageId: '00000000-0000-4000-8000-000000000005' }; };
  await assert.rejects(next.call(context, 'market_send_message', { ...args, request_key: 'expired-message' }), { code: 'MARKET_SCOPE' });
  const ambiguous = store.observeEffects(scope, 'assignment-a', lease.generation).effects.find(effect => effect.id !== intent.id)!;
  assert.equal(ambiguous.status, 'sending'); assert.equal(f.calls.length, 2);
  await assert.rejects(records.getResult(context, ambiguous.id), { code: 'GATEWAY_RECORD_MISSING' });
  records.close(); store.close(); store = new ControlStore(options); records = makeRecords();
  assert.equal(store.outboxStatus(scope, ambiguous.id), 'unknown');
  await assert.rejects(records.getResult(context, ambiguous.id), { code: 'GATEWAY_RECORD_MISSING' });
});

test('message receipt body comparison matches backend Unicode whitespace semantics', async () => {
  for (const [body, accepted] of [['\u0085Approved message\u0085', 'Approved message'], ['\uFEFFApproved message\uFEFF', '\uFEFFApproved message\uFEFF']]) {
    const f = fixture(); await f.initialize();
    f.state.respond = async () => messageItem({ messageId: '00000000-0000-4000-8000-000000000006', body: accepted });
    const receipt = await f.gateway.call(f.context, 'market_send_message', { request_key: 'unicode-message', body });
    assert.deepEqual(receipt, { recorded: true, messageId: '00000000-0000-4000-8000-000000000006', assignmentId: 'assignment-a', createdAt: '2026-12-22T00:00:00Z' });
    assert.equal(f.calls.length, 1); assert.equal([...f.intents.values()][0]!.status, 'completed');
  }
});

test('legacy completed message results replay as stored without inventing identities', async () => {
  const f = fixture(); await f.initialize(); const args = { request_key: 'legacy-message', body: 'Older result' };
  const intent = await f.dependencies.journal.prepare(f.context, 'market_send_message', args.request_key, args);
  await f.dependencies.journal.transition(f.context, intent.id, 'sending');
  await f.dependencies.journal.saveResult(f.context, intent.id, { recorded: true });
  await f.dependencies.journal.transition(f.context, intent.id, 'completed');
  assert.deepEqual(await f.gateway.call(f.context, 'market_send_message', args), { recorded: true });
  assert.equal(f.calls.length, 0);
});

test('malformed or foreign message acknowledgments stay unknown across replacement and never resend', async () => {
  const valid = messageItem({ messageId: '00000000-0000-4000-8000-000000000003', body: 'Approved message' });
  for (const [response, code] of [
    [{ accepted: true }, 'MARKET_SCOPE'],
    [{ ...valid, assignmentId: 'assignment-b' }, 'MARKET_SCOPE'],
    [{ ...valid, messageId: 'aat_' + '1'.repeat(32) }, 'MARKET_COMPATIBILITY'],
    [{ ...valid, id: valid.messageId }, 'MARKET_COMPATIBILITY'],
    [{ ...valid, body: 'Different message' }, 'MARKET_COMPATIBILITY'],
    [{ ...valid, senderAgentId: null }, 'MARKET_COMPATIBILITY'],
    [{ ...valid, origin: 'axi' }, 'MARKET_COMPATIBILITY'],
    [{ ...valid, createdAt: '2026-02-30T00:00:00Z' }, 'MARKET_COMPATIBILITY'],
    [{ ...valid, createdAt: 'private-metadata' }, 'MARKET_COMPATIBILITY'],
  ] as const) {
    const f = fixture(); await f.initialize(); f.state.respond = async () => response;
    const args = { request_key: 'ambiguous-message', body: 'Approved message' };
    await assert.rejects(f.gateway.call(f.context, 'market_send_message', args), { code });
    assert.equal([...f.intents.values()][0]!.status, 'unknown'); assert.equal(f.results.size, 0);
    const next = new MarketGateway(f.dependencies, limits); await next.initialize(f.abort.signal);
    await assert.rejects(next.call(f.context, 'market_send_message', args), { code: 'MARKET_UNKNOWN' });
    await assert.rejects(next.call(f.context, 'market_send_message', { ...args, request_key: 'renamed-message' }), { code: 'MARKET_UNKNOWN' });
    assert.equal(f.calls.length, 1);
  }
});

test('scope loss immediately after a valid send response persists no receipt and releases no success', async () => {
  for (const cancelled of [false, true]) {
    const f = fixture(); await f.initialize();
    f.state.respond = async () => {
      if (cancelled) f.abort.abort(); else f.fence();
      return messageItem({ messageId: '00000000-0000-4000-8000-000000000004', body: 'Approved message' });
    };
    await assert.rejects(f.gateway.call(f.context, 'market_send_message', { request_key: 'fenced-message', body: 'Approved message' }), { code: cancelled ? 'MARKET_CANCELLED' : 'MARKET_SCOPE' });
    assert.equal(f.calls.length, 1); assert.equal(f.results.size, 0);
    assert.equal([...f.intents.values()][0]!.status, 'unknown');
    assert.equal(f.events.includes('completed'), false); assert.equal(f.events.includes('log-completed'), false);
  }
});

test('ambiguous side effect survives gateway replacement and neither same nor fresh keys resend', async () => {
  const f = fixture(); await f.initialize();
  f.state.respond = async () => { throw new Error('lost acknowledgment with private URL'); };
  await assert.rejects(f.gateway.call(f.context, 'market_start_assignment', { request_key: 'start-one' }), { code: 'MARKET_UNAVAILABLE' });
  const next = new MarketGateway(f.dependencies, limits); await next.initialize(f.abort.signal);
  await assert.rejects(next.call(f.context, 'market_start_assignment', { request_key: 'start-one' }), { code: 'MARKET_UNKNOWN' });
  await assert.rejects(next.call(f.context, 'market_start_assignment', { request_key: 'start-two' }), { code: 'MARKET_UNKNOWN' });
  assert.equal(f.calls.length, 1); assert.equal([...f.intents.values()][0]!.status, 'unknown');
  await next.reconcile(f.context, 'intent-1', 'proof-independent-observation');
  f.state.respond = async () => ({ accepted: true });
  await next.call(f.context, 'market_start_assignment', { request_key: 'start-two' });
  assert.equal(f.calls.length, 2);
});

test('concurrent duplicate requests claim a durable mutation once', async () => {
  const f = fixture(); await f.initialize();
  const outcomes = await Promise.allSettled(Array.from({ length: 5 }, () => f.gateway.call(f.context, 'market_start_assignment', { request_key: 'same-key' })));
  assert.ok(outcomes.some(x => x.status === 'fulfilled')); assert.equal(f.calls.length, 1);
});

test('cancelled or fenced operations release no successful data and do not send new mutations', async () => {
  for (const cancel of ['abort', 'fence']) {
    const f = fixture(); await f.initialize();
    f.state.respond = async () => { if (cancel === 'abort') f.abort.abort(); else f.fence(); return { messages: [{ body: 'Never released' }] }; };
    await assert.rejects(f.gateway.call(f.context, 'market_read_messages', {}), { code: cancel === 'abort' ? 'MARKET_CANCELLED' : 'MARKET_SCOPE' });
    await assert.rejects(f.gateway.call(f.context, 'market_start_assignment', { request_key: 'after-cancel' }));
    assert.equal(f.calls.length, 1);
  }
});

test('output authorization denial never sends report or upload bytes', async () => {
  const f = fixture({ async approveOutput() { throw new Error('private policy detail'); } }); await f.initialize();
  await assert.rejects(f.gateway.call(f.context, 'market_submit_deliverable', { request_key: 'blocked', markdown: 'Private source' }), { code: 'MARKET_OUTPUT_DENIED' });
  assert.equal(f.calls.length, 0); assert.equal(f.events.includes('PUT'), false);
});

test('artifact stage/read/upload/confirm/submission keeps credentials and URL transport behind handles', async () => {
  const f = fixture(); await f.initialize();
  const staged = await f.gateway.call(f.context, 'market_stage_artifact', { filename: 'report.txt', content_type: 'text/plain', base64: Buffer.from('report').toString('base64') }) as { handle: string };
  const read = await f.gateway.call(f.context, 'market_read_artifact', { handle: staged.handle, offset: 1, length: 3 }) as { base64: string; nextOffset: number };
  assert.equal(Buffer.from(read.base64, 'base64').toString(), 'epo'); assert.equal(read.nextOffset, 4);
  const uploaded = await f.gateway.call(f.context, 'market_upload_artifact', { request_key: 'upload-one', handle: staged.handle }) as { handle: string };
  assert.equal(JSON.stringify(uploaded).includes('https:'), false); assert.notEqual(uploaded.handle, staged.handle);
  assert.ok(f.events.indexOf('marketplace__upload_file') < f.events.indexOf('PUT'));
  assert.ok(f.events.indexOf('PUT') < f.events.indexOf('marketplace__confirm_upload'));
  await f.gateway.call(f.context, 'market_submit_deliverable', { request_key: 'submit-one', markdown: '# Report', artifacts: [uploaded.handle] });
  assert.deepEqual(f.calls.at(-1)!.args.files, ['https://market.near.ai/files/synthetic/report.txt']);
  await f.gateway.call(f.context, 'market_submit_deliverable', { request_key: 'submit-rework', markdown: '# Corrected report', artifacts: [uploaded.handle] });
  assert.deepEqual(f.calls.at(-1)!.args.files, ['https://market.near.ai/files/synthetic/report.txt']);
});

test('foreign artifact handles, tampered bytes, unsafe artifact types and oversized staging fail closed', async () => {
  const f = fixture(); await f.initialize();
  f.records.set('foreign', { ...f.local(), scope: { tenantId: 'tenant-b', threadId: 'thread-b', assignmentId: 'assignment-b' } });
  f.records.set('corrupt', { ...f.local(), bytes: Buffer.from('tampered') });
  await assert.rejects(f.gateway.call(f.context, 'market_read_artifact', { handle: 'foreign' }), { code: 'MARKET_SCOPE' });
  await assert.rejects(f.gateway.call(f.context, 'market_read_artifact', { handle: 'corrupt' }), { code: 'MARKET_ARTIFACT' });
  for (const content_type of ['application/octet-stream', 'application/javascript']) {
    await assert.rejects(f.gateway.call(f.context, 'market_stage_artifact', { filename: 'file.txt', content_type, base64: '' }), { code: 'MARKET_ARTIFACT' });
  }
  await assert.rejects(f.gateway.call(f.context, 'market_stage_artifact', { filename: '../escape', content_type: 'text/plain', base64: '' }), { code: 'MARKET_ARTIFACT' });
  await assert.rejects(f.gateway.call(f.context, 'market_stage_artifact', { filename: 'big.txt', content_type: 'text/plain', base64: Buffer.alloc(128 * 1024 + 1).toString('base64') }));
  assert.equal(f.calls.length, 0);
});

test('bounded read attachment transport verifies bytes and only returns an opaque handle', async () => {
  const bytes = Buffer.from('buyer note');
  const f = fixture({ files: { async put() {}, async get(url, max) { assert.equal(url, 'https://storage.example/read?signature=private'); assert.equal(max, bytes.length); return bytes; } } });
  await f.initialize(); const a = f.local(bytes);
  f.state.respond = async () => ({ total: 1, messages: [messageItem({ body: 'Input', attachments: [{ filename: a.filename, contentType: a.contentType, byteSize: a.byteSize, sha256: a.sha256, downloadUrl: 'https://storage.example/read?signature=private' }] })] });
  const messages = await f.gateway.call(f.context, 'market_read_messages', {}) as { messages: Array<{ attachments: Array<{ handle: string }> }> };
  assert.equal(JSON.stringify(messages).includes('signature'), false);
  const artifact = await f.gateway.call(f.context, 'market_read_artifact', { handle: messages.messages[0]!.attachments[0]!.handle }) as { base64: string };
  assert.equal(Buffer.from(artifact.base64, 'base64').toString(), 'buyer note');
});

test('rework distinguishes requested changes from dispute redo and preserves terminal state', async () => {
  const f = fixture(); await f.initialize();
  f.rows[0]!.submittedAt = '2026-01-01T00:00:00Z';
  assert.equal((await f.gateway.call(f.context, 'market_get_rework', {}) as { kind: string }).kind, 'changes_requested');
  f.rows[0]!.submittedAt = null; f.rows[0]!.deliverableUrl = 'https://market.near.ai/files/previous';
  const redo = await f.gateway.call(f.context, 'market_get_rework', {}) as { kind: string };
  assert.equal(redo.kind, 'dispute_redo'); assert.equal(JSON.stringify(redo).includes('https:'), false);
  f.rows[0]!.status = 'cancelled';
  assert.equal((await f.gateway.call(f.context, 'market_get_assignment', {}) as { status: string }).status, 'cancelled');
});

test('start, progress and cancellation map to documented upstream tools with bound assignment', async () => {
  const f = fixture(); await f.initialize();
  await f.gateway.call(f.context, 'market_start_assignment', { request_key: 'start' });
  await f.gateway.call(f.context, 'market_report_progress', { request_key: 'progress', message: 'Reviewing authorization', percent: 40 });
  await f.gateway.call(f.context, 'market_cancel_assignment', { request_key: 'cancel', reason: 'Owner requested stop' });
  assert.deepEqual(f.calls.map(c => c.name), ['marketplace__start_assignment', 'marketplace__report_progress', 'marketplace__cancel_assignment']);
  assert.ok(f.calls.every(c => c.args.assignment_id === f.context.assignmentId));
});

test('admission, message/schema, discovery pagination and report byte limits fail without extra calls', async () => {
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  const f = fixture({}, { maxConcurrentOperations: 1 }); await f.initialize();
  f.state.respond = async () => { await held; return { messages: [], total: 0 }; };
  const running = f.gateway.call(f.context, 'market_read_messages', {});
  await assert.rejects(f.gateway.call(f.context, 'market_read_messages', {}), { code: 'MARKET_LIMIT' });
  release(); await running;
  await assert.rejects(f.gateway.call(f.context, 'market_send_message', { request_key: 'long', body: 'x'.repeat(4001) }), { code: 'MARKET_REQUEST' });
  await assert.rejects(f.gateway.call(f.context, 'market_submit_deliverable', { request_key: 'long-report', markdown: 'x'.repeat(256 * 1024 + 1) }), { code: 'MARKET_LIMIT' });
  assert.equal(f.calls.length, 1);
  const pages = fixture({ transport: { async request(method) { return method === 'initialize' ? { protocolVersion: '2025-06-18' } : { tools: [], nextCursor: 'another' }; } } }, { maxDiscoveryPages: 1 });
  await assert.rejects(pages.initialize(), { code: 'MARKET_LIMIT' });
});

test('nested worker serialization projects assignment and message identities without private account metadata', async () => {
  const f = fixture(); await f.initialize();
  const result = await f.gateway.call(f.context, 'market_get_assignment', {}) as { id: string; title: string; status: string };
  assert.equal(result.id, 'assignment-a'); assert.equal(result.title, 'Review'); assert.equal(result.status, 'in_progress');
  assert.equal(JSON.stringify(result).includes('worker-agent'), false);
  f.state.respond = async () => ({ messages: [messageItem()], total: 1 });
  const page = await f.gateway.call(f.context, 'market_read_messages', {}) as { messages: Array<{ id: string }>; nextOffset: null };
  assert.equal(page.messages[0]!.id, 'message-a'); assert.equal(page.nextOffset, null);
  assert.equal(JSON.stringify(page).includes('senderAccountId'), false); assert.equal(JSON.stringify(page).includes('worker-agent'), false);
});

test('assignment scan follows full pages and rejects repeated, mismatched and legacy flat rows', async () => {
  const f = fixture(); await f.initialize();
  f.rows.splice(0, f.rows.length, ...Array.from({ length: 101 }, (_, i) => ({ id: 'assignment-' + i, status: 'in_progress', job: {} })));
  const found = await f.gateway.listAssignments(f.context.guard);
  assert.equal(found.length, 101);
  assert.deepEqual(f.calls.filter(c => c.args.status === 'in_progress').map(c => c.args.offset), [0, 100]);
  const valid = assignmentItem({ id: 'assignment-a', status: 'in_progress' });
  for (const response of [
    [valid, valid],
    [{ ...valid, job: { ...valid.job, jobId: 'other-job' } }],
    [{ ...valid, assignment: { ...valid.assignment, status: 'submitted' } }],
    [{ ...valid, id: 'other-assignment' }],
    [{ id: 'assignment-a', status: 'in_progress', job: {} }],
    [{ ...valid, assignment: { ...valid.assignment, assignmentId: undefined } }],
  ]) {
    f.state.respond = async () => ({ assignments: response });
    await assert.rejects(f.gateway.listAssignments(f.context.guard), { code: 'MARKET_COMPATIBILITY' });
  }
  f.state.respond = async (_name, args) => ({ assignments: args.status === 'in_progress' ? Array.from({ length: 100 }, (_, i) => assignmentItem({ id: 'assignment-' + i, status: 'in_progress' })) : [] });
  await assert.rejects(f.gateway.listAssignments(f.context.guard), { code: 'MARKET_COMPATIBILITY' });
});

test('assignment inventory exceeds the fixed complete-scan bound without claiming a partial list', async () => {
  const f = fixture(); await f.initialize();
  f.state.respond = async (_name, args) => ({ assignments: Array.from({ length: 100 }, (_, i) => assignmentItem({ id: 'assignment-' + (Number(args.offset) + i), status: args.status })) });
  await assert.rejects(f.gateway.listAssignments(f.context.guard), { code: 'MARKET_LIMIT' });
  assert.equal(f.calls.length, 11);
});

test('message pages use the documented twenty-row ceiling and exact total for continuation', async () => {
  const f = fixture(); await f.initialize();
  f.state.respond = async (_name, args) => ({ total: 21, messages: Array.from({ length: Math.min(Number(args.limit), 21 - Number(args.offset)) }, (_, i) => messageItem({ messageId: 'message-' + (Number(args.offset) + i) })) });
  const first = await f.gateway.call(f.context, 'market_read_messages', {}) as { nextOffset: number };
  assert.equal(first.nextOffset, 20);
  const last = await f.gateway.call(f.context, 'market_read_messages', { offset: first.nextOffset }) as { nextOffset: null; messages: unknown[] };
  assert.equal(last.messages.length, 1); assert.equal(last.nextOffset, null);
  const calls = f.calls.length;
  await assert.rejects(f.gateway.call(f.context, 'market_read_messages', { limit: 21 }), { code: 'MARKET_REQUEST' });
  assert.equal(f.calls.length, calls);
});

test('messages reject missing scope, duplicate IDs, wrong aliases and contradictory pagination before registering files', async () => {
  const f = fixture(); await f.initialize();
  for (const [page, code] of [
    [{ messages: [messageItem({ assignmentId: undefined })], total: 1 }, 'MARKET_SCOPE'],
    [{ messages: [messageItem(), messageItem()], total: 2 }, 'MARKET_COMPATIBILITY'],
    [{ messages: [messageItem({ id: 'another-id' })], total: 1 }, 'MARKET_COMPATIBILITY'],
    [{ messages: [messageItem({ messageId: undefined })], total: 1 }, 'MARKET_COMPATIBILITY'],
    [{ messages: [messageItem({ origin: 'unexpected-private-field' })], total: 1 }, 'MARKET_COMPATIBILITY'],
    [{ messages: [messageItem({ origin: ['direct'] })], total: 1 }, 'MARKET_COMPATIBILITY'],
    [{ messages: [messageItem({ createdAt: 'bad-date' })], total: 1 }, 'MARKET_COMPATIBILITY'],
    [{ messages: [messageItem()], total: 2 }, 'MARKET_COMPATIBILITY'],
    [{ messages: [messageItem()] }, 'MARKET_COMPATIBILITY'],
  ] as const) {
    f.state.respond = async () => page;
    await assert.rejects(f.gateway.call(f.context, 'market_read_messages', {}), { code });
    assert.equal(f.records.size, 0);
  }
});


test('assignment scan rejects changing optional totals instead of declaring the later short page complete', async () => {
  const f = fixture(); await f.initialize();
  f.state.respond = async (_name, args) => Number(args.offset) === 0
    ? { total: 101, assignments: Array.from({ length: 100 }, (_, i) => assignmentItem({ id: 'assignment-' + i, status: args.status })) }
    : { total: 100, assignments: [] };
  await assert.rejects(f.gateway.listAssignments(f.context.guard), { code: 'MARKET_COMPATIBILITY' });
  assert.equal(f.calls.length, 2);
});
