import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { CONTROL_BOOTSTRAP_MAX_BYTES, CONTROL_STATE_PATH, CONTROL_BACKUP_MOUNT, controlConfiguration, decodeControlEnvironment, validateSealedControlConfiguration, type SealedControlConfiguration } from '../../src/services/control-env-config.ts';
import { controlEnvironment, sealedControl, sealedControlS3 } from './control-env-fixture.ts';
import { validateControlConfiguration } from '../../src/services/control-config.ts';

test('legacy control normalization and materialization do not add turn or checkpoint-upload defaults', () => {
  const value = validateSealedControlConfiguration(sealedControl());
  assert.equal(Object.hasOwn(value.documents.workerTemplate, 'turnTimeoutMs'), false);
  assert.equal(Object.hasOwn(value.settings.limits, 'checkpointUploads'), false);
  const normalized = JSON.stringify(value).replaceAll(value.documents.release.keyProviderId, 'FIXTURE-ROOT-SPKI').replaceAll(value.tlsRootSpkiSha256, 'FIXTURE-ROOT-SHA256');
  assert.equal(createHash('sha256').update(normalized).digest('hex'), '2c6000604aea07f6dc957898e06a2706d12e26aa238e83b0e74a92f67a7efa7a');
  const config = controlConfiguration(value, `${CONTROL_STATE_PATH}/private/legacy`, { certificatePath: `${CONTROL_STATE_PATH}/tls/cert.pem`, keyPath: `${CONTROL_STATE_PATH}/tls/key.pem` });
  assert.equal(Object.hasOwn(config.limits, 'checkpointUploads'), false);
  assert.equal(createHash('sha256').update(JSON.stringify(config)).digest('hex'), 'b83b28ed01e50a16e42333ad84aee85c4864749f9007439ef7972a721886ae87');
  // Existing deployments without an explicit turn setting keep their prior admission behavior.
  const legacy = sealedControl(); legacy.settings.requestTimeoutMs = 120000;
  assert.doesNotThrow(() => validateSealedControlConfiguration(legacy));
});

test('explicit trusted upload capacity is sealed, snapshotted and materialized without changing other limits', () => {
  const original = sealedControlS3(), originalReceipt = decodeControlEnvironment(controlEnvironment(original));
  for (const limit of [1, 11, 1000]) {
    const raw = structuredClone(original); raw.settings.limits.checkpointUploads = limit;
    const sealed = validateSealedControlConfiguration(raw), receipt = decodeControlEnvironment(controlEnvironment(raw));
    const config = controlConfiguration(sealed, `${CONTROL_STATE_PATH}/private/uploads`, { certificatePath: `${CONTROL_STATE_PATH}/tls/cert.pem`, keyPath: `${CONTROL_STATE_PATH}/tls/key.pem` });
    assert.equal(config.limits.checkpointUploads, limit);
    assert.notEqual(receipt.environmentDigest, originalReceipt.environmentDigest);
    assert.equal(receipt.configuration.settings.limits.checkpointUploads, limit);
    const { checkpointUploads, ...unchanged } = config.limits;
    assert.deepEqual(unchanged, original.settings.limits);
    raw.settings.limits.checkpointUploads = 999;
    assert.equal(sealed.settings.limits.checkpointUploads, checkpointUploads);
  }
});

test('malformed explicit sealed upload capacities fail before materialization', () => {
  for (const value of [undefined, null, 0, -1, 1.5, NaN, Infinity, '11', 1001]) {
    const raw = sealedControlS3(); Object.assign(raw.settings.limits, { checkpointUploads: value });
    assert.throws(() => validateSealedControlConfiguration(raw), { code: 'INVALID_LIMIT' });
  }
});

test('explicit whole-turn budget reserves parent RPC time for settlement and checkpointing', () => {
  for (const [turnTimeoutMs, requestTimeoutMs] of [[1000, 121000], [120000, 240000], [180000, 300000]]) {
    const value = sealedControl(); value.documents.workerTemplate.turnTimeoutMs = turnTimeoutMs!; value.settings.requestTimeoutMs = requestTimeoutMs!;
    assert.equal(validateSealedControlConfiguration(value).documents.workerTemplate.turnTimeoutMs, turnTimeoutMs);
  }
  for (const [turnTimeoutMs, requestTimeoutMs] of [[1000, 120999], [120000, 239999], [180000, 299999], [180000, 300001]]) {
    const value = sealedControl(); value.documents.workerTemplate.turnTimeoutMs = turnTimeoutMs!; value.settings.requestTimeoutMs = requestTimeoutMs!;
    assert.throws(() => validateSealedControlConfiguration(value), { code: 'TURN_RPC_BUDGET' });
  }
});

