import assert from 'node:assert/strict';
import test from 'node:test';
import { validateControlConfiguration, type ControlConfiguration } from '../../src/services/control-config.ts';

/** Structure-only synthetic configuration. These paths and pins are not deployment approvals. */
function config(): ControlConfiguration {
  return {
    version: 1, port: 4400, certificatePath: '/private/control.crt', privateKeyPath: '/private/control.key', tenantCredentialsPath: '/private/tenants.json', dstackEndpoint: '/var/run/dstack.sock',
    paths: { state: '/data/state', authority: '/data/authority', packages: '/data/packages', content: '/data/content', checkpoints: '/data/checkpoints', transferStaging: '/data/transfers', gateway: '/data/gateway', provisionJournal: '/data/provision', bootstrapJournal: '/data/bootstrap' },
    releasePath: '/private/release.json', readiness: { verifierOrigin: 'http://verifier:8080', caPath: '/private/ca.pem', evidenceTimeoutMs: 30000, healthTimeoutMs: 5000, readyLifetimeMs: 120000 },
    phala: { apiKeyPath: '/private/phala.key', workspace: 'explicit-workspace', templatePath: '/private/phala-template.json', routing: { kind: 'gateway-passthrough', gatewayDomains: ['example.test'], guestPort: 4300 }, apiTimeoutMs: 30000, provisionTimeoutMs: 60000, inventory: {} },
    bootstrap: { templatePath: '/private/worker-template.json', pinnedKmsSigningKey: '02' + 'a'.repeat(64), keyEvidence: 'timestamp-v1', timeoutMs: 60000 }, pool: { maxLive: 5, desiredReady: 1 },
    backup: { root: '/backup/threads', mountPoint: '/backup', rootEpoch: 0, appEpoch: 0, binary: '/usr/bin/restic', timeoutMs: 300000, maxParallel: 4 },
    inference: { apiKeyPath: '/private/near.key', policyPath: '/private/inference-policy.json' },
    market: { tokenPath: '/private/market.key', policyPath: '/private/assignments.json', limits: { maxArtifactBytes: 131072, maxReportBytes: 131072, operationTimeoutMs: 60000, maxConcurrentOperations: 8, maxDiscoveryPages: 5 }, uploadOrigins: ['https://uploads.example.test'], downloadOrigins: ['https://market.near.ai'] },
    limits: { contentBytes: 4194304, gatewayRecordBytes: 1048576, gatewayThreadBytes: 16777216, checkpoint: { maxFiles: 20000, maxBytes: 1073741824, maxFileBytes: 268435456, maxDepth: 32, maxManifestBytes: 8388608 } },
    schedulerIntervalMs: 1000, idleTimeoutMs: 600000, requestTimeoutMs: 300000, shutdownTimeoutMs: 30000,
  };
}
test('explicit control config accepts the measured local verifier and snapshots all policy fields', () => {
  const raw = config(); const validated = validateControlConfiguration(raw, '/private/control.json');
  raw.pool.maxLive = 999; assert.equal(validated.pool.maxLive, 5);
  assert.equal(validated.readiness.verifierOrigin, 'http://verifier:8080');
  assert.equal(validated.pool.discoveryTimeoutMs, 121000);
  const legacy = config(); legacy.bootstrap.keyEvidence = 'legacy-pinned-root';
  assert.equal(validateControlConfiguration(legacy, '/private/control.json').bootstrap.keyEvidence, 'legacy-pinned-root');
});

