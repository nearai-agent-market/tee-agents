import { createHash, createPrivateKey, randomUUID, X509Certificate } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { connect, createServer, type TLSSocket } from 'node:tls';
import { DstackClient, type IssueCertOptionsV1 } from '@phala/dstack-sdk';
import { invariant, PlatformError } from '../core/errors.ts';
import type { ServiceTlsIdentity } from './tls.ts';

export interface LocalServiceIdentityOptions {
  /** Private supervisor directory; it must never be mounted into an agent. */
  directory: string;
  dstackEndpoint: string;
  /** Exact instance passthrough DNS name: <instance-id>-<port>s.<gateway-domain>. */
  hostname: string;
  /** Operator-approved SHA-256 of DER SubjectPublicKeyInfo of the KMS root CA. */
  rootSpkiSha256: string;
}
export interface LocalIdentityIssuer {
  info(): Promise<{ instance_id: Uint8Array }>;
  issueCert(options: IssueCertOptionsV1): Promise<{ key: string; certificate_chain: string[] }>;
}
export interface LocalServiceIdentity {
  identity: ServiceTlsIdentity;
  certificatePath: string;
  keyPath: string;
  /** Only the pinned root certificate, for native TLS trust configuration. */
  ca: string;
  instanceId: string;
  hostname: string;
  spkiSha256: string;
}

function spki(certificate: X509Certificate): string {
  return createHash('sha256').update(certificate.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
}

/** Use Node's TLS/OpenSSL path verifier, including path constraints and critical extensions. */
async function verifyNativeTls(identity: ServiceTlsIdentity, ca: string, hostname: string): Promise<void> {
  const sockets = new Set<TLSSocket>();
  const server = createServer({ ...identity, ca, minVersion: 'TLSv1.3', requestCert: true, rejectUnauthorized: true });
  let timer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Native TLS validation deadline exceeded')), 5000);
      server.once('error', reject);
      server.on('tlsClientError', reject);
      server.on('secureConnection', socket => {
        sockets.add(socket);
        if (!socket.authorized) { reject(new Error('Client certificate validation failed')); return; }
        // The client receives this only after the server verified the client chain.
        socket.end('validated');
      });
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') { reject(new Error('Native TLS validation listener failed')); return; }
        const socket = connect({ ...identity, ca, minVersion: 'TLSv1.3', host: '127.0.0.1', port: address.port, servername: hostname, rejectUnauthorized: true });
        sockets.add(socket);
        socket.once('error', reject);
        let response = '';
        socket.on('data', chunk => { response += String(chunk); if (response.length > 32) socket.destroy(new Error('Unexpected TLS validation response')); });
        socket.once('end', () => response === 'validated' && socket.authorized ? resolve() : reject(new Error('Native TLS validation incomplete')));
      });
    });
  } finally {
    if (timer) clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}
async function privateFile(file: string, data: string): Promise<void> {
  const handle = await open(file, 'wx', 0o600);
  try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
}

/**
 * Obtain a fresh key from the local dstack v1 issuer and validate it before publication.
 * This establishes TLS identity, not remote TEE admission: callers must still attest peers.
 * The optional issuer is a trusted test seam; production always uses the local SDK socket.
 */