test('sealed control configuration validates existing contracts and fixes all trusted file and mount paths', () => {
  const raw = sealedControl(), value = validateSealedControlConfiguration(raw);
  raw.credentials.nearApiKey = 'changed-local-fixture'; raw.settings.pool.maxLive = 999;
  assert.equal(value.settings.pool.maxLive, 5); assert.equal(value.credentials.nearApiKey, 'synthetic-near-local-fixture');
  const config = controlConfiguration(value, `${CONTROL_STATE_PATH}/private/generation`, { certificatePath: `${CONTROL_STATE_PATH}/tls/cert.pem`, keyPath: `${CONTROL_STATE_PATH}/tls/key.pem` });
  assert.equal(config.port, 8443); assert.equal(config.dstackEndpoint, '/var/run/dstack.sock');
  assert(config.backup.kind !== 's3'); assert.equal(config.backup.mountPoint, CONTROL_BACKUP_MOUNT); assert.equal(config.backup.binary, '/usr/local/bin/restic');
  assert(Object.values(config.paths).every(path => path.startsWith(CONTROL_STATE_PATH + '/')));
  assert.equal(config.phala.apiKeyPath, `${CONTROL_STATE_PATH}/private/generation/phala-token`);
});

test('sealed values are removed even on failure, while the receipt binds their exact original bytes', () => {
  const env = controlEnvironment(), before = { ...env };
  const receipt = decodeControlEnvironment(env);
  const entries = [{ key: 'TEE_BOOTSTRAP_ID', value: before.TEE_BOOTSTRAP_ID }, { key: 'TEE_CONTROL_BOOTSTRAP', value: before.TEE_CONTROL_BOOTSTRAP }].sort((a,b) => a.key.localeCompare(b.key));
  assert.equal(receipt.environmentDigest, createHash('sha256').update(JSON.stringify(entries)).digest('hex'));
  assert.deepEqual(env, { RETAINED_PUBLIC_FIELD: 'public' });
  const spaced = { ...before, TEE_CONTROL_BOOTSTRAP: JSON.stringify(sealedControl(), null, 2) };
  assert.notEqual(decodeControlEnvironment(spaced).environmentDigest, receipt.environmentDigest);
  for (const encoded of ['', '{', 'x'.repeat(CONTROL_BOOTSTRAP_MAX_BYTES + 1), '{"version":1}']) {
    const invalid = { TEE_BOOTSTRAP_ID: 'synthetic-bootstrap', TEE_CONTROL_BOOTSTRAP: encoded };
    assert.throws(() => decodeControlEnvironment(invalid)); assert.deepEqual(invalid, {});
  }
});

test('explicit post-deployment restart approvals are copied and bound by the sealed environment receipt', () => {
  const raw = sealedControl(), approval = raw.documents.inferencePolicy.modelDeployments[0]!;
  approval.provenance = {
    kind: 'compose-manager', imagePolicies: approval.provenance.imagePolicies,
    composeManagerImagePolicy: { imageRepository: 'example.invalid/manager', repository: 'synthetic/manager', workflow: '.github/workflows/build.yml', commit: '3'.repeat(40) },
    configuration: { version: 1, repository: 'synthetic/compose-files', commit: '1'.repeat(40), file: 'prod/serving.yaml',
      fileSha256: '2'.repeat(64), services: ['proxy'], postDeploymentActions: [{ action: 'docker_restart', container: 'ingress' }] },
  };
  const before = controlEnvironment(raw), receipt = decodeControlEnvironment({ ...before });
  const entries = [{ key: 'TEE_BOOTSTRAP_ID', value: before.TEE_BOOTSTRAP_ID }, { key: 'TEE_CONTROL_BOOTSTRAP', value: before.TEE_CONTROL_BOOTSTRAP }].sort((a, b) => a.key.localeCompare(b.key));
  assert.equal(receipt.environmentDigest, createHash('sha256').update(JSON.stringify(entries)).digest('hex'));
  approval.provenance.configuration!.postDeploymentActions![0]!.container = 'other-container';
  assert.deepEqual(receipt.configuration.documents.inferencePolicy.modelDeployments[0]!.provenance.configuration!.postDeploymentActions,
    [{ action: 'docker_restart', container: 'ingress' }]);
  assert.notEqual(decodeControlEnvironment(controlEnvironment(raw)).environmentDigest, receipt.environmentDigest);
  Object.assign(approval.provenance.configuration!.postDeploymentActions![0]!, { wildcard: true });
  assert.throws(() => decodeControlEnvironment(controlEnvironment(raw)), { code: 'INFERENCE_POLICY' });
});

