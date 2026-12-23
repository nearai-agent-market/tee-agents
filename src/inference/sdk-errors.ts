import { getSdkError, isApiError, isVerificationError } from '@nearai/inference-sdk/node';
import { InferenceError } from './errors.ts';
import { sdkFetchCodeMap } from './sdk-error-codes.ts';

function ownData(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

/** Only literal SDK failure codes and an API auth/rate category leave this boundary.
 * Causes are traversed through at most 16 own data descriptors. No getters, messages,
 * URLs, response bytes, arbitrary details or retryability flags are inspected.
 */
export function sdkFetchInferenceError(error: unknown): InferenceError {
  try {
    if (error instanceof InferenceError) return error;
    let candidate = error;
    const seen = new Set<object>();
    for (let depth = 0; depth < 16 && candidate instanceof Error && !seen.has(candidate); depth++) {
      seen.add(candidate);
      if (isApiError(candidate) || isVerificationError(candidate)) {
        // The official extractor returns this exact SDK instance without following its causes.
        const sdk = getSdkError(candidate);
        if (!sdk) break;
        const failure = ownData(sdk, 'failure');
        if (!failure || typeof failure !== 'object' || Array.isArray(failure)) break;
        const code = ownData(failure, 'code');
        if (typeof code !== 'string' || !Object.hasOwn(sdkFetchCodeMap, code)) break;
        if (code === 'api.http_status') {
          const details = ownData(failure, 'details');
          const status = details && typeof details === 'object' && !Array.isArray(details) ? ownData(details, 'status') : undefined;
          if (status === 401 || status === 403) return new InferenceError('INFERENCE_SDK_API_HTTP_AUTH');
          if (status === 429) return new InferenceError('INFERENCE_SDK_API_HTTP_RATE_LIMIT');
        }
        return new InferenceError(sdkFetchCodeMap[code as keyof typeof sdkFetchCodeMap]);
      }
      candidate = ownData(candidate, 'cause');
    }
  } catch { /* Unknown or hostile error objects retain only the generic provider failure. */ }
  return new InferenceError('INFERENCE_UPSTREAM');
}
