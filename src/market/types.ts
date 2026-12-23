import type { Lease, OperationGuard, ThreadScope } from '../core/contracts.ts';

export type MarketTool = 'market_get_assignment' | 'market_start_assignment' | 'market_read_messages' | 'market_send_message' | 'market_report_progress' | 'market_submit_deliverable' | 'market_cancel_assignment' | 'market_get_rework' | 'market_stage_artifact' | 'market_upload_artifact' | 'market_read_artifact';
export interface MarketScope extends ThreadScope { assignmentId: string }
export interface MarketContext extends MarketScope {
  lease: Lease;
  guard: OperationGuard;
  allowedTools: ReadonlySet<MarketTool>;
}
export interface JsonSchema { [key: string]: unknown }
export interface McpTool { name: string; inputSchema: JsonSchema; description?: string }
export interface McpTransport {
  request(method: 'initialize' | 'tools/list' | 'tools/call', params: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}
export interface MutationIntent { id: string; status: 'pending' | 'sending' | 'completed' | 'unknown' | 'cancelled' }
export interface MarketJournal {
  /** Persist payload in private thread storage; root outbox stores only its reference. */
  prepare(context: MarketContext, kind: string, requestKey: string, payload: unknown): Promise<MutationIntent>;
  transition(context: MarketContext, id: string, next: 'sending' | 'completed' | 'unknown'): Promise<void>;
  saveResult(context: MarketContext, id: string, value: unknown): Promise<void>;
  readResult(context: MarketContext, id: string): Promise<unknown>;
  /** Trusted reconciler only: independently obtained proof, never an agent assertion. */
  reconcile(context: MarketContext, id: string, proofRef: string): Promise<{ outcome: 'completed' | 'cancelled' }>;
}
export interface ArtifactRecord {
  scope: MarketScope;
  filename: string;
  contentType: string;
  byteSize: number;
  sha256: string;
  /** Private durable bytes for a local artifact; never a tenant-supplied path. */
  bytes?: Uint8Array;
  /** Private remote record registered only from the scoped upstream response. */
  downloadUrl?: string;
  uploadId?: string;
  fileUrl?: string;
}
export interface ArtifactRepository {
  /** Must persist before returning; handles survive worker replacement. */
  register(record: ArtifactRecord): Promise<string>;
  get(scope: MarketScope, handle: string): Promise<ArtifactRecord>;
}
export interface AuthorizedFileTransport {
  put(url: string, bytes: Uint8Array, signal: AbortSignal): Promise<void>;
  get(url: string, maximumBytes: number, signal: AbortSignal): Promise<Uint8Array>;
}
export interface MarketLimits {
  maxArtifactBytes: number;
  maxReportBytes: number;
  operationTimeoutMs: number;
  maxConcurrentOperations: number;
  maxDiscoveryPages: number;
}
export interface MarketDependencies {
  transport: McpTransport;
  journal: MarketJournal;
  artifacts: ArtifactRepository;
  files: AuthorizedFileTransport;
  /** Required assignment-specific output authorization; no default allow. */
  approveOutput(context: MarketContext, kind: 'message' | 'progress' | 'report' | 'artifact' | 'cancel', value: unknown): Promise<void>;
  /** Metadata only; implementations must not serialize context credentials or payloads. */
  log(event: { operation: string; assignmentId: string; intentId: string; outcome: 'completed' | 'failed' | 'unknown' }): void;
}