test('control discovery budget covers bootstrap and both management stages before startup', () => {
  const raw = config(); raw.bootstrap.timeoutMs = 300000;
  assert.equal(validateControlConfiguration(raw, '/private/control.json').pool.discoveryTimeoutMs, 361000);
  raw.pool.discoveryTimeoutMs = 360000;
  assert.throws(() => validateControlConfiguration(raw, '/private/control.json'), { code: 'CONTROL_DISCOVERY_BUDGET' });
  raw.pool.discoveryTimeoutMs = 361000;
  assert.equal(validateControlConfiguration(raw, '/private/control.json').pool.discoveryTimeoutMs, 361000);
  raw.pool.discoveryTimeoutMs = 3600000;
  assert.equal(validateControlConfiguration(raw, '/private/control.json').pool.discoveryTimeoutMs, 3600000);
  for (const change of [
    (value: ControlConfiguration) => { value.pool.discoveryTimeoutMs = 3600001; },
    (value: ControlConfiguration) => { value.pool.discoveryTimeoutMs = Number.MAX_SAFE_INTEGER; },
    (value: ControlConfiguration) => { value.pool.discoveryTimeoutMs = 1.5; },
    (value: ControlConfiguration) => { value.bootstrap.timeoutMs = 300001; },
    (value: ControlConfiguration) => { value.phala.apiTimeoutMs = 120001; },
  ]) { const invalid = config(); change(invalid); assert.throws(() => validateControlConfiguration(invalid, '/private/control.json')); }
});

test('missing policies, credential paths under agent data, overlapping roots and remote plaintext verifier are rejected before startup', () => {
  for (const change of [
    (value: ControlConfiguration) => { delete (value.bootstrap as Partial<typeof value.bootstrap>).keyEvidence; },
    (value: ControlConfiguration) => { value.phala.apiKeyPath = '/data/packages/source/key'; },
    (value: ControlConfiguration) => { value.privateKeyPath = '/data/checkpoints/tls.key'; },
    (value: ControlConfiguration) => { value.operatorTokenPath = '/data/packages/operator-token'; },
    (value: ControlConfiguration) => { value.inference.githubProvenanceTokenPath = '/data/packages/github-token'; },
    (value: ControlConfiguration) => { value.paths.transferStaging = '/data/checkpoints/staging'; },
    (value: ControlConfiguration) => { assert(value.backup.kind !== 's3'); value.backup.root = '/data/checkpoints'; },
    (value: ControlConfiguration) => { value.backup.rootEpoch = -1; },
    (value: ControlConfiguration) => { value.readiness.verifierOrigin = 'http://untrusted.example'; },
    (value: ControlConfiguration) => { value.pool.desiredReady = 6; },
    (value: ControlConfiguration) => { value.limits.gatewayRecordBytes = 10; },
  ]) {
    const raw = config(); change(raw); assert.throws(() => validateControlConfiguration(raw, '/private/control.json'));
  }
  assert.throws(() => validateControlConfiguration(config(), '/data/content/config.json'), { code: 'CONTROL_PATH' });
  assert.throws(() => validateControlConfiguration({ ...config(), fallback: 'allow' }, '/private/control.json'), { code: 'CONTROL_CONFIG' });
});

test('optional GitHub provenance credential requires a private canonical control path', () => {
  const raw = config(); raw.inference.githubProvenanceTokenPath = '/private/github-provenance-token';
  assert.equal(validateControlConfiguration(raw, '/private/control.json').inference.githubProvenanceTokenPath, '/private/github-provenance-token');
  for (const path of ['relative-token', '/data/content/token', '/data/gateway/token', '/private/../token']) {
    raw.inference.githubProvenanceTokenPath = path;
    assert.throws(() => validateControlConfiguration(raw, '/private/control.json'), { code: 'CONTROL_PATH' });
  }
});

test('manual control upload capacity is explicit, bounded and absent by default', () => {
  const legacy = config(), baseline = validateControlConfiguration(legacy, '/private/control.json');
  assert.equal(Object.hasOwn(baseline.limits, 'checkpointUploads'), false);
  for (const limit of [1, 11, 1000]) {
    const raw = config(); raw.limits.checkpointUploads = limit;
    const validated = validateControlConfiguration(raw, '/private/control.json');
    assert.equal(validated.limits.checkpointUploads, limit);
    delete validated.limits.checkpointUploads;
    assert.deepEqual(validated, baseline);
  }
  for (const value of [undefined, null, 0, -1, 1.5, NaN, Infinity, '11', 1001]) {
    const raw = config(); Object.assign(raw.limits, { checkpointUploads: value });
    assert.throws(() => validateControlConfiguration(raw, '/private/control.json'), { code: 'INVALID_LIMIT' });
  }
});
