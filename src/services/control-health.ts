import { invariant } from '../core/errors.ts';
import { identifier } from '../core/validate.ts';
import { hex } from '../providers/attestation.ts';

/** Public acknowledgment of exact sealed values, never the values themselves. */
export interface ControlBootstrapReceipt { bootstrapId: string; environmentDigest: string; instanceId: string }
export function validateControlBootstrapReceipt(raw: unknown): Readonly<ControlBootstrapReceipt> {
  invariant(raw && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length === 3 && ['bootstrapId', 'environmentDigest', 'instanceId'].every(key => Object.hasOwn(raw, key)), 'CONTROL_BOOTSTRAP_RECEIPT', 'An exact complete control bootstrap receipt is required.');
  const value = raw as ControlBootstrapReceipt;
  identifier(value.bootstrapId); hex(value.instanceId, 20);
  invariant(typeof value.environmentDigest === 'string' && /^[a-f0-9]{64}$/.test(value.environmentDigest), 'CONTROL_BOOTSTRAP_RECEIPT', 'The control environment receipt must be a SHA-256 digest.');
  return Object.freeze({ bootstrapId: value.bootstrapId, environmentDigest: value.environmentDigest, instanceId: value.instanceId });
}
/** Call only on a bounded response from connectVerifiedDestination after appraising the exact instance/release. */
export function assertControlBootstrapHealth(raw: unknown, expected: ControlBootstrapReceipt): void {
  const receipt = validateControlBootstrapReceipt(expected);
  invariant(raw && typeof raw === 'object' && !Array.isArray(raw), 'CONTROL_BOOTSTRAP_OBSERVATION', 'Control health is invalid.');
  const value = raw as Record<string, unknown>;
  invariant(Object.keys(value).length === 4 && value.schema === 'tee-agents/control-health@1' && value.bootstrapId === receipt.bootstrapId && value.environmentDigest === receipt.environmentDigest && value.instanceId === receipt.instanceId, 'CONTROL_BOOTSTRAP_OBSERVATION', 'Attested control health does not match the exact expected bootstrap configuration and instance.');
}
