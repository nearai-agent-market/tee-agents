import { invariant, PlatformError } from '../core/errors.ts';
import { verifiedRequestFailureCause, verifiedRequestFailureCauses, type VerifiedRequestFailureCause } from '../providers/channel.ts';

export const checkpointTransferActions = ['begin', 'chunk', 'commit', 'manifest', 'read'] as const;
export type CheckpointTransferAction = typeof checkpointTransferActions[number];
export interface CheckpointTransferDiagnostic { action: CheckpointTransferAction; cause: VerifiedRequestFailureCause }
const failures = new WeakMap<object, CheckpointTransferDiagnostic>();

/** Public uncertainty stays unchanged; only literal trusted metadata is retained. */
export class CheckpointTransferUncertain extends PlatformError {
  constructor(action: CheckpointTransferAction, error: unknown) {
    super('TRANSFER_UNCERTAIN', 'Checkpoint acknowledgement is unavailable; preserve worker state.', 503);
    failures.set(this, validateCheckpointTransferDiagnostic({ action, cause: verifiedRequestFailureCause(error) }));
  }
}
export function checkpointTransferDiagnostic(error: unknown): CheckpointTransferDiagnostic | undefined {
  const value = error !== null && typeof error === 'object' ? failures.get(error) : undefined;
  return value ? { ...value } : undefined;
}
export function validateCheckpointTransferDiagnostic(value: unknown): CheckpointTransferDiagnostic {
  let action: unknown, cause: unknown, valid = false;
  try {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const keys = Reflect.ownKeys(value), descriptors = Object.getOwnPropertyDescriptors(value);
      valid = keys.length === 2 && keys.every(key => key === 'action' || key === 'cause')
        && Boolean(descriptors.action && 'value' in descriptors.action && descriptors.cause && 'value' in descriptors.cause);
      action = descriptors.action?.value; cause = descriptors.cause?.value;
    }
  } catch { /* Reject hostile descriptors without evaluating accessors. */ }
  invariant(valid && checkpointTransferActions.includes(action as CheckpointTransferAction)
    && verifiedRequestFailureCauses.includes(cause as VerifiedRequestFailureCause), 'CHECKPOINT_DIAGNOSTIC', 'Invalid checkpoint transfer diagnostic.', 400);
  return { action: action as CheckpointTransferAction, cause: cause as VerifiedRequestFailureCause };
}
