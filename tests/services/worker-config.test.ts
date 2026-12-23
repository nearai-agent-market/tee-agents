import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { validateWorkerBootstrapConfiguration, validateWorkerTemplate, workerEnvironmentDigest } from '../../src/services/worker-config.ts';

function template() {
  const policy = { releases: [{ appId: 'aa'.repeat(20), composeHash: 'bb'.repeat(32), osImageHash: 'cc'.repeat(32), keyProviderId: 'dd'.repeat(32), minimumAppEpoch: 0 }], expectedInstanceId: 'ee'.repeat(20), allowedAdvisoryIds: [] as string[] };
  const destination = () => ({ origin: 'https://control.example', verifierOrigin: 'http://127.0.0.1:8080', policy: structuredClone(policy) });
  return {
    image: `registry.example/runtime@sha256:${'ab'.repeat(32)}`, imageDigest: `sha256:${'ab'.repeat(32)}`, port: 8443, gatewayDomain: 'gateway.example', tlsRootSpkiSha256: 'ff'.repeat(32), dstackEndpoint: '/var/run/dstack.sock',
    modelProfiles: { confidential: { model: 'approved/model', contextTokens: 32768, outputTokens: 4096 } },
    connections: { authority: destination(), packages: destination(), storage: destination(), gateway: destination() }, requestTimeoutMs: 120000,
  };
}
type Fixture = ReturnType<typeof template>;
test('legacy worker normalization and sealed environment digest remain byte-for-byte unchanged', () => {
  const approved = validateWorkerTemplate(template());
  assert.equal(Object.hasOwn(approved, 'turnTimeoutMs'), false);
  assert.equal(createHash('sha256').update(JSON.stringify(approved)).digest('hex'), 'ba47c1ee4d09c39c6819395ca8f05fdc22de6c562f7b349b4772d74081667de4');
  assert.equal(workerEnvironmentDigest('legacy-bootstrap', JSON.stringify({ ...approved, workerId: 'worker-id' })), 'b56f0562f5c43447b912a62640b504074366a04676a1d4388564a12decd93b64');
});

