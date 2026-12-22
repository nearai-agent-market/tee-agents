import { PlatformError } from '../core/errors.ts';

export type InferenceErrorCode =
  | 'INFERENCE_POLICY' | 'INFERENCE_REQUEST' | 'INFERENCE_MODEL'
  | 'INFERENCE_QUEUE_FULL' | 'INFERENCE_QUEUE_TIMEOUT' | 'INFERENCE_CANCELLED'
  | 'INFERENCE_DEADLINE' | 'INFERENCE_UPSTREAM' | 'INFERENCE_RESPONSE'
  | 'INFERENCE_LIMIT' | 'INFERENCE_VERIFICATION' | 'INFERENCE_CLOSED';

const messages: Record<InferenceErrorCode, string> = {
  INFERENCE_POLICY: 'The required inference policy is unavailable or invalid.',
  INFERENCE_REQUEST: 'The inference request is unsupported.',
  INFERENCE_MODEL: 'The requested model is not approved.',
  INFERENCE_QUEUE_FULL: 'The inference queue is full.',
  INFERENCE_QUEUE_TIMEOUT: 'The inference request expired in the queue.',
  INFERENCE_CANCELLED: 'The inference operation was cancelled.',
  INFERENCE_DEADLINE: 'The inference operation exceeded its deadline.',
  INFERENCE_UPSTREAM: 'The inference provider request failed.',
  INFERENCE_RESPONSE: 'The inference response was incomplete or unsupported.',
  INFERENCE_LIMIT: 'The inference operation exceeded its resource limit.',
  INFERENCE_VERIFICATION: 'The inference response could not be verified.',
  INFERENCE_CLOSED: 'Inference admission is closed.',
};

export class InferenceError extends PlatformError {
  constructor(code: InferenceErrorCode) {
    const status = code === 'INFERENCE_QUEUE_FULL' ? 429
      : code === 'INFERENCE_DEADLINE' || code === 'INFERENCE_QUEUE_TIMEOUT' ? 504
      : code === 'INFERENCE_CANCELLED' ? 409
      : code === 'INFERENCE_POLICY' || code === 'INFERENCE_CLOSED' ? 503
      : code === 'INFERENCE_UPSTREAM' || code === 'INFERENCE_VERIFICATION' || code === 'INFERENCE_RESPONSE' ? 502 : 400;
    super(code, messages[code], status);
  }
}

export function sanitizeInferenceError(error: unknown): InferenceError {
  return error instanceof InferenceError ? error : new InferenceError('INFERENCE_UPSTREAM');
}

export function requireInference(condition: unknown, code: InferenceErrorCode): asserts condition {
  if (!condition) throw new InferenceError(code);
}

export function checkSignal(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason instanceof InferenceError
    ? signal.reason : new InferenceError('INFERENCE_CANCELLED');
}
