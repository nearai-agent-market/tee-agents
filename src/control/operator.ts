import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestListener } from 'node:http';
import { invariant, PlatformError, publicError } from '../core/errors.ts';
import { digest, identifier, positiveInteger } from '../core/validate.ts';
import type { ControlStore } from './store.ts';
import type { WarmPoolController } from '../pool/controller.ts';
import type { PoolEntry } from '../pool/contracts.ts';
import { validatePoolRelease, type PoolRelease } from '../pool/readiness.ts';
import { canonicalManagementId } from '../providers/phala-identity.ts';
import { PhalaWorkerProvider, type PhalaApi, type PhalaTemplate, type ProvisionJournal } from '../providers/phala.ts';

/** An operator credential is never a tenant token, worker capability or provider key. */
export class OperatorAuthenticator {
  readonly #hash: Buffer;
  constructor(token: string, forbiddenTokens: readonly string[] = []) {
    invariant(typeof token === 'string' && /^[A-Za-z0-9_-]{43,256}$/.test(token), 'OPERATOR_CONFIG', 'A separate strong literal operator credential is required.');
    invariant(!forbiddenTokens.includes(token), 'OPERATOR_CONFIG', 'Operator credentials must be distinct from all tenant and service credentials.');
    this.#hash = createHash('sha256').update(token).digest();
  }
  authenticate(header: string | undefined): void {
    invariant(typeof header === 'string' && /^Bearer [A-Za-z0-9_-]{43,256}$/.test(header), 'OPERATOR_UNAUTHORIZED', 'Operator authentication is required.', 401);
    invariant(timingSafeEqual(this.#hash, createHash('sha256').update(header.slice(7)).digest()), 'OPERATOR_UNAUTHORIZED', 'Operator authentication is required.', 401);
  }
}

export interface OperatorPoolOptions {
  store: ControlStore;
  pool: Pick<WarmPoolController, 'drainAndRetireUnused' | 'tick'>;
  journal: ProvisionJournal;
  template: PhalaTemplate;
  release: PoolRelease;
  /** Trusted finite response deadline; unfinished drain work remains fenced and observable. */
  timeoutMs?: number;
}
const states = new Set(['provisioning', 'booting', 'ready', 'leased', 'quarantined', 'destroy_pending', 'destroyed']);
// Explicit public diagnostics vocabulary. Prefix/regex matching must never release
// arbitrary provider errors, environment values or credentials as error codes.
const diagnosticCodes = new Set([
  'ATTEMPTS_EXHAUSTED', 'PROVIDER_UNAVAILABLE', 'PROVISION_CONFLICT', 'PROVISION_JOURNAL_INVALID', 'PROVISION_UNCERTAIN',
  'PHALA_OPERATION_FAILED', 'PHALA_RESPONSE_INVALID', 'PHALA_DELETE_UNCONFIRMED', 'DELETE_UNCONFIRMED', 'DESTROY_AUTHORIZATION_REQUIRED',
  'DISCOVERY_TIMEOUT', 'CONTROL_DISCOVERY_CANCELLED', 'PHALA_DISCOVERY_TIMEOUT', 'PHALA_DISCOVERY_UNAVAILABLE', 'PHALA_WORKER_CHANGED', 'PHALA_WORKER_IDENTITY',
  'PHALA_ENDPOINT_DENIED', 'PHALA_ENDPOINT_IDENTITY', 'PHALA_ENDPOINT_INVALID', 'PHALA_NETWORK_INVALID', 'PHALA_ROUTING_POLICY',
  'WORKER_ID_MISSING', 'WORKER_BOOTING', 'WORKER_FAILED', 'WORKER_USED', 'WORKER_NOT_HEALTHY',
  'READINESS_UNAVAILABLE', 'READINESS_EXPIRED', 'BOOTSTRAP_EXPECTATION_REQUIRED', 'HEALTH_BOOTSTRAP_MISMATCH', 'HEALTH_IDENTITY_MISMATCH', 'HEALTH_RELEASE_MISMATCH',
  'BOOTSTRAP_ALLOWLIST_CHANGED', 'BOOTSTRAP_CANCELLED', 'BOOTSTRAP_CONFLICT', 'BOOTSTRAP_ENVIRONMENT', 'BOOTSTRAP_JOURNAL',
  'BOOTSTRAP_KEY_EVIDENCE_REQUIRED', 'BOOTSTRAP_KEY_EXPIRED', 'BOOTSTRAP_KEY_POLICY', 'BOOTSTRAP_KEY_UNTRUSTED', 'BOOTSTRAP_KMS_PIN',
  'BOOTSTRAP_NOT_READY', 'BOOTSTRAP_OBSERVATION', 'BOOTSTRAP_TARGET', 'PHALA_BOOTSTRAP_UNAVAILABLE',
  'TLS_REJECTED', 'TLS_PEER_MISSING', 'TLS_PIN_MISMATCH', 'ATTESTATION_REQUIRED', 'ATTESTATION_UNAVAILABLE', 'ATTESTATION_POLICY_REQUIRED',
  'ATTESTATION_REJECTED', 'CHANNEL_BINDING_REJECTED', 'UNAPPROVED_RELEASE', 'WRONG_INSTANCE', 'VERIFIER_UNAVAILABLE',
  'INVALID_EVIDENCE', 'INVALID_VERIFIER', 'INVALID_ORIGIN', 'ORIGIN_REJECTED', 'REDIRECT_REJECTED', 'RESPONSE_TOO_LARGE', 'EVIDENCE_EXPIRED', 'IDENTITY_EXPIRED',
]);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function finite(value: number): number { invariant(Number.isSafeInteger(value) && value >= 0, 'OPERATOR_METADATA', 'Stored operator metadata is invalid.'); return value; }
function hex(value: string, bytes: number): string { invariant(new RegExp(`^[a-f0-9]{${bytes * 2}}$`).test(value), 'OPERATOR_METADATA', 'Stored operator identity is invalid.'); return value; }
function diagnostics(entry: PoolEntry) {
  invariant(entry.attempts && typeof entry.attempts === 'object' && !Array.isArray(entry.attempts), 'OPERATOR_METADATA', 'Stored retry counters are invalid.');
  return {
    lastErrorCode: entry.lastErrorCode === undefined ? null : typeof entry.lastErrorCode === 'string' && diagnosticCodes.has(entry.lastErrorCode) ? entry.lastErrorCode : 'UNKNOWN',
    attempts: { provision: finite(entry.attempts.provision), readiness: finite(entry.attempts.readiness), destroy: finite(entry.attempts.destroy) },
    // MAX_SAFE_INTEGER is the pool's documented exhausted/no-further-retry sentinel.
    nextAttemptAt: finite(entry.nextAttemptAt),
  };
}

/** Read-only ownership enumeration plus an explicit drain. close() never calls this implicitly. */
export class OperatorPoolService {
  readonly #options: OperatorPoolOptions;
  readonly #templateHash: string;
  readonly #prefix: string;
  readonly #timeoutMs: number;
  #draining: Promise<void> | undefined;
  constructor(options: OperatorPoolOptions) {
    this.#options = { ...options, release: validatePoolRelease(options.release) };
    invariant(options.store.mode === 'phala' && options.template.approvedComposeHash === options.release.composeHash && options.template.approvedOsImageHash === options.release.osImageHash, 'OPERATOR_CONFIG', 'Operator ownership must match the configured worker release.');
    const unavailable = new Proxy({}, { get: () => () => { throw new Error('No provider calls during operator validation.'); } }) as PhalaApi;
    this.#templateHash = new PhalaWorkerProvider({ api: unavailable, journal: options.journal, template: options.template }).templateHash;
    this.#prefix = options.template.namePrefix;
    this.#timeoutMs = positiveInteger(options.timeoutMs ?? 120_000, 300_000);
  }
  async #provision(entry: PoolEntry) {
    const record = await this.#options.journal.get(entry.requestId);
    if (!record) {
      invariant(entry.workerId === undefined, 'OPERATOR_OWNERSHIP', 'A known child has no durable provisioning record.');
      return { phase: 'not_started' as const, name: null, appId: null, workerId: null };
    }
    const name = `${this.#prefix}-${hash(entry.requestId).slice(0, 24)}`;
    invariant(record.requestId === entry.requestId && record.name === name && record.templateHash === this.#templateHash && ['preparing', 'prepared', 'committing', 'committed'].includes(record.phase), 'OPERATOR_OWNERSHIP', 'The child provisioning record differs from its owned reservation.');
    invariant(record.phase === 'preparing' || record.prepared !== undefined, 'OPERATOR_OWNERSHIP', 'Prepared child identity is missing.');
    if (record.prepared) invariant(record.prepared.composeHash === this.#options.release.composeHash && record.prepared.osImageHash === this.#options.release.osImageHash, 'OPERATOR_OWNERSHIP', 'The child release differs from its approved provisioning record.');
    if (record.worker) invariant(record.prepared && record.worker.name === name && record.worker.appId === record.prepared.appId && (entry.workerId === undefined || record.worker.id === entry.workerId), 'OPERATOR_OWNERSHIP', 'The child management identity differs from its durable reservation.');
    invariant(record.phase !== 'committed' || record.worker !== undefined, 'OPERATOR_OWNERSHIP', 'Committed child identity is missing.');
    invariant(entry.workerId === undefined || record.worker?.id === entry.workerId, 'OPERATOR_OWNERSHIP', 'The child UUID lacks matching durable ownership.');
    return { phase: record.phase, name, appId: record.prepared ? hex(record.prepared.appId, 20) : null, workerId: record.worker ? canonicalManagementId(record.worker.id) : null };
  }
  #assignment(entry: PoolEntry) {
    if (!entry.everAssigned) return null;
    invariant(entry.workerId, 'OPERATOR_METADATA', 'Assigned child identity is missing.');
    const { store } = this.#options, enrollment = store.workerEnrollment(entry.workerId), lease = enrollment.lease;
    const thread = store.getThread(lease), checkpoint = store.latestCheckpoint(lease);
    let backupReceiptPresent: boolean | null = null;
    if (checkpoint && !['deleting', 'deleted'].includes(thread.status)) {
      try { store.getBackupReceipt(checkpoint); backupReceiptPresent = true; }
      catch (error) { if (error instanceof PlatformError && error.code === 'BACKUP_RECEIPT_MISSING') backupReceiptPresent = false; else throw error; }
    }
    return { tenantId: identifier(lease.tenantId), threadId: identifier(lease.threadId), generation: finite(lease.generation), threadStatus: thread.status,
      currentWorkerId: thread.workerId === null ? null : canonicalManagementId(thread.workerId), activeOperations: finite(thread.activeOperations), needsCheckpoint: thread.needsCheckpoint,
      checkpointFailure: store.checkpointFailure(lease) ?? null,
      latestTurnFailure: store.latestTurnFailure(lease) ?? null,
      latestGatewayFailure: store.latestGatewayFailure(lease) ?? null,
      enrollmentCheckpoint: enrollment.checkpoint ? { id: identifier(enrollment.checkpoint.id), digest: digest(enrollment.checkpoint.digest), generation: finite(enrollment.checkpoint.generation) } : null,
      latestThreadCheckpoint: checkpoint ? { id: identifier(checkpoint.id), generation: finite(checkpoint.generation), interrupted: checkpoint.interrupted, backupReceiptPresent } : null };
  }
  #deletion(entry: PoolEntry) {
    const value = entry.destroyAuthorization;
    if (!value) return null;
    if (value.kind === 'never_assigned') return { kind: value.kind, requestId: identifier(value.requestId), releaseId: identifier(value.releaseId) };
    if (value.kind === 'terminal_delete') return { kind: value.kind, tombstoneId: identifier(value.tombstoneId) };
    invariant(value.kind === 'checkpoint_committed', 'OPERATOR_METADATA', 'Stored deletion provenance is invalid.');
    return { kind: value.kind, threadId: identifier(value.threadId), checkpointId: identifier(value.checkpointId), generation: finite(value.generation) };
  }
  async snapshot(page: { cursor?: string; limit?: number } = {}) {
    const limit = positiveInteger(page.limit ?? 100, 100), cursor = page.cursor === undefined ? undefined : identifier(page.cursor);
    const snapshot = await this.#options.store.pool.snapshot();
    const owned = snapshot.entries.filter(entry => entry.role === 'worker' && entry.releaseId === this.#options.release.id).sort((a, b) => a.id.localeCompare(b.id));
    const selected = owned.filter(entry => cursor === undefined || entry.id.localeCompare(cursor) > 0).slice(0, limit + 1);
    const entries = [];
    for (const entry of selected.slice(0, limit)) {
      invariant(states.has(entry.state) && typeof entry.everAssigned === 'boolean', 'OPERATOR_METADATA', 'Stored child state is invalid.');
      const provision = await this.#provision(entry), ready = entry.ready;
      if (ready) invariant(ready.workerId === entry.workerId && ready.identity.appId === provision.appId && ready.runtimeVersion === this.#options.release.runtimeVersion, 'OPERATOR_OWNERSHIP', 'Readiness evidence differs from the owned child.');
      entries.push({ id: identifier(entry.id), requestId: identifier(entry.requestId), releaseId: identifier(entry.releaseId), revision: finite(entry.revision), state: entry.state, ...diagnostics(entry),
        everAssigned: entry.everAssigned, workerId: entry.workerId === undefined ? null : canonicalManagementId(entry.workerId), provision,
        ready: ready ? { validUntil: finite(ready.validUntil), appId: hex(ready.identity.appId, 20), instanceId: hex(ready.identity.instanceId, 20),
          composeHash: hex(ready.identity.composeHash, 32), osImageHash: hex(ready.identity.osImageHash, 32), runtimeVersion: ready.runtimeVersion,
          bootstrapId: ready.bootstrapId === undefined ? null : identifier(ready.bootstrapId), environmentDigest: ready.environmentDigest === undefined ? null : hex(ready.environmentDigest, 32) } : null,
        assignment: this.#assignment(entry), deletionAuthorization: this.#deletion(entry) });
    }
    const live = snapshot.entries.filter(entry => entry.state !== 'destroyed');
    const result = { schema: 'tee-agents/operator-pool@1', mode: snapshot.mode, observedAt: Date.now(), releaseId: this.#options.release.id,
      coverage: { complete: snapshot.coverage.complete, observedAt: finite(snapshot.coverage.observedAt) },
      account: { live: live.length, ownedLive: owned.filter(entry => entry.state !== 'destroyed').length, externalLive: live.filter(entry => entry.role !== 'worker' || entry.releaseId !== this.#options.release.id).length,
        provisioning: live.filter(entry => entry.state === 'provisioning').length, ready: live.filter(entry => entry.state === 'ready').length,
        assigned: live.filter(entry => entry.everAssigned && entry.role === 'worker' && entry.releaseId === this.#options.release.id).length },
      entries, nextCursor: selected.length > limit ? entries.at(-1)!.id : null };
    invariant(Buffer.byteLength(JSON.stringify(result)) <= 256 * 1024, 'OPERATOR_LIMIT', 'Operator metadata exceeds its bounded response.');
    return result;
  }
  async drain(): Promise<{ settled: boolean }> {
    if (!this.#draining) {
      const operation = (async () => { await this.#options.pool.drainAndRetireUnused(); await this.#options.pool.tick(); })();
      this.#draining = operation;
      void operation.then(() => { if (this.#draining === operation) this.#draining = undefined; }, () => { if (this.#draining === operation) this.#draining = undefined; });
    }
    let timer: NodeJS.Timeout | undefined;
    try { return await Promise.race([this.#draining.then(() => ({ settled: true })), new Promise<{ settled: boolean }>(resolve => { timer = setTimeout(() => resolve({ settled: false }), this.#timeoutMs); })]); }
    finally { clearTimeout(timer); }
  }
}

/** This handler is mounted only on the trusted TLS listener, never on a worker relay. */
export function createOperatorHandler(options: { auth: OperatorAuthenticator; pool: OperatorPoolService; assignments?: RequestListener; checkpoints?: RequestListener; effects?: RequestListener; messageReceipt?: RequestListener; reportReceipt?: RequestListener; inference?: RequestListener; inventory?: RequestListener }): RequestListener {
  return (request, response) => {
    void (async () => {
      options.auth.authenticate(request.headers.authorization);
      const url = new URL(request.url ?? '/', 'https://control.invalid');
      if (url.pathname === '/v1/operator/pool/refresh') {
        invariant(options.inventory, 'OPERATOR_UNAVAILABLE', 'Operator inventory refresh is unavailable.', 503);
        return options.inventory(request, response);
      }
      if (url.pathname === '/v1/operator/assignments' || url.pathname.startsWith('/v1/operator/assignments/')) {
        invariant(options.assignments, 'OPERATOR_UNAVAILABLE', 'Operator assignment management is unavailable.', 503);
        return options.assignments(request, response);
      }
      if (url.pathname === '/v1/operator/checkpoints/observe') {
        invariant(options.checkpoints, 'OPERATOR_UNAVAILABLE', 'Operator checkpoint observation is unavailable.', 503);
        return options.checkpoints(request, response);
      }
      if (url.pathname === '/v1/operator/effects/observe') {
        invariant(options.effects, 'OPERATOR_UNAVAILABLE', 'Operator effects observation is unavailable.', 503);
        return options.effects(request, response);
      }
      if (url.pathname === '/v1/operator/effects/message-receipt') {
        invariant(options.messageReceipt, 'OPERATOR_UNAVAILABLE', 'Operator message receipt observation is unavailable.', 503);
        return options.messageReceipt(request, response);
      }
      if (url.pathname === '/v1/operator/effects/report-receipt') {
        invariant(options.reportReceipt, 'OPERATOR_UNAVAILABLE', 'Operator report receipt observation is unavailable.', 503);
        return options.reportReceipt(request, response);
      }
      if (url.pathname === '/v1/operator/inference/observe') {
        invariant(options.inference, 'OPERATOR_UNAVAILABLE', 'Operator inference observation is unavailable.', 503);
        return options.inference(request, response);
      }
      invariant(!request.headers['transfer-encoding'] && (request.headers['content-length'] === undefined || request.headers['content-length'] === '0'), 'INVALID_REQUEST', 'Pool operator requests cannot carry a body.', 400);
      let output: unknown, status = 200;
      if (request.method === 'GET' && url.pathname === '/v1/operator/pool') {
        invariant([...url.searchParams.keys()].every(key => ['cursor', 'limit'].includes(key)) && url.searchParams.getAll('cursor').length <= 1 && url.searchParams.getAll('limit').length <= 1, 'INVALID_PAGE', 'Unsupported operator page.', 400);
        const limit = url.searchParams.get('limit'), cursor = url.searchParams.get('cursor');
        invariant(limit === null || /^[1-9][0-9]{0,2}$/.test(limit) && Number(limit) <= 100, 'INVALID_PAGE', 'Operator page limit must be between 1 and 100.', 400);
        output = await options.pool.snapshot({ ...(limit === null ? {} : { limit: Number(limit) }), ...(cursor === null ? {} : { cursor }) });
      } else if (request.method === 'POST' && url.pathname === '/v1/operator/pool/drain' && url.search === '') {
        const drained = await options.pool.drain(); status = 202;
        output = { schema: 'tee-agents/operator-drain@1', accepted: true, operationSettled: drained.settled };
      } else throw new PlatformError('NOT_FOUND', 'Operator route not found.', 404);
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(JSON.stringify(output));
    })().catch(error => {
      const safe = publicError(error);
      if (!response.headersSent) response.writeHead(safe.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: safe })); else response.destroy();
    });
  };
}
