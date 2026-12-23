import { invariant } from '../core/errors.ts';
import { sdkInferenceErrorCodes } from '../inference/sdk-error-codes.ts';

export const gatewayFailureStages = ['authorize', 'connect', 'capability', 'upstream', 'response'] as const;
export type GatewayFailureStage = typeof gatewayFailureStages[number];
const codes = new Set<string>([
  ...sdkInferenceErrorCodes,
  'UNKNOWN', 'OPERATION_TIMEOUT', 'OPERATION_CANCELLED', 'UPSTREAM_REJECTED',
  'INFERENCE_POLICY', 'INFERENCE_REQUEST', 'INFERENCE_MODEL', 'INFERENCE_QUEUE_FULL',
  'INFERENCE_QUEUE_TIMEOUT', 'INFERENCE_CANCELLED', 'INFERENCE_DEADLINE', 'INFERENCE_UPSTREAM',
  'INFERENCE_RESPONSE', 'INFERENCE_LIMIT', 'INFERENCE_VERIFICATION', 'INFERENCE_CLOSED',
  'STALE_LEASE', 'THREAD_DELETED', 'WORKER_QUARANTINED', 'AUTHORITY_CLOSED',
  'AUTHORITY_UNCERTAIN', 'AUTHORITY_RESPONSE', 'AUTHORITY_REJECTED',
  'RELAY_CANCELLED', 'RELAY_CAPABILITY', 'RELAY_RESPONSE', 'REQUEST_TOO_LARGE',
  'TLS_REJECTED', 'TLS_PIN_MISMATCH', 'ATTESTATION_UNAVAILABLE', 'ATTESTATION_REJECTED',
  'CHANNEL_BINDING_REJECTED', 'UNAPPROVED_RELEASE', 'WRONG_INSTANCE', 'VERIFIER_UNAVAILABLE',
  'EVIDENCE_EXPIRED', 'IDENTITY_EXPIRED', 'RESPONSE_TOO_LARGE',
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE',
]);
export interface GatewayFailureDiagnostic { stage: GatewayFailureStage; code: string; status?: number }
export interface RecordedGatewayFailure extends GatewayFailureDiagnostic { generation: number; recordedAt: number }

/** Fixed metadata only. Exception messages, causes, response text and headers are excluded. */
export function gatewayFailureDiagnostic(stage: GatewayFailureStage, error: unknown): GatewayFailureDiagnostic {
  let code = 'UNKNOWN';
  try {
    const candidate = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    if (typeof candidate === 'string' && codes.has(candidate)) code = candidate;
    else if (error instanceof DOMException && error.name === 'TimeoutError') code = 'OPERATION_TIMEOUT';
    else if (error instanceof DOMException && error.name === 'AbortError') code = 'OPERATION_CANCELLED';
  } catch { /* Exception getters are not trusted. */ }
  return validateGatewayFailureDiagnostic({ stage, code });
}

/** Only an approved error code is projected from an already verified gateway response. */
export function gatewayResponseFailure(status: number, body: Uint8Array): GatewayFailureDiagnostic {
  let code = 'UPSTREAM_REJECTED';
  if (body.byteLength <= 4096) {
    try {
      const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
      if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1 && 'error' in value) {
        const error = value.error;
        if (error && typeof error === 'object' && !Array.isArray(error) && 'code' in error
          && Object.keys(error).every(key => key === 'code' || key === 'message')
          && typeof error.code === 'string' && error.code.startsWith('INFERENCE_') && codes.has(error.code)) code = error.code;
      }
    } catch { /* Malformed or nonstandard error bodies remain generic. */ }
  }
  return validateGatewayFailureDiagnostic({ stage: 'upstream', code, status });
}

export function validateGatewayFailureDiagnostic(value: unknown): GatewayFailureDiagnostic {
  invariant(value && typeof value === 'object' && !Array.isArray(value), 'GATEWAY_DIAGNOSTIC', 'Invalid gateway diagnostic.', 400);
  const row = value as Record<string, unknown>;
  invariant(Object.keys(row).length >= 2 && Object.keys(row).length <= 3
    && Object.keys(row).every(key => key === 'stage' || key === 'code' || key === 'status')
    && gatewayFailureStages.includes(row.stage as GatewayFailureStage) && typeof row.code === 'string' && codes.has(row.code)
    && (row.status === undefined || row.stage === 'upstream' && Number.isInteger(row.status) && Number(row.status) >= 400 && Number(row.status) <= 599),
  'GATEWAY_DIAGNOSTIC', 'Invalid gateway diagnostic.', 400);
  return { stage: row.stage as GatewayFailureStage, code: row.code, ...(row.status === undefined ? {} : { status: Number(row.status) }) };
}
