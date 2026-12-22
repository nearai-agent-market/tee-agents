import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import type { IssueCertOptionsV1 } from '@phala/dstack-sdk';
import { issueLocalServiceIdentity, type LocalIdentityIssuer, type LocalServiceIdentityOptions } from '../../src/services/identity.ts';

const instanceId = 'ab'.repeat(20), hostname = `${instanceId}-8443s.gateway.example`;
let temporary: string, root: string, intermediate: string, rootPin: string;
function openssl(...args: string[]) { execFileSync('openssl', args, { stdio: 'ignore' }); }
function hash(pem: string): string { return createHash('sha256').update(new X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' })).digest('hex'); }
before(async () => {
  temporary = await mkdtemp(join(tmpdir(), 'tee-identity-test-ca-'));
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=Synthetic pinned root', '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:1', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', join(temporary, 'root.key'), '-out', join(temporary, 'root.pem'));
  openssl('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-subj', '/CN=Synthetic app CA', '-keyout', join(temporary, 'intermediate.key'), '-out', join(temporary, 'intermediate.csr'));
  await writeFile(join(temporary, 'intermediate.ext'), 'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\n');
  openssl('x509', '-req', '-in', join(temporary, 'intermediate.csr'), '-CA', join(temporary, 'root.pem'), '-CAkey', join(temporary, 'root.key'), '-set_serial', '2', '-days', '2', '-extfile', join(temporary, 'intermediate.ext'), '-out', join(temporary, 'intermediate.pem'));
  root = await readFile(join(temporary, 'root.pem'), 'utf8'); intermediate = await readFile(join(temporary, 'intermediate.pem'), 'utf8'); rootPin = hash(root);
});
after(() => rm(temporary, { recursive: true, force: true }));

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tee-identity-test-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const options: LocalServiceIdentityOptions = { directory, dstackEndpoint: '/synthetic-dstack.sock', hostname, rootSpkiSha256: rootPin };
  const requested: IssueCertOptionsV1[] = [];
  const state = { instanceId, hostname, eku: 'serverAuth,clientAuth', days: '1', critical: false, mismatchKey: false, certificateChain: undefined as string[] | undefined, issueError: false };
  const issuer: LocalIdentityIssuer = {
    info: async () => ({ instance_id: Buffer.from(state.instanceId, 'hex') }),
    issueCert: async request => {
      requested.push(request);
      if (state.issueError) throw new Error('Untrusted SDK error with sensitive material');
      const generated = await mkdtemp(join(temporary, 'issued-'));
      openssl('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-subj', '/CN=Synthetic worker', '-keyout', join(generated, 'key.pem'), '-out', join(generated, 'request.csr'));
      await writeFile(join(generated, 'leaf.ext'), `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=${state.eku}\nsubjectAltName=DNS:${state.hostname}\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\n${state.critical ? '1.2.3.4=critical,DER:01:01:FF\n' : ''}`);
      openssl('x509', '-req', '-in', join(generated, 'request.csr'), '-CA', join(temporary, 'intermediate.pem'), '-CAkey', join(temporary, 'intermediate.key'), '-set_serial', String(requested.length + 10), '-days', state.days, '-extfile', join(generated, 'leaf.ext'), '-out', join(generated, 'leaf.pem'));
      return { key: await readFile(state.mismatchKey ? join(temporary, 'intermediate.key') : join(generated, 'key.pem'), 'utf8'), certificate_chain: state.certificateChain ?? [await readFile(join(generated, 'leaf.pem'), 'utf8'), intermediate, root] };
    },
  };
  return { options, issuer, requested, state };
}

test('local issuer publishes a fresh mutually authenticated TLS identity with private durable files', async t => {
  const f = await fixture(t);
  const first = await issueLocalServiceIdentity(f.options, f.issuer);
  assert.equal(first.instanceId, instanceId); assert.equal(first.hostname, hostname); assert.equal(first.ca, new X509Certificate(root).toString());
  assert.equal(first.spkiSha256, hash(String(first.identity.cert)));
  assert.equal(await readFile(first.certificatePath, 'utf8'), first.identity.cert);
  assert.equal(await readFile(first.keyPath, 'utf8'), first.identity.key);
  assert.equal((await stat(first.keyPath)).mode & 0o777, 0o600);
  assert.equal((await stat(first.certificatePath)).mode & 0o777, 0o600);
  assert.deepEqual(f.requested[0]!.altNames, [hostname]); assert.equal(f.requested[0]!.subject, hostname);
  assert.equal(f.requested[0]!.usageServerAuth, true); assert.equal(f.requested[0]!.usageClientAuth, true);
  assert.equal(f.requested[0]!.withAppInfo, true); assert.equal(f.requested[0]!.usageRaTls, false);
  assert.equal(f.requested[0]!.notAfter! - f.requested[0]!.notBefore!, 86460);
  const second = await issueLocalServiceIdentity(f.options, f.issuer);
  assert.notEqual(first.spkiSha256, second.spkiSha256); assert.notEqual(first.keyPath, second.keyPath);
  assert.notEqual(first.identity.key, second.identity.key); assert.equal(f.requested.length, 2);
  assert.equal(await readFile(first.keyPath, 'utf8'), first.identity.key, 'previous immutable generation is never overwritten');
  assert.ok((await readdir(f.options.directory)).every(name => name.startsWith('identity-')));
});

