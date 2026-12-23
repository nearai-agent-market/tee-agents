import { invariant } from '../core/errors.ts';
import { backupDeadlineCode } from '../backup/deadlines.ts';
import { checkpointTransferDiagnostic, validateCheckpointTransferDiagnostic, type CheckpointTransferDiagnostic } from '../storage/transfer-diagnostics.ts';

export const checkpointFailureStages = ['begin', 'quiesce', 'capture', 'backup', 'commit', 'restart', 'suspend'] as const;
export type CheckpointFailureStage = typeof checkpointFailureStages[number];
// Literal vocabulary only: never persist an exception message, arbitrary code or payload.
const codes = new Set([
  ...Object.values(backupDeadlineCode),
  'UNKNOWN', 'OPERATION_TIMEOUT', 'OPERATION_CANCELLED', 'STALE_LEASE', 'THREAD_DELETED', 'WORKER_QUARANTINED',
  'THREAD_BUSY', 'NOT_QUIESCED', 'SAVE_REQUIRED', 'OUTPUT_REQUIRED', 'NO_ACTIVE_TURN',
  'RUNTIME_API_ERROR', 'RUNTIME_RESPONSE', 'RUNTIME_RESPONSE_LIMIT', 'RUNTIME_NOT_READY', 'RUNTIME_VERSION',
  'RUNTIME_SESSION', 'RUNTIME_START', 'RUNTIME_STOP', 'RUNTIME_STOP_FORCED', 'RUNTIME_NETWORK',
  'RUNTIME_BOUNDARY_TIMEOUT', 'RUNTIME_BOUNDARY_OUTPUT', 'RUNTIME_CONFIG', 'RUNTIME_CONTAINER',
  'CHECKPOINT_CHANGED', 'CHECKPOINT_CHUNK', 'CHECKPOINT_DIGEST', 'CHECKPOINT_EXISTS', 'CHECKPOINT_FILE',
  'CHECKPOINT_ID', 'CHECKPOINT_LEASE', 'CHECKPOINT_LIMIT', 'CHECKPOINT_LINK', 'CHECKPOINT_MANIFEST',
  'CHECKPOINT_PATH', 'CHECKPOINT_QUOTA', 'CHECKPOINT_ROOT', 'CHECKPOINT_SCOPE', 'CHECKPOINT_TARGET',
  'CHECKPOINT_VERSION', 'CHECKPOINT_WRITE', 'CHECKPOINT_MISMATCH',
  'TRANSFER_BUSY', 'TRANSFER_CAPACITY', 'TRANSFER_CHANGED', 'TRANSFER_CLOSED', 'TRANSFER_ENCODING',
  'TRANSFER_EXPIRED', 'TRANSFER_FAILED', 'TRANSFER_INCOMPLETE', 'TRANSFER_LIMIT', 'TRANSFER_ORDER',
  'TRANSFER_PATH', 'TRANSFER_RECOVERY_REQUIRED', 'TRANSFER_REQUEST', 'TRANSFER_RESPONSE',
  'TRANSFER_UNAVAILABLE', 'TRANSFER_UNCERTAIN', 'TRANSFER_UNKNOWN', 'TRANSFER_WRITE',
  'BACKUP_CANCELLED', 'BACKUP_CAPACITY', 'BACKUP_ENVIRONMENT', 'BACKUP_EXECUTOR', 'BACKUP_FAILED',
  'BACKUP_KEY', 'BACKUP_KMS', 'BACKUP_LIMIT', 'BACKUP_PATH', 'BACKUP_RECEIPT', 'BACKUP_REPOSITORY',
  'BACKUP_SCOPE', 'BACKUP_TARGET', 'BACKUP_RECEIPT_MISSING', 'BACKUP_UNVERIFIED',
  'AUTHORITY_CLOSED', 'AUTHORITY_UNCERTAIN', 'AUTHORITY_RESPONSE', 'AUTHORITY_REJECTED',
  'TLS_REJECTED', 'TLS_PIN_MISMATCH', 'ATTESTATION_UNAVAILABLE', 'ATTESTATION_REJECTED',
  'CHANNEL_BINDING_REJECTED', 'UNAPPROVED_RELEASE', 'WRONG_INSTANCE', 'VERIFIER_UNAVAILABLE',
  'EVIDENCE_EXPIRED', 'IDENTITY_EXPIRED', 'RESPONSE_TOO_LARGE',
  'EACCES', 'EPERM', 'EIO', 'ENOENT', 'ENOSPC', 'EDQUOT', 'EMFILE', 'ENFILE',
]);
export interface CheckpointFailureDiagnostic { stage: CheckpointFailureStage; code: string; transfer?: CheckpointTransferDiagnostic }

/** Local trusted stage, sanitized exception identity; unknown values reveal nothing. */
export function checkpointFailureDiagnostic(stage: CheckpointFailureStage, error: unknown): CheckpointFailureDiagnostic {
  let code = 'UNKNOWN';
  try {
    const candidate = error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined;
    if (typeof candidate === 'string' && codes.has(candidate)) code = candidate;
    else if (error instanceof DOMException) {
      const name = Object.getOwnPropertyDescriptor(DOMException.prototype, 'name')!.get!.call(error);
      if (name === 'TimeoutError') code = 'OPERATION_TIMEOUT';
      else if (name === 'AbortError') code = 'OPERATION_CANCELLED';
    }
  } catch { /* Exception getters are not trusted diagnostic data. */ }
  const transfer = code === 'TRANSFER_UNCERTAIN' ? checkpointTransferDiagnostic(error) : undefined;
  return validateCheckpointFailureDiagnostic({ stage, code, ...(transfer === undefined ? {} : { transfer }) });
}

/** Wire/store boundary rejects undeclared fields and unsanitized remote diagnostics. */
export function validateCheckpointFailureDiagnostic(value: unknown): CheckpointFailureDiagnostic {
  let stage: unknown, code: unknown, transfer: unknown, hasTransfer = false, valid = false;
  try {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const keys = Reflect.ownKeys(value), descriptors = Object.getOwnPropertyDescriptors(value);
      hasTransfer = keys.includes('transfer');
      valid = keys.length === (hasTransfer ? 3 : 2) && keys.every(key => key === 'stage' || key === 'code' || key === 'transfer')
        && Boolean(descriptors.stage && 'value' in descriptors.stage && descriptors.code && 'value' in descriptors.code)
        && (!hasTransfer || Boolean(descriptors.transfer && 'value' in descriptors.transfer));
      stage = descriptors.stage?.value; code = descriptors.code?.value; transfer = descriptors.transfer?.value;
    }
  } catch { /* Reject hostile descriptors without evaluating accessors. */ }
  invariant(valid && checkpointFailureStages.includes(stage as CheckpointFailureStage) && typeof code === 'string' && codes.has(code)
    && (!hasTransfer || code === 'TRANSFER_UNCERTAIN'),
  'CHECKPOINT_DIAGNOSTIC', 'Invalid checkpoint diagnostic.', 400);
  return { stage: stage as CheckpointFailureStage, code, ...(hasTransfer ? { transfer: validateCheckpointTransferDiagnostic(transfer) } : {}) };
}
