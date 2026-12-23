import { randomUUID } from 'node:crypto';
import type { ConnectionOptions } from 'node:tls';
import { invariant } from '../core/errors.ts';
import { digest, identifier } from '../core/validate.ts';
import { hex, object, type AttestedIdentity } from '../providers/attestation.ts';
import { connectVerifiedDestination } from '../providers/channel.ts';
import type { WorkerDiscovery } from './contracts.ts';

export interface PoolRelease {
  id: string;
  composeHash: string;
  osImageHash: string;
  keyProviderId: string;
  minimumAppEpoch: number;
  allowedAdvisoryIds: readonly string[];
  runtimeVersion: string;
  imageDigest: string;
  stateFormat: 1;
}
export interface ReadyEvidenceRecord {
  id: string;
  workerId: string;
  releaseId: string;
  origin: string;
  identity: Readonly<AttestedIdentity>;
  spkiSha256: string;
  runtimeVersion: string;
  imageDigest: string;
  stateFormat: 1;
  checkedAt: number;
  validUntil: number;
  certificateExpiresAt?: number;
  bootstrapId?: string;
  environmentDigest?: string;
}
export interface ReadinessOptions {
  verifierOrigin: string;
  ca?: ConnectionOptions['ca'];
  evidenceTimeoutMs?: number;
  healthTimeoutMs?: number;
  readyLifetimeMs?: number;
}
const proofToken = Symbol('pool readiness');
/** Cannot be constructed from a caller's boolean or parsed JSON. */
export class ReadinessProof {
  readonly #record: Readonly<ReadyEvidenceRecord>;
  private constructor(token: symbol, record: ReadyEvidenceRecord) {
    invariant(token === proofToken, 'READINESS_PROOF_REQUIRED', 'Verify the worker channel and health before readiness admission.');
    this.#record = Object.freeze({ ...record });
    Object.freeze(this);
  }
  toRecord(): Readonly<ReadyEvidenceRecord> { return this.#record; }
  static async verify(discovery: WorkerDiscovery, release: PoolRelease, options: ReadinessOptions, signal: AbortSignal): Promise<ReadinessProof> {
    signal.throwIfAborted();
    invariant(discovery.status === 'running', 'WORKER_BOOTING', 'The worker has not finished booting.', 503);
    identifier(discovery.workerId);
    invariant((discovery.bootstrapId === undefined) === (discovery.environmentDigest === undefined), 'BOOTSTRAP_EXPECTATION_REQUIRED', 'Bootstrap nonce and configuration digest must be provided together.');
    if (discovery.bootstrapId !== undefined) { identifier(discovery.bootstrapId); hex(discovery.environmentDigest, 32); }
    const appId = hex(discovery.appId, 20);
    const instanceId = hex(discovery.instanceId, 20);
    const destination = await connectVerifiedDestination({
      origin: discovery.origin,
      verifierOrigin: options.verifierOrigin,
      policy: { releases: [{ appId, composeHash: release.composeHash, osImageHash: release.osImageHash, keyProviderId: release.keyProviderId, minimumAppEpoch: release.minimumAppEpoch }], expectedInstanceId: instanceId, allowedAdvisoryIds: release.allowedAdvisoryIds },
      ...(options.ca === undefined ? {} : { ca: options.ca }),
      evidenceTimeoutMs: options.evidenceTimeoutMs ?? 30_000,
      identityLifetimeMs: options.readyLifetimeMs ?? 120_000,
      requestTimeoutMs: options.healthTimeoutMs ?? 5_000,
      maxResponseBytes: 16 * 1024,
      signal,
    });
    try {
      signal.throwIfAborted();
      const response = await destination.request('/v1/health', { signal });
      invariant(response.status === 200, 'WORKER_NOT_HEALTHY', 'The worker did not report healthy.', 503);
      const health = object(await response.json());
      if (discovery.bootstrapId !== undefined || health.bootstrapId !== undefined || health.environmentDigest !== undefined) {
        invariant(discovery.bootstrapId !== undefined && discovery.environmentDigest !== undefined, 'BOOTSTRAP_EXPECTATION_REQUIRED', 'Sealed worker health requires independently enrolled configuration expectations.');
        invariant(health.bootstrapId === discovery.bootstrapId && health.environmentDigest === discovery.environmentDigest, 'HEALTH_BOOTSTRAP_MISMATCH', 'Worker health differs from the enrolled bootstrap configuration.');
      }
      invariant(health.schema === 'tee-agents/worker-health@1' && health.workerId === discovery.workerId && health.instanceId === instanceId, 'HEALTH_IDENTITY_MISMATCH', 'Worker health belongs to another identity.');
      invariant(health.runtimeVersion === release.runtimeVersion && health.imageDigest === release.imageDigest && health.stateFormat === release.stateFormat, 'HEALTH_RELEASE_MISMATCH', 'Worker health does not match the reviewed runtime release.');
      invariant(health.everAssigned === false && health.threadId === null, 'WORKER_USED', 'A previously assigned worker cannot rejoin the warm pool.');
      invariant(health.phase === 'unassigned' && health.activeOperations === 0 && health.browserReady === true && health.toolsReady === true, 'WORKER_NOT_HEALTHY', 'Worker runtime, browser and tools must all be ready.', 503);
      signal.throwIfAborted();
      const checkedAt = Date.now();
      invariant(destination.validUntil > checkedAt, 'READINESS_EXPIRED', 'Readiness proof expired during the health check.', 503);
      return new ReadinessProof(proofToken, { id: randomUUID(), workerId: discovery.workerId, releaseId: release.id, origin: destination.origin, identity: destination.identity, spkiSha256: destination.spkiSha256, certificateExpiresAt: destination.certificateExpiresAt, runtimeVersion: release.runtimeVersion, imageDigest: release.imageDigest, stateFormat: 1, checkedAt, validUntil: destination.validUntil, ...(discovery.bootstrapId === undefined ? {} : { bootstrapId: discovery.bootstrapId, environmentDigest: discovery.environmentDigest! }) });
    } finally { destination.close(); }
  }
}
export function validatePoolRelease(release: PoolRelease): Readonly<PoolRelease> {
  identifier(release.id);
  hex(release.composeHash, 32); hex(release.osImageHash, 32); hex(release.keyProviderId);
  invariant(Number.isSafeInteger(release.minimumAppEpoch) && release.minimumAppEpoch >= 0 && release.stateFormat === 1, 'POOL_CONFIG_INVALID', 'Invalid release epoch or state format.');
  invariant(typeof release.runtimeVersion === 'string' && release.runtimeVersion.length > 0 && release.runtimeVersion.length <= 64, 'POOL_CONFIG_INVALID', 'A pinned runtime version is required.');
  digest(release.imageDigest);
  invariant(Array.isArray(release.allowedAdvisoryIds) && release.allowedAdvisoryIds.every(id => typeof id === 'string' && id.length > 0), 'POOL_CONFIG_INVALID', 'An explicit advisory policy is required.');
  return Object.freeze({ ...release, allowedAdvisoryIds: Object.freeze([...release.allowedAdvisoryIds]) });
}