for (const [name, change] of [
  ['different approved root pin', (f: Awaited<ReturnType<typeof fixture>>) => { f.options.rootSpkiSha256 = 'ff'.repeat(32); }],
  ['wrong exact DNS name', (f: Awaited<ReturnType<typeof fixture>>) => { f.state.hostname = `${'cd'.repeat(20)}-8443s.gateway.example`; }],
  ['extra DNS identity', (f: Awaited<ReturnType<typeof fixture>>) => { f.state.hostname += ',DNS:other.example'; }],
  ['wildcard DNS name', (f: Awaited<ReturnType<typeof fixture>>) => { f.state.hostname = '*.gateway.example'; }],
  ['wrong private key', (f: Awaited<ReturnType<typeof fixture>>) => { f.state.mismatchKey = true; }],
  ['missing client EKU', (f: Awaited<ReturnType<typeof fixture>>) => { f.state.eku = 'serverAuth'; }],
  ['expired leaf', (f: Awaited<ReturnType<typeof fixture>>) => { f.state.days = '0'; }],
  ['unsupported critical extension through native TLS', (f: Awaited<ReturnType<typeof fixture>>) => { f.state.critical = true; }],
] as const) test(`rejects ${name} without publishing TLS material`, async t => {
  const f = await fixture(t); change(f);
  await assert.rejects(issueLocalServiceIdentity(f.options, f.issuer), { code: 'IDENTITY_CERTIFICATE' });
  assert.deepEqual(await readdir(f.options.directory), []);
});

test('rejects mixed and incomplete chains without trusting an arbitrary returned CA', async t => {
  const f = await fixture(t);
  f.state.certificateChain = [root, intermediate, root];
  await assert.rejects(issueLocalServiceIdentity(f.options, f.issuer), { code: 'IDENTITY_CERTIFICATE' });
  f.state.certificateChain = [intermediate, root];
  await assert.rejects(issueLocalServiceIdentity(f.options, f.issuer), { code: 'IDENTITY_CERTIFICATE' });
  assert.deepEqual(await readdir(f.options.directory), []);
});

test('rejects another instance and unsafe endpoint/name before certificate issuance', async t => {
  const f = await fixture(t);
  f.state.instanceId = 'cd'.repeat(20);
  await assert.rejects(issueLocalServiceIdentity(f.options, f.issuer), { code: 'IDENTITY_INSTANCE' });
  for (const hostname of ['example.com', `${instanceId}-65536s.gateway.example`, `${instanceId}-8443s.-gateway.example`, `${instanceId}-8443s.gateway..example`]) {
    await assert.rejects(issueLocalServiceIdentity({ ...f.options, hostname }, f.issuer), { code: 'IDENTITY_HOSTNAME' });
  }
  await assert.rejects(issueLocalServiceIdentity({ ...f.options, dstackEndpoint: 'https://remote.example' }, f.issuer), { code: 'DSTACK_SOCKET_REQUIRED' });
  assert.equal(f.requested.length, 0);
});

test('rejects exposed and symlinked identity directories before contacting the issuer', async t => {
  const f = await fixture(t);
  await chmod(f.options.directory, 0o755);
  await assert.rejects(issueLocalServiceIdentity(f.options, f.issuer), { code: 'IDENTITY_PATH' });
  await chmod(f.options.directory, 0o700);
  const actual = join(f.options.directory, 'actual'), alias = join(f.options.directory, 'alias'); await mkdir(actual, { mode: 0o700 }); await symlink(actual, alias);
  await assert.rejects(issueLocalServiceIdentity({ ...f.options, directory: alias }, f.issuer), { code: 'IDENTITY_PATH' });
  assert.equal(f.requested.length, 0);
});

test('issuance failures expose a stable safe error and publish no material', async t => {
  const f = await fixture(t); f.state.issueError = true;
  await assert.rejects(issueLocalServiceIdentity(f.options, f.issuer), error => {
    assert.ok(error instanceof Error); assert.equal(error.message, 'Local dstack TLS certificate issuance failed.'); return true;
  });
  assert.deepEqual(await readdir(f.options.directory), []);
});
