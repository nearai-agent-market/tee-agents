import type { OperationGuard } from '../core/contracts.ts';

export interface BuildPolicy {
  repository: string;
  workflow: string;
  commit: string;
}

/** Reviewed dynamic configuration; image build approval remains separate. */
export interface ComposeManagerConfiguration {
  version: 1;
  /** Trusted source used by the SDK; the action log does not report a repository. */
  repository: string;
  commit: string;
  file: string;
  fileSha256: string;
  /** Exact, nonempty selected service set. An omitted/all-services action is not accepted. */
  services: string[];
}

export interface DeploymentApproval {
  appCompose: string;
  measurements: { osImageHash?: string; composeHash?: string; snpLaunchMeasurement?: string };
  provenance: {
    kind: 'images' | 'compose-manager';
    imagePolicies: Record<string, BuildPolicy>;
    composeManagerImagePolicy?: BuildPolicy & { imageRepository: string };
    /** Required for compose-manager provenance; compared with authenticated SDK actions. */
    configuration?: ComposeManagerConfiguration;
    /** Legacy aliases, if provided, must match configuration exactly. */
    composeRepository?: string;
    composeFile?: string;
  };
}

export interface InferenceLimits {
  /** One isolated SDK client per active request; omitted legacy policies remain serial. */
  maxConcurrentRequests?: number;
  requestBytes: number;
  responseBytes: number;
  maxOutputTokens: number;
  maxTotalTokens: number;
  queueDepth: number;
  queueTimeoutMs: number;
  operationTimeoutMs: number;
  receiptTimeoutMs: number;
  receiptAttempts: number;
  receiptRetryDelayMs: number;
}

export interface InferencePolicy {
  version: string;
  model: string;
  gatewayDeployments: DeploymentApproval[];
  modelDeployments: DeploymentApproval[];
  limits: InferenceLimits;
}

export interface InferenceReceipt {
  id: string;
  signatureKind: 'provider_tee' | 'gateway';
}

/** Internal integration seam. Production supplies the official Node SDK adapter. */
export interface VerifiedInferenceClient {
  fetch(body: string, signal: AbortSignal): Promise<Response>;
  verifyResponse(id: string): Promise<InferenceReceipt>;
  retryableReceiptError(error: unknown): boolean;
  clear(): void;
}

export type InferenceClientFactory = () => VerifiedInferenceClient;

export interface VerifiedOutput {
  body: Uint8Array;
  contentType: 'application/json' | 'text/event-stream';
}

export interface InferenceEvidence {
  completionId: string;
  model: string;
  policyVersion: string;
  signatureKind: 'provider_tee';
  completionTokens: number;
  totalTokens: number;
  outputBytes: number;
}

export interface InferenceRequest {
  body: unknown;
  guard: OperationGuard;
  /** Synchronous handoff, called only after the final authoritative guard check. */
  release(output: VerifiedOutput): void;
}

export interface ValidatedChat {
  serialized: string;
  stream: boolean;
  model: string;
  outputTokens: number;
  toolNames: ReadonlySet<string>;
}
