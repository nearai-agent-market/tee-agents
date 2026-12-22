import { invariant } from '../core/errors.ts';

export const checkpointFailureStages = ['begin', 'quiesce', 'capture', 'backup', 'commit', 'restart', 'suspend'] as const;
export type CheckpointFailureStage = typeof checkpointFailureStages[number];
// Literal vocabulary only: never persist an exception message, arbitrary code or payload.
const codes = new Set([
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
export interface CheckpointFailureDiagnostic { stage: CheckpointFailureStage; code: string }

/** Local trusted stage, sanitized exception identity; unknown values reveal nothing. */
export function checkpointFailureDiagnostic(stage: CheckpointFailureStage, error: unknown): CheckpointFailureDiagnostic {
  let code = 'UNKNOWN';
  try {
    const candidate = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    if (typeof candidate === 'string' && codes.has(candidate)) code = candidate;
    else if (error instanceof DOMException && error.name === 'TimeoutError') code = 'OPERATION_TIMEOUT';
    else if (error instanceof DOMException && error.name === 'AbortError') code = 'OPERATION_CANCELLED';
  } catch { /* Exception getters are not trusted diagnostic data. */ }
  return validateCheckpointFailureDiagnostic({ stage, code });
}

/** Wire/store boundary rejects undeclared fields and unsanitized remote diagnostics. */
export function validateCheckpointFailureDiagnostic(value: unknown): CheckpointFailureDiagnostic {
  invariant(value !== null && typeof value === 'object' && !Array.isArray(value), 'CHECKPOINT_DIAGNOSTIC', 'Invalid checkpoint diagnostic.', 400);
  const record = value as Record<string, unknown>;
  invariant(Object.keys(record).length === 2 && Object.keys(record).every(key => key === 'stage' || key === 'code')
    && checkpointFailureStages.includes(record.stage as CheckpointFailureStage) && typeof record.code === 'string' && codes.has(record.code),
  'CHECKPOINT_DIAGNOSTIC', 'Invalid checkpoint diagnostic.', 400);
  return { stage: record.stage as CheckpointFailureStage, code: record.code };
}
