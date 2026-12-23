import type { MeasuredDeployment } from '@nearai/inference-sdk/node';
import { requireInference } from './errors.ts';
import type { BuildPolicy, ComposeManagerConfiguration, DeploymentApproval, InferencePolicy } from './types.ts';

export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildPolicy(value: unknown): asserts value is BuildPolicy {
  requireInference(object(value), 'INFERENCE_POLICY');
  requireInference(typeof value.repository === 'string' && /^[\w.-]+\/[\w.-]+$/.test(value.repository), 'INFERENCE_POLICY');
  requireInference(typeof value.workflow === 'string' && value.workflow.startsWith('.github/workflows/') && !value.workflow.includes('..'), 'INFERENCE_POLICY');
  requireInference(typeof value.commit === 'string' && /^[a-f0-9]{40}$/.test(value.commit), 'INFERENCE_POLICY');
}

function configuration(value: unknown): asserts value is ComposeManagerConfiguration {
  const required = ['version', 'repository', 'commit', 'file', 'fileSha256', 'services'];
  requireInference(object(value) && required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || key === 'postDeploymentActions'), 'INFERENCE_POLICY');
  requireInference(value.version === 1, 'INFERENCE_POLICY');
  requireInference(typeof value.repository === 'string' && value.repository.length <= 256 && /^[\w.-]+\/[\w.-]+$/.test(value.repository)
    && value.repository.split('/').every(part => part !== '.' && part !== '..'), 'INFERENCE_POLICY');
  requireInference(typeof value.commit === 'string' && /^[a-f0-9]{40}$/.test(value.commit), 'INFERENCE_POLICY');
  requireInference(typeof value.file === 'string' && value.file.length <= 512 && /^[\w.-]+(?:\/[\w.-]+)*$/.test(value.file)
    && value.file.split('/').every(part => part !== '.' && part !== '..'), 'INFERENCE_POLICY');
  requireInference(typeof value.fileSha256 === 'string' && /^[a-f0-9]{64}$/.test(value.fileSha256), 'INFERENCE_POLICY');
  requireInference(Array.isArray(value.services) && value.services.length > 0 && value.services.length <= 256
    && value.services.every(service => typeof service === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(service))
    && new Set(value.services).size === value.services.length, 'INFERENCE_POLICY');
  if (Object.hasOwn(value, 'postDeploymentActions')) {
    requireInference(Array.isArray(value.postDeploymentActions) && value.postDeploymentActions.length > 0 && value.postDeploymentActions.length <= 16
      && value.postDeploymentActions.every(restartApproval), 'INFERENCE_POLICY');
  }
}

function restartApproval(value: unknown): value is { action: 'docker_restart'; container: string } {
  return object(value) && Object.keys(value).length === 2 && Object.keys(value).every(key => key === 'action' || key === 'container')
    && value.action === 'docker_restart' && typeof value.container === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/.test(value.container);
}

/** UTC syntax/calendar validation only; authenticated array order determines action order. */
function utcActionTimestamp(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 35) return false;
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,9})?(?:Z|\+00:00)$/.exec(value);
  if (!parts) return false;
  const date = new Date(`${parts[1]}Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === parts[1];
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
    configuration(p.configuration);
    requireInference((p.composeRepository === undefined || p.composeRepository === p.configuration.repository)
      && (p.composeFile === undefined || p.composeFile === p.configuration.file), 'INFERENCE_POLICY');
  } else {
    requireInference(p.configuration === undefined && p.composeManagerImagePolicy === undefined
      && p.composeRepository === undefined && p.composeFile === undefined, 'INFERENCE_POLICY');
  }
}

/** Snapshot operator configuration. No missing value enables a permissive default. */
export function validatePolicy(input: unknown): InferencePolicy {
  requireInference(object(input), 'INFERENCE_POLICY');
  requireInference(typeof input.version === 'string' && /^[\w.-]{1,100}$/.test(input.version), 'INFERENCE_POLICY');
  requireInference(typeof input.model === 'string' && /^[\w.-]+\/[\w./-]+$/.test(input.model), 'INFERENCE_POLICY');
  if (input.responseCompatibility !== undefined) {
    const compatibility = input.responseCompatibility;
    requireInference(object(compatibility) && Object.keys(compatibility).length === 1
      && typeof compatibility.allowStopForForcedToolCalls === 'boolean', 'INFERENCE_POLICY');
  }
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

/** The SDK authenticates the ordered action log before invoking deployment policy. */
function matchesConfiguration(approval: DeploymentApproval, measured: MeasuredDeployment): boolean {
  const provenance = approval.provenance;
  if (provenance.kind === 'images') return measured.composeManager === undefined;
  const expected = provenance.configuration, manager = measured.composeManager;
  if (!expected || !manager || !Array.isArray(manager.actions) || manager.actions.length === 0 || manager.actions.length > 4096) return false;
  // Select the latest deployment globally, never an older approved file hidden
  // by a later deployment. Signed array order, not caller-provided timestamps,
  // defines the ordering used by the vendor provenance helper too.
  const index = manager.actions.findLastIndex(action => object(action) && action.action === 'compose_up');
  if (index < 0) return false;
  // Staging does not deploy; the SDK verifies the latest manager image. Other
  // actions require exact, ordered approval and cannot be inferred from the log.
  const approvedActions = expected.postDeploymentActions ?? [];
  if (!Array.isArray(approvedActions) || approvedActions.length > 16 || !approvedActions.every(restartApproval)) return false;
  const laterActions = manager.actions.slice(index + 1).filter(action => !object(action)
    || (action.action !== 'compose_stage' && action.action !== 'compose_manager_started'));
  if (laterActions.length !== approvedActions.length || laterActions.some((action, i) => !object(action)
    || Object.keys(action).length !== 3 || !Object.keys(action).every(key => ['action', 'container', 'timestamp'].includes(key))
    || action.action !== approvedActions[i]!.action || action.container !== approvedActions[i]!.container
    || !utcActionTimestamp(action.timestamp))) return false;
  const action = manager.actions[index]!;
  const services = action.services;
  const expectedServices = [...expected.services].sort();
  return action.commit === expected.commit && action.file === expected.file && action.file_sha256 === expected.fileSha256
    && Array.isArray(services) && services.length === expected.services.length && services.every(service => typeof service === 'string')
    && new Set(services).size === services.length
    && [...services].sort().every((service, i) => service === expectedServices[i]);
}

/** Compares already authenticated measurements and configuration; the SDK remains the verifier. */
export function matchDeployment(approvals: readonly DeploymentApproval[], measured: MeasuredDeployment): DeploymentApproval {
  const approved = approvals.find(a => a.appCompose === measured.appCompose
    && Object.keys(a.measurements).length === Object.keys(measured.runtimeMeasurements).filter(k => measured.runtimeMeasurements[k as keyof typeof measured.runtimeMeasurements] !== undefined).length
    && Object.entries(a.measurements).every(([key, value]) => measured.runtimeMeasurements[key as keyof typeof measured.runtimeMeasurements] === value)
    && matchesConfiguration(a, measured));
  requireInference(approved, 'INFERENCE_POLICY');
  return approved;
}
