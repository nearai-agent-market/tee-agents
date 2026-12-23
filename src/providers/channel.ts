import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import https from 'node:https';
import { performance } from 'node:perf_hooks';
import { checkServerIdentity, createSecureContext, type ConnectionOptions, type TLSSocket } from 'node:tls';
import { PlatformError, invariant } from '../core/errors.ts';
import { appraiseEvidence, channelReportData, DstackVerifier, object, validatePolicy, type AttestationPolicy, type AttestedIdentity } from './attestation.ts';

export const verifiedRequestFailureCauses = [
  'unknown', 'timeout', 'cancelled', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
  'TLS_REJECTED', 'TLS_PIN_MISMATCH', 'TLS_PEER_MISSING', 'IDENTITY_EXPIRED', 'RESPONSE_TOO_LARGE', 'REDIRECT_REJECTED',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID',
] as const;
export type VerifiedRequestFailureCause = typeof verifiedRequestFailureCauses[number];
const requestAbortCauses = new WeakMap<object, 'timeout' | 'cancelled'>();
// Only our TLS identity callback can mint proof that no HTTP request was sent.
const untransmittedPinFailures = new WeakSet<object>();
function ownCode(error: unknown): unknown {
  try { return error !== null && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined; }
  catch { return undefined; }
}
/** Private observations only: never replace an error or inspect its message/cause. */
export function verifiedRequestFailureCause(error: unknown): VerifiedRequestFailureCause {
  const abort = error !== null && typeof error === 'object' ? requestAbortCauses.get(error) : undefined;
  if (abort) return abort;
  const code = ownCode(error);
  return typeof code === 'string' && verifiedRequestFailureCauses.includes(code as VerifiedRequestFailureCause)
    && code !== 'timeout' && code !== 'cancelled' ? code as VerifiedRequestFailureCause : 'unknown';
}

export interface VerifiedRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
}
export interface ConnectionOptionsVerified {
  origin: string;
  policy: AttestationPolicy;
  verifierOrigin: string;
  /** Explicit internal PKI roots are supported; hostname validation remains mandatory. */
  ca?: ConnectionOptions['ca'];
  /** Trusted-service identity only; never offered during the public evidence preflight. */
  clientIdentity?: { cert: string | Buffer; key: string | Buffer };
  /** Cancels evidence preflight; protected requests have their own per-operation signal. */
  signal?: AbortSignal;
  evidenceTimeoutMs?: number;
  identityLifetimeMs?: number;
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
  /** Explicit control endpoints only: reattest a rotated key before any HTTP bytes. */
  renewControlIdentity?: boolean;
}
type WireResult = { response: Response; spki: Buffer; certificateExpiresAt: number };
const forbiddenHeaders = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'upgrade', 'proxy-authorization', 'proxy-connection', 'te', 'trailer']);
const verifiedConstructionToken = Symbol('verified destination');
function safeHeaders(headers: Record<string, string> = {}): Record<string, string> {
  for (const [name, value] of Object.entries(headers)) {
    invariant(!forbiddenHeaders.has(name.toLowerCase()) && typeof value === 'string', 'INVALID_HEADER', 'A transport-controlled header cannot be overridden.');
  }
  return { ...headers };
}
function originUrl(origin: string): URL {
  const url = new URL(origin);
  invariant(url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash, 'INVALID_ORIGIN', 'A bare HTTPS origin is required.');
  return url;
}
function positive(value: number, maximum: number): number {
  invariant(Number.isSafeInteger(value) && value > 0 && value <= maximum, 'INVALID_LIMIT', 'Invalid transport limit.');
  return value;
}

