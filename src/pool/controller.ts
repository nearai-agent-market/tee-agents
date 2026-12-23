import { randomUUID } from 'node:crypto';
import type { Clock, WorkerProvider } from '../core/contracts.ts';
import { systemClock } from '../core/contracts.ts';
import { invariant, PlatformError } from '../core/errors.ts';
import { identifier, positiveInteger } from '../core/validate.ts';
import { inWorkerPipeline, liveEntries, type DiscoverWorker, type PoolEntry, type PoolInventory, type PoolOperation, type PoolSnapshot, type PoolUpdate } from './contracts.ts';
import { ReadinessProof, validatePoolRelease, type PoolRelease, type ReadinessOptions } from './readiness.ts';

export interface PoolConfig {
  maxLive: number;
  /** Separate owned-worker cap; unrelated account deletions cannot increase it. */
  maxWorkers?: number;
  desiredReady: number;
  maxProvisionConcurrency?: number;
  maxReadinessConcurrency?: number;
  maxDestroyConcurrency?: number;
  maxProvisionAttempts?: number;
  maxReadinessAttempts?: number;
  maxDestroyAttempts?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  inventoryMaxAgeMs?: number;
  readinessRefreshAheadMs?: number;
  discoveryTimeoutMs?: number;
  /** Crash recovery waits this long before retrying an in-flight durable intent. */
  operationRecoveryDelayMs?: number;
}
type ResolvedConfig = Required<PoolConfig>;
export interface PoolEvent { entryId: string; operation: PoolOperation | 'reserve'; outcome: 'succeeded' | 'retry' | 'quarantined' | 'conflict' | 'exhausted'; code?: string }
export interface PoolTickResult {
  mode: 'active' | 'draining';
  live: number;
  ready: number;
  pending: number;
  quarantined: number;
  capacity: 'available' | 'exhausted' | 'unknown';
  events: readonly PoolEvent[];
}
export interface PoolRetirementResult {
  /** Durable deletion intents; cloud deletion still requires subsequent ticks and confirmation. */
  queued: readonly string[];
  /** Unknown, quarantined or raced unused entries that remain retained for reconciliation. */
  unresolved: readonly string[];
}
function config(input: PoolConfig, readiness: ReadinessOptions): ResolvedConfig {
  positiveInteger(input.maxLive, 1000);
  invariant(Number.isSafeInteger(input.desiredReady) && input.desiredReady >= 0 && input.desiredReady <= input.maxLive, 'POOL_CONFIG_INVALID', 'Ready reserve must fit the total CVM capacity.');
  const resolved: ResolvedConfig = { maxLive: input.maxLive, maxWorkers: input.maxWorkers ?? input.maxLive, desiredReady: input.desiredReady, maxProvisionConcurrency: input.maxProvisionConcurrency ?? 4, maxReadinessConcurrency: input.maxReadinessConcurrency ?? 4, maxDestroyConcurrency: input.maxDestroyConcurrency ?? 2, maxProvisionAttempts: input.maxProvisionAttempts ?? 5, maxReadinessAttempts: input.maxReadinessAttempts ?? 60, maxDestroyAttempts: input.maxDestroyAttempts ?? 5, retryBaseMs: input.retryBaseMs ?? 1000, retryMaxMs: input.retryMaxMs ?? 60_000, inventoryMaxAgeMs: input.inventoryMaxAgeMs ?? 30_000, readinessRefreshAheadMs: input.readinessRefreshAheadMs ?? 30_000, discoveryTimeoutMs: input.discoveryTimeoutMs ?? 10_000, operationRecoveryDelayMs: input.operationRecoveryDelayMs ?? 120_000 };
  for (const [key, value] of Object.entries(resolved)) if (key !== 'desiredReady') positiveInteger(value, key.includes('Ms') ? 3_600_000 : 1000);
  invariant(resolved.maxWorkers <= resolved.maxLive && resolved.desiredReady <= resolved.maxWorkers, 'POOL_CONFIG_INVALID', 'Ready reserve must fit the owned-worker cap.');
  invariant(resolved.retryMaxMs >= resolved.retryBaseMs && resolved.readinessRefreshAheadMs < (readiness.readyLifetimeMs ?? 120_000), 'POOL_CONFIG_INVALID', 'Invalid retry or readiness refresh interval.');
  return Object.freeze(resolved);
}
export function retryDelay(attempt: number, baseMs: number, maxMs: number, random: () => number = Math.random): number {
  positiveInteger(attempt, 1000); positiveInteger(baseMs); positiveInteger(maxMs);
  const sample = random();
  invariant(Number.isFinite(sample) && sample >= 0 && sample <= 1, 'POOL_RANDOM_INVALID', 'Invalid jitter sample.');
  const limit = Math.min(maxMs, baseMs * 2 ** Math.min(attempt - 1, 30));
  return Math.max(1, Math.floor(limit * (0.5 + sample * 0.5)));
}
function validateSnapshot(snapshot: PoolSnapshot): void {
  invariant(snapshot.mode === 'active' || snapshot.mode === 'draining', 'POOL_INVENTORY_INVALID', 'Pool mode is invalid.');
  invariant(typeof snapshot.coverage.complete === 'boolean' && Number.isSafeInteger(snapshot.coverage.observedAt) && snapshot.coverage.observedAt >= 0, 'POOL_INVENTORY_INVALID', 'Cloud inventory coverage is invalid.');
  const ids = new Set<string>();
  const requests = new Set<string>();
  const workers = new Set<string>();
  for (const entry of snapshot.entries) {
    identifier(entry.id); identifier(entry.requestId); identifier(entry.releaseId);
    invariant(!ids.has(entry.id), 'POOL_INVENTORY_INVALID', 'Duplicate inventory identity.'); ids.add(entry.id);
    invariant(!requests.has(entry.requestId), 'POOL_INVENTORY_INVALID', 'Duplicate provision request identity.'); requests.add(entry.requestId);
    invariant(['worker', 'build', 'control', 'unmanaged'].includes(entry.role) && ['provisioning', 'booting', 'ready', 'leased', 'quarantined', 'destroy_pending', 'destroyed'].includes(entry.state), 'POOL_INVENTORY_INVALID', 'Invalid inventory state or role.');
    invariant(Number.isSafeInteger(entry.revision) && entry.revision >= 0 && typeof entry.everAssigned === 'boolean' && Number.isSafeInteger(entry.nextAttemptAt) && entry.nextAttemptAt >= 0, 'POOL_INVENTORY_INVALID', 'Invalid inventory revision or deadline.');
    for (const operation of ['provision', 'readiness', 'destroy'] as const) invariant(Number.isSafeInteger(entry.attempts[operation]) && entry.attempts[operation] >= 0, 'POOL_INVENTORY_INVALID', 'Invalid operation attempt count.');
    if (entry.workerId !== undefined) { identifier(entry.workerId); invariant(!workers.has(entry.workerId), 'POOL_INVENTORY_INVALID', 'A CVM appears more than once in inventory.'); workers.add(entry.workerId); }
  }
}
function errorCode(error: unknown, fallback: string): string {
  return error instanceof PlatformError && /^[A-Z0-9_]{1,80}$/.test(error.code) ? error.code : fallback;
}
function deletionAuthorized(entry: PoolEntry): boolean {
  const authorization = entry.destroyAuthorization;
  if (!authorization) return false;
  try {
    if (authorization.kind === 'never_assigned') {
      identifier(authorization.requestId); identifier(authorization.releaseId);
      return !entry.everAssigned && entry.role === 'worker' && authorization.requestId === entry.requestId && authorization.releaseId === entry.releaseId;
    }
    if (authorization.kind === 'terminal_delete') { identifier(authorization.tombstoneId); return true; }
    if (authorization.kind === 'checkpoint_committed') {
      identifier(authorization.threadId); identifier(authorization.checkpointId);
      return entry.everAssigned && Number.isSafeInteger(authorization.generation) && authorization.generation > 0;
    }
  } catch { return false; }
  return false;
}
const permanentFailures = new Set(['UNAPPROVED_RELEASE', 'ATTESTATION_REJECTED', 'CHANNEL_BINDING_REJECTED', 'WRONG_INSTANCE', 'HEALTH_IDENTITY_MISMATCH', 'HEALTH_RELEASE_MISMATCH', 'HEALTH_BOOTSTRAP_MISMATCH', 'BOOTSTRAP_EXPECTATION_REQUIRED', 'WORKER_USED', 'WORKER_FAILED', 'INVALID_EVIDENCE', 'INVALID_ORIGIN', 'INVALID_VERIFIER', 'PROVISION_CONFLICT']);