test('operator access is explicitly optional and has a fixed separate private credential path', () => {
  const raw = sealedControl(); raw.credentials.operatorToken = 'synthetic-operator-only-credential-'.repeat(2);
  const value = validateSealedControlConfiguration(raw);
  const config = controlConfiguration(value, `${CONTROL_STATE_PATH}/private/generation`, { certificatePath: `${CONTROL_STATE_PATH}/tls/cert.pem`, keyPath: `${CONTROL_STATE_PATH}/tls/key.pem` });
  assert.equal(config.operatorTokenPath, `${CONTROL_STATE_PATH}/private/generation/operator-token`);
  assert.equal(JSON.stringify(config).includes(raw.credentials.operatorToken), false);
  const old = controlConfiguration(validateSealedControlConfiguration(sealedControl()), `${CONTROL_STATE_PATH}/private/old`, { certificatePath: `${CONTROL_STATE_PATH}/tls/cert.pem`, keyPath: `${CONTROL_STATE_PATH}/tls/key.pem` });
  assert.equal(Object.hasOwn(old, 'operatorTokenPath'), false);
  config.operatorTokenPath = `${CONTROL_STATE_PATH}/packages/operator-token`;
  assert.throws(() => validateControlConfiguration(config, `${CONTROL_STATE_PATH}/private/generation/control.json`), { code: 'CONTROL_PATH' });
});

test('operator credential cannot reuse tenant or service credentials, or an ambient credential reference', () => {
  for (const field of ['tenant', 'phala', 'near', 'market', 'github', 's3'] as const) {
    const raw = sealedControlS3(), token = 'synthetic-shared-credential-forbidden-'.repeat(2);
    raw.credentials.operatorToken = token;
    if (field === 'tenant') raw.documents.tenants.tenants[0]!.token = token;
    else if (field === 'phala') raw.credentials.phalaApiKey = token;
    else if (field === 'near') raw.credentials.nearApiKey = token;
    else if (field === 'market') raw.credentials.marketToken = token;
    else if (field === 'github') raw.credentials.githubProvenanceToken = token;
    else raw.credentials.backupS3!.AWS_SECRET_ACCESS_KEY = token;
    assert.throws(() => validateSealedControlConfiguration(raw), { code: 'OPERATOR_CONFIG' });
  }
  for (const token of ['', 'short', '${OPERATOR_TOKEN}', 'x'.repeat(257), 'x'.repeat(50) + '\n']) {
    const raw = sealedControl(); raw.credentials.operatorToken = token;
    assert.throws(() => validateSealedControlConfiguration(raw), { code: 'OPERATOR_CONFIG' });
  }
});

test('GitHub provenance authentication remains an optional separate trusted credential', () => {
  const raw = sealedControl(); raw.credentials.githubProvenanceToken = 'synthetic-provenance-credential-only';
  const value = validateSealedControlConfiguration(raw);
  const config = controlConfiguration(value, `${CONTROL_STATE_PATH}/private/generation`, { certificatePath: `${CONTROL_STATE_PATH}/tls/cert.pem`, keyPath: `${CONTROL_STATE_PATH}/tls/key.pem` });
  assert.equal(config.inference.githubProvenanceTokenPath, `${CONTROL_STATE_PATH}/private/generation/github-provenance-token`);
  assert.equal(JSON.stringify(config).includes(raw.credentials.githubProvenanceToken), false);
  assert.equal(JSON.stringify(value.documents).includes(raw.credentials.githubProvenanceToken), false);
  assert.equal(Object.hasOwn(controlConfiguration(sealedControl(), `${CONTROL_STATE_PATH}/private/old`, { certificatePath: `${CONTROL_STATE_PATH}/tls/cert.pem`, keyPath: `${CONTROL_STATE_PATH}/tls/key.pem` }).inference, 'githubProvenanceTokenPath'), false);
  for (const token of ['', 'short', 'x'.repeat(1025), 'x'.repeat(8) + '\n', 'x'.repeat(8) + ' ', 'x'.repeat(8) + '\u007f', 'é'.repeat(8)]) {
    raw.credentials.githubProvenanceToken = token;
    assert.throws(() => validateSealedControlConfiguration(raw), { code: 'CONTROL_SECRET' });
  }
  Object.assign(raw.credentials, { githubProvenanceToken: null });
  assert.throws(() => validateSealedControlConfiguration(raw), { code: 'CONTROL_SECRET' });
});