export async function issueLocalServiceIdentity(options: LocalServiceIdentityOptions, issuer?: LocalIdentityIssuer): Promise<LocalServiceIdentity> {
  const { directory, dstackEndpoint, hostname, rootSpkiSha256 } = options;
  invariant(path.isAbsolute(directory) && path.resolve(directory) === directory && directory !== path.parse(directory).root && !/[\x00-\x1f]/.test(directory), 'IDENTITY_PATH', 'TLS identity requires a canonical absolute private directory.');
  invariant(path.isAbsolute(dstackEndpoint) && path.resolve(dstackEndpoint) === dstackEndpoint && !/[\x00-\x1f]/.test(dstackEndpoint), 'DSTACK_SOCKET_REQUIRED', 'TLS issuance requires the local dstack socket.');
  invariant(/^[0-9a-f]{64}$/.test(rootSpkiSha256), 'IDENTITY_ROOT_PIN', 'An approved KMS root CA SPKI digest is required.');
  const match = /^([0-9a-f]{40})-([1-9][0-9]{0,4})s\.([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)$/.exec(hostname);
  invariant(match && Number(match[2]) <= 65535 && hostname.length <= 253 && match[3]!.split('.').length >= 2 && match[3]!.split('.').every(label => label.length > 0 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)), 'IDENTITY_HOSTNAME', 'TLS identity requires an exact instance passthrough hostname.');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const directoryStat = await lstat(directory);
  invariant(await realpath(directory) === directory && directoryStat.isDirectory() && directoryStat.uid === process.getuid?.() && (directoryStat.mode & 0o077) === 0, 'IDENTITY_PATH', 'TLS identity directory must be supervisor-owned, private and free of symlink ancestors.');
  const local = issuer ?? new DstackClient(dstackEndpoint, { timeoutMs: 10_000 });
  let instanceId: string;
  try {
    const info = await local.info();
    invariant(info.instance_id instanceof Uint8Array && info.instance_id.byteLength === 20, 'IDENTITY_INSTANCE', 'Local dstack did not return an instance identity.');
    instanceId = Buffer.from(info.instance_id).toString('hex');
  } catch { throw new PlatformError('IDENTITY_INSTANCE', 'Local dstack instance identity is unavailable.'); }
  invariant(match[1] === instanceId, 'IDENTITY_INSTANCE', 'TLS hostname does not identify this local dstack instance.');
  const now = Date.now();
  let issued: { key: string; certificate_chain: string[] };
  try {
    // dstack v1 generates a new private key and CSR for every issueCert call.
    issued = await local.issueCert({ subject: hostname, altNames: [hostname], usageServerAuth: true, usageClientAuth: true, usageRaTls: false, withAppInfo: true, notBefore: Math.floor(now / 1000) - 60, notAfter: Math.floor(now / 1000) + 86400 });
  } catch { throw new PlatformError('IDENTITY_ISSUANCE', 'Local dstack TLS certificate issuance failed.'); }
  let identity: ServiceTlsIdentity, ca: string, spkiSha256: string;
  try {
    const verificationTime = Date.now();
    invariant(typeof issued.key === 'string' && Buffer.byteLength(issued.key) > 0 && Buffer.byteLength(issued.key) <= 16 * 1024 && Array.isArray(issued.certificate_chain) && issued.certificate_chain.length === 3 && issued.certificate_chain.every(pem => typeof pem === 'string' && Buffer.byteLength(pem) > 0 && Buffer.byteLength(pem) <= 64 * 1024) && issued.certificate_chain.reduce((bytes, pem) => bytes + Buffer.byteLength(pem) + 1, 0) <= 128 * 1024, 'IDENTITY_CERTIFICATE', 'Local dstack returned an invalid TLS identity.');
    const chain = issued.certificate_chain.map(pem => {
      invariant(pem.trim().match(/-----BEGIN CERTIFICATE-----/g)?.length === 1 && pem.trim().match(/-----END CERTIFICATE-----/g)?.length === 1, 'IDENTITY_CERTIFICATE', 'Each certificate chain entry must contain one certificate.');
      return new X509Certificate(pem);
    });
    const [leaf, intermediate, root] = chain as [X509Certificate, X509Certificate, X509Certificate];
    invariant(!leaf.ca && intermediate.ca && root.ca && new Set(chain.map(cert => cert.fingerprint256)).size === 3, 'IDENTITY_CERTIFICATE', 'The TLS certificate chain has invalid roles.');
    invariant(chain.every(cert => Date.parse(cert.validFrom) <= verificationTime && verificationTime < Date.parse(cert.validTo)) && Date.parse(leaf.validTo) > verificationTime + 60_000, 'IDENTITY_CERTIFICATE', 'The TLS certificate chain is expired or not yet valid.');
    invariant(leaf.subjectAltName === `DNS:${hostname}` && leaf.checkHost(hostname, { subject: 'never', wildcards: false }) === hostname, 'IDENTITY_CERTIFICATE', 'The TLS certificate must contain only its exact instance DNS name.');
    invariant(leaf.keyUsage?.includes('1.3.6.1.5.5.7.3.1') && leaf.keyUsage?.includes('1.3.6.1.5.5.7.3.2'), 'IDENTITY_CERTIFICATE', 'TLS identity requires server and client authentication purposes.');
    const privateKey = createPrivateKey(issued.key);
    invariant(leaf.checkPrivateKey(privateKey), 'IDENTITY_CERTIFICATE', 'The TLS certificate does not match the freshly issued key.');
    invariant(leaf.checkIssued(intermediate) && leaf.verify(intermediate.publicKey) && intermediate.checkIssued(root) && intermediate.verify(root.publicKey) && root.checkIssued(root) && root.verify(root.publicKey), 'IDENTITY_CERTIFICATE', 'The TLS certificate chain does not verify.');
    invariant(spki(root) === rootSpkiSha256, 'IDENTITY_CERTIFICATE', 'The TLS root CA does not match the approved operator pin.');
    identity = { cert: chain.map(cert => cert.toString()).join('\n'), key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
    ca = root.toString(); spkiSha256 = spki(leaf);
    await verifyNativeTls(identity, ca, hostname);
  } catch { throw new PlatformError('IDENTITY_CERTIFICATE', 'The issued TLS identity failed key, hostname, purpose, validity or pinned-chain verification.'); }
  // An immutable unique generation prevents torn key/certificate pairs and any cross-start reuse.
  const staging = await mkdtemp(path.join(directory, '.issuing-'));
  const published = path.join(directory, `identity-${randomUUID()}`);
  try {
    await privateFile(path.join(staging, 'key.pem'), String(identity.key));
    await privateFile(path.join(staging, 'certificate.pem'), String(identity.cert));
    await privateFile(path.join(staging, 'ca.pem'), ca);
    await syncDirectory(staging);
    invariant(await realpath(directory) === directory, 'IDENTITY_PATH', 'TLS identity parent changed before publication.');
    await rename(staging, published); await syncDirectory(directory);
  } catch (error) { await rm(staging, { recursive: true, force: true }); throw error; }
  return { identity, certificatePath: path.join(published, 'certificate.pem'), keyPath: path.join(published, 'key.pem'), ca, instanceId, hostname, spkiSha256 };
}
