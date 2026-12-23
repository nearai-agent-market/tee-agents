import { createHash } from 'node:crypto';
import { PlatformError } from '../core/errors.ts';
import type { BenchmarkManifest, BenchmarkResultProfile, FrozenManifest } from './types.ts';

export const isId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
export const isDigest = (value: unknown): value is string => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
export const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
function requireManifest(condition: unknown): asserts condition { if (!condition) throw new PlatformError('BENCHMARK_MANIFEST', 'The benchmark manifest is incomplete or invalid.'); }
function keys(value: Record<string, unknown>, allowed: string[]) { requireManifest(Object.keys(value).length === allowed.length && Object.keys(value).every(key => allowed.includes(key))); }

export function validateManifest(value: unknown): BenchmarkManifest {
  requireManifest(isObject(value));
  const eleven = value.schema === 'tee-agents/benchmark-manifest/v3';
  keys(value, ['schema', 'runId', 'packageDigest', 'imageDigest', 'runtimeVersion', 'modelId', 'modelPolicyDigest', 'phalaPolicyDigest', 'networkPolicyDigest', 'fixtureSetDigest', 'rubricDigest', 'fixtureIds', 'assignmentEnvironment', 'authorizationRef', 'stages', 'commonActiveMs', 'observationWindowMs', 'warmRequestWindowMs', 'completionDeadlineMs', 'budget', 'limits', ...(eleven ? ['targetSessions'] : [])]);
  requireManifest((eleven ? value.targetSessions === 11 : value.schema === 'tee-agents/benchmark-manifest/v2') && value.runtimeVersion === '2.6.7' && isId(value.runId) && isId(value.authorizationRef));
  for (const key of ['packageDigest', 'imageDigest', 'modelPolicyDigest', 'phalaPolicyDigest', 'networkPolicyDigest', 'fixtureSetDigest', 'rubricDigest']) requireManifest(isDigest(value[key]));
  requireManifest(typeof value.modelId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(value.modelId));
  requireManifest(Array.isArray(value.fixtureIds) && value.fixtureIds.length > 0 && value.fixtureIds.length <= 50 && value.fixtureIds.every(isId) && new Set(value.fixtureIds).size === value.fixtureIds.length);
  requireManifest(['owner-controlled-non-paying', 'agreed-test-environment'].includes(String(value.assignmentEnvironment)));
  requireManifest(JSON.stringify(value.stages) === (eleven ? '[1,5,10,11]' : '[1,5,10,25,50]'));
  for (const key of ['commonActiveMs', 'observationWindowMs', 'warmRequestWindowMs', 'completionDeadlineMs']) requireManifest(isCount(value[key]) && Number(value[key]) > 0);
  requireManifest(Number(value.commonActiveMs) >= 1000 && Number(value.commonActiveMs) <= 60_000);
  requireManifest(Number(value.observationWindowMs) >= 100 && Number(value.observationWindowMs) <= Math.min(1000, Number(value.commonActiveMs) / 2));
  requireManifest(Number(value.warmRequestWindowMs) <= 1000);
  requireManifest(Number(value.completionDeadlineMs) > Number(value.commonActiveMs) && Number(value.completionDeadlineMs) <= 900_000);
  requireManifest(isObject(value.budget)); keys(value.budget, ['currency', 'maximumMicros']);
  requireManifest(value.budget.currency === 'USD' && isCount(value.budget.maximumMicros) && value.budget.maximumMicros > 0);
  requireManifest(isObject(value.limits)); keys(value.limits, ['peakLiveCvms', 'inputTokensPerSession', 'outputTokensPerSession', 'inferenceRequestsPerSession', 'cpuMsPerSession', 'residentBytesPerSession', 'storageBytesPerSession', 'reportBytesPerSession', 'checkpointBytesPerSession']);
  for (const limit of Object.values(value.limits)) requireManifest(isCount(limit) && limit > 0);
  requireManifest(Number(value.limits.peakLiveCvms) >= (eleven ? 11 : 50) && Number(value.limits.peakLiveCvms) <= 1000);
  return structuredClone(value) as unknown as BenchmarkManifest;
}

/** Call only with a validated manifest; omission retains the immutable v2 target. */
export function benchmarkTargetSessions(manifest: BenchmarkManifest): 11 | 50 { return manifest.schema === 'tee-agents/benchmark-manifest/v3' ? manifest.targetSessions : 50; }
export function benchmarkResultProfile(manifest: BenchmarkManifest): BenchmarkResultProfile {
  return manifest.schema === 'tee-agents/benchmark-manifest/v3' ? { schema: 'tee-agents/benchmark-result/v3', targetSessions: 11 } : { schema: 'tee-agents/benchmark-result/v2' };
}

/** Stable JSON content identity using established SHA-256; this is not an attestation. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
export function manifestDigest(manifest: BenchmarkManifest): string { return `sha256:${createHash('sha256').update(canonical(validateManifest(manifest))).digest('hex')}`; }
export interface ManifestAuthority {
  /** Durable create-only freeze. Verify authorizationRef before allowing the run. */
  freeze(manifest: BenchmarkManifest, digest: string): Promise<{ frozenAt: number; authorityRef: string }>;
}
export async function freezeManifest(value: unknown, authority: ManifestAuthority): Promise<FrozenManifest> {
  const manifest = validateManifest(value); const digest = manifestDigest(manifest);
  Object.freeze(manifest.fixtureIds); Object.freeze(manifest.stages); Object.freeze(manifest.budget); Object.freeze(manifest.limits); Object.freeze(manifest);
  const receipt = await authority.freeze(manifest, digest);
  requireManifest(isCount(receipt.frozenAt) && isId(receipt.authorityRef));
  return Object.freeze({ manifest, digest, frozenAt: receipt.frozenAt, authorityRef: receipt.authorityRef });
}
