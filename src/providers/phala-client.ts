import { createBaseClient } from '@phala/cloud';
import { invariant } from '../core/errors.ts';

export const PHALA_API_VERSION = '2026-11-11' as const;
export const PHALA_API_ORIGIN = 'https://cloud-api.phala.com/api/v1';

/**
 * @phala/cloud 0.8.0 logs complete credentials, bodies and responses through its
 * default ofetch hooks when DEBUG enables phala::api-client. Remove those hooks
 * from this client, rather than relying on process-wide debug configuration:
 * another component can enable debugging while a request is in flight.
 *
 * The SDK exposes raw.create(), but no setter for its protected fetchInstance.
 * This narrow, pinned-version integration replaces that slot before any I/O and
 * fails closed if the slot changes. SDK authentication, schema/error handling,
 * timeout and redirect-safe transport remain in use. Revisit when upgrading.
 */
export function createPhalaClient(options: { apiKey: string; workspace: string; timeout: number; signal: AbortSignal }) {
  const client = createBaseClient({ ...options, baseURL: PHALA_API_ORIGIN, version: PHALA_API_VERSION, retry: 0, redirect: 'error' });
  const original = client.raw;
  const slot = Object.getOwnPropertyDescriptor(client, 'fetchInstance');
  invariant(slot?.value === original && slot.configurable === true, 'PHALA_SDK_INCOMPATIBLE', 'Phala SDK logging isolation is unavailable.');
  const transport = original.create({
    // Retain the non-logging part of the SDK's original request hook. ofetch has
    // already merged all headers into Headers before invoking this hook.
    onRequest({ options: request }) { if (request.body instanceof FormData) request.headers.delete('content-type'); },
    onResponse() {},
    onResponseError() {},
  });
  Object.defineProperty(client, 'fetchInstance', { value: transport, writable: false, configurable: false });
  invariant(client.raw === transport, 'PHALA_SDK_INCOMPATIBLE', 'Phala SDK logging isolation is unavailable.');
  return client;
}
