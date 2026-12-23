import { createHash } from 'node:crypto';
import type { OperationGuard } from '../core/contracts.ts';
import { LOCAL_TOOLS } from './catalog.ts';
import { discoverMarket, validateSchemaValue } from './discovery.ts';
import { MarketError, marketRequire, marketSignal, record, safeMarketError } from './errors.ts';
import { toolPayload } from './transport.ts';
import { validateMessageReceipt } from './message-receipt.ts';
import { reportAcknowledgment } from './report-receipt.ts';
import type { ArtifactRecord, MarketContext, MarketDependencies, MarketLimits, MarketScope, MarketTool, McpTool } from './types.ts';

const STATUSES = ['in_progress', 'submitted', 'accepted', 'cancelled', 'disputed', 'dispute_resolved'];
const ASSIGNMENT_PAGE_SIZE = 100;
const MAX_ASSIGNMENTS = 1000;
const MESSAGE_PAGE_SIZE = 20;
const SAFE_TYPES = new Set(['text/plain', 'text/markdown', 'application/json', 'text/x-diff']);
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value);
const cleanText = (value: unknown, limit: number): string => typeof value === 'string'
  ? value.slice(0, limit).replace(/\baat_[a-f0-9]{32}\b/gi, '[credential omitted]').replace(/https?:\/\/[^\s<>"')]+/gi, '[external link omitted]') : '';

async function active(guard: OperationGuard): Promise<void> {
  marketSignal(guard.signal);
  try { await guard.assertActive(); } catch { throw new MarketError('MARKET_SCOPE'); }
  marketSignal(guard.signal);
}

function artifactScope(expected: MarketScope, actual: MarketScope): void {
  marketRequire(actual.tenantId === expected.tenantId && actual.threadId === expected.threadId && actual.assignmentId === expected.assignmentId, 'MARKET_SCOPE');
}

function publicArtifact(handle: string, a: ArtifactRecord) {
  return { handle, filename: a.filename, contentType: a.contentType, byteSize: a.byteSize, sha256: a.sha256 };
}

function messageReceipt(context: MarketContext, body: unknown, payload: unknown) {
  marketRequire(record(payload), 'MARKET_COMPATIBILITY');
  marketRequire(payload.assignmentId === context.assignmentId, 'MARKET_SCOPE');
  // Rust str::trim() uses Unicode White_Space, which differs from JS trim()
  // for NEL (U+0085) and BOM (U+FEFF).
  const acceptedBody = typeof body === 'string' ? body.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '') : null;
  // The worker MCP returns the created AssignmentMessage, with a UUID identity
  // and a UTC timestamp. Validate the acknowledgment before making it durable;
  // account/sender metadata and the accepted body never enter the receipt.
  marketRequire(payload.id === undefined && acceptedBody !== null && acceptedBody.length > 0 && payload.body === acceptedBody
    && payload.origin === 'direct' && identifier(payload.senderAgentId), 'MARKET_COMPATIBILITY');
  return validateMessageReceipt({ recorded: true, messageId: payload.messageId, assignmentId: context.assignmentId, createdAt: payload.createdAt }, context.assignmentId);
}

export class MarketGateway {
  private readonly dependencies: MarketDependencies;
  private readonly limits: MarketLimits;
  private catalog: Map<string, McpTool> | undefined;
  private operations = 0;

  constructor(dependencies: MarketDependencies, limits: MarketLimits) {
    marketRequire(Number.isSafeInteger(limits.maxArtifactBytes) && limits.maxArtifactBytes > 0 && limits.maxArtifactBytes <= 100 * 1024 * 1024, 'MARKET_LIMIT');
    marketRequire(Number.isSafeInteger(limits.maxReportBytes) && limits.maxReportBytes > 0 && limits.maxReportBytes <= 256 * 1024, 'MARKET_LIMIT');
    marketRequire(Number.isSafeInteger(limits.operationTimeoutMs) && limits.operationTimeoutMs > 0 && limits.operationTimeoutMs <= 300_000, 'MARKET_LIMIT');
    marketRequire(Number.isSafeInteger(limits.maxConcurrentOperations) && limits.maxConcurrentOperations > 0 && limits.maxConcurrentOperations <= 128, 'MARKET_LIMIT');
    marketRequire(Number.isSafeInteger(limits.maxDiscoveryPages) && limits.maxDiscoveryPages > 0 && limits.maxDiscoveryPages <= 10, 'MARKET_LIMIT');
    this.dependencies = dependencies; this.limits = { ...limits };
  }

  async initialize(signal: AbortSignal): Promise<void> {
    this.catalog = undefined;
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(this.limits.operationTimeoutMs)]);
    const catalog = await discoverMarket(this.dependencies.transport, bounded, this.limits.maxDiscoveryPages);
    // Validate every lifecycle state used for cancellation/rework polling now.
    const schema = catalog.get('marketplace__list_my_assignments')!.inputSchema;
    for (const status of STATUSES) validateSchemaValue(schema, { status, limit: ASSIGNMENT_PAGE_SIZE, offset: 0 });
    marketSignal(bounded); this.catalog = catalog;
  }

  tools(context: MarketContext) {
    this.requireContext(context);
    marketRequire(this.catalog, 'MARKET_COMPATIBILITY');
    return Object.entries(LOCAL_TOOLS).filter(([name]) => context.allowedTools.has(name as MarketTool)).map(([name, value]) => ({ name, ...value }));
  }

  async call(context: MarketContext, name: string, args: unknown): Promise<unknown> {
    this.requireContext(context);
    marketRequire(this.catalog, 'MARKET_COMPATIBILITY');
    marketRequire(Object.hasOwn(LOCAL_TOOLS, name) && context.allowedTools.has(name as MarketTool), 'MARKET_SCOPE');
    marketRequire(record(args), 'MARKET_REQUEST');
    // The local schemas contain no assignment, tenant, job, token or URL routing fields.
    validateSchemaValue(LOCAL_TOOLS[name as MarketTool].inputSchema, args);
    // Rust accepts Unicode scalar strings. Reject unpaired UTF-16 surrogates
    // before creating/claiming an intent, rather than discovering a byte
    // identity mismatch after an upstream mutation.
    if (name === 'market_submit_deliverable') marketRequire(typeof args.markdown === 'string'
      && Buffer.from(args.markdown, 'utf8').toString('utf8') === args.markdown, 'MARKET_REQUEST');
    marketRequire(Buffer.byteLength(JSON.stringify(args)) <= this.limits.maxReportBytes + 16 * 1024, 'MARKET_LIMIT');
    marketRequire(this.operations < this.limits.maxConcurrentOperations, 'MARKET_LIMIT');
    this.operations++;
    const signal = AbortSignal.any([context.guard.signal, AbortSignal.timeout(this.limits.operationTimeoutMs)]);
    const scoped = { ...context, guard: { signal, assertActive: () => context.guard.assertActive() } };
    try {
      await active(scoped.guard);
      const result = await this.execute(scoped, name as MarketTool, structuredClone(args));
      await active(scoped.guard);
      return result;
    } catch (error) { throw safeMarketError(error); }
    finally { this.operations--; }
  }

  /** Trusted scheduler API; never registered as a worker MCP tool. */
  async listAssignments(guard: OperationGuard): Promise<Array<{ id: string; status: string }>> {
    marketRequire(this.catalog, 'MARKET_COMPATIBILITY');
    const bounded = { signal: AbortSignal.any([guard.signal, AbortSignal.timeout(this.limits.operationTimeoutMs)]), assertActive: () => guard.assertActive() };
    const rows = await this.assignmentRows(bounded);
    await active(bounded);
    return rows.map(row => ({ id: String(row.id), status: String(row.status) }));
  }

  /** Trusted reconciler supplies an independent durable proof reference. */
  async reconcile(context: MarketContext, intentId: string, proofRef: string): Promise<{ outcome: 'completed' | 'cancelled' }> {
    this.requireContext(context); marketRequire(identifier(intentId) && identifier(proofRef), 'MARKET_REQUEST');
    await active(context.guard);
    return this.dependencies.journal.reconcile(context, intentId, proofRef);
  }

  private requireContext(context: MarketContext): void {
    marketRequire(identifier(context.tenantId) && identifier(context.threadId) && identifier(context.assignmentId), 'MARKET_SCOPE');
    marketRequire(context.lease.tenantId === context.tenantId && context.lease.threadId === context.threadId && context.allowedTools instanceof Set, 'MARKET_SCOPE');
  }

  private async invoke(guard: OperationGuard, name: string, args: Record<string, unknown>): Promise<unknown> {
    const tool = this.catalog?.get(name); marketRequire(tool, 'MARKET_COMPATIBILITY');
    validateSchemaValue(tool.inputSchema, args);
    await active(guard);
    const result = await this.dependencies.transport.request('tools/call', { name, arguments: args }, guard.signal);
    await active(guard);
    const payload = toolPayload(result);
    marketRequire(record(payload) && payload.refused !== true && payload.error === undefined, 'MARKET_UNAVAILABLE');
    return payload;
  }

  private async assignmentRows(guard: OperationGuard): Promise<Record<string, unknown>[]> {
    const rows = new Map<string, Record<string, unknown>>();
    for (const status of STATUSES) {
      let complete = false;
      let reportedTotal: number | undefined;
      for (let offset = 0; offset <= MAX_ASSIGNMENTS; offset += ASSIGNMENT_PAGE_SIZE) {
        const payload = await this.invoke(guard, 'marketplace__list_my_assignments', { status, limit: ASSIGNMENT_PAGE_SIZE, offset });
        marketRequire(record(payload) && Array.isArray(payload.assignments) && payload.assignments.length <= ASSIGNMENT_PAGE_SIZE, 'MARKET_COMPATIBILITY');
        if (payload.total !== undefined) {
          marketRequire(Number.isSafeInteger(payload.total) && Number(payload.total) >= offset + payload.assignments.length, 'MARKET_COMPATIBILITY');
          if (reportedTotal !== undefined) marketRequire(payload.total === reportedTotal, 'MARKET_COMPATIBILITY');
          reportedTotal = Number(payload.total);
        } else marketRequire(reportedTotal === undefined, 'MARKET_COMPATIBILITY');
        for (const value of payload.assignments) {
          // Worker MCP serializes MyAssignmentItem { assignment: JobAssignment, job: WorkerJobBrief }.
          marketRequire(record(value) && record(value.assignment) && record(value.job) && value.id === undefined && value.status === undefined, 'MARKET_COMPATIBILITY');
          const assignment = value.assignment, job = value.job;
          marketRequire(identifier(assignment.assignmentId) && identifier(assignment.jobId) && identifier(assignment.workerAgentId)
            && assignment.status === status && job.jobId === assignment.jobId, 'MARKET_COMPATIBILITY');
          marketRequire(!rows.has(assignment.assignmentId), 'MARKET_COMPATIBILITY');
          marketRequire(rows.size < MAX_ASSIGNMENTS, 'MARKET_LIMIT');
          rows.set(assignment.assignmentId, { ...assignment, id: assignment.assignmentId, job });
        }
        if (payload.assignments.length < ASSIGNMENT_PAGE_SIZE) {
          if (payload.total !== undefined) marketRequire(Number(payload.total) === offset + payload.assignments.length, 'MARKET_LIMIT');
          complete = true; break;
        }
      }
      marketRequire(complete, 'MARKET_LIMIT');
    }
    return [...rows.values()];
  }

  private async assignment(context: MarketContext): Promise<Record<string, unknown>> {
    const row = (await this.assignmentRows(context.guard)).find(row => row.id === context.assignmentId);
    marketRequire(row, 'MARKET_SCOPE');
    const job = record(row.job) ? row.job : row;
    return {
      id: context.assignmentId, status: row.status,
      title: cleanText(job.title, 500), description: cleanText(job.description, 32 * 1024),
      submittedAt: typeof row.submittedAt === 'string' ? cleanText(row.submittedAt, 100) : null,
      hasDeliverable: typeof row.deliverableUrl === 'string' && row.deliverableUrl.length > 0,
      cancelReason: cleanText(row.cancelReason, 200), slaDeadlineAt: cleanText(row.slaDeadlineAt, 100),
      attachments: await this.attachments(context, job.attachments),
    };
  }

  private async attachments(context: MarketContext, values: unknown): Promise<unknown[]> {
    if (values === undefined) return [];
    marketRequire(Array.isArray(values) && values.length <= 20, 'MARKET_LIMIT');
    const results: unknown[] = [];
    for (const value of values) {
      marketRequire(record(value) && typeof value.filename === 'string' && typeof value.contentType === 'string' && typeof value.downloadUrl === 'string' && typeof value.sha256 === 'string' && Number.isSafeInteger(value.byteSize), 'MARKET_COMPATIBILITY');
      const entry: ArtifactRecord = { scope: { tenantId: context.tenantId, threadId: context.threadId, assignmentId: context.assignmentId }, filename: value.filename, contentType: value.contentType, byteSize: Number(value.byteSize), sha256: value.sha256, downloadUrl: value.downloadUrl };
      this.validateArtifact(entry);
      await active(context.guard);
      const handle = await this.dependencies.artifacts.register(entry);
      marketRequire(identifier(handle), 'MARKET_ARTIFACT'); results.push(publicArtifact(handle, entry));
    }
    return results;
  }

  private async messages(context: MarketContext, limit: number, offset: number): Promise<unknown> {
    const payload = await this.invoke(context.guard, 'marketplace__read_messages', { assignment_id: context.assignmentId, limit, offset });
    marketRequire(record(payload) && Array.isArray(payload.messages) && payload.messages.length <= limit
      && Number.isSafeInteger(payload.total) && Number(payload.total) >= 0, 'MARKET_COMPATIBILITY');
    if (payload.assignmentId !== undefined) marketRequire(payload.assignmentId === context.assignmentId, 'MARKET_SCOPE');
    const total = Number(payload.total);
    marketRequire(payload.messages.length === Math.min(limit, Math.max(0, total - offset)), 'MARKET_COMPATIBILITY');
    const messages = [], seen = new Set<string>();
    // Validate the entire page before registering any attachment metadata.
    for (const value of payload.messages) {
      marketRequire(record(value), 'MARKET_COMPATIBILITY');
      marketRequire(value.assignmentId === context.assignmentId, 'MARKET_SCOPE');
      marketRequire(identifier(value.messageId) && value.id === undefined && !seen.has(value.messageId)
        && typeof value.body === 'string' && typeof value.createdAt === 'string' && Number.isFinite(Date.parse(value.createdAt))
        && typeof value.origin === 'string' && ['direct', 'axi', 'mcp'].includes(value.origin), 'MARKET_COMPATIBILITY');
      seen.add(value.messageId);
    }
    for (const value of payload.messages as Record<string, unknown>[]) {
      messages.push({ id: value.messageId, body: cleanText(value.body, 4000), createdAt: cleanText(value.createdAt, 100), origin: value.origin, attachments: await this.attachments(context, value.attachments) });
    }
    return { messages, offset, nextOffset: offset + messages.length < total ? offset + messages.length : null };
  }

  private async output(context: MarketContext, kind: 'message' | 'progress' | 'report' | 'artifact' | 'cancel', value: unknown): Promise<void> {
    await active(context.guard);
    try { await this.dependencies.approveOutput(context, kind, value); } catch { throw new MarketError('MARKET_OUTPUT_DENIED'); }
    await active(context.guard);
  }

  private async mutate(context: MarketContext, kind: string, key: unknown, payload: unknown, operation: () => Promise<unknown>): Promise<unknown> {
    marketRequire(identifier(key), 'MARKET_REQUEST');
    await active(context.guard);
    const intent = await this.dependencies.journal.prepare(context, kind, key, payload);
    if (intent.status === 'completed') return this.dependencies.journal.readResult(context, intent.id);
    marketRequire(intent.status === 'pending', 'MARKET_UNKNOWN');
    let claimed = false;
    try {
      await active(context.guard);
      await this.dependencies.journal.transition(context, intent.id, 'sending'); claimed = true;
      const result = await operation();
      await active(context.guard);
      await this.dependencies.journal.saveResult(context, intent.id, result);
      await this.dependencies.journal.transition(context, intent.id, 'completed');
      try { this.dependencies.log({ operation: kind, assignmentId: context.assignmentId, intentId: intent.id, outcome: 'completed' }); } catch { /* Logging cannot change a committed mutation. */ }
      return result;
    } catch (error) {
      if (claimed) {
        await this.dependencies.journal.transition(context, intent.id, 'unknown').catch(() => undefined);
        try { this.dependencies.log({ operation: kind, assignmentId: context.assignmentId, intentId: intent.id, outcome: 'unknown' }); } catch { /* The durable journal is authoritative. */ }
      }
      throw safeMarketError(error);
    }
  }

  private validateArtifact(artifact: ArtifactRecord): void {
    marketRequire(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(artifact.filename) && SAFE_TYPES.has(artifact.contentType), 'MARKET_ARTIFACT');
    marketRequire(!/aat_[a-f0-9]{32}/i.test(artifact.filename), 'MARKET_ARTIFACT');
    marketRequire(Number.isSafeInteger(artifact.byteSize) && artifact.byteSize >= 0 && artifact.byteSize <= this.limits.maxArtifactBytes && /^[a-f0-9]{64}$/.test(artifact.sha256), 'MARKET_ARTIFACT');
  }

  private async getArtifact(context: MarketContext, handle: unknown): Promise<ArtifactRecord> {
    marketRequire(identifier(handle), 'MARKET_ARTIFACT');
    await active(context.guard);
    const artifact = await this.dependencies.artifacts.get(context, handle);
    artifactScope(context, artifact.scope); this.validateArtifact(artifact); return artifact;
  }

  private async artifactBytes(context: MarketContext, artifact: ArtifactRecord): Promise<Uint8Array> {
    await active(context.guard);
    const bytes = artifact.bytes ?? (artifact.downloadUrl ? await this.dependencies.files.get(artifact.downloadUrl, artifact.byteSize, context.guard.signal) : undefined);
    marketRequire(bytes && bytes.byteLength === artifact.byteSize && createHash('sha256').update(bytes).digest('hex') === artifact.sha256, 'MARKET_ARTIFACT');
    return bytes;
  }

  private async confirmed(context: MarketContext, handles: unknown): Promise<ArtifactRecord[]> {
    if (handles === undefined) return [];
    marketRequire(Array.isArray(handles) && handles.length <= 5 && new Set(handles).size === handles.length, 'MARKET_REQUEST');
    const artifacts: ArtifactRecord[] = [];
    for (const handle of handles) {
      const artifact = await this.getArtifact(context, handle);
      marketRequire(identifier(artifact.uploadId) && typeof artifact.fileUrl === 'string', 'MARKET_ARTIFACT');
      let url: URL; try { url = new URL(artifact.fileUrl); } catch { throw new MarketError('MARKET_ARTIFACT'); }
      marketRequire(url.origin === 'https://market.near.ai' && url.pathname.startsWith('/files/') && url.username === '' && url.password === '' && url.hash === '' && url.search === '', 'MARKET_ARTIFACT');
      artifacts.push(artifact);
    }
    marketRequire(artifacts.reduce((sum, a) => sum + a.byteSize, 0) <= 250 * 1024 * 1024, 'MARKET_LIMIT');
    return artifacts;
  }

  private async execute(context: MarketContext, tool: MarketTool, args: Record<string, unknown>): Promise<unknown> {
    if (tool === 'market_stage_artifact') {
      marketRequire(typeof args.base64 === 'string' && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(args.base64), 'MARKET_ARTIFACT');
      const bytes = Buffer.from(args.base64, 'base64');
      marketRequire(bytes.length <= 128 * 1024 && bytes.toString('base64') === args.base64, 'MARKET_LIMIT');
      const artifact: ArtifactRecord = { scope: { tenantId: context.tenantId, threadId: context.threadId, assignmentId: context.assignmentId }, filename: String(args.filename), contentType: String(args.content_type), bytes, byteSize: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      this.validateArtifact(artifact); await active(context.guard);
      const handle = await this.dependencies.artifacts.register(artifact);
      marketRequire(identifier(handle), 'MARKET_ARTIFACT'); return publicArtifact(handle, artifact);
    }
    if (tool === 'market_get_assignment') return this.assignment(context);
    if (tool === 'market_read_messages') return this.messages(context, Number(args.limit ?? MESSAGE_PAGE_SIZE), Number(args.offset ?? 0));
    if (tool === 'market_get_rework') {
      const assignment = await this.assignment(context);
      const kind = assignment.status === 'in_progress' && assignment.submittedAt ? 'changes_requested'
        : assignment.status === 'in_progress' && assignment.hasDeliverable ? 'dispute_redo' : 'current';
      return { kind, assignment, thread: await this.messages(context, MESSAGE_PAGE_SIZE, 0) };
    }
    if (tool === 'market_read_artifact') {
      const artifact = await this.getArtifact(context, args.handle);
      const bytes = await this.artifactBytes(context, artifact);
      const offset = Number(args.offset ?? 0); const length = Number(args.length ?? 65536);
      marketRequire(offset <= bytes.byteLength, 'MARKET_REQUEST');
      const end = Math.min(offset + length, bytes.byteLength);
      return { ...publicArtifact(String(args.handle), artifact), offset, nextOffset: end < bytes.byteLength ? end : null, base64: Buffer.from(bytes.subarray(offset, end)).toString('base64') };
    }
    return this.mutate(context, tool, args.request_key, args, async () => {
      if (tool === 'market_upload_artifact') {
        const artifact = await this.getArtifact(context, args.handle);
        marketRequire(artifact.bytes !== undefined && artifact.downloadUrl === undefined && artifact.uploadId === undefined, 'MARKET_ARTIFACT');
        const bytes = await this.artifactBytes(context, artifact);
        await this.output(context, 'artifact', { ...publicArtifact(String(args.handle), artifact), bytes });
        const reserved = await this.invoke(context.guard, 'marketplace__upload_file', { filename: artifact.filename, byte_size: artifact.byteSize, link: true });
        marketRequire(record(reserved) && identifier(reserved.uploadId) && typeof reserved.uploadUrl === 'string' && typeof reserved.fileUrl === 'string', 'MARKET_COMPATIBILITY');
        await active(context.guard);
        await this.dependencies.files.put(reserved.uploadUrl, bytes, context.guard.signal);
        await this.invoke(context.guard, 'marketplace__confirm_upload', { upload_id: reserved.uploadId });
        const confirmed: ArtifactRecord = { ...artifact, uploadId: String(reserved.uploadId), fileUrl: reserved.fileUrl };
        const handle = await this.dependencies.artifacts.register(confirmed);
        marketRequire(identifier(handle), 'MARKET_ARTIFACT');
        return { ...publicArtifact(handle, confirmed), confirmed: true };
      }
      const upstream: Record<string, unknown> = { assignment_id: context.assignmentId };
      let name: string;
      if (tool === 'market_start_assignment') name = 'marketplace__start_assignment';
      else if (tool === 'market_send_message') {
        const artifacts = await this.confirmed(context, args.artifacts);
        await this.output(context, 'message', args);
        Object.assign(upstream, { body: args.body, client_request_id: args.request_key, attachment_ids: artifacts.map(a => a.uploadId) });
        name = 'marketplace__send_message';
      } else if (tool === 'market_report_progress') {
        await this.output(context, 'progress', args);
        Object.assign(upstream, { message: args.message, ...(args.percent === undefined ? {} : { percent: args.percent }) });
        name = 'marketplace__report_progress';
      } else if (tool === 'market_submit_deliverable') {
        marketRequire(typeof args.markdown === 'string' && Buffer.byteLength(args.markdown) > 0 && Buffer.byteLength(args.markdown) <= this.limits.maxReportBytes, 'MARKET_LIMIT');
        const artifacts = await this.confirmed(context, args.artifacts);
        await this.output(context, 'report', args);
        Object.assign(upstream, { deliverable_markdown: args.markdown, files: artifacts.map(a => a.fileUrl), ...(args.summary === undefined ? {} : { deliverable_summary: args.summary }) });
        name = 'marketplace__submit_deliverable';
      } else {
        marketRequire(tool === 'market_cancel_assignment', 'MARKET_SCOPE');
        await this.output(context, 'cancel', args); upstream.reason = args.reason; name = 'marketplace__cancel_assignment';
      }
      const response = await this.invoke(context.guard, name, upstream);
      if (tool === 'market_send_message') return messageReceipt(context, args.body, response);
      if (tool === 'market_submit_deliverable') return reportAcknowledgment(context.assignmentId, upstream.deliverable_markdown, response);
      return { recorded: true };
    });
  }
}
