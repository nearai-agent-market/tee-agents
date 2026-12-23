interface BenchmarkManifestFields {
  runId: string;
  packageDigest: string; imageDigest: string; runtimeVersion: '2.6.7';
  modelId: string; modelPolicyDigest: string; phalaPolicyDigest: string; networkPolicyDigest: string;
  fixtureSetDigest: string; rubricDigest: string;
  fixtureIds: string[];
  assignmentEnvironment: 'owner-controlled-non-paying' | 'agreed-test-environment';
  authorizationRef: string;
  commonActiveMs: number; observationWindowMs: number; warmRequestWindowMs: number;
  completionDeadlineMs: number;
  budget: { currency: 'USD'; maximumMicros: number };
  limits: {
    peakLiveCvms: number; inputTokensPerSession: number; outputTokensPerSession: number;
    inferenceRequestsPerSession: number; cpuMsPerSession: number; residentBytesPerSession: number;
    storageBytesPerSession: number; reportBytesPerSession: number; checkpointBytesPerSession: number;
  };
}
/** Existing frozen v2 artifacts always mean the original fifty-session profile. */
export interface BenchmarkManifestV2 extends BenchmarkManifestFields {
  schema: 'tee-agents/benchmark-manifest/v2'; stages: [1, 5, 10, 25, 50];
}
/** A distinct acceptance target; it never upgrades or reinterprets v2 evidence. */
export interface BenchmarkManifestV3 extends BenchmarkManifestFields {
  schema: 'tee-agents/benchmark-manifest/v3'; targetSessions: 11; stages: [1, 5, 10, 11];
}
export type BenchmarkManifest = BenchmarkManifestV2 | BenchmarkManifestV3;
export type BenchmarkStageTarget = BenchmarkManifest['stages'][number];
export interface FrozenManifest { manifest: BenchmarkManifest; digest: string; frozenAt: number; authorityRef: string }
export interface Scope { tenantId: string; threadId: string; assignmentId: string }
export interface Evidence { ref: string; origin: 'live' | 'local' | 'synthetic' }
export interface WorkerObservation extends Evidence, Scope {
  source: 'phala-admission'; provider: 'phala'; workerId: string; cvmId: string; generation: number;
  packageDigest: string; imageDigest: string; runtimeVersion: string; phalaPolicyDigest: string;
  admittedAt: number; leaseStartedAt: number; leaseEndedAt: number; destroyedAt?: number;
}
export interface WorkObservation extends Evidence, Scope {
  source: 'near-verifier' | 'runtime-observer'; kind: 'inference' | 'tool'; workerRef: string;
  startedAt: number; endedAt: number; outcome: 'succeeded' | 'failed';
  /** Required for inference: validated SDK receipt, never model-provided text. */
  modelId?: string; modelPolicyDigest?: string; verification?: 'provider_tee'; verificationRef?: string;
  verifiedAt?: number; releasedAt?: number; inputTokens?: number; outputTokens?: number;
  /** Required for tools: independent supervisor execution record. */
  toolClass?: 'files' | 'shell' | 'browser-local' | 'market-mcp';
}
export type ActivityState = 'inference' | 'tool' | 'idle' | 'ready' | 'queued' | 'sleeping' | 'retry-backoff' | 'provider-admission-blocked';
export interface ActivityObservation { at: number; state: ActivityState; workerRef: string; workRef?: string }
export interface SessionObservation extends Scope {
  fixtureId: string; samples: ActivityObservation[]; progressRefs: string[];
  reportRef: string; checkpointRef: string;
}
export interface StageObservation extends Evidence {
  source: 'benchmark-observer'; target: BenchmarkStageTarget; startedAt: number; endedAt: number; threadIds: string[];
}
export interface ReportObservation extends Evidence, Scope {
  source: 'fixture-validator'; packageDigest: string; fixtureSetDigest: string; rubricDigest: string;
  reportDigest: string; bytes: number; validatedAt: number; verdict: 'passed' | 'failed';
}
export interface CheckpointObservation extends Evidence, Scope {
  source: 'checkpoint-store'; workerRef: string; digest: string; bytes: number; committedAt: number;
  packageDigest: string; imageDigest: string; runtimeVersion: string; filesDigest: string; conversationDigest: string;
}
export interface RestoreObservation extends Evidence, Scope {
  source: 'recovery-observer'; oldWorkerRef: string; newWorkerRef: string; checkpointRef: string;
  startedAt: number; readyAt: number; completedAt: number;
  restoredFilesDigest: string; restoredConversationDigest: string;
  continuationWorkRef: string; continuationValidationRef: string;
}
export interface AllocationObservation extends Evidence {
  source: 'control-observer'; threadId: string; workerRef: string; mode: 'warm' | 'cold';
  requestedAt: number; admittedAt: number; leaseCommittedAt: number; commandUsableAt: number;
  /** Mandatory warm evidence: an authoritative pool snapshot at request time. */
  eligiblePoolRef?: string; eligibleWorkerIds?: string[]; eligibleSince?: number;
  restoreCompletedAt?: number; firstUsefulWorkAt?: number;
}
export interface ResourceObservation {
  threadId: string; inputTokens: number; outputTokens: number; inferenceRequests: number;
  cpuMs: number; peakResidentBytes: number; storageBytes: number;
}
export interface ResourceTotals extends Evidence {
  source: 'resource-observer'; observedAt: number; currency: 'USD'; totalCostMicros: number;
  peakLiveCvms: number; sessions: ResourceObservation[];
}
export interface GateObservation extends Evidence {
  source: 'release-validator'; gate: 'portable-workload' | 'mcp-only-isolation' | 'fixture-no-artificial-wait';
  packageDigest: string; networkPolicyDigest: string; fixtureSetDigest: string; outcome: 'passed' | 'failed';
}
export interface ObservedRun {
  runId: string; manifestDigest: string; startedAt: number; endedAt: number;
  termination: 'completed' | 'deadline' | 'budget' | 'resource' | 'failed';
  stages: StageObservation[]; sessions: SessionObservation[]; workers: WorkerObservation[];
  work: WorkObservation[]; reports: ReportObservation[]; checkpoints: CheckpointObservation[];
  restores: RestoreObservation[]; allocations: AllocationObservation[]; resources: ResourceTotals; gates: GateObservation[];
}
/** Privileged read-only adapter. Never bind this to agent-uploaded JSON or agent logs. */
export interface BenchmarkObserver {
  readonly mode: 'live' | 'synthetic';
  readFreeze(runId: string): Promise<FrozenManifest>;
  readRun(runId: string): Promise<ObservedRun>;
  /** Resolve references against independent durable provider/control/verifier records.
   * Must verify that each record belongs to this run and that its content matches the snapshot.
   * This is not a callback that trusts an agent's success flag. No default implementation exists. */
  verifyAuthority(freeze: FrozenManifest, run: ObservedRun): Promise<void>;
}
export type BenchmarkResultProfile = { schema: 'tee-agents/benchmark-result/v2' } | { schema: 'tee-agents/benchmark-result/v3'; targetSessions: 11 };
export type BenchmarkResult = BenchmarkResultProfile & {
  runId: string; status: 'passed' | 'failed';
  manifestDigest?: string; failures: string[];
  metrics?: { participants: number; commonActiveMs: number; restoredThreads: number;
    warmAllocations: number; warmP95Ms: number | null; additionalWarmAllocations: number; additionalWarmP95Ms: number | null;
    coldAllocations: number; coldP95Ms: number | null;
    admissionP95Ms: number | null; restoreP95Ms: number | null; firstWorkP95Ms: number | null; totalCostMicros: number };
};