test('whole-turn timeout is an optional bounded trusted field, independent of listener body timeout', () => {
  for (const turnTimeoutMs of [1000, 120000, 180000]) {
    const raw = { ...template(), requestTimeoutMs: 1000, turnTimeoutMs };
    assert.equal(validateWorkerTemplate(raw).turnTimeoutMs, turnTimeoutMs);
    assert.equal(validateWorkerBootstrapConfiguration({ ...raw, workerId: 'worker-id' }).turnTimeoutMs, turnTimeoutMs);
  }
  for (const turnTimeoutMs of [null, '180000', 0, 999, 180001, 1500.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    const raw = { ...template(), turnTimeoutMs };
    assert.throws(() => validateWorkerTemplate(raw), { code: 'TURN_TIMEOUT_CONFIG' });
    assert.throws(() => validateWorkerBootstrapConfiguration({ ...raw, workerId: 'worker-id' }), { code: 'TURN_TIMEOUT_CONFIG' });
  }
  const raw = template();
  Object.assign(raw.modelProfiles.confidential, { turnTimeoutMs: 180000 });
  assert.throws(() => validateWorkerTemplate(raw), { code: 'BOOTSTRAP_CONFIG' });
});

test('environment receipt changes for exact byte changes and rejects missing or oversized input', () => {
  const original = workerEnvironmentDigest('receipt', '{"setting":1}');
  assert.equal(original, '24554f8c89ad8d9848453031451a26aef7d17ee254f5c91088e92fec55a558f2');
  assert.notEqual(original, workerEnvironmentDigest('another-receipt', '{"setting":1}'));
  assert.notEqual(original, workerEnvironmentDigest('receipt', '{"setting": 1}'));
  assert.notEqual(original, workerEnvironmentDigest('receipt', '{"setting":2}'));
  assert.throws(() => workerEnvironmentDigest('receipt', ''));
  assert.throws(() => workerEnvironmentDigest('receipt', 'x'.repeat(1024 * 1024 + 1)));
});
test('one pure validator accepts measured local verification and detaches both controller and guest configuration', () => {
  const raw = template(), approved = validateWorkerTemplate(raw);
  assert.equal(approved.connections.authority.verifierOrigin, 'http://127.0.0.1:8080');
  assert.equal(approved.connections.authority.policy.expectedInstanceId, 'ee'.repeat(20));
  raw.modelProfiles.confidential.model = 'changed'; raw.connections.authority.policy.releases[0]!.appId = '11'.repeat(20);
  assert.equal(approved.modelProfiles.confidential!.model, 'approved/model');
  assert.equal(approved.connections.authority.policy.releases[0]!.appId, 'aa'.repeat(20));
  const guest = validateWorkerBootstrapConfiguration({ ...template(), workerId: 'worker-id' }); assert.equal(guest.workerId, 'worker-id');
  assert.throws(() => validateWorkerTemplate({ ...template(), workerId: 'unexpected-worker' }));
  assert.throws(() => validateWorkerBootstrapConfiguration(template()));
  for (const verifierOrigin of ['https://verifier.example', 'http://localhost:8080', 'http://dstack-verifier:8080']) {
    const config = template(); config.connections.authority.verifierOrigin = verifierOrigin; assert.doesNotThrow(() => validateWorkerTemplate(config));
  }
  const derProvider = template();
  // dstack KMS identifiers contain the complete P-256 DER SPKI, not a 32-byte digest.
  for (const connection of Object.values(derProvider.connections)) connection.policy.releases[0]!.keyProviderId = 'ab'.repeat(91);
  assert.equal(validateWorkerTemplate(derProvider).connections.authority.policy.releases[0]!.keyProviderId.length, 182);
});

for (const [name, change] of [
  ['mutable image tag', (raw: Fixture) => { raw.image = 'registry.example/runtime:latest'; }],
  ['image/digest mismatch', (raw: Fixture) => { raw.imageDigest = `sha256:${'11'.repeat(32)}`; }],
  ['alternate dstack endpoint', (raw: Fixture) => { raw.dstackEndpoint = '/tmp/other.sock'; }],
  ['relay port collision', (raw: Fixture) => { raw.port = 4301; }],
  ['privileged public port', (raw: Fixture) => { raw.port = 443; }],
  ['listener outside measured gateway policy', (raw: Fixture) => { raw.port = 9443; }],
  ['invalid CA root pin', (raw: Fixture) => { raw.tlsRootSpkiSha256 = 'not-a-digest'; }],
  ['wildcard gateway domain', (raw: Fixture) => { raw.gatewayDomain = '*.gateway.example'; }],
  ['empty gateway label', (raw: Fixture) => { raw.gatewayDomain = 'gateway..example'; }],
  ['empty profile map', (raw: Fixture) => { raw.modelProfiles = {} as Fixture['modelProfiles']; }],
  ['unsafe model identifier', (raw: Fixture) => { raw.modelProfiles.confidential.model = '../model?token=private'; }],
  ['unbounded context', (raw: Fixture) => { raw.modelProfiles.confidential.contextTokens = Number.MAX_SAFE_INTEGER; }],
  ['output exceeds context', (raw: Fixture) => { raw.modelProfiles.confidential.outputTokens = 32769; }],
  ['plaintext upstream', (raw: Fixture) => { raw.connections.authority.origin = 'http://control.example'; }],
  ['credential-bearing upstream', (raw: Fixture) => { raw.connections.authority.origin = 'https://user:private@control.example'; }],
  ['upstream path', (raw: Fixture) => { raw.connections.authority.origin = 'https://control.example/private'; }],
  ['remote plaintext verifier', (raw: Fixture) => { raw.connections.authority.verifierOrigin = 'http://remote.example'; }],
  ['verifier path', (raw: Fixture) => { raw.connections.authority.verifierOrigin = 'https://verifier.example/verify'; }],
  ['unbounded server timeout', (raw: Fixture) => { raw.requestTimeoutMs = Number.MAX_SAFE_INTEGER; }],
  ['different upstream instance', (raw: Fixture) => { raw.connections.storage.policy.expectedInstanceId = '11'.repeat(20); }],
  ['unreviewed empty releases', (raw: Fixture) => { raw.connections.packages.policy.releases = []; }],
  ['malformed measurement', (raw: Fixture) => { raw.connections.gateway.policy.releases[0]!.osImageHash = 'not-reviewed'; }],
  ['unbounded release epoch', (raw: Fixture) => { raw.connections.gateway.policy.releases[0]!.minimumAppEpoch = Number.MAX_SAFE_INTEGER; }],
] as const) test(`rejects ${name} before any deployment or guest side effect`, () => {
  const raw = template(); change(raw);
  assert.throws(() => validateWorkerTemplate(raw));
  assert.throws(() => validateWorkerBootstrapConfiguration({ ...raw, workerId: 'worker' }));
});

test('rejects unknown keys, supplied supervisor identity, missing scopes and unbounded transport data', () => {
  // Generate an ephemeral in-memory key so rejection coverage needs no committed private-key fixture.
  const privateKey = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });
  const raw = template();
  const altered = (value: object) => ({ ...raw, connections: { ...raw.connections, authority: { ...raw.connections.authority, ...value } } });
  for (const value of [{ clientIdentity: { cert: 'supplied', key: 'secret' } }, { signal: {} }, { requestTimeoutMs: 0 }, { identityLifetimeMs: 300001 }, { evidenceTimeoutMs: 120001 }, { maxResponseBytes: 2 ** 30 }, { ca: privateKey }, { ca: '-----BEGIN CERTIFICATE-----\nbad\n-----END CERTIFICATE-----' }, { policy: { ...raw.connections.authority.policy, expectedInstanceId: undefined } }]) assert.throws(() => validateWorkerTemplate(altered(value)));
  assert.throws(() => validateWorkerTemplate({ ...raw, providerKey: 'secret' }));
  assert.throws(() => validateWorkerTemplate({ ...raw, connections: { authority: raw.connections.authority } }));
  assert.throws(() => validateWorkerTemplate({ ...raw, modelProfiles: { confidential: { ...raw.modelProfiles.confidential, apiKey: 'secret' } } }));
  assert.throws(() => validateWorkerTemplate({ ...raw, connections: { ...raw.connections, authority: { ...raw.connections.authority, policy: { ...raw.connections.authority.policy, extraReleaseOverride: true } } } }));
});


