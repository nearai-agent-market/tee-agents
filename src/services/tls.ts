import { createHash, X509Certificate } from 'node:crypto';
import type { IncomingMessage, RequestListener } from 'node:http';
import { createServer, type Server } from 'node:https';
import { TLSSocket, createSecureContext } from 'node:tls';
import type { PoolInventory } from '../pool/contracts.ts';
import { invariant, publicError } from '../core/errors.ts';
import { positiveInteger } from '../core/validate.ts';

export interface ServiceTlsIdentity { cert: string | Buffer; key: string | Buffer }

/** TLS terminates inside the trusted service. Public attestation remains available without client identity. */
export function createTrustedTlsServer(options: {
  identity: ServiceTlsIdentity;
  handler: RequestListener;
  requestTimeoutMs?: number;
  maxConnections?: number;
}): Server {
  const { cert, key } = options.identity;
  invariant((typeof cert === 'string' || Buffer.isBuffer(cert)) && (typeof key === 'string' || Buffer.isBuffer(key))
    && Buffer.byteLength(cert) > 0 && Buffer.byteLength(cert) <= 128 * 1024 && Buffer.byteLength(key) > 0 && Buffer.byteLength(key) <= 64 * 1024,
  'TLS_IDENTITY_INVALID', 'A bounded TLS certificate and key are required.');
  const identity = { cert: Buffer.from(cert), key: Buffer.from(key) };
  try { createSecureContext(identity); }
  catch { invariant(false, 'TLS_IDENTITY_INVALID', 'The TLS service identity is invalid.'); }
  const server = createServer({ ...identity, minVersion: 'TLSv1.3', requestCert: true, rejectUnauthorized: false }, (request, response) => {
    // Client certificates are authenticated per route against an attested key binding.
    // Requiring a client CA at handshake time would block public evidence preflight.
    const fail = (error: unknown) => {
      const safe = publicError(error);
      if (!response.headersSent) response.writeHead(safe.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: { code: safe.code, message: safe.message } }));
      else response.destroy();
    };
    try { void Promise.resolve(options.handler(request, response)).catch(fail); }
    catch (error) { fail(error); }
  });
  server.requestTimeout = positiveInteger(options.requestTimeoutMs ?? 300_000, 900_000);
  server.headersTimeout = Math.min(10_000, server.requestTimeout);
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 32;
  server.maxConnections = positiveInteger(options.maxConnections ?? 256, 4096);
  return server;
}

/** Authenticate possession of the exact key admitted by Phala readiness, never an HTTP identity header. */
export function createWorkerPeerAuthenticator(inventory: Pick<PoolInventory, 'snapshot'>, now: () => number = Date.now) {
  return async (request: IncomingMessage): Promise<string> => {
    invariant(request.socket instanceof TLSSocket && request.socket.encrypted, 'WORKER_IDENTITY_REQUIRED', 'A TLS worker identity is required.', 401);
    const raw = request.socket.getPeerCertificate().raw;
    invariant(raw && raw.byteLength > 0, 'WORKER_IDENTITY_REQUIRED', 'A TLS worker identity is required.', 401);
    const certificate = new X509Certificate(raw);
    const time = now();
    invariant(Date.parse(certificate.validFrom) <= time && time < Date.parse(certificate.validTo), 'WORKER_IDENTITY_EXPIRED', 'The worker TLS identity has expired.', 401);
    const spki = createHash('sha256').update(certificate.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
    const snapshot = await inventory.snapshot();
    const matches = snapshot.entries.filter(entry => entry.ready?.spkiSha256 === spki && entry.role === 'worker' && entry.workerId);
    invariant(matches.length === 1, 'WORKER_IDENTITY_UNKNOWN', 'The worker key has no unique admitted identity.', 401);
    const match = matches[0]!;
    invariant(match.everAssigned && ['leased', 'quarantined', 'destroy_pending'].includes(match.state)
      && match.ready!.workerId === match.workerId, 'WORKER_IDENTITY_INACTIVE', 'The worker identity is not assigned.', 401);
    // Admission expiration controls allocation, not key continuity after assignment.
    // Each callback separately checks current lease/epoch or exact terminal state.
    return match.workerId!;
  };
}

/** Stop HTTP admission first; lifecycle shutdown must preserve uncertain worker state. */
export async function closeTrustedServer(server: Server, stop: () => Promise<void>, timeoutMs = 30_000): Promise<void> {
  positiveInteger(timeoutMs, 300_000);
  const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  server.closeIdleConnections();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { server.closeAllConnections(); reject(new Error('Trusted service shutdown deadline exceeded')); }, timeoutMs);
  });
  try { await Promise.race([Promise.all([stop(), closed]), deadline]); }
  finally { if (timer) clearTimeout(timer); }
}
