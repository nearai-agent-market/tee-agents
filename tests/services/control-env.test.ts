import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:https';
import { mkdtemp, mkdir, writeFile, readFile, readdir, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { startSealedControl, type SealedControlDependencies } from '../../src/services/control-env.ts';
import { prepareControlDirectories, type ControlConfiguration } from '../../src/services/control-config.ts';
import { readControlConfiguration } from '../../src/services/control-config.ts';
import { controlEnvironment, controlInstance, sealedControl, sealedControlS3 } from './control-env-fixture.ts';
import type { ControlBootstrapReceipt } from '../../src/services/control-health.ts';

/** Real private filesystem and flock; dstack, storage readiness and services are synthetic. */
async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), 'sealed-control-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = { prepared: 0, info: 0, identity: 0, started: [] as string[], receipts: [] as ControlBootstrapReceipt[], closed: 0 };
  let published: ControlConfiguration | undefined;
  const trusted: SealedControlDependencies = {
    root,
    async prepareDirectories() { calls.prepared++; },
    async info() { calls.info++; return { instance_id: Buffer.from(controlInstance, 'hex') }; },
    async issueIdentity(options) {
      calls.identity++;
      const directory = join(options.directory, `synthetic-generation-${calls.identity}`); await mkdir(directory, { recursive: true, mode: 0o700 });
      const certificatePath = join(directory, 'certificate.pem'), keyPath = join(directory, 'key.pem');
      await writeFile(certificatePath, 'synthetic certificate', { mode: 0o600 }); await writeFile(keyPath, 'synthetic private key', { mode: 0o600 });
      return { identity: { cert: 'synthetic certificate', key: 'synthetic private key' }, certificatePath, keyPath, ca: 'synthetic root CA', hostname: options.hostname, instanceId: controlInstance, spkiSha256: '11'.repeat(32) };
    },
    async start(path, receipt) {
      assert(receipt); assert(Object.isFrozen(receipt)); calls.receipts.push(receipt);
      calls.started.push(path); published = await readControlConfiguration(path);
      const files = await readdir(dirname(path)); assert.equal(files.length, (published.backup.kind === 's3' ? 12 : 11) + (published.operatorTokenPath ? 1 : 0) + (published.inference.githubProvenanceTokenPath ? 1 : 0));
      for (const file of files) { const metadata = await stat(join(dirname(path), file)); assert(metadata.isFile()); assert.equal(metadata.mode & 0o777, 0o600); }
      assert.equal((await readdir(join(root, 'private'))).some(name => name.startsWith('.preparing-')), false);
      return { server: createServer(), shutdownTimeoutMs: 1000, async close() { calls.closed++; } };
    },
  };
  return { root, calls, trusted, config: () => published! };
}

test('materializes a complete immutable private generation before service start and removes sealed environment', async t => {
  const f = await fixture(t), input = sealedControl(), env = controlEnvironment(input);
  const control = await startSealedControl(env, f.trusted); t.after(() => control.close());
  assert.deepEqual(env, { RETAINED_PUBLIC_FIELD: 'public' }); assert.equal(control.instanceId, controlInstance);
  assert.equal(f.calls.identity, 1); assert.equal(f.calls.started.length, 1);
  const config = f.config(); assert.equal(await readFile(config.phala.apiKeyPath, 'utf8'), input.credentials.phalaApiKey);
  assert.equal(await readFile(config.inference.apiKeyPath, 'utf8'), input.credentials.nearApiKey);
  assert.equal(await readFile(config.market.tokenPath, 'utf8'), input.credentials.marketToken);
  assert.equal(config.port, 8443); assert(config.backup.kind !== 's3'); assert.equal(config.backup.mountPoint, '/mnt/tee-agents-backup');
  assert(Object.values(config.paths).every(path => path.startsWith(f.root + '/')));
  const receipt = await readFile(join(f.root, 'bootstrap-binding/binding.json'), 'utf8');
  for (const secret of [input.credentials.phalaApiKey, input.credentials.nearApiKey, input.credentials.marketToken]) assert.equal(receipt.includes(secret), false);
  assert.equal(JSON.parse(receipt).environmentDigest, control.environmentDigest);
  assert.deepEqual(f.calls.receipts, [{ bootstrapId: control.bootstrapId, environmentDigest: control.environmentDigest, instanceId: control.instanceId }]);
  assert.equal((await stat(dirname(f.calls.started[0]!))).mode & 0o777, 0o700);
});

test('optional operator credential is published privately and excluded from config and bootstrap receipts', async t => {
  const f = await fixture(t), input = sealedControlS3(); input.credentials.operatorToken = 'synthetic-operator-only-credential-'.repeat(2);
  const env = controlEnvironment(input), control = await startSealedControl(env, f.trusted); t.after(() => control.close());
  const config = f.config(); assert(config.operatorTokenPath);
  assert.equal(config.operatorTokenPath, join(dirname(f.calls.started[0]!), 'operator-token'));
  assert.equal(await readFile(config.operatorTokenPath, 'utf8'), input.credentials.operatorToken);
  assert.equal((await stat(config.operatorTokenPath)).mode & 0o777, 0o600);
  assert.equal((await readFile(f.calls.started[0]!, 'utf8')).includes(input.credentials.operatorToken), false);
  assert.equal(JSON.stringify(f.calls.receipts).includes(input.credentials.operatorToken), false);
  assert.equal((await readFile(join(f.root, 'bootstrap-binding/binding.json'), 'utf8')).includes(input.credentials.operatorToken), false);
  assert.deepEqual(env, { RETAINED_PUBLIC_FIELD: 'public' });
});

