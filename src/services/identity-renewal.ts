import { X509Certificate } from 'node:crypto';
import type { Server } from 'node:https';
import { invariant } from '../core/errors.ts';
import type { LocalServiceIdentity } from './identity.ts';

/** Rotate only the control listener. Assigned worker keys remain lease-bound. */
export function renewControlIdentity(options: {
  server: Pick<Server, 'setSecureContext'>;
  initial: LocalServiceIdentity;
  issue(): Promise<LocalServiceIdentity>;
  onError(): void;
  now?: () => number;
  schedule?: boolean;
}) {
  const now = options.now ?? Date.now;
  let current = options.initial, closing = false, pending: Promise<void> | undefined;
  const expiry = (value: LocalServiceIdentity) => Date.parse(new X509Certificate(value.identity.cert).validTo);
  // Fail before registering a timer for a malformed initial identity.
  invariant(Number.isFinite(expiry(current)), 'IDENTITY_CERTIFICATE', 'Invalid control certificate validity.');
  const tick = (): Promise<void> => {
    if (closing) return Promise.resolve();
    if (pending) return pending;
    if (expiry(current) - now() > 6 * 3_600_000) return Promise.resolve();
    pending = (async () => {
      const next = await options.issue();
      if (closing) return;
      invariant(next.instanceId === current.instanceId && next.hostname === current.hostname && next.ca === current.ca
        && expiry(next) > now() + 6 * 3_600_000, 'IDENTITY_CERTIFICATE', 'Renewal must retain the approved control identity and trust root.');
      // Native TLS switches new connections synchronously. Existing connections
      // keep their own certificate; evidence binds to that connection's key.
      options.server.setSecureContext({ ...next.identity, minVersion: 'TLSv1.3' });
      current = next;
    })().catch(() => { options.onError(); }).finally(() => { pending = undefined; });
    return pending;
  };
  const timer = options.schedule === false ? undefined : setInterval(() => { void tick(); }, 5 * 60_000);
  timer?.unref();
  return {
    tick,
    async close() { closing = true; if (timer) clearInterval(timer); await pending; },
  };
}
