import type { MeasuredDeployment } from '@nearai/inference-sdk/node';
import { requireInference } from './errors.ts';
import type { BuildPolicy, DeploymentApproval, InferencePolicy } from './types.ts';

export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildPolicy(value: unknown): asserts value is BuildPolicy {
  requireInference(object(value), 'INFERENCE_POLICY');
  requireInference(typeof value.repository === 'string' && /^[\w.-]+\/[\w.-]+$/.test(value.repository), 'INFERENCE_POLICY');
  requireInference(typeof value.workflow === 'string' && value.workflow.startsWith('.github/workflows/') && !value.workflow.includes('..'), 'INFERENCE_POLICY');
  requireInference(typeof value.commit === 'string' && /^[a-f0-9]{40}$/.test(value.commit), 'INFERENCE_POLICY');
}

function deployment(value: unknown): asserts value is DeploymentApproval {
  requireInference(object(value) && typeof value.appCompose === 'string' && value.appCompose.length > 0, 'INFERENCE_POLICY');
  requireInference(object(value.measurements), 'INFERENCE_POLICY');
  const m = value.measurements;
  requireInference(Object.keys(m).length > 0 && Object.keys(m).every(k => ['osImageHash', 'composeHash', 'snpLaunchMeasurement'].includes(k)), 'INFERENCE_POLICY');
  for (const [key, hash] of Object.entries(m)) {
    requireInference(typeof hash === 'string' && new RegExp(`^[a-f0-9]{${key === 'snpLaunchMeasurement' ? 96 : 64}}$`).test(hash), 'INFERENCE_POLICY');
  }
  requireInference((typeof m.osImageHash === 'string' && typeof m.composeHash === 'string') || typeof m.snpLaunchMeasurement === 'string', 'INFERENCE_POLICY');
  requireInference(object(value.provenance), 'INFERENCE_POLICY');
  const p = value.provenance;
  requireInference(p.kind === 'images' || p.kind === 'compose-manager', 'INFERENCE_POLICY');
  requireInference(object(p.imagePolicies) && Object.keys(p.imagePolicies).length > 0, 'INFERENCE_POLICY');
  for (const [image, policy] of Object.entries(p.imagePolicies)) {
    requireInference(image.length > 0, 'INFERENCE_POLICY');
    buildPolicy(policy);
  }
  if (p.kind === 'compose-manager') {
    buildPolicy(p.composeManagerImagePolicy);
    requireInference(object(p.composeManagerImagePolicy) && typeof p.composeManagerImagePolicy.imageRepository === 'string' && p.composeManagerImagePolicy.imageRepository.length > 0, 'INFERENCE_POLICY');
  }
  if (p.composeRepository !== undefined) requireInference(typeof p.composeRepository === 'string' && /^[\w.-]+\/[\w.-]+$/.test(p.composeRepository), 'INFERENCE_POLICY');
  if (p.composeFile !== undefined) requireInference(typeof p.composeFile === 'string' && p.composeFile.length > 0 && !p.composeFile.includes('..') && !p.composeFile.startsWith('/'), 'INFERENCE_POLICY');
}

/** Snapshot operator configuration. No missing value enables a permissive default. */
export function validatePolicy(input: unknown): InferencePolicy {
  requireInference(object(input), 'INFERENCE_POLICY');
  requireInference(typeof input.version === 'string' && /^[\w.-]{1,100}$/.test(input.version), 'INFERENCE_POLICY');
  requireInference(typeof input.model === 'string' && /^[\w.-]+\/[\w./-]+$/.test(input.model), 'INFERENCE_POLICY');
  for (const key of ['gatewayDeployments', 'modelDeployments']) {
    const records = input[key];
    requireInference(Array.isArray(records) && records.length > 0 && records.length <= 16, 'INFERENCE_POLICY');
    for (const record of records) deployment(record);
  }
  requireInference(object(input.limits), 'INFERENCE_POLICY');
  const l = input.limits;
  const maxConcurrentRequests = l.maxConcurrentRequests === undefined ? 1 : l.maxConcurrentRequests;
  requireInference(Number.isSafeInteger(maxConcurrentRequests) && Number(maxConcurrentRequests) >= 1 && Number(maxConcurrentRequests) <= 50, 'INFERENCE_POLICY');
  const positive = ['requestBytes', 'responseBytes', 'maxOutputTokens', 'maxTotalTokens', 'queueTimeoutMs', 'operationTimeoutMs', 'receiptTimeoutMs', 'receiptAttempts'];
  for (const key of positive) requireInference(Number.isSafeInteger(l[key]) && Number(l[key]) > 0, 'INFERENCE_POLICY');
  for (const key of ['queueDepth', 'receiptRetryDelayMs']) requireInference(Number.isSafeInteger(l[key]) && Number(l[key]) >= 0, 'INFERENCE_POLICY');
  requireInference(Number(l.queueDepth) <= 64 && Number(l.receiptAttempts) <= 3, 'INFERENCE_POLICY');
  requireInference(Number(l.requestBytes) <= 16 * 1024 * 1024 && Number(l.responseBytes) <= 16 * 1024 * 1024, 'INFERENCE_POLICY');
  // Bounds concurrently buffered decrypted responses. SDK allocations, copies and
  // queued inputs still require the deployment's independent process memory limit.
  requireInference(Number(maxConcurrentRequests) * Number(l.responseBytes) <= 256 * 1024 * 1024, 'INFERENCE_POLICY');
  requireInference(Number(l.maxOutputTokens) <= Number(l.maxTotalTokens), 'INFERENCE_POLICY');
  requireInference(Number(l.operationTimeoutMs) <= 30 * 60_000 && Number(l.queueTimeoutMs) <= Number(l.operationTimeoutMs), 'INFERENCE_POLICY');
  requireInference(Number(l.receiptTimeoutMs) <= Number(l.operationTimeoutMs) && Number(l.receiptRetryDelayMs) <= Number(l.receiptTimeoutMs), 'INFERENCE_POLICY');
  return structuredClone({ ...input, limits: { ...l, maxConcurrentRequests } }) as unknown as InferencePolicy;
}

/** Compares already authenticated measurements; the SDK remains the verifier. */
export function matchDeployment(approvals: readonly DeploymentApproval[], measured: MeasuredDeployment): DeploymentApproval {
  const approved = approvals.find(a => a.appCompose === measured.appCompose
    && Object.keys(a.measurements).length === Object.keys(measured.runtimeMeasurements).filter(k => measured.runtimeMeasurements[k as keyof typeof measured.runtimeMeasurements] !== undefined).length
    && Object.entries(a.measurements).every(([key, value]) => measured.runtimeMeasurements[key as keyof typeof measured.runtimeMeasurements] === value));
  requireInference(approved, 'INFERENCE_POLICY');
  return approved;
}