/** Native HTTPS keeps the actual peer certificate available before accepting evidence. */
async function exchange(url: URL, init: VerifiedRequest, config: {
  ca: ConnectionOptions['ca']; clientIdentity?: ConnectionOptionsVerified['clientIdentity']; pin?: string; timeoutMs: number; maxBytes: number;
}): Promise<WireResult> {
  const headers = safeHeaders(init.headers);
  const body = init.body === undefined ? undefined : Buffer.from(init.body);
  invariant(body === undefined || body.length <= 256 * 1024 * 1024, 'REQUEST_TOO_LARGE', 'Request exceeds the configured limit.', 413);
  if (body !== undefined) headers['content-length'] = String(body.length);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
  let abortedBy: 'timeout' | 'cancelled' | undefined;
  const observeAbort = () => { abortedBy = controller.signal.aborted && signal.reason === controller.signal.reason ? 'timeout' : 'cancelled'; };
  if (signal.aborted) observeAbort(); else signal.addEventListener('abort', observeAbort, { once: true });
  // Disable TLS session resumption: checkServerIdentity must execute on every handshake.
  const agent = new https.Agent({ keepAlive: false, maxCachedSessions: 0, ...(config.ca === undefined ? {} : { ca: config.ca }), ...(config.clientIdentity ?? {}), checkServerIdentity(host, cert) {
    const invalid = checkServerIdentity(host, cert);
    if (invalid) return invalid;
    if (config.pin !== undefined) {
      const spki = new X509Certificate(cert.raw).publicKey.export({ type: 'spki', format: 'der' });
      if (createHash('sha256').update(spki).digest('hex') !== config.pin) {
        const error = new PlatformError('TLS_PIN_MISMATCH', 'The destination TLS key changed.');
        untransmittedPinFailures.add(error); return error;
      }
    }
    return undefined;
  } });
  try {
    return await new Promise<WireResult>((resolve, reject) => {
      let spki: Buffer | undefined; let certificateExpiresAt = 0;
      const req = https.request(url, { agent, method: init.method ?? 'GET', headers, signal }, res => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) { res.destroy(); reject(new PlatformError('REDIRECT_REJECTED', 'Redirects are forbidden for verified destinations.')); return; }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > config.maxBytes) { res.destroy(new PlatformError('RESPONSE_TOO_LARGE', 'Response exceeds the configured limit.', 413)); return; }
          chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          if (!spki) { reject(new PlatformError('TLS_PEER_MISSING', 'TLS peer evidence is unavailable.')); return; }
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            if (value !== undefined) for (const entry of Array.isArray(value) ? value : [value]) responseHeaders.append(name, entry);
          }
          const responseBody = init.method === 'HEAD' || status === 204 || status === 205 || status === 304 ? null : new Uint8Array(Buffer.concat(chunks));
          resolve({ response: new Response(responseBody, { status, headers: responseHeaders }), spki, certificateExpiresAt });
        });
      });
      req.on('socket', socket => {
        const tlsSocket = socket as TLSSocket;
        tlsSocket.once('secureConnect', () => {
          try {
            invariant(tlsSocket.authorized, 'TLS_REJECTED', 'TLS certificate validation failed.');
            const certificate = new X509Certificate(tlsSocket.getPeerCertificate().raw);
            spki = certificate.publicKey.export({ type: 'spki', format: 'der' });
            certificateExpiresAt = Date.parse(certificate.validTo);
          } catch (error) { req.destroy(error instanceof Error ? error : new Error('TLS verification failed')); }
        });
      });
      req.on('error', reject);
      req.end(body);
    });
  } catch (error) {
    // Both paths produce native ABORT_ERR. Only the signal owned here can tell
    // them apart; arbitrary AbortErrors remain unknown. Preserve the same error.
    if (abortedBy && ownCode(error) === 'ABORT_ERR' && error !== null && typeof error === 'object') requestAbortCauses.set(error, abortedBy);
    throw error;
  } finally { clearTimeout(timer); signal.removeEventListener('abort', observeAbort); agent.destroy(); }
}