test('explicit S3 control configuration fixes the private credentials file and preserves KMS epochs', () => {
  const raw = sealedControlS3(); raw.settings.backup.rootEpoch = 5; raw.settings.backup.appEpoch = 7;
  const value = validateSealedControlConfiguration(raw);
  const config = controlConfiguration(value, `${CONTROL_STATE_PATH}/private/generation`, { certificatePath: `${CONTROL_STATE_PATH}/tls/cert.pem`, keyPath: `${CONTROL_STATE_PATH}/tls/key.pem` });
  assert.equal(config.backup.kind, 's3'); assert(config.backup.kind === 's3');
  assert.equal(config.backup.credentialsPath, `${CONTROL_STATE_PATH}/private/generation/backup-s3.json`);
  assert.equal(config.backup.endpoint, 'https://s3.synthetic.example'); assert.equal(config.backup.region, 'us-east-1');
  assert.equal(config.backup.rootEpoch, 5); assert.equal(config.backup.appEpoch, 7);
  assert.equal(Object.hasOwn(config.backup, 'root'), false); assert.equal(Object.hasOwn(config.backup, 'mountPoint'), false);
  config.backup.credentialsPath = `${CONTROL_STATE_PATH}/packages/agent-readable-credentials.json`;
  assert.throws(() => validateControlConfiguration(config, `${CONTROL_STATE_PATH}/private/generation/control.json`), { code: 'CONTROL_PATH' });
});

test('S3 is never inferred from credentials or allowed to hide filesystem or ambient-credential settings', () => {
  for (const change of [
    (value: SealedControlConfiguration) => { delete value.credentials.backupS3; },
    (value: SealedControlConfiguration) => { Object.assign(value.credentials.backupS3!, { AWS_PROFILE: 'ambient' }); },
    (value: SealedControlConfiguration) => { value.credentials.backupS3!.AWS_SECRET_ACCESS_KEY = ''; },
    (value: SealedControlConfiguration) => { Object.assign(value.settings.backup, { credentialsPath: '/tmp/other.json' }); },
    (value: SealedControlConfiguration) => { Object.assign(value.settings.backup, { mountPoint: '/tmp/substitute' }); },
    (value: SealedControlConfiguration) => { Object.assign(value.settings.backup, { endpoint: 'https://user:password@s3.synthetic.example' }); },
    (value: SealedControlConfiguration) => { Object.assign(value.settings.backup, { prefix: '../other-tenant' }); },
    (value: SealedControlConfiguration) => { Object.assign(value.settings.backup, { maxPages: 10001 }); },
    (value: SealedControlConfiguration) => { Object.assign(value.settings.backup, { kind: 'unknown' }); },
  ]) { const value = sealedControlS3(); change(value); assert.throws(() => validateSealedControlConfiguration(value)); }
  const directory = sealedControl(); directory.credentials.backupS3 = sealedControlS3().credentials.backupS3!;
  assert.throws(() => validateSealedControlConfiguration(directory));
});

for (const [name, change] of [
  ['different root pin', (v: SealedControlConfiguration) => { v.tlsRootSpkiSha256 = 'ff'.repeat(32); }],
  ['different KMS public key', (v: SealedControlConfiguration) => { v.documents.release.keyProviderId = 'dd'.repeat(32); }],
  ['unbounded readiness timeout', (v: SealedControlConfiguration) => { v.settings.readiness.evidenceTimeoutMs = 120001; }],
  ['unbounded inventory timeout', (v: SealedControlConfiguration) => { v.settings.phala.inventory.timeoutMs = 120001; }],
  ['missing inference concurrency', (v: SealedControlConfiguration) => { delete v.documents.inferencePolicy.limits.maxConcurrentRequests; }],
  ['incompatible model context', (v: SealedControlConfiguration) => { v.documents.workerTemplate.modelProfiles.confidential!.contextTokens = 8193; }],
  ['different runtime release', (v: SealedControlConfiguration) => { v.documents.release.imageDigest = `sha256:${'99'.repeat(32)}`; }],
  ['hidden private path override', (v: SealedControlConfiguration) => { Object.assign(v.settings.phala, { apiKeyPath: '/tmp/other' }); }],
  ['hidden backup path override', (v: SealedControlConfiguration) => { Object.assign(v.settings.backup, { root: '/tmp/pretend-backup' }); }],
  ['malformed tenant token', (v: SealedControlConfiguration) => { v.documents.tenants.tenants[0]!.token = 'short'; }],
  ['public verifier', (v: SealedControlConfiguration) => { v.settings.readiness.verifierOrigin = 'https://other.example'; }],
  ['credential newline', (v: SealedControlConfiguration) => { v.credentials.phalaApiKey += '\n'; }],
  ['extra worker environment', (v: SealedControlConfiguration) => { v.documents.phalaTemplate.environmentKeys = ['TEE_BOOTSTRAP_ID','TEE_WORKER_BOOTSTRAP','UNREVIEWED']; }],
  ['different measured manifest', (v: SealedControlConfiguration) => { v.documents.phalaTemplate.appCompose!.public_logs = true; }],
] as const) test(`control envelope rejects ${name} without side effects`, () => {
  const value = sealedControl(); change(value); assert.throws(() => validateSealedControlConfiguration(value));
});
