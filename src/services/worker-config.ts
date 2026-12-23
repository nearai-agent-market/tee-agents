import { createSecureContext } from 'node:tls';
import { createHash, X509Certificate } from 'node:crypto';
import { invariant } from '../core/errors.ts';
import { digest, identifier, positiveInteger } from '../core/validate.ts';
import { DstackVerifier, validatePolicy, type AttestationPolicy } from '../providers/attestation.ts';
import type { WorkerBootstrapOptions } from './worker-bootstrap.ts';
import { workerTurnTimeout } from '../worker/turn-budget.ts';

export interface WorkerTemplate {
  imageDigest: string;
  image: string;
  gatewayDomain: string;
  port: number;
  tlsRootSpkiSha256: string;
  dstackEndpoint: '/var/run/dstack.sock';
  modelProfiles: WorkerBootstrapOptions['modelProfiles'];
  connections: WorkerBootstrapOptions['connections'];
  requestTimeoutMs?: number;
  turnTimeoutMs?: number;
}
export interface WorkerBootstrapConfiguration extends WorkerTemplate { workerId: string }
/** Hash the exact received sealed values using the controller's canonical environment ordering. */
export function workerEnvironmentDigest(bootstrapId: string, encoded: string): string {
  identifier(bootstrapId);
  invariant(typeof encoded === 'string' && Buffer.byteLength(encoded) > 0 && Buffer.byteLength(encoded) <= 1024 * 1024, 'BOOTSTRAP_CONFIG', 'The received worker environment is empty or oversized.');
  const environment = [{ key: 'TEE_BOOTSTRAP_ID', value: bootstrapId }, { key: 'TEE_WORKER_BOOTSTRAP', value: encoded }].sort((a, b) => a.key.localeCompare(b.key));
  return createHash('sha256').update(JSON.stringify(environment)).digest('hex');
}
function fields(raw: unknown, required: readonly string[], optional: readonly string[] = []): asserts raw is Record<string, unknown> {
  invariant(raw && typeof raw === 'object' && !Array.isArray(raw) && required.every(key => Object.hasOwn(raw, key)) && Object.keys(raw).every(key => required.includes(key) || optional.includes(key)), 'BOOTSTRAP_CONFIG', 'Bootstrap fields are missing or unknown.');
}
function httpsOrigin(value: unknown): string {
  invariant(typeof value === 'string' && value.length <= 2048, 'BOOTSTRAP_CONFIG', 'Trusted services require bounded HTTPS origins.');
  let url: URL; try { url = new URL(value); } catch { invariant(false, 'BOOTSTRAP_CONFIG', 'Trusted services require valid HTTPS origins.'); }
  invariant(url.protocol === 'https:' && url.origin === value && !url.username && !url.password, 'BOOTSTRAP_CONFIG', 'Trusted services require bare HTTPS origins.');
  return value;
}
function destination(raw: unknown): WorkerTemplate['connections']['authority'] {
  fields(raw, ['origin', 'policy', 'verifierOrigin'], ['ca', 'evidenceTimeoutMs', 'identityLifetimeMs', 'requestTimeoutMs', 'maxResponseBytes', 'renewControlIdentity']);
  invariant(raw.renewControlIdentity === undefined || typeof raw.renewControlIdentity === 'boolean', 'BOOTSTRAP_CONFIG', 'Control renewal must be an explicit boolean.');
  const origin = httpsOrigin(raw.origin);
  invariant(typeof raw.verifierOrigin === 'string' && raw.verifierOrigin.length <= 2048, 'BOOTSTRAP_CONFIG', 'A bounded verifier origin is required.');
  const verifierOrigin = raw.verifierOrigin;
  try {
    invariant(new URL(verifierOrigin).origin === verifierOrigin, 'BOOTSTRAP_CONFIG', 'The verifier requires a bare origin.');
    // The existing verifier policy permits HTTP only on explicit local endpoints.
    new DstackVerifier(verifierOrigin);
  } catch { invariant(false, 'BOOTSTRAP_CONFIG', 'The verifier must use HTTPS or an explicitly local endpoint.'); }
  fields(raw.policy, ['releases', 'expectedInstanceId', 'allowedAdvisoryIds']);
  invariant(Array.isArray(raw.policy.releases) && raw.policy.releases.length > 0 && raw.policy.releases.length <= 16 && Array.isArray(raw.policy.allowedAdvisoryIds) && raw.policy.allowedAdvisoryIds.length <= 64 && raw.policy.allowedAdvisoryIds.every(value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)), 'BOOTSTRAP_CONFIG', 'Trusted service release and advisory policies must be explicitly bounded.');
  for (const release of raw.policy.releases) {
    fields(release, ['appId', 'composeHash', 'osImageHash', 'keyProviderId', 'minimumAppEpoch']);
    invariant(typeof release.keyProviderId === 'string' && release.keyProviderId.length <= 512 && Number.isSafeInteger(release.minimumAppEpoch) && (release.minimumAppEpoch as number) >= 0 && (release.minimumAppEpoch as number) <= 0xffffffff, 'BOOTSTRAP_CONFIG', 'Trusted release key identity and epoch are invalid.');
  }
  const policy = validatePolicy(raw.policy as unknown as AttestationPolicy);
  invariant(policy.expectedInstanceId, 'BOOTSTRAP_CONFIG', 'Every trusted service requires its expected instance identity.');
  for (const [field, maximum] of [['evidenceTimeoutMs', 120_000], ['identityLifetimeMs', 300_000], ['requestTimeoutMs', 300_000], ['maxResponseBytes', 256 * 1024 * 1024]] as const) if (raw[field] !== undefined) positiveInteger(raw[field] as number, maximum);
  let ca: string | string[] | undefined;
  if (raw.ca !== undefined) {
    const certificates = typeof raw.ca === 'string' ? [raw.ca] : raw.ca;
    invariant(Array.isArray(certificates) && certificates.length > 0 && certificates.length <= 16 && certificates.every(value => typeof value === 'string' && value.trim().startsWith('-----BEGIN CERTIFICATE-----') && value.trim().endsWith('-----END CERTIFICATE-----')) && certificates.reduce((size, value: string) => size + Buffer.byteLength(value), 0) <= 128 * 1024, 'BOOTSTRAP_CONFIG', 'Explicit upstream CA roots must be bounded PEM certificates.');
    ca = typeof raw.ca === 'string' ? raw.ca : [...certificates];
    try {
      for (const value of certificates as string[]) {
        const blocks = value.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
        invariant(blocks?.length && blocks.length <= 16 && value.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g, '').trim() === '', 'BOOTSTRAP_CONFIG', 'Explicit upstream CA roots contain unexpected data.');
        for (const pem of blocks) invariant(new X509Certificate(pem).ca, 'BOOTSTRAP_CONFIG', 'Explicit trust roots must be CA certificates.');
      }
      createSecureContext({ ca });
    } catch { invariant(false, 'BOOTSTRAP_CONFIG', 'Explicit upstream CA roots are invalid.'); }
  }
  return { origin, verifierOrigin, policy, ...(raw.renewControlIdentity === undefined ? {} : { renewControlIdentity: raw.renewControlIdentity as boolean }), ...(ca === undefined ? {} : { ca }), ...(raw.evidenceTimeoutMs === undefined ? {} : { evidenceTimeoutMs: raw.evidenceTimeoutMs as number }), ...(raw.identityLifetimeMs === undefined ? {} : { identityLifetimeMs: raw.identityLifetimeMs as number }), ...(raw.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: raw.requestTimeoutMs as number }), ...(raw.maxResponseBytes === undefined ? {} : { maxResponseBytes: raw.maxResponseBytes as number }) };
}
const required = ['imageDigest', 'image', 'gatewayDomain', 'port', 'tlsRootSpkiSha256', 'dstackEndpoint', 'modelProfiles', 'connections'] as const;
function validate(raw: unknown, hasWorkerId: boolean): WorkerBootstrapConfiguration | WorkerTemplate {
  fields(raw, hasWorkerId ? [...required, 'workerId'] : required, ['requestTimeoutMs', 'turnTimeoutMs']);
  if (hasWorkerId) identifier(raw.workerId as string);
  invariant(typeof raw.imageDigest === 'string', 'BOOTSTRAP_CONFIG', 'An immutable runtime image digest is required.'); digest(raw.imageDigest);
  invariant(typeof raw.image === 'string' && raw.image.length <= 512 && /^[A-Za-z0-9./:_-]+@sha256:[a-f0-9]{64}$/.test(raw.image) && raw.image.endsWith(`@${raw.imageDigest}`), 'BOOTSTRAP_CONFIG', 'The published immutable image must match its approved digest.');
  invariant(raw.dstackEndpoint === '/var/run/dstack.sock', 'BOOTSTRAP_CONFIG', 'Use the measured local dstack socket.');
  const port = positiveInteger(raw.port as number, 65535); invariant(port === 8443, 'BOOTSTRAP_CONFIG', 'The sealed worker listener must match the measured gateway policy on port 8443.');
  invariant(typeof raw.gatewayDomain === 'string' && raw.gatewayDomain.split('.').length >= 2 && raw.gatewayDomain.split('.').every(label => label.length > 0 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) && `${'a'.repeat(40)}-${port}s.${raw.gatewayDomain}`.length <= 253, 'BOOTSTRAP_CONFIG', 'The gateway requires a canonical DNS domain for exact instance routing.');
  invariant(typeof raw.tlsRootSpkiSha256 === 'string' && /^[a-f0-9]{64}$/.test(raw.tlsRootSpkiSha256), 'BOOTSTRAP_CONFIG', 'An operator-approved TLS root CA digest is required.');
  if (raw.requestTimeoutMs !== undefined) positiveInteger(raw.requestTimeoutMs as number, 900_000);
  workerTurnTimeout(raw.turnTimeoutMs);
  invariant(raw.modelProfiles && typeof raw.modelProfiles === 'object' && !Array.isArray(raw.modelProfiles), 'BOOTSTRAP_CONFIG', 'Explicit model profiles are required.');
  const names = Object.keys(raw.modelProfiles);
  invariant(names.length > 0 && names.length <= 32 && names.every(name => /^[a-z][a-z0-9-]{0,62}$/.test(name)), 'BOOTSTRAP_CONFIG', 'Model profiles must have bounded names and count.');
  const modelProfiles: Record<string, { model: string; contextTokens: number; outputTokens: number }> = Object.create(null) as Record<string, { model: string; contextTokens: number; outputTokens: number }>;
  for (const [name, profile] of Object.entries(raw.modelProfiles)) {
    fields(profile, ['model', 'contextTokens', 'outputTokens']);
    invariant(typeof profile.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(profile.model), 'BOOTSTRAP_CONFIG', 'Approved model identifiers are invalid.');
    const contextTokens = positiveInteger(profile.contextTokens as number, 2_097_152), outputTokens = positiveInteger(profile.outputTokens as number, 2_097_152);
    invariant(outputTokens <= contextTokens, 'BOOTSTRAP_CONFIG', 'Model output allowance exceeds its context.');
    modelProfiles[name] = { model: profile.model, contextTokens, outputTokens };
  }
  fields(raw.connections, ['authority', 'packages', 'storage', 'gateway']);
  const connections = { authority: destination(raw.connections.authority), packages: destination(raw.connections.packages), storage: destination(raw.connections.storage), gateway: destination(raw.connections.gateway) };
  invariant(new Set(Object.values(connections).map(connection => connection.policy.expectedInstanceId)).size === 1, 'BOOTSTRAP_CONFIG', 'This assembly requires one approved control instance.');
  return { imageDigest: raw.imageDigest, image: raw.image, gatewayDomain: raw.gatewayDomain, port, tlsRootSpkiSha256: raw.tlsRootSpkiSha256, dstackEndpoint: raw.dstackEndpoint, modelProfiles, connections, ...(raw.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: raw.requestTimeoutMs as number }), ...(raw.turnTimeoutMs === undefined ? {} : { turnTimeoutMs: raw.turnTimeoutMs as number }), ...(hasWorkerId ? { workerId: raw.workerId as string } : {}) };
}
/** Pure validation before controller provisioning; per-worker identity cannot be supplied here. */
export function validateWorkerTemplate(raw: unknown): WorkerTemplate { return validate(raw, false); }
/** Pure validation before the guest contacts dstack, pulls an image or listens. */
export function validateWorkerBootstrapConfiguration(raw: unknown): WorkerBootstrapConfiguration { return validate(raw, true) as WorkerBootstrapConfiguration; }
