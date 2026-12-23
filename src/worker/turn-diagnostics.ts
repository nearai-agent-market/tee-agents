import { invariant, PlatformError } from '../core/errors.ts';

export const turnFailureStages = ['authorize', 'prompt', 'wait', 'outcome', 'runtime'] as const;
export type TurnFailureStage = typeof turnFailureStages[number];
const codes = new Set([
  'UNKNOWN', 'OPERATION_TIMEOUT', 'OPERATION_CANCELLED', 'STALE_LEASE', 'THREAD_DELETED', 'WORKER_QUARANTINED',
  'RUNTIME_BUSY', 'RUNTIME_MESSAGE', 'RUNTIME_PROMPT_LIMIT', 'RUNTIME_API', 'RUNTIME_API_ERROR',
  'RUNTIME_RESPONSE', 'RUNTIME_RESPONSE_LIMIT', 'RUNTIME_SESSION', 'RUNTIME_TURN',
  'AUTHORITY_CLOSED', 'AUTHORITY_UNCERTAIN', 'AUTHORITY_RESPONSE', 'AUTHORITY_REJECTED',
  'TLS_REJECTED', 'TLS_PIN_MISMATCH', 'ATTESTATION_UNAVAILABLE', 'ATTESTATION_REJECTED',
  'CHANNEL_BINDING_REJECTED', 'UNAPPROVED_RELEASE', 'WRONG_INSTANCE', 'VERIFIER_UNAVAILABLE',
  'EVIDENCE_EXPIRED', 'IDENTITY_EXPIRED', 'RESPONSE_TOO_LARGE',
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE',
]);
export interface TurnFailureDiagnostic { stage: TurnFailureStage; code: string }
export interface RecordedTurnFailure extends TurnFailureDiagnostic { generation: number; recordedAt: number }

/** Fixed trusted stage and finite exception identity only; no messages, causes or payloads. */
export function turnFailureDiagnostic(stage: TurnFailureStage, error: unknown): TurnFailureDiagnostic {
  if (error instanceof TurnFailureError) return validateTurnFailureDiagnostic(error.diagnostic);
  let code = 'UNKNOWN';
  try {
    const candidate = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    if (typeof candidate === 'string' && codes.has(candidate)) code = candidate;
    else if (error instanceof DOMException && error.name === 'TimeoutError') code = 'OPERATION_TIMEOUT';
    else if (error instanceof DOMException && error.name === 'AbortError') code = 'OPERATION_CANCELLED';
  } catch { /* Exception getters are not trusted diagnostic data. */ }
  return validateTurnFailureDiagnostic({ stage, code });
}
export function validateTurnFailureDiagnostic(value: unknown): TurnFailureDiagnostic {
  invariant(value !== null && typeof value === 'object' && !Array.isArray(value), 'TURN_DIAGNOSTIC', 'Invalid turn diagnostic.', 400);
  const row = value as Record<string, unknown>;
  invariant(Object.keys(row).length === 2 && Object.keys(row).every(key => key === 'stage' || key === 'code')
    && turnFailureStages.includes(row.stage as TurnFailureStage) && typeof row.code === 'string' && codes.has(row.code),
  'TURN_DIAGNOSTIC', 'Invalid turn diagnostic.', 400);
  return { stage: row.stage as TurnFailureStage, code: row.code };
}
/** Internal runtime boundary carries only a validated diagnostic, never the original exception. */
export class TurnFailureError extends PlatformError {
  readonly diagnostic: Readonly<TurnFailureDiagnostic>;
  constructor(diagnostic: TurnFailureDiagnostic) {
    const safe = validateTurnFailureDiagnostic(diagnostic);
    super(safe.code, 'Agent turn failed before checkpoint.', 502);
    this.diagnostic = Object.freeze(safe);
  }
}
