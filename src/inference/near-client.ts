import {
  InferenceClient, getSdkError,
  verifyDeploymentImageProvenance, verifyComposeManagerDeploymentImageProvenance,
} from '@nearai/inference-sdk/node';
import type { InferenceClientOptions, MeasuredDeployment } from '@nearai/inference-sdk/node';
import { checkSignal, requireInference } from './errors.ts';
import { sdkFetchInferenceError } from './sdk-errors.ts';
import { matchDeployment, validatePolicy } from './policy.ts';
import type { DeploymentApproval, InferenceClientFactory, InferencePolicy } from './types.ts';

export const NEAR_CHAT_ENDPOINT = 'https://cloud-api.near.ai/v1/chat/completions';

async function approveDeployment(approvals: DeploymentApproval[], measured: MeasuredDeployment, githubProvenanceToken?: string): Promise<void> {
  const { provenance: p } = matchDeployment(approvals, measured);
  const access = githubProvenanceToken === undefined ? {} : { githubToken: githubProvenanceToken };
  if (p.kind === 'compose-manager') {
    requireInference(p.composeManagerImagePolicy && p.configuration, 'INFERENCE_POLICY');
    await verifyComposeManagerDeploymentImageProvenance({
      deployment: measured,
      imagePolicies: p.imagePolicies,
      composeManagerImagePolicy: p.composeManagerImagePolicy,
      composeRepository: p.configuration.repository,
      composeFile: p.configuration.file,
      ...access,
    });
  } else {
    await verifyDeploymentImageProvenance({ appCompose: measured.appCompose, imagePolicies: p.imagePolicies, ...access });
  }
}

/** Fixed SDK options. No caller-supplied transport, verifier, URL or weak mode. */
export function nearClientOptions(input: InferencePolicy, apiKey: string, githubProvenanceToken?: string): InferenceClientOptions {
  const policy = validatePolicy(input);
  requireInference(typeof apiKey === 'string' && apiKey.trim().length > 0 && !/[\r\n]/.test(apiKey), 'INFERENCE_POLICY');
  requireInference(githubProvenanceToken === undefined || typeof githubProvenanceToken === 'string' && /^[\x21-\x7e]{8,1024}$/.test(githubProvenanceToken), 'INFERENCE_POLICY');
  return {
    baseUrl: 'https://cloud-api.near.ai/v1/', apiKey,
    e2ee: true, e2eeVersion: 4, signingAlgo: 'ed25519', ohttp: false,
    maxRetries: 0, attestationCacheTimeToLiveMs: 0,
    responseCacheTimeToLiveMs: policy.limits.operationTimeoutMs + 60_000,
    gatewayVerification: {
      includeSpkiFingerprint: true,
      policy: { acceptedTcbStatuses: ['UpToDate'] },
      verifiers: { deployment: measured => approveDeployment(policy.gatewayDeployments, measured, githubProvenanceToken) },
    },
    modelVerification: { policy: { acceptedTcbStatuses: ['UpToDate'], gpuEvidence: 'required' } },
    deploymentPolicy: async ({ model, deployment }) => {
      requireInference(model === policy.model, 'INFERENCE_MODEL');
      await approveDeployment(policy.modelDeployments, deployment, githubProvenanceToken);
    },
  };
}

export function createNearClientFactory(input: InferencePolicy, apiKey: string, githubProvenanceToken?: string): InferenceClientFactory {
  const options = nearClientOptions(input, apiKey, githubProvenanceToken);
  return () => {
    // One instance per admitted request: response records are never shared.
    const sdk = new InferenceClient(options);
    return {
      fetch: async (body, signal) => {
        checkSignal(signal);
        try {
          return await sdk.fetch(NEAR_CHAT_ENDPOINT, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body, signal,
          });
        } catch (error) {
          checkSignal(signal);
          throw sdkFetchInferenceError(error);
        }
      },
      verifyResponse: id => sdk.verifyResponse(id),
      retryableReceiptError: error => {
        const sdkError = getSdkError(error);
        return sdkError !== undefined && sdkError !== null
          && (sdkError.retryable || sdkError.failure.code === 'api.completion_signature_unavailable');
      },
      clear: () => sdk.clearResponseCache(),
    };
  };
}