async function settleOperations(operations: readonly Promise<void>[]): Promise<void> {
  const outcomes = await Promise.allSettled(operations);
  const failed = outcomes.find(result => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
}
async function discoverBeforeDeadline(discover: DiscoverWorker, workerId: string, signal: AbortSignal) {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new PlatformError('DISCOVERY_TIMEOUT', 'Worker discovery timed out.', 503));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try { return await Promise.race([discover(workerId, signal), timeout]); }
  finally { if (onAbort) signal.removeEventListener('abort', onAbort); }
}

/** One process owner. Overlapping ticks share one operation; cloud calls never run in a DB transaction. */
export class WarmPoolController {
  readonly #provider: WorkerProvider;
  readonly #inventory: PoolInventory;
  readonly #discover: DiscoverWorker;
  readonly #release: Readonly<PoolRelease>;
  readonly #readiness: ReadinessOptions;
  readonly #config: ResolvedConfig;
  readonly #clock: Clock;
  readonly #random: () => number;
  #running: Promise<PoolTickResult> | undefined;
  #closed = false;
  #draining = false;
  constructor(options: { provider: WorkerProvider; inventory: PoolInventory; discover: DiscoverWorker; release: PoolRelease; readiness: ReadinessOptions; config: PoolConfig; clock?: Clock; random?: () => number }) {
    invariant(options.provider.mode === 'phala', 'POOL_MODE_INVALID', 'The confidential warm pool requires the Phala provider.');
    this.#provider = options.provider; this.#inventory = options.inventory; this.#discover = options.discover;
    this.#release = validatePoolRelease(options.release); this.#readiness = { ...options.readiness };
    this.#config = config(options.config, this.#readiness); this.#clock = options.clock ?? systemClock; this.#random = options.random ?? Math.random;
  }
  tick(): Promise<PoolTickResult> {
    invariant(!this.#closed, 'POOL_CLOSED', 'The pool controller is closed.');
    if (this.#running) return this.#running;
    this.#running = this.#tick().finally(() => { this.#running = undefined; });
    return this.#running;
  }
  /** Persist maintenance mode and finish existing operations without deleting active workers. */
  async drain(): Promise<void> {
    this.#draining = true;
    await this.#inventory.setMode('draining');
    await this.#running;
  }
  /** Fence new work, await in-flight calls, then authorize retirement of this release's unused workers. */
  async drainAndRetireUnused(): Promise<PoolRetirementResult> {
    invariant(!this.#closed, 'POOL_CLOSED', 'The pool controller is closed.');
    await this.drain();
    invariant(!this.#closed, 'POOL_CLOSED', 'The pool controller is closed.');
    const queued: string[] = []; const unresolved: string[] = [];
    const snapshot = await this.#snapshot();
    for (const entry of snapshot.entries.filter(row => this.#owned(row) && !row.everAssigned && row.state !== 'destroyed')) {
      if (entry.state === 'destroy_pending' && deletionAuthorized(entry)) { queued.push(entry.id); continue; }
      const retired = await this.#inventory.retireUnused(entry.id, entry.revision, this.#release.id);
      if (retired) queued.push(retired.id); else unresolved.push(entry.id);
    }
    return { queued, unresolved };
  }
  /** Stop this controller; this is not a request to delete pool resources. */
  async close(): Promise<void> { this.#closed = true; await this.#running; }
  #fresh(snapshot: PoolSnapshot): boolean {
    const age = this.#clock.now() - snapshot.coverage.observedAt;
    return snapshot.coverage.complete && age >= 0 && age <= this.#config.inventoryMaxAgeMs;
  }
  async #snapshot(): Promise<PoolSnapshot> { const snapshot = await this.#inventory.snapshot(); validateSnapshot(snapshot); return snapshot; }
  #owned(entry: PoolEntry): boolean { return entry.role === 'worker' && entry.releaseId === this.#release.id; }
  #due(entry: PoolEntry): boolean { return entry.nextAttemptAt <= this.#clock.now(); }
  #active(snapshot: PoolSnapshot): boolean { return !this.#closed && !this.#draining && snapshot.mode === 'active'; }
  #ceiling(operation: PoolOperation): number { return operation === 'provision' ? this.#config.maxProvisionAttempts : operation === 'readiness' ? this.#config.maxReadinessAttempts : this.#config.maxDestroyAttempts; }
  async #claim(entry: PoolEntry, operation: PoolOperation): Promise<PoolEntry | undefined> {
    return this.#inventory.update(entry.id, entry.revision, { attempts: { ...entry.attempts, [operation]: entry.attempts[operation] + 1 }, nextAttemptAt: this.#clock.now() + this.#config.operationRecoveryDelayMs });
  }
  async #failure(entry: PoolEntry, operation: PoolOperation, code: string, events: PoolEvent[]): Promise<void> {
    const exhausted = entry.attempts[operation] >= this.#ceiling(operation);
    const quarantine = operation !== 'destroy' && (exhausted || permanentFailures.has(code));
    const patch: PoolUpdate = {
      ...(quarantine ? { state: 'quarantined' as const } : {}),
      nextAttemptAt: operation === 'destroy' && exhausted ? Number.MAX_SAFE_INTEGER : this.#clock.now() + retryDelay(Math.max(1, entry.attempts[operation]), this.#config.retryBaseMs, this.#config.retryMaxMs, this.#random),
      lastErrorCode: code,
    };
    const changed = await this.#inventory.update(entry.id, entry.revision, patch);
    events.push({ entryId: entry.id, operation, outcome: !changed ? 'conflict' : quarantine ? 'quarantined' : exhausted ? 'exhausted' : 'retry', code });
  }
  async #provision(entry: PoolEntry, events: PoolEvent[]): Promise<void> {
    if (this.#closed || this.#draining) return;
    if (entry.everAssigned) { await this.#failure(entry, 'provision', 'WORKER_USED', events); return; }
    if (entry.attempts.provision >= this.#config.maxProvisionAttempts) { await this.#failure(entry, 'provision', 'ATTEMPTS_EXHAUSTED', events); return; }
    const claimed = await this.#claim(entry, 'provision');
    if (!claimed) { events.push({ entryId: entry.id, operation: 'provision', outcome: 'conflict' }); return; }
    if (this.#closed || this.#draining) return;
    let workerId: string;
    try { workerId = (await this.#provider.provision(claimed.requestId)).workerId; identifier(workerId); }
    catch (error) { await this.#failure(claimed, 'provision', errorCode(error, 'PROVIDER_UNAVAILABLE'), events); return; }
    const changed = await this.#inventory.update(claimed.id, claimed.revision, { state: 'booting', workerId, nextAttemptAt: this.#clock.now() });
    if (!changed) {
      // Cancellation may race cloud commit. Attach its identity without undoing cancellation.
      const current = (await this.#snapshot()).entries.find(row => row.id === claimed.id);
      if (current && current.requestId === claimed.requestId && !current.workerId && ['provisioning', 'quarantined', 'destroy_pending'].includes(current.state)) {
        await this.#inventory.update(current.id, current.revision, { workerId });
      }
    }
    events.push({ entryId: entry.id, operation: 'provision', outcome: changed ? 'succeeded' : 'conflict' });
  }
  async #probe(entry: PoolEntry, events: PoolEvent[]): Promise<void> {
    if (this.#closed || this.#draining) return;
    if (entry.everAssigned) { await this.#failure(entry, 'readiness', 'WORKER_USED', events); return; }
    if (entry.attempts.readiness >= this.#config.maxReadinessAttempts) { await this.#failure(entry, 'readiness', 'ATTEMPTS_EXHAUSTED', events); return; }
    const claimed = await this.#claim(entry, 'readiness');
    if (!claimed) { events.push({ entryId: entry.id, operation: 'readiness', outcome: 'conflict' }); return; }
    if (this.#closed || this.#draining) return;
    try {
      invariant(claimed.workerId, 'WORKER_ID_MISSING', 'A committed worker ID is required for readiness.');
      const signal = AbortSignal.timeout(this.#config.discoveryTimeoutMs);
      const discovery = await discoverBeforeDeadline(this.#discover, claimed.workerId, signal);
      signal.throwIfAborted();
      invariant(discovery !== undefined && discovery.status !== 'booting', 'WORKER_BOOTING', 'The cloud worker is still booting.', 503);
      invariant(discovery.status !== 'failed', 'WORKER_FAILED', 'The cloud worker failed.');
      invariant(discovery.workerId === claimed.workerId, 'HEALTH_IDENTITY_MISMATCH', 'Discovery returned another management worker.');
      if (claimed.ready?.bootstrapId !== undefined || claimed.ready?.environmentDigest !== undefined) invariant(discovery.bootstrapId === claimed.ready.bootstrapId && discovery.environmentDigest === claimed.ready.environmentDigest, 'HEALTH_BOOTSTRAP_MISMATCH', 'Readiness refresh cannot replace an enrolled bootstrap configuration.');
      const proof = await ReadinessProof.verify(discovery, this.#release, this.#readiness, AbortSignal.timeout((this.#readiness.evidenceTimeoutMs ?? 30_000) + (this.#readiness.healthTimeoutMs ?? 5_000) + 1000));
      if (this.#closed || this.#draining) return;
      const changed = await this.#inventory.markReady(claimed.id, claimed.revision, proof);
      events.push({ entryId: entry.id, operation: 'readiness', outcome: changed ? 'succeeded' : 'conflict' });
    } catch (error) { await this.#failure(claimed, 'readiness', errorCode(error, 'READINESS_UNAVAILABLE'), events); }
  }
  async #destroy(entry: PoolEntry, events: PoolEvent[]): Promise<void> {
    if (this.#closed) return;
    if (entry.attempts.destroy >= this.#config.maxDestroyAttempts) return;
    if (!entry.workerId || !deletionAuthorized(entry)) {
      await this.#inventory.update(entry.id, entry.revision, { state: 'quarantined', lastErrorCode: 'DESTROY_AUTHORIZATION_REQUIRED' });
      events.push({ entryId: entry.id, operation: 'destroy', outcome: 'quarantined', code: 'DESTROY_AUTHORIZATION_REQUIRED' });
      return;
    }
    const claimed = await this.#claim(entry, 'destroy');
    if (!claimed) { events.push({ entryId: entry.id, operation: 'destroy', outcome: 'conflict' }); return; }
    if (this.#closed) return;
    try { await this.#provider.destroy(claimed.workerId!); }
    catch (error) { await this.#failure(claimed, 'destroy', errorCode(error, 'DELETE_UNCONFIRMED'), events); return; }
    const changed = await this.#inventory.update(claimed.id, claimed.revision, { state: 'destroyed', nextAttemptAt: Number.MAX_SAFE_INTEGER });
    events.push({ entryId: entry.id, operation: 'destroy', outcome: changed ? 'succeeded' : 'conflict' });
  }
  async #tick(): Promise<PoolTickResult> {
    const events: PoolEvent[] = [];
    let snapshot = await this.#snapshot();
    if (this.#active(snapshot)) {
      // Remove eligibility before refreshing. A concurrent allocator wins via the revision CAS.
      for (const entry of snapshot.entries.filter(row => this.#owned(row) && row.state === 'ready')) {
        if (entry.everAssigned) await this.#failure(entry, 'readiness', 'WORKER_USED', events);
        else if (entry.ready?.certificateExpiresAt !== undefined && entry.ready.certificateExpiresAt <= this.#clock.now() + 6 * 3_600_000) {
          await this.#inventory.retireUnused(entry.id, entry.revision, this.#release.id);
        }
        else if (!entry.ready || entry.ready.validUntil <= this.#clock.now() + this.#config.readinessRefreshAheadMs) await this.#inventory.update(entry.id, entry.revision, { state: 'booting', nextAttemptAt: this.#clock.now() });
      }
      snapshot = await this.#snapshot();
    }
    const owned = snapshot.entries.filter(entry => this.#owned(entry) && this.#due(entry)).sort((a, b) => a.nextAttemptAt - b.nextAttemptAt || a.id.localeCompare(b.id));
    const destroy = owned.filter(entry => entry.state === 'destroy_pending').slice(0, this.#config.maxDestroyConcurrency);
    const externalProvisions = snapshot.entries.filter(entry => !this.#owned(entry) && entry.state === 'provisioning').length;
    const provisionSlots = Math.max(0, this.#config.maxProvisionConcurrency - externalProvisions);
    const mayProvision = this.#active(snapshot) && this.#fresh(snapshot) && liveEntries(snapshot).length <= this.#config.maxLive;
    const provision = mayProvision ? owned.filter(entry => entry.state === 'provisioning').slice(0, provisionSlots) : [];
    const probes = this.#active(snapshot) ? owned.filter(entry => entry.state === 'booting').slice(0, this.#config.maxReadinessConcurrency) : [];
    await settleOperations([...destroy.map(entry => this.#destroy(entry, events)), ...provision.map(entry => this.#provision(entry, events)), ...probes.map(entry => this.#probe(entry, events))]);
    snapshot = await this.#snapshot();
    if (this.#active(snapshot) && this.#fresh(snapshot)) {
      const reserved: PoolEntry[] = [];
      const remainingSlots = Math.max(0, provisionSlots - provision.length);
      for (let i = 0; i < remainingSlots; i++) {
        const id = randomUUID();
        const intent = await this.#inventory.reserveWorker({ id, requestId: 'pool_' + id, releaseId: this.#release.id, now: this.#clock.now(), maxLive: this.#config.maxLive, maxWorkers: this.#config.maxWorkers, desiredPipeline: this.#config.desiredReady, maxProvisioning: this.#config.maxProvisionConcurrency, maxInventoryAgeMs: this.#config.inventoryMaxAgeMs });
        if (!intent) break;
        events.push({ entryId: id, operation: 'reserve', outcome: 'succeeded' });
        reserved.push(intent);
        if (this.#closed || this.#draining) break;
      }
      await settleOperations(reserved.map(entry => this.#provision(entry, events)));
    }
    snapshot = await this.#snapshot();
    const live = liveEntries(snapshot);
    return {
      mode: this.#draining ? 'draining' : snapshot.mode,
      live: live.length,
      ready: live.filter(entry => this.#owned(entry) && !entry.everAssigned && entry.state === 'ready' && (entry.ready?.validUntil ?? 0) > this.#clock.now()).length,
      pending: live.filter(entry => inWorkerPipeline(entry, this.#release.id) && entry.state !== 'ready').length,
      quarantined: live.filter(entry => entry.state === 'quarantined').length,
      capacity: !this.#fresh(snapshot) ? 'unknown' : (live.length >= this.#config.maxLive || live.filter(entry => entry.role === 'worker').length >= this.#config.maxWorkers) ? 'exhausted' : 'available',
      events,
    };
  }
}
