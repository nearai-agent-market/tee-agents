import { VerifiedChatGateway } from './gateway.ts';
import { createInferenceHandler } from './http.ts';
import type { InferenceAuthorizer } from './http.ts';
import { createNearClientFactory } from './near-client.ts';
import type { InferenceEvidence, InferencePolicy, InferenceResponseDiagnostic } from './types.ts';

/** Production constructor; all attestation and receipt verification uses the pinned SDK. */
export function createNearInferenceService(options: {
  policy: InferencePolicy;
  apiKey: string;
  /** Trusted GitHub provenance reads only; never supplied by a tenant request or agent. */
  githubProvenanceToken?: string;
  authorize: InferenceAuthorizer;
  recordEvidence(evidence: InferenceEvidence): Promise<void>;
  onResponseFailure?(diagnostic: Readonly<InferenceResponseDiagnostic>): void;
}) {
  const gateway = new VerifiedChatGateway(options.policy, {
    clientFactory: createNearClientFactory(options.policy, options.apiKey, options.githubProvenanceToken),
    recordEvidence: options.recordEvidence,
    ...(options.onResponseFailure === undefined ? {} : { onResponseFailure: options.onResponseFailure }),
  });
  return { gateway, handler: createInferenceHandler(gateway, options.authorize) };
}

export type { InferencePolicy, InferenceLimits, InferenceEvidence, InferenceResponseDiagnostic } from './types.ts';