/** Only this module can construct a destination; it owns the pinned request path. */
export class VerifiedDestination {
  readonly origin: string;
  readonly identity: Readonly<AttestedIdentity>;
  readonly spkiSha256: string;
  readonly validUntil: number;
  readonly certificateExpiresAt: number;
  readonly #expires: number;
  readonly #options: ConnectionOptionsVerified;
  #closed = false;
  #renewed?: VerifiedDestination;
  private constructor(token: symbol, options: ConnectionOptionsVerified, identity: Readonly<AttestedIdentity>, spki: Buffer, expires: number, lifetime: number, certificateExpiresAt: number) {
    invariant(token === verifiedConstructionToken, 'ATTESTATION_REQUIRED', 'Establish a verified destination before use.');
    this.origin = originUrl(options.origin).origin;
    this.identity = identity;
    this.spkiSha256 = createHash('sha256').update(spki).digest('hex');
    this.validUntil = Date.now() + lifetime;
    this.certificateExpiresAt = certificateExpiresAt;
    this.#expires = expires;
    this.#options = { ...options };
    Object.freeze(this);
  }
  static async connect(options: ConnectionOptionsVerified): Promise<VerifiedDestination> {
    options.signal?.throwIfAborted();
    invariant(options.renewControlIdentity === undefined || typeof options.renewControlIdentity === 'boolean', 'INVALID_ORIGIN', 'Invalid control renewal option.');
    invariant(!options.renewControlIdentity || Boolean(options.policy.expectedInstanceId), 'WRONG_INSTANCE', 'Control renewal requires an exact approved instance.');
    // Take ownership of mutable identity buffers before any asynchronous verification.
    // Native TLS validates the key/certificate pair; no custom authentication primitive.
    let clientIdentity: ConnectionOptionsVerified['clientIdentity'];
    if (options.clientIdentity !== undefined) {
      const { cert, key } = options.clientIdentity;
      invariant((typeof cert === 'string' || Buffer.isBuffer(cert)) && (typeof key === 'string' || Buffer.isBuffer(key))
        && Buffer.byteLength(cert) > 0 && Buffer.byteLength(cert) <= 128 * 1024 && Buffer.byteLength(key) > 0 && Buffer.byteLength(key) <= 64 * 1024,
      'CLIENT_IDENTITY_INVALID', 'A bounded TLS client certificate and key are required.');
      clientIdentity = { cert: Buffer.from(cert), key: Buffer.from(key) };
      try { createSecureContext(clientIdentity); }
      catch { throw new PlatformError('CLIENT_IDENTITY_INVALID', 'The TLS client identity is invalid.'); }
    }
    const origin = originUrl(options.origin);
    const policy = validatePolicy(options.policy);
    const evidenceTimeout = positive(options.evidenceTimeoutMs ?? 30_000, 120_000);
    const lifetime = positive(options.identityLifetimeMs ?? 60_000, 300_000);
    positive(options.requestTimeoutMs ?? 30_000, 300_000);
    positive(options.maxResponseBytes ?? 64 * 1024 * 1024, 256 * 1024 * 1024);
    const verifier = new DstackVerifier(options.verifierOrigin);
    const started = performance.now();
    const nonce = randomBytes(32);
    const url = new URL('/v1/attestation', origin);
    url.searchParams.set('nonce', nonce.toString('hex'));
    const { response, spki, certificateExpiresAt } = await exchange(url, options.signal ? { signal: options.signal } : {}, { ca: options.ca, timeoutMs: evidenceTimeout, maxBytes: 16 * 1024 * 1024 });
    invariant(response.status === 200, 'ATTESTATION_UNAVAILABLE', 'The destination did not supply attestation.', 503);
    const envelope = object(await response.json());
    invariant(typeof envelope.attestation === 'string' && Object.keys(envelope).every(key => key === 'attestation'), 'INVALID_EVIDENCE', 'Invalid attestation envelope.');
    const remaining = evidenceTimeout - (performance.now() - started);
    invariant(remaining > 0, 'EVIDENCE_EXPIRED', 'The attestation challenge expired.');
    const timer = new AbortController();
    const timeout = setTimeout(() => timer.abort(), remaining);
    let result: unknown;
    try { result = await verifier.verify(envelope.attestation, options.signal ? AbortSignal.any([options.signal, timer.signal]) : timer.signal); } finally { clearTimeout(timeout); }
    options.signal?.throwIfAborted();
    invariant(performance.now() - started < evidenceTimeout, 'EVIDENCE_EXPIRED', 'The attestation challenge expired.');
    const identity = appraiseEvidence(result, channelReportData(nonce, spki), policy);
    const boundedLifetime = Math.min(lifetime, certificateExpiresAt - Date.now());
    invariant(boundedLifetime > 0, 'TLS_REJECTED', 'The destination certificate expired during verification.');
    return new VerifiedDestination(verifiedConstructionToken, { ...options, policy, ...(clientIdentity ? { clientIdentity } : {}) }, identity, spki, performance.now() + boundedLifetime, boundedLifetime, certificateExpiresAt);
  }
  async request(path: string, init: VerifiedRequest = {}): Promise<Response> {
    invariant(!this.#closed && performance.now() < this.#expires, 'IDENTITY_EXPIRED', 'Reverify this destination before sending data.');
    invariant(path.startsWith('/') && !path.startsWith('//') && !path.includes('\\'), 'ORIGIN_REJECTED', 'Only paths on the verified origin are allowed.');
    const url = new URL(path, this.origin);
    invariant(url.origin === this.origin && !url.hash && !url.username && !url.password, 'ORIGIN_REJECTED', 'Only paths on the verified origin are allowed.');
    const remaining = this.#expires - performance.now();
    const timeoutMs = Math.max(1, Math.floor(Math.min(this.#options.requestTimeoutMs ?? 30_000, remaining)));
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([deadline, ...(init.signal ? [init.signal] : [])]);
    const request = { ...init, signal };
    try {
      if (this.#renewed) return await this.#renewed.request(path, request);
      try {
        const { response } = await exchange(url, request, { ca: this.#options.ca, clientIdentity: this.#options.clientIdentity, pin: this.spkiSha256, timeoutMs, maxBytes: this.#options.maxResponseBytes ?? 64 * 1024 * 1024 });
        return response;
      } catch (error) {
        if (!this.#options.renewControlIdentity || !error || typeof error !== 'object' || !untransmittedPinFailures.has(error)) throw error;
        invariant(!this.#closed, 'IDENTITY_EXPIRED', 'Destination closed during renewal.');
        // Same origin, complete release policy and exact instance. No credential is
        // sent during reattestation, and the original request deadline still applies.
        const next = await VerifiedDestination.connect({ ...this.#options, signal, renewControlIdentity: false });
        if (this.#closed) { next.close(); throw new PlatformError('IDENTITY_EXPIRED', 'Destination closed during renewal.'); }
        this.#renewed = next;
        return await next.request(path, request);
      }
    } catch (error) {
      if (deadline.aborted && signal.reason === deadline.reason && ownCode(error) === 'ABORT_ERR' && error && typeof error === 'object') requestAbortCauses.set(error, 'timeout');
      throw error;
    }
  }
  close(): void { this.#closed = true; this.#renewed?.close(); }
}
export const connectVerifiedDestination = VerifiedDestination.connect;
