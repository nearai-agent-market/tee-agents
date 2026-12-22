import { createHash, timingSafeEqual } from 'node:crypto';
import { PlatformError, invariant } from '../core/errors.ts';

export const DSTACK_VERIFIER_IMAGE = 'ghcr.io/dstack-tee/dstack-verifier:0.6.7@sha256:958fcc04e96d6f0325b53a03a3e7177df5d38c6cf13882b2c7ee60ac64d4d78e';
export interface ReleasePolicy {
  appId: string;
  composeHash: string;
  osImageHash: string;
  keyProviderId: string;
  minimumAppEpoch: number;
}
export interface AttestationPolicy {
  releases: readonly ReleasePolicy[];
  expectedInstanceId?: string;
  allowedAdvisoryIds: readonly string[];
}
export interface AttestedIdentity {
  appId: string;
  instanceId: string;
  composeHash: string;
  osImageHash: string;
  keyProviderId: string;
  appEpoch: number;
}
export function object(value: unknown): Record<string, unknown> {
  invariant(value !== null && typeof value === 'object' && !Array.isArray(value), 'INVALID_EVIDENCE', 'Expected an evidence object.');
  return value as Record<string, unknown>;
}
export function hex(value: unknown, bytes?: number): string {
  invariant(typeof value === 'string' && /^(?:[a-f0-9]{2})+$/i.test(value) && (bytes === undefined || value.length === bytes * 2), 'INVALID_EVIDENCE', 'Invalid evidence hex encoding.');
  return value.toLowerCase();
}
export function validatePolicy(input: AttestationPolicy): AttestationPolicy {
  invariant(Array.isArray(input.releases) && input.releases.length > 0, 'ATTESTATION_POLICY_REQUIRED', 'At least one reviewed release is required.');
  invariant(Array.isArray(input.allowedAdvisoryIds) && input.allowedAdvisoryIds.every(x => typeof x === 'string' && x.length > 0), 'ATTESTATION_POLICY_REQUIRED', 'An explicit advisory policy is required.');
  const releases = input.releases.map(r => {
    invariant(Number.isSafeInteger(r.minimumAppEpoch) && r.minimumAppEpoch >= 0, 'ATTESTATION_POLICY_REQUIRED', 'A minimum app epoch is required.');
    return Object.freeze({ appId: hex(r.appId, 20), composeHash: hex(r.composeHash, 32), osImageHash: hex(r.osImageHash, 32), keyProviderId: hex(r.keyProviderId), minimumAppEpoch: r.minimumAppEpoch });
  });
  return Object.freeze({ releases: Object.freeze(releases), allowedAdvisoryIds: Object.freeze([...input.allowedAdvisoryIds]), ...(input.expectedInstanceId === undefined ? {} : { expectedInstanceId: hex(input.expectedInstanceId, 20) }) });
}

/** Ordinary report-data binding: 32 fresh challenge bytes + SHA-256 of TLS SPKI. */
export function channelReportData(nonce: Uint8Array, spkiDer: Uint8Array): Buffer {
  invariant(nonce.byteLength === 32 && spkiDer.byteLength > 0, 'INVALID_CHALLENGE', 'A 32-byte nonce and TLS public key are required.');
  return Buffer.concat([nonce, createHash('sha256').update(spkiDer).digest()]);
}

/** Input must come from the configured verifier, never from the checked endpoint. */
export function appraiseEvidence(result: unknown, reportData: Uint8Array, input: AttestationPolicy): Readonly<AttestedIdentity> {
  const policy = validatePolicy(input);
  const verdict = object(result);
  const details = object(verdict.details);
  invariant(verdict.is_valid === true && details.quote_verified === true && details.event_log_verified === true && details.os_image_hash_verified === true, 'ATTESTATION_REJECTED', 'Full hardware, event-log and OS verification is required.');
  invariant(details.tee_variant === 'dstack-tdx' && details.tcb_status === 'UpToDate' && details.os_image_is_dev !== true, 'ATTESTATION_REJECTED', 'An approved production TDX platform with current TCB is required.');
  invariant(Array.isArray(details.advisory_ids) && details.advisory_ids.every(id => typeof id === 'string' && policy.allowedAdvisoryIds.includes(id)), 'ATTESTATION_REJECTED', 'Unapproved platform advisory.');
  const actual = Buffer.from(hex(details.report_data, 64), 'hex');
  invariant(reportData.byteLength === 64 && timingSafeEqual(actual, reportData), 'CHANNEL_BINDING_REJECTED', 'Evidence does not bind this challenge and TLS key.');
  const app = object(details.app_info);
  const provider = object(details.key_provider);
  invariant(provider.name === 'kms', 'ATTESTATION_REJECTED', 'A reviewed KMS identity is required.');
  const identity = { appId: hex(app.app_id, 20), instanceId: hex(app.instance_id, 20), composeHash: hex(app.compose_hash, 32), osImageHash: hex(app.os_image_hash, 32), keyProviderId: hex(provider.id), appEpoch: details.app_epoch };
  invariant(typeof identity.appEpoch === 'number' && Number.isSafeInteger(identity.appEpoch) && identity.appEpoch >= 0, 'ATTESTATION_REJECTED', 'Verified app epoch is missing.');
  invariant(policy.releases.some(r => r.appId === identity.appId && r.composeHash === identity.composeHash && r.osImageHash === identity.osImageHash && r.keyProviderId === identity.keyProviderId && identity.appEpoch as number >= r.minimumAppEpoch), 'UNAPPROVED_RELEASE', 'The measured release is not approved.');
  invariant(policy.expectedInstanceId === undefined || policy.expectedInstanceId === identity.instanceId, 'WRONG_INSTANCE', 'Evidence belongs to another worker instance.');
  return Object.freeze({ ...identity, appEpoch: identity.appEpoch });
}

export async function readBoundedBody(response: Response, maxBytes: number): Promise<Buffer> {
  invariant(response.body !== null, 'INVALID_EVIDENCE', 'Expected a response body.');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      invariant(bytes <= maxBytes, 'RESPONSE_TOO_LARGE', 'Response exceeds the configured limit.', 413);
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  return Buffer.concat(chunks);
}

/** The URL is trusted deployment configuration. HTTP is confined to the local verifier. */
export class DstackVerifier {
  readonly #url: URL;
  constructor(origin: string) {
    const url = new URL(origin);
    invariant(!url.username && !url.password && !url.search && !url.hash && url.pathname === '/', 'INVALID_VERIFIER', 'Verifier must be a fixed origin without credentials or paths.');
    invariant(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]', 'verifier', 'dstack-verifier'].includes(url.hostname)), 'INVALID_VERIFIER', 'Unencrypted verifier traffic must stay on the local verifier endpoint.');
    this.#url = new URL('/verify', url);
  }
  async verify(attestation: string, signal: AbortSignal): Promise<unknown> {
    invariant(attestation.length <= 16 * 1024 * 1024, 'INVALID_EVIDENCE', 'Attestation exceeds the size limit.');
    hex(attestation);
    try {
      const response = await fetch(this.#url, { method: 'POST', redirect: 'error', credentials: 'omit', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ attestation }) });
      invariant(response.ok, 'VERIFIER_UNAVAILABLE', 'The configured verifier did not return a successful verdict.', 503);
      return JSON.parse((await readBoundedBody(response, 1024 * 1024)).toString('utf8')) as unknown;
    } catch (error) {
      if (error instanceof PlatformError) throw error;
      throw new PlatformError('VERIFIER_UNAVAILABLE', 'The configured verifier failed or timed out.', 503);
    }
  }
}
