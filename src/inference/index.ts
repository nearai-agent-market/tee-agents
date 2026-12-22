import { VerifiedChatGateway } from './gateway.ts';
import { createInferenceHandler } from './http.ts';
import type { InferenceAuthorizer } from './http.ts';
import { createNearClientFactory } from './near-client.ts';
import type { InferenceEvidence, InferencePolicy } from './types.ts';

/** Production constructor; all attestation and receipt verification uses the pinned SDK. */
export function createNearInferenceService(options: {
  policy: InferencePolicy;
  apiKey: string;
  authorize: InferenceAuthorizer;
  recordEvidence(evidence: InferenceEvidence): Promise<void>;
}) {
  const gateway = new VerifiedChatGateway(options.policy, {
    clientFactory: createNearClientFactory(options.policy, options.apiKey),
    recordEvidence: options.recordEvidence,
  });
  return { gateway, handler: createInferenceHandler(gateway, options.authorize) };
}

export type { InferencePolicy, InferenceLimits, InferenceEvidence } from './types.ts';