// Generated by gstack ship coverage audit.
// Value: protects=explicit control-renewal policy survives worker template and guest validation;
// fails_when=renewal is stripped or nonboolean configuration is accepted;
// why_new=existing configuration fixtures omit the renewal field; seam=none;
// no_claim=live sealed deployment or attestation acceptance.
test('all control destinations preserve explicit renewal booleans and reject malformed renewal options', () => {
  for (const field of ['authority', 'packages', 'storage', 'gateway'] as const) {
    for (const enabled of [true, false]) {
      const raw = template(); Object.assign(raw.connections[field], { renewControlIdentity: enabled });
      assert.equal(validateWorkerTemplate(raw).connections[field].renewControlIdentity, enabled);
      assert.equal(validateWorkerBootstrapConfiguration({ ...raw, workerId: 'worker-id' }).connections[field].renewControlIdentity, enabled);
    }
    for (const value of [null, 0, 1, 'true', {}, []]) {
      const raw = template(); Object.assign(raw.connections[field], { renewControlIdentity: value });
      assert.throws(() => validateWorkerTemplate(raw), { code: 'BOOTSTRAP_CONFIG' });
      assert.throws(() => validateWorkerBootstrapConfiguration({ ...raw, workerId: 'worker-id' }), { code: 'BOOTSTRAP_CONFIG' });
    }
  }
});
