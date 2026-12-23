import type { ReadinessProof, ReadyEvidenceRecord } from './readiness.ts';

export type PoolRole = 'worker' | 'build' | 'control' | 'unmanaged';
export type PoolState = 'provisioning' | 'booting' | 'ready' | 'leased' | 'quarantined' | 'destroy_pending' | 'destroyed';
export type PoolOperation = 'provision' | 'readiness' | 'destroy';
export interface PoolAttempts { provision: number; readiness: number; destroy: number }
export type DestroyAuthorization =
  | { kind: 'checkpoint_committed'; threadId: string; checkpointId: string; generation: number }
  | { kind: 'terminal_delete'; tombstoneId: string }
  | { kind: 'never_assigned'; requestId: string; releaseId: string };

export interface PoolEntry {
  /** Stable reservation identity, created before the provider has a worker ID. */
  id: string;
  requestId: string;
  role: PoolRole;
  releaseId: string;
  state: PoolState;
  revision: number;
  everAssigned: boolean;
  workerId?: string;
  attempts: PoolAttempts;
  nextAttemptAt: number;
  lastErrorCode?: string;
  ready?: ReadyEvidenceRecord;
  destroyAuthorization?: DestroyAuthorization;
}
export interface PoolSnapshot {
  mode: 'active' | 'draining';
  entries: readonly PoolEntry[];
  /** Complete account inventory, including external/build/control CVMs and pending intents. */
  coverage: { complete: boolean; observedAt: number };
}
export interface ReserveWorkerInput {
  id: string;
  requestId: string;
  releaseId: string;
  now: number;
  maxLive: number;
  /** All non-destroyed owned workers, including prior releases and quarantine. */
  maxWorkers?: number;
  desiredPipeline: number;
  maxProvisioning: number;
  maxInventoryAgeMs: number;
}
export interface PoolUpdate {
  /** Ready admission is available only through markReady(). */
  state?: Exclude<PoolState, 'ready'>;
  workerId?: string;
  attempts?: PoolAttempts;
  nextAttemptAt?: number;
  lastErrorCode?: string;
}

/**
 * One authoritative SQLite owner. Every mutation resolves only after durable commit.
 * CAS revisions must also advance when allocation sets everAssigned=true / state=leased.
 * The implementation must never clear everAssigned or transition a spent worker to ready.
 */
export interface PoolInventory {
  snapshot(): Promise<PoolSnapshot>;
  /** Atomically check active mode, fresh complete coverage, ALL live roles, provisioning and pipeline limits before durably inserting. */
  reserveWorker(input: ReserveWorkerInput): Promise<PoolEntry | undefined>;
  update(id: string, revision: number, patch: PoolUpdate): Promise<PoolEntry | undefined>;
  /** Atomically update the pool row AND allocator eligibility, checking revision and unspent state. */
  markReady(id: string, revision: number, proof: ReadinessProof): Promise<PoolEntry | undefined>;
  /** Atomically retire never-assigned workers while draining or before verified TLS expiry. */
  retireUnused(id: string, revision: number, releaseId: string): Promise<PoolEntry | undefined>;
  setMode(mode: 'active' | 'draining'): Promise<void>;
}

export interface WorkerDiscovery {
  workerId: string;
  /** Management state is a prerequisite, never readiness proof. */
  status: 'booting' | 'running' | 'failed';
  appId: string;
  instanceId: string;
  origin: string;
  /** Paired expectations from the trusted bootstrap journal, never from health. */
  bootstrapId?: string;
  environmentDigest?: string;
}
/** Resolve the exact management worker; never return a load-balanced app endpoint. */
export type DiscoverWorker = (workerId: string, signal: AbortSignal) => Promise<WorkerDiscovery | undefined>;

export function liveEntries(snapshot: PoolSnapshot): readonly PoolEntry[] {
  return snapshot.entries.filter(entry => entry.state !== 'destroyed');
}
export function inWorkerPipeline(entry: PoolEntry, releaseId: string): boolean {
  return entry.role === 'worker' && entry.releaseId === releaseId && !entry.everAssigned && ['provisioning', 'booting', 'ready'].includes(entry.state);
}
