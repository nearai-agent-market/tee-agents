/** Identifiers are opaque. Authorization always uses tenant + thread + current lease. */
export interface ThreadScope { tenantId: string; threadId: string }
export interface Lease extends ThreadScope {
  workerId: string;
  generation: number;
  epoch: string;
  expiresAt: number;
}
export interface RuntimeVersion {
  packageDigest: string;
  runtimeVersion: string;
  stateFormat: 1;
  imageDigest: string;
}
export interface CheckpointRef extends ThreadScope, RuntimeVersion {
  id: string;
  digest: string;
  bytes: number;
  createdAt: number;
  generation: number;
  interrupted: boolean;
}
export interface OperationGuard {
  /** Must recheck the authoritative lease immediately before every output or side effect. */
  assertActive(): Promise<void>;
  signal: AbortSignal;
}
export interface WorkerRuntime {
  start(lease: Lease, version: RuntimeVersion): Promise<void>;
  runTurn(messageId: string, text: string, guard: OperationGuard): Promise<void>;
  /** Resolve only after all managed processes stop; API interrupt acknowledgment is insufficient. */
  quiesce(): Promise<void>;
  stop(): Promise<void>;
}
export interface WorkerProvider {
  readonly mode: 'local' | 'phala';
  provision(requestId: string): Promise<{ workerId: string }>;
  destroy(workerId: string): Promise<void>;
}
export interface Clock { now(): number }
export const systemClock: Clock = { now: () => Date.now() };