test('reused operator credential is rejected before private directories, identity, or account effects', async t => {
  const f = await fixture(t), input = sealedControl(); input.credentials.operatorToken = input.documents.tenants.tenants[0]!.token;
  await assert.rejects(startSealedControl(controlEnvironment(input), f.trusted), { code: 'OPERATOR_CONFIG' });
  assert.deepEqual(await readdir(f.root), []);
  assert.equal(f.calls.prepared, 0); assert.equal(f.calls.info, 0); assert.equal(f.calls.identity, 0); assert.equal(f.calls.started.length, 0);
});

test('GitHub provenance credential is materialized only in its private gateway file', async t => {
  const f = await fixture(t), input = sealedControl(); input.credentials.githubProvenanceToken = 'synthetic-provenance-private-credential';
  const env = controlEnvironment(input), control = await startSealedControl(env, f.trusted); t.after(() => control.close());
  const config = f.config(), path = config.inference.githubProvenanceTokenPath; assert(path);
  assert.equal(path, join(dirname(f.calls.started[0]!), 'github-provenance-token'));
  assert.equal(await readFile(path, 'utf8'), input.credentials.githubProvenanceToken);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  for (const name of await readdir(dirname(path))) if (name !== 'github-provenance-token') {
    assert.equal((await readFile(join(dirname(path), name), 'utf8')).includes(input.credentials.githubProvenanceToken), false);
  }
  assert.equal(JSON.stringify(f.calls.receipts).includes(input.credentials.githubProvenanceToken), false);
  assert.equal((await readFile(join(f.root, 'bootstrap-binding/binding.json'), 'utf8')).includes(input.credentials.githubProvenanceToken), false);
  assert.deepEqual(env, { RETAINED_PUBLIC_FIELD: 'public' });
});

test('invalid GitHub provenance credential fails before any filesystem or service effects', async t => {
  const f = await fixture(t), input = sealedControl(); input.credentials.githubProvenanceToken = 'synthetic-credential\n';
  const env = controlEnvironment(input);
  await assert.rejects(startSealedControl(env, f.trusted), { code: 'CONTROL_SECRET' });
  assert.deepEqual(await readdir(f.root), []);
  assert.equal(f.calls.prepared, 0); assert.equal(f.calls.info, 0); assert.equal(f.calls.identity, 0); assert.equal(f.calls.started.length, 0);
  assert.deepEqual(env, { RETAINED_PUBLIC_FIELD: 'public' });
});

test('same sealed environment restarts with a fresh identity and immutable generation; changed state is refused', async t => {
  const f = await fixture(t), value = sealedControl();
  const first = await startSealedControl(controlEnvironment(value), f.trusted);
  const firstPath = f.calls.started[0]!, firstBytes = await readFile(firstPath, 'utf8'), firstKey = f.config().privateKeyPath;
  await first.close(); await first.close(); assert.equal(f.calls.closed, 1);
  const second = await startSealedControl(controlEnvironment(value), f.trusted);
  assert.notEqual(f.calls.started[1], firstPath); assert.notEqual(f.config().privateKeyPath, firstKey);
  assert.equal(await readFile(firstPath, 'utf8'), firstBytes); await second.close();
  const changed = structuredClone(value); changed.settings.idleTimeoutMs++;
  for (const env of [controlEnvironment(changed), controlEnvironment(value, 'different-bootstrap')]) {
    await assert.rejects(startSealedControl(env, f.trusted), { code: 'CONTROL_BOOTSTRAP_CONFLICT' });
    assert.deepEqual(env, { RETAINED_PUBLIC_FIELD: 'public' });
  }
  assert.equal(f.calls.identity, 2); assert.equal(f.calls.started.length, 2);
  assert.equal(await readFile(firstPath, 'utf8'), firstBytes);
});

test('an active supervisor fences concurrent startup before storage or identity effects', async t => {
  const f = await fixture(t), value = sealedControl();
  const control = await startSealedControl(controlEnvironment(value), f.trusted); t.after(() => control.close());
  await assert.rejects(startSealedControl(controlEnvironment(value), f.trusted), { code: 'CONTROL_OWNER_ACTIVE' });
  assert.equal(f.calls.prepared, 1); assert.equal(f.calls.info, 1); assert.equal(f.calls.identity, 1); assert.equal(f.calls.started.length, 1);
});

