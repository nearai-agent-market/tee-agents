import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { MarketGateway } from '../../src/market/gateway.ts';
import { MarketError } from '../../src/market/errors.ts';
import { LOCAL_TOOLS } from '../../src/market/catalog.ts';
import type { ArtifactRecord, MarketContext, MarketDependencies, MarketLimits, McpTool, MutationIntent } from '../../src/market/types.ts';

const string = { type: 'string' }; const integer = { type: 'integer' };
const array = { type: 'array', items: string };
function tool(name: string, properties: Record<string, unknown>, required: string[]): McpTool {
  return { name: `marketplace__${name}`, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}
/** Synthetic documented contract, independent of the production discovery map. */
export function catalog(): McpTool[] {
  return [
    tool('list_my_assignments', { status: { type: 'string', enum: ['in_progress', 'submitted', 'accepted', 'cancelled', 'disputed', 'dispute_resolved'] }, limit: integer, offset: integer }, []),
    tool('start_assignment', { assignment_id: string }, ['assignment_id']),
    tool('read_messages', { assignment_id: string, limit: { type: 'integer', minimum: 1, maximum: 20 }, offset: integer }, ['assignment_id']),
    tool('send_message', { assignment_id: string, body: string, client_request_id: string, attachment_ids: array }, ['assignment_id', 'body']),
    tool('report_progress', { assignment_id: string, message: string, percent: { type: 'number', minimum: 0, maximum: 100 } }, ['assignment_id', 'message']),
    tool('submit_deliverable', { assignment_id: string, deliverable_markdown: string, deliverable_summary: string, files: array }, ['assignment_id', 'deliverable_markdown']),
    tool('cancel_assignment', { assignment_id: string, reason: string }, ['assignment_id']),
    tool('upload_file', { filename: string, byte_size: integer, link: { type: 'boolean' } }, ['filename', 'byte_size']),
    tool('confirm_upload', { upload_id: string }, ['upload_id']),
    tool('create_job', { token: string }, ['token']),
    { name: 'github__write_file', inputSchema: { type: 'object' } },
  ];
}

export const limits: MarketLimits = { maxArtifactBytes: 1024 * 1024, maxReportBytes: 256 * 1024, operationTimeoutMs: 2000, maxConcurrentOperations: 8, maxDiscoveryPages: 2 };
export function fixture(overrides: Partial<MarketDependencies> = {}, caps: Partial<MarketLimits> = {}) {
  const abort = new AbortController(); let valid = true;
  const context: MarketContext = {
    tenantId: 'tenant-a', threadId: 'thread-a', assignmentId: 'assignment-a',
    lease: { tenantId: 'tenant-a', threadId: 'thread-a', workerId: 'worker-a', generation: 1, epoch: 'epoch-a', expiresAt: Date.now() + 60_000 },
    guard: { signal: abort.signal, async assertActive() { if (!valid) throw new Error('private authority failure'); } },
    allowedTools: new Set(Object.keys(LOCAL_TOOLS) as Array<keyof typeof LOCAL_TOOLS>),
  };
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const events: string[] = []; const records = new Map<string, ArtifactRecord>();
  const intents = new Map<string, MutationIntent & { fingerprint: string }>(); const results = new Map<string, unknown>();
  const rows: Record<string, unknown>[] = [{ id: 'assignment-a', status: 'in_progress', job: { title: 'Review', description: 'Authorized synthetic repository' } }, { id: 'assignment-b', status: 'in_progress', job: { title: 'Foreign private title' } }];
  const tools = catalog();
  const state = {
    async respond(name: string, args: Record<string, unknown>): Promise<unknown> {
      if (name === 'marketplace__list_my_assignments') return { assignments: rows.filter(row => row.status === args.status).slice(Number(args.offset), Number(args.offset) + Number(args.limit)).map(assignmentItem) };
      if (name === 'marketplace__read_messages') return { messages: [], total: 0 };
      if (name === 'marketplace__send_message') return messageItem({ messageId: '00000000-0000-4000-8000-000000000001', assignmentId: args.assignment_id, body: String(args.body).replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '') });
      if (name === 'marketplace__submit_deliverable') return { ok: true, submitted_at: '2026-12-22T00:00:00+00:00' };
      if (name === 'marketplace__upload_file') return { uploadId: 'upload-a', uploadUrl: 'https://storage.example/upload?signature=synthetic', fileUrl: 'https://market.near.ai/files/synthetic/report.txt' };
      return { accepted: true };
    },
  };
  const dependencies: MarketDependencies = {
    transport: { async request(method, params, signal) {
      assert.equal(signal.aborted, false);
      if (method === 'initialize') { events.push('initialize'); return { protocolVersion: '2025-06-18' }; }
      if (method === 'tools/list') { events.push('discover'); return { tools }; }
      const name = String(params.name); const args = params.arguments as Record<string, unknown>;
      calls.push({ name, args }); events.push(name);
      return { content: [{ type: 'text', text: JSON.stringify(await state.respond(name, args)) }] };
    } },
    journal: {
      async prepare(_context, kind, key, payload) {
        const index = `${kind}/${key}`; const fingerprint = JSON.stringify(payload);
        let intent = intents.get(index);
        if (intent) assert.equal(intent.fingerprint, fingerprint, 'idempotency conflict');
        else { intent = { id: `intent-${intents.size + 1}`, status: 'pending', fingerprint }; intents.set(index, intent); }
        events.push('prepare'); return { id: intent.id, status: intent.status };
      },
      async transition(_context, id, next) {
        const intent = [...intents.values()].find(item => item.id === id)!;
        if (next === 'sending') {
          if (intent.status !== 'pending' || [...intents.values()].some(other => other !== intent && ['sending', 'unknown'].includes(other.status))) throw new MarketError('MARKET_UNKNOWN');
        } else assert.equal(intent.status, 'sending');
        intent.status = next; events.push(next);
      },
      async saveResult(_context, id, value) { results.set(id, structuredClone(value)); },
      async readResult(_context, id) { return results.get(id); },
      async reconcile(_context, id, _proofRef) { const intent = [...intents.values()].find(item => item.id === id)!; intent.status = 'cancelled'; return { outcome: 'cancelled' }; },
    },
    artifacts: {
      async register(artifact) { const handle = `artifact-${records.size + 1}`; records.set(handle, structuredClone(artifact)); return handle; },
      async get(_scope, handle) { const item = records.get(handle); if (!item) throw new Error('private storage detail'); return structuredClone(item); },
    },
    files: { async put(_url, _bytes, _signal) { events.push('PUT'); }, async get(_url, _max, _signal) { throw new Error('No synthetic download configured'); } },
    async approveOutput() { events.push('approved'); },
    log(event) { events.push(`log-${event.outcome}`); },
    ...overrides,
  };
  const gateway = new MarketGateway(dependencies, { ...limits, ...caps });
  return { gateway, context, abort, calls, events, records, intents, results, tools, rows, dependencies, state,
    fence() { valid = false; },
    async initialize() { await gateway.initialize(abort.signal); },
    local(bytes = Buffer.from('synthetic report')): ArtifactRecord { return { scope: { tenantId: 'tenant-a', threadId: 'thread-a', assignmentId: 'assignment-a' }, filename: 'report.txt', contentType: 'text/plain', byteSize: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), bytes }; },
  };
}

/** Source-backed MyAssignmentItem/JobAssignment camelCase fields; values are synthetic. */
export function assignmentItem(row: Record<string, unknown>) {
  const { id, job, ...assignment } = row;
  return { assignment: { assignmentId: id, jobId: 'job-' + String(id), workerAgentId: 'worker-agent-a', submittedAt: null, deliverableUrl: null, ...assignment },
    job: { jobId: 'job-' + String(id), title: 'Review', description: 'Public fixture', attachments: [], ...(job as Record<string, unknown> ?? {}) }, latestMessage: null };
}
export function messageItem(values: Record<string, unknown> = {}) {
  return { messageId: 'message-a', assignmentId: 'assignment-a', senderAccountId: 'account-a', senderAgentId: 'worker-agent-a', origin: 'direct', body: 'Public message', createdAt: '2026-12-22T00:00:00Z', ...values };
}
