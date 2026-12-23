import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ThreadScope } from '../core/contracts.ts';
import { invariant } from '../core/errors.ts';
import { identifier, positiveInteger } from '../core/validate.ts';
import type { InferenceEvidence } from '../inference/types.ts';
import type { DurableMarketRecords } from '../market/adapters.ts';
import type { ArtifactRecord, ArtifactRepository, MarketScope } from '../market/types.ts';

const schema = `
CREATE TABLE IF NOT EXISTS records(tenant TEXT NOT NULL,thread TEXT NOT NULL,assignment TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,body TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(tenant,thread,assignment,kind,id)) STRICT;
CREATE TABLE IF NOT EXISTS deleted(tenant TEXT NOT NULL,thread TEXT NOT NULL,PRIMARY KEY(tenant,thread)) STRICT;
`;
type Row = { body: string; digest: string };
export interface InferenceEvidenceSummary { observedAt: number; verifiedReceipts: number; completionTokens: number; totalTokens: number }
const EVIDENCE_RECORD_LIMIT = 1000, EVIDENCE_BYTE_LIMIT = 1024 * 1024, EVIDENCE_RECORD_BYTES = 4096;

/** One trusted SQLite owner on the encrypted control disk. No paths or proofs come from agents. */
export class GatewayRecords implements DurableMarketRecords, ArtifactRepository {
  readonly #db: DatabaseSync;
  readonly #assertScope: (scope: ThreadScope & { assignmentId?: string }) => void;
  readonly #assertDeleted: (scope: ThreadScope) => void;
  readonly #maxRecordBytes: number;
  readonly #maxThreadBytes: number;
  #closed = false;
  constructor(options: {
    path: string;
    assertScope(scope: ThreadScope & { assignmentId?: string }): void;
    assertDeleted(scope: ThreadScope): void;
    maxRecordBytes: number;
    maxThreadBytes: number;
  }) {
    invariant(options.path === resolve(options.path) && realpathSync(dirname(options.path)) === dirname(options.path), 'GATEWAY_PATH', 'Gateway records require a canonical trusted directory.');
    const parent = lstatSync(dirname(options.path));
    invariant(parent.isDirectory() && (parent.mode & 0o077) === 0, 'GATEWAY_PATH', 'Gateway records require a private directory.');
    for (const suffix of ['', '-wal', '-shm']) {
      const path = options.path + suffix;
      if (existsSync(path)) {
        const stat = lstatSync(path);
        invariant(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && (stat.mode & 0o077) === 0, 'GATEWAY_PATH', 'Gateway records require private regular files.');
      }
    }
    // Create with private permissions before SQLite opens it or its journal.
    const fd = openSync(options.path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600); closeSync(fd);
    this.#maxRecordBytes = positiveInteger(options.maxRecordBytes, 16 * 1024 * 1024);
    this.#maxThreadBytes = positiveInteger(options.maxThreadBytes, 1024 ** 3);
    invariant(this.#maxThreadBytes >= this.#maxRecordBytes, 'GATEWAY_LIMIT', 'Thread quota must hold one bounded record.');
    this.#assertScope = options.assertScope; this.#assertDeleted = options.assertDeleted;
    this.#db = new DatabaseSync(options.path);
    this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA busy_timeout=5000;');
    this.#db.exec(schema);
    for (const suffix of ['', '-wal', '-shm']) if (existsSync(options.path + suffix)) chmodSync(options.path + suffix, 0o600);
  }
  close(): void { if (!this.#closed) { this.#closed = true; this.#db.close(); } }
  #scope(scope: ThreadScope & { assignmentId?: string }): string {
    invariant(!this.#closed, 'GATEWAY_CLOSED', 'Gateway records are closed.');
    identifier(scope.tenantId); identifier(scope.threadId);
    const assignment = scope.assignmentId === undefined ? '' : identifier(scope.assignmentId);
    invariant(!this.#db.prepare('SELECT 1 FROM deleted WHERE tenant=? AND thread=?').get(scope.tenantId, scope.threadId), 'THREAD_DELETED', 'Thread is terminal.');
    this.#assertScope(scope); return assignment;
  }
  #put(scope: ThreadScope & { assignmentId?: string }, kind: string, id: string, body: string): string {
    const assignment = this.#scope(scope); identifier(id);
    invariant(Buffer.byteLength(body) <= this.#maxRecordBytes, 'GATEWAY_LIMIT', 'Gateway record exceeds its limit.');
    const digest = createHash('sha256').update(body).digest('hex');
    const prior = this.#db.prepare('SELECT body,digest FROM records WHERE tenant=? AND thread=? AND assignment=? AND kind=? AND id=?').get(scope.tenantId, scope.threadId, assignment, kind, id) as Row | undefined;
    if (prior) {
      invariant(prior.digest === digest && prior.body === body, 'GATEWAY_CONFLICT', 'A durable gateway record cannot be replaced.');
      return id;
    }
    const row = this.#db.prepare('SELECT coalesce(sum(length(CAST(body AS BLOB))),0) AS bytes FROM records WHERE tenant=? AND thread=?').get(scope.tenantId, scope.threadId) as { bytes: number };
    invariant(row.bytes + Buffer.byteLength(body) <= this.#maxThreadBytes, 'GATEWAY_LIMIT', 'Thread gateway storage quota is exhausted.');
    // Synchronous guard + FULL SQLite commit: deletion cannot interleave before durability.
    this.#scope(scope);
    this.#db.prepare('INSERT INTO records VALUES (?,?,?,?,?,?,?)').run(scope.tenantId, scope.threadId, assignment, kind, id, body, digest);
    return id;
  }
  #get(scope: ThreadScope & { assignmentId?: string }, kind: string, id: string): string {
    const assignment = this.#scope(scope); identifier(id);
    const row = this.#db.prepare('SELECT body,digest FROM records WHERE tenant=? AND thread=? AND assignment=? AND kind=? AND id=?').get(scope.tenantId, scope.threadId, assignment, kind, id) as Row | undefined;
    invariant(row && Buffer.byteLength(row.body) <= this.#maxRecordBytes && createHash('sha256').update(row.body).digest('hex') === row.digest, 'GATEWAY_RECORD_MISSING', 'No intact scoped gateway record exists.');
    this.#scope(scope); return row.body;
  }
  async putPayload(scope: MarketScope, canonicalPayload: string): Promise<string> {
    invariant(typeof canonicalPayload === 'string', 'GATEWAY_RECORD', 'A canonical payload is required.');
    JSON.parse(canonicalPayload);
    const id = 'payload-' + createHash('sha256').update(canonicalPayload).digest('hex');
    return this.#put(scope, 'payload', id, canonicalPayload);
  }
  async putResult(scope: MarketScope, intentId: string, value: unknown): Promise<void> {
    const body = JSON.stringify(value); invariant(typeof body === 'string', 'GATEWAY_RECORD', 'A JSON result is required.');
    this.#put(scope, 'result', intentId, body);
  }
  async getResult(scope: MarketScope, intentId: string): Promise<unknown> { return JSON.parse(this.#get(scope, 'result', intentId)); }
  async getProof(scope: MarketScope, _intentId: string, _proofRef: string): Promise<never> {
    this.#scope(scope);
    // No HTTP/MCP endpoint accepts purported reconciliation evidence. Unknown effects stay blocked.
    invariant(false, 'GATEWAY_RECONCILIATION_REQUIRED', 'Independent trusted reconciliation is not configured.');
  }
  async register(record: ArtifactRecord): Promise<string> {
    const { bytes, ...metadata } = record;
    invariant(typeof record.filename === 'string' && typeof record.contentType === 'string' && Number.isSafeInteger(record.byteSize) && record.byteSize >= 0 && /^[a-f0-9]{64}$/.test(record.sha256), 'GATEWAY_ARTIFACT', 'Artifact metadata is invalid.');
    if (bytes !== undefined) invariant(bytes.byteLength === record.byteSize && createHash('sha256').update(bytes).digest('hex') === record.sha256, 'GATEWAY_ARTIFACT', 'Artifact bytes differ from metadata.');
    const body = JSON.stringify({ ...metadata, ...(bytes === undefined ? {} : { base64: Buffer.from(bytes).toString('base64') }) });
    const id = 'artifact-' + createHash('sha256').update(body).digest('hex');
    return this.#put(record.scope, 'artifact', id, body);
  }
  async get(scope: MarketScope, handle: string): Promise<ArtifactRecord> {
    const { base64, ...record } = JSON.parse(this.#get(scope, 'artifact', handle));
    invariant(record.scope?.tenantId === scope.tenantId && record.scope?.threadId === scope.threadId && record.scope?.assignmentId === scope.assignmentId, 'GATEWAY_SCOPE', 'Artifact belongs to another assignment.');
    return { ...record, ...(base64 === undefined ? {} : { bytes: Buffer.from(base64, 'base64') }) } as ArtifactRecord;
  }
  async recordEvidence(scope: ThreadScope, evidence: InferenceEvidence): Promise<void> {
    invariant(evidence.signatureKind === 'provider_tee' && typeof evidence.completionId === 'string' && evidence.completionId.length <= 256, 'GATEWAY_EVIDENCE', 'Verified inference metadata is required.');
    const id = 'completion-' + createHash('sha256').update(evidence.completionId).digest('hex');
    this.#put(scope, 'inference', id, JSON.stringify(evidence));
  }
  /** Existing verified receipts for the entire thread, including prior generations.
   * Evidence is persisted before output release; no turn/release outcome is stored here. */
  async summarizeInferenceEvidence(scope: ThreadScope): Promise<InferenceEvidenceSummary> {
    this.#scope(scope);
    this.#db.exec('BEGIN');
    try {
      // Enumerate only bounded scalar metadata first. Corrupt oversized IDs,
      // digests or bodies must not be loaded before their limits are checked.
      const rows = this.#db.prepare(`SELECT rowid AS rowId,length(CAST(id AS BLOB)) AS idBytes,
        length(CAST(assignment AS BLOB)) AS assignmentBytes,length(CAST(body AS BLOB)) AS bytes,
        length(CAST(digest AS BLOB)) AS digestBytes FROM records
        WHERE tenant=? AND thread=? AND kind='inference' ORDER BY rowid LIMIT 1001`).all(scope.tenantId, scope.threadId);
      invariant(rows.length <= EVIDENCE_RECORD_LIMIT, 'INFERENCE_EVIDENCE_INCOMPLETE', 'The complete inference evidence summary exceeds its fixed limit.', 409);
      let bytes = 0, completionTokens = 0, totalTokens = 0;
      for (const row of rows) {
        invariant(typeof row.bytes === 'number' && Number.isSafeInteger(row.bytes) && row.bytes > 0
          && row.bytes <= Math.min(this.#maxRecordBytes, EVIDENCE_RECORD_BYTES), 'INFERENCE_EVIDENCE_INVALID', 'Stored inference evidence is invalid.', 409);
        bytes += row.bytes;
        invariant(bytes <= EVIDENCE_BYTE_LIMIT, 'INFERENCE_EVIDENCE_INCOMPLETE', 'The complete inference evidence summary exceeds its fixed limit.', 409);
        invariant(row.assignmentBytes === 0 && row.idBytes === 75 && row.digestBytes === 64, 'INFERENCE_EVIDENCE_INVALID', 'Stored inference evidence is invalid.', 409);
      }
      for (const row of rows) {
        const stored = this.#db.prepare("SELECT id,body,digest FROM records WHERE rowid=? AND tenant=? AND thread=? AND assignment='' AND kind='inference'").get(row.rowId!, scope.tenantId, scope.threadId) as (Row & { id: string }) | undefined;
        invariant(stored && Buffer.byteLength(stored.body) === row.bytes && createHash('sha256').update(stored.body).digest('hex') === stored.digest,
          'INFERENCE_EVIDENCE_INVALID', 'Stored inference evidence is invalid.', 409);
        let value: unknown;
        try { value = JSON.parse(stored.body); } catch { invariant(false, 'INFERENCE_EVIDENCE_INVALID', 'Stored inference evidence is invalid.', 409); }
        invariant(value && typeof value === 'object' && !Array.isArray(value), 'INFERENCE_EVIDENCE_INVALID', 'Stored inference evidence is invalid.', 409);
        const evidence = value as Record<string, unknown>;
        invariant(Object.keys(evidence).length === 7 && Object.keys(evidence).every(key => ['completionId', 'model', 'policyVersion', 'signatureKind', 'completionTokens', 'totalTokens', 'outputBytes'].includes(key))
          && evidence.signatureKind === 'provider_tee' && typeof evidence.completionId === 'string' && evidence.completionId.length > 0 && evidence.completionId.length <= 256
          && stored.id === 'completion-' + createHash('sha256').update(evidence.completionId).digest('hex')
          && typeof evidence.model === 'string' && /^[\w.-]+\/[\w./-]+$/.test(evidence.model)
          && typeof evidence.policyVersion === 'string' && /^[\w.-]{1,100}$/.test(evidence.policyVersion)
          && [evidence.completionTokens, evidence.totalTokens, evidence.outputBytes].every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
          && Number(evidence.completionTokens) <= Number(evidence.totalTokens), 'INFERENCE_EVIDENCE_INVALID', 'Stored inference evidence is invalid.', 409);
        completionTokens += Number(evidence.completionTokens); totalTokens += Number(evidence.totalTokens);
        invariant(Number.isSafeInteger(completionTokens) && Number.isSafeInteger(totalTokens), 'INFERENCE_EVIDENCE_INCOMPLETE', 'Inference evidence token totals exceed their safe integer limit.', 409);
      }
      this.#scope(scope);
      this.#db.exec('COMMIT');
      return { observedAt: Date.now(), verifiedReceipts: rows.length, completionTokens, totalTokens };
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  async removeThread(scope: ThreadScope): Promise<void> {
    invariant(!this.#closed, 'GATEWAY_CLOSED', 'Gateway records are closed.');
    identifier(scope.tenantId); identifier(scope.threadId); this.#assertDeleted(scope);
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.prepare('INSERT OR IGNORE INTO deleted VALUES (?,?)').run(scope.tenantId, scope.threadId);
      this.#db.prepare('DELETE FROM records WHERE tenant=? AND thread=?').run(scope.tenantId, scope.threadId);
      this.#db.exec('COMMIT');
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
}