test('failed shutdown retains the lifetime fence and never permits a new owner', async t => {
  const f = await fixture(t), original = f.trusted.start;
  f.trusted.start = async (path, receipt) => ({ ...await original(path, receipt), close: async () => { throw new Error('synthetic uncertain shutdown'); } });
  const value = sealedControl(), control = await startSealedControl(controlEnvironment(value), f.trusted);
  await assert.rejects(control.close(), /uncertain shutdown/);
  await assert.rejects(startSealedControl(controlEnvironment(value), f.trusted), { code: 'CONTROL_OWNER_ACTIVE' });
  assert.equal(f.calls.started.length, 1);
});

test('partial persistent binding is preserved and rejected before identity or credential publication', async t => {
  const f = await fixture(t); await mkdir(join(f.root, 'bootstrap-binding'), { mode: 0o700 });
  await assert.rejects(startSealedControl(controlEnvironment(), f.trusted));
  assert.equal(f.calls.info, 0); assert.equal(f.calls.identity, 0); assert.equal(f.calls.started.length, 0);
  assert.deepEqual(await readdir(join(f.root, 'bootstrap-binding')), []);
  assert.deepEqual(await readdir(join(f.root, 'private')), []);
});

test('ordinary directory cannot substitute for mounted backup; rejection precedes all identity and account effects', async t => {
  const f = await fixture(t), ordinary = join(f.root, 'ordinary-backup'); await mkdir(ordinary, { mode: 0o700 });
  f.trusted.prepareDirectories = config => { assert(config.backup.kind !== 's3'); return prepareControlDirectories({ ...config, backup: { ...config.backup, mountPoint: ordinary, root: join(ordinary, 'repositories') } }); };
  await assert.rejects(startSealedControl(controlEnvironment(), f.trusted), { code: 'BACKUP_MOUNT' });
  assert.equal(f.calls.info, 0); assert.equal(f.calls.identity, 0); assert.equal(f.calls.started.length, 0);
  assert.deepEqual(await readdir(join(f.root, 'private')), []);
  assert.equal((await readdir(f.root)).includes('bootstrap-binding'), false);
});

test('foreign control instance in worker destinations is refused before certificate or credential publication', async t => {
  const f = await fixture(t), input = sealedControl();
  for (const connection of Object.values(input.documents.workerTemplate.connections)) connection.origin = 'https://other.example';
  await assert.rejects(startSealedControl(controlEnvironment(input), f.trusted), { code: 'CONTROL_BOOTSTRAP_IDENTITY' });
  assert.equal(f.calls.identity, 0); assert.equal(f.calls.started.length, 0);
  assert.deepEqual(await readdir(join(f.root, 'private')), []);
});

test('bad sealed policy is rejected before creating the persistent root or invoking trusted adapters', async t => {
  const f = await fixture(t), value = sealedControl(); value.documents.workerTemplate.image = 'mutable:latest';
  await assert.rejects(startSealedControl(controlEnvironment(value), f.trusted));
  assert.deepEqual(await readdir(f.root), []);
  assert.equal(f.calls.prepared, 0); assert.equal(f.calls.info, 0); assert.equal(f.calls.identity, 0);
});

test('S3 startup uses real primary directory checks and a private credentials file without a substitute backup mount', async t => {
  const f = await fixture(t), input = sealedControlS3(), env = controlEnvironment(input);
  f.trusted.prepareDirectories = prepareControlDirectories;
  const control = await startSealedControl(env, f.trusted); t.after(() => control.close());
  assert.deepEqual(env, { RETAINED_PUBLIC_FIELD: 'public' });
  const config = f.config(); assert(config.backup.kind === 's3');
  const encoded = await readFile(config.backup.credentialsPath, 'utf8');
  assert.deepEqual(JSON.parse(encoded), input.credentials.backupS3); assert.equal((await stat(config.backup.credentialsPath)).mode & 0o777, 0o600);
  assert.equal(config.backup.credentialsPath.startsWith(dirname(f.calls.started[0]!) + '/'), true);
  assert.equal(Object.hasOwn(config.backup, 'root'), false); assert.equal(Object.hasOwn(config.backup, 'mountPoint'), false);
  for (const path of Object.values(config.paths)) assert.equal((await stat(path)).mode & 0o777, 0o700);
  const publicReceipt = JSON.stringify(f.calls.receipts[0]), storedConfig = await readFile(f.calls.started[0]!, 'utf8');
  for (const secret of Object.values(input.credentials.backupS3!)) { assert.equal(publicReceipt.includes(secret), false); assert.equal(storedConfig.includes(secret), false); }
  assert.equal((await readdir(f.root)).some(name => name.includes('backup')), false);
});

test('S3 mode still rejects nonprivate primary state before identity or account effects', async t => {
  const f = await fixture(t); await mkdir(join(f.root, 'state'), { mode: 0o755 });
  // A prior test sets a restrictive process umask; explicitly expose this fixture directory.
  const { chmod } = await import('node:fs/promises'); await chmod(join(f.root, 'state'), 0o755);
  f.trusted.prepareDirectories = prepareControlDirectories;
  await assert.rejects(startSealedControl(controlEnvironment(sealedControlS3()), f.trusted), { code: 'CONTROL_PATH' });
  assert.equal(f.calls.identity, 0); assert.equal(f.calls.started.length, 0);
  assert.deepEqual(await readdir(join(f.root, 'private')), []);
});
