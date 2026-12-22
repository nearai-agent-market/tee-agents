import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const rootPath = new URL('../../', import.meta.url).pathname;
function run(module: string, args: string[] = [], environment: Record<string, string> = {}) {
  // Reach parser failures on any CI UID; this does not change OS permissions or start a guest.
  const uidFixture = `data:text/javascript,${encodeURIComponent('process.getuid = () => 1000;')}`;
  const result = spawnSync(process.execPath, ['--import', uidFixture, module, ...args], { cwd: rootPath, timeout: 5000, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...environment } });
  assert.ifError(result.error); assert.equal(result.status, 1); assert.equal(result.stdout, '');
  return result.stderr.trim();
}

test('manual worker config rejects relay-port collision before reading TLS keys or contacting dstack', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tee-worker-startup-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const config = {
    workerId: 'synthetic-worker', imageDigest: `sha256:${'a'.repeat(64)}`, network: 'tee-runtime',
    privateKeyPath: join(directory, 'missing-key.pem'), certificatePath: join(directory, 'missing-cert.pem'), dstackEndpoint: '/synthetic-never-contacted.sock',
    paths: { registryRoot: join(directory, 'packages'), stateRoot: join(directory, 'state'), rpcJournalDirectory: join(directory, 'rpc'), factoryJournalDirectory: join(directory, 'factory'), checkpointRoot: join(directory, 'snapshots') },
    relay: { host: '172.30.0.1', port: 4301, origin: 'http://172.30.0.1:4301' }, port: 4301,
  };
  const file = join(directory, 'config.json'); await writeFile(file, JSON.stringify(config), { mode: 0o600 });
  assert.equal(run('src/services/worker-main.ts', [file]), 'Worker startup: WORKER_CONFIG');
  config.port = 8443; config.privateKeyPath = join(config.paths.stateRoot, 'credential.pem');
  await writeFile(file, JSON.stringify(config));
  assert.equal(run('src/services/worker-main.ts', [file]), 'Worker startup: WORKER_CONFIG');
});

test('sealed environment entrypoint rejects absent and malformed input without logging private values', () => {
  assert.equal(run('src/services/worker-env.ts'), 'Worker bootstrap: BOOTSTRAP_PENDING');
  const secret = 'synthetic-value-never-logged';
  const malformed = run('src/services/worker-env.ts', [], { TEE_BOOTSTRAP_ID: 'test-bootstrap', TEE_WORKER_BOOTSTRAP: `{"private":"${secret}"` });
  assert.equal(malformed, 'Worker bootstrap: INTERNAL');
  assert.equal(malformed.includes(secret), false);
  for (const raw of [[], null, { workerId: 'synthetic-worker', private: secret }]) {
    assert.equal(run('src/services/worker-env.ts', [], { TEE_BOOTSTRAP_ID: 'test-bootstrap', TEE_WORKER_BOOTSTRAP: JSON.stringify(raw) }), 'Worker bootstrap: BOOTSTRAP_CONFIG');
  }
});

test('sealed configuration rejects unsafe local socket, runtime tag, and relay collision before issuance', () => {
  const connection = { origin: 'https://control.invalid', verifierOrigin: 'http://127.0.0.1:8080', policy: { releases: [{ appId: 'aa'.repeat(20), composeHash: 'bb'.repeat(32), osImageHash: 'cc'.repeat(32), keyProviderId: 'dd'.repeat(32), minimumAppEpoch: 0 }], expectedInstanceId: 'ee'.repeat(20), allowedAdvisoryIds: [] } };
  const config = { workerId: 'synthetic-worker', imageDigest: `sha256:${'a'.repeat(64)}`, image: `example.invalid/runtime@sha256:${'a'.repeat(64)}`, dstackEndpoint: '/var/run/dstack.sock', port: 8443, gatewayDomain: 'gateway.invalid', tlsRootSpkiSha256: 'ff'.repeat(32), modelProfiles: { approved: { model: 'model', contextTokens: 32768, outputTokens: 4096 } }, connections: { authority: connection, packages: connection, storage: connection, gateway: connection } };
  for (const invalid of [{ ...config, port: 4301 }, { ...config, dstackEndpoint: 'https://remote.invalid' }, { ...config, image: 'example.invalid/runtime:latest' }]) {
    const result = run('src/services/worker-env.ts', [], { TEE_BOOTSTRAP_ID: 'test-bootstrap', TEE_WORKER_BOOTSTRAP: JSON.stringify(invalid) });
    assert.equal(result, 'Worker bootstrap: BOOTSTRAP_CONFIG');
  }
});

test('dedicated worker shell entrypoints parse without applying host network rules', () => {
  for (const script of ['deploy/worker/entrypoint.sh', 'deploy/worker/init-network.sh']) {
    const result = spawnSync('bash', ['-n', script], { cwd: rootPath, timeout: 5000, encoding: 'utf8' });
    assert.ifError(result.error); assert.equal(result.status, 0); assert.equal(result.stdout, ''); assert.equal(result.stderr, '');
  }
});
