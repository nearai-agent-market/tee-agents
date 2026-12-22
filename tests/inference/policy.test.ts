import assert from 'node:assert/strict';
import test from 'node:test';
import { getSdkError, type ComposeManagerAction, type MeasuredDeployment } from '@nearai/inference-sdk/node';
import { nearClientOptions, NEAR_CHAT_ENDPOINT } from '../../src/inference/near-client.ts';
import { matchDeployment, validatePolicy } from '../../src/inference/policy.ts';
import type { ComposeManagerConfiguration } from '../../src/inference/types.ts';
import { policy } from './fixtures.ts';

test('missing approval, provenance and resource limits fail closed', () => {
  for (const invalid of [{}, { ...policy(), gatewayDeployments: [] }, { ...policy(), modelDeployments: [] }, { ...policy(), limits: {} }]) assert.throws(() => validatePolicy(invalid), { code: 'INFERENCE_POLICY' });
  const noMeasurements = policy(); noMeasurements.gatewayDeployments[0]!.measurements = {};
  assert.throws(() => validatePolicy(noMeasurements), { code: 'INFERENCE_POLICY' });
  const noProvenance = policy(); noProvenance.modelDeployments[0]!.provenance.imagePolicies = {};
  assert.throws(() => validatePolicy(noProvenance), { code: 'INFERENCE_POLICY' });
  const mutableBuild = policy(); mutableBuild.modelDeployments[0]!.provenance.imagePolicies['example.invalid/model']!.commit = 'main';
  assert.throws(() => validatePolicy(mutableBuild), { code: 'INFERENCE_POLICY' });
});

test('approved measurements require an exact measured configuration', () => {
  const p = policy(); const approval = p.gatewayDeployments[0]!;
  const deployment = { appCompose: approval.appCompose, runtimeMeasurements: { ...approval.measurements } };
  assert.equal(matchDeployment(p.gatewayDeployments, deployment), approval);
  assert.throws(() => matchDeployment(p.gatewayDeployments, { ...deployment, appCompose: '{"synthetic":"different"}' }), { code: 'INFERENCE_POLICY' });
  assert.throws(() => matchDeployment(p.gatewayDeployments, { ...deployment, runtimeMeasurements: { osImageHash: '0'.repeat(64), composeHash: 'b'.repeat(64) } }), { code: 'INFERENCE_POLICY' });
  assert.throws(() => matchDeployment(p.gatewayDeployments, { ...deployment, runtimeMeasurements: { ...deployment.runtimeMeasurements, snpLaunchMeasurement: '0'.repeat(96) } }), { code: 'INFERENCE_POLICY' });
});

test('official SDK options cannot disable the required protection gates', async () => {
  const p = policy(); const options = nearClientOptions(p, 'synthetic-sdk-fixture-key');
  assert.equal(options.baseUrl, 'https://cloud-api.near.ai/v1/');
  assert.equal(NEAR_CHAT_ENDPOINT, 'https://cloud-api.near.ai/v1/chat/completions');
  assert.equal(options.e2ee, true); assert.equal(options.e2eeVersion, 4);
  assert.equal(options.gatewayVerification?.includeSpkiFingerprint, true);
  assert.deepEqual(options.gatewayVerification?.policy?.acceptedTcbStatuses, ['UpToDate']);
  assert.deepEqual(options.modelVerification?.policy, { acceptedTcbStatuses: ['UpToDate'], gpuEvidence: 'required' });
  assert.equal(options.maxRetries, 0); assert.equal(options.attestationCacheTimeToLiveMs, 0);
  assert.equal(options.modelKeyMode, undefined);
  assert.throws(() => nearClientOptions(p, ''), { code: 'INFERENCE_POLICY' });
  // Both callbacks reject unapproved deployment/model before any provenance I/O.
  await assert.rejects(async () => options.gatewayVerification!.verifiers!.deployment!({ appCompose: '{}', runtimeMeasurements: {} }), { code: 'INFERENCE_POLICY' });
  await assert.rejects(async () => options.deploymentPolicy!({ model: 'synthetic/not-approved', deployment: { appCompose: '{}', runtimeMeasurements: {} } }), { code: 'INFERENCE_MODEL' });
});

function managerFixture() {
  const p = policy(), approval = p.modelDeployments[0]!;
  const configuration: ComposeManagerConfiguration = {
    version: 1, repository: 'synthetic/compose-files', commit: '1'.repeat(40),
    file: 'prod/serving.yaml', fileSha256: '2'.repeat(64), services: ['proxy', 'model'],
  };
  approval.provenance = {
    kind: 'compose-manager', imagePolicies: approval.provenance.imagePolicies,
    composeManagerImagePolicy: { imageRepository: 'example.invalid/manager', repository: 'synthetic/manager', workflow: '.github/workflows/build.yml', commit: '3'.repeat(40) },
    configuration,
  };
  const up: ComposeManagerAction = {
    action: 'compose_up', timestamp: '2026-01-01T00:00:00Z', commit: configuration.commit,
    file: configuration.file, file_sha256: configuration.fileSha256, services: [...configuration.services],
  };
  // Synthetic SDK output tests only our comparison; this is not hardware evidence.
  const measured: MeasuredDeployment = {
    appCompose: approval.appCompose, runtimeMeasurements: { ...approval.measurements },
    composeManager: { actions: [{ action: 'compose_manager_started', timestamp: '2025-12-31T23:59:59Z', image: 'example.invalid/manager@sha256:' + '4'.repeat(64) }, up], tcbStatus: 'UpToDate', advisoryIds: [], runtimeMeasurements: { ...approval.measurements } },
  };
  return { p, approval, configuration, measured, up };
}

test('dynamic configuration requires an explicit bounded versioned scope and consistent aliases', () => {
  const { p } = managerFixture();
  const changes: Record<string, unknown>[] = [
    { version: 2 }, { extra: 'ignored-typo' }, { repository: '../compose' }, { repository: 'synthetic/compose/extra' },
    { commit: 'main' }, { fileSha256: 'abc' }, { file: '../serving.yaml' }, { file: '/prod/serving.yaml' },
    { file: 'prod//serving.yaml' }, { services: [] }, { services: ['proxy', 'proxy'] },
    { services: Array.from({ length: 257 }, (_, i) => `service-${i}`) }, { services: ['proxy\nmodel'] },
  ];
  for (const change of changes) {
    const invalid = structuredClone(p); Object.assign(invalid.modelDeployments[0]!.provenance.configuration!, change);
    assert.throws(() => validatePolicy(invalid), { code: 'INFERENCE_POLICY' });
  }
  const missing = structuredClone(p); delete missing.modelDeployments[0]!.provenance.configuration;
  assert.throws(() => validatePolicy(missing), { code: 'INFERENCE_POLICY' });
  for (const aliases of [{ composeRepository: 'other/compose' }, { composeFile: 'prod/other.yaml' }]) {
    const invalid = structuredClone(p); Object.assign(invalid.modelDeployments[0]!.provenance, aliases);
    assert.throws(() => validatePolicy(invalid), { code: 'INFERENCE_POLICY' });
  }
  p.modelDeployments[0]!.provenance.composeRepository = 'synthetic/compose-files';
  p.modelDeployments[0]!.provenance.composeFile = 'prod/serving.yaml';
  const snapshot = validatePolicy(p);
  p.modelDeployments[0]!.provenance.configuration!.services.push('later-mutation');
  assert.deepEqual(snapshot.modelDeployments[0]!.provenance.configuration!.services, ['proxy', 'model']);
});

test('authenticated latest configuration must match commit, file, digest and exact service set', () => {
  const { p, approval, measured } = managerFixture();
  validatePolicy(p);
  assert.equal(matchDeployment(p.modelDeployments, measured), approval);
  const reordered = structuredClone(measured); reordered.composeManager!.actions.at(-1)!.services = ['model', 'proxy'];
  assert.equal(matchDeployment(p.modelDeployments, reordered), approval);
  for (const change of [
    { commit: '5'.repeat(40) }, { file: 'prod/other.yaml' }, { file_sha256: '6'.repeat(64) },
    { services: ['proxy'] }, { services: ['proxy', 'model', 'extra'] }, { services: ['proxy', 'proxy'] },
    { services: [] }, { services: undefined },
  ]) {
    const changed = structuredClone(measured); Object.assign(changed.composeManager!.actions.at(-1)!, change);
    assert.throws(() => matchDeployment(p.modelDeployments, changed), { code: 'INFERENCE_POLICY' });
  }
  const { composeManager: _, ...absent } = measured;
  assert.throws(() => matchDeployment(p.modelDeployments, absent), { code: 'INFERENCE_POLICY' });
  const empty = { ...measured, composeManager: { ...measured.composeManager!, actions: [] } };
  assert.throws(() => matchDeployment(p.modelDeployments, empty), { code: 'INFERENCE_POLICY' });
});

test('an older approved action cannot hide a later configuration, down or unknown mutation', () => {
  const { p, measured, up } = managerFixture();
  const laterActions: ComposeManagerAction[] = [
    Object.assign(structuredClone(up), { commit: '5'.repeat(40) }),
    // An earlier timestamp cannot overrule the authenticated array order.
    Object.assign(structuredClone(up), { file: 'other/workload.yaml', timestamp: '2020-01-01T00:00:00Z' }),
    { action: 'compose_down', timestamp: up.timestamp, file: 'prod/serving.yaml' },
    { action: 'unknown_mutation', timestamp: up.timestamp },
  ];
  for (const later of laterActions) {
    const changed = { ...measured, composeManager: { ...measured.composeManager!, actions: [...measured.composeManager!.actions, later] } };
    assert.throws(() => matchDeployment(p.modelDeployments, changed), { code: 'INFERENCE_POLICY' });
  }
  const staged = { ...measured, composeManager: { ...measured.composeManager!, actions: [...measured.composeManager!.actions, { action: 'compose_stage', timestamp: up.timestamp, file: 'next.yaml' }] } };
  assert.equal(matchDeployment(p.modelDeployments, staged), p.modelDeployments[0]);
});

test('rollover approvals with identical boot measurements select the matching dynamic scope', () => {
  const { p, measured, approval } = managerFixture();
  const older = structuredClone(approval); older.provenance.configuration!.commit = '7'.repeat(40);
  p.modelDeployments.unshift(older);
  assert.equal(matchDeployment(p.modelDeployments, measured), approval);
  const bootOnly = structuredClone(approval); bootOnly.provenance = { kind: 'images', imagePolicies: approval.provenance.imagePolicies };
  assert.throws(() => matchDeployment([bootOnly], measured), { code: 'INFERENCE_POLICY' });
  bootOnly.provenance.configuration = approval.provenance.configuration!;
  const invalid = policy(); invalid.modelDeployments = [bootOnly];
  assert.throws(() => validatePolicy(invalid), { code: 'INFERENCE_POLICY' });
});

test('SDK deployment callback rejects dynamic scope drift before provenance network requests', async t => {
  const { p, measured } = managerFixture();
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected provenance I/O'); });
  const options = nearClientOptions(p, 'synthetic-sdk-fixture-key');
  const changed = structuredClone(measured); changed.composeManager!.actions.at(-1)!.commit = '8'.repeat(40);
  await assert.rejects(async () => options.deploymentPolicy!({ model: p.model, deployment: changed }), { code: 'INFERENCE_POLICY' });
  assert.equal(fetch.mock.callCount(), 0);
});

test('approved dynamic scope still uses the official pinned-file digest and provenance verifier', async t => {
  const { p, measured, configuration } = managerFixture();
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    requests.push(String(input));
    return new Response('services: {}\n'); // Does not match the approved file digest.
  });
  const options = nearClientOptions(p, 'synthetic-sdk-fixture-key');
  await assert.rejects(async () => options.deploymentPolicy!({ model: p.model, deployment: measured }), error => {
    assert.equal(getSdkError(error)?.failure.code, 'provenance.compose_file_hash_mismatch');
    return true;
  });
  assert.deepEqual(requests, [`https://api.github.com/repos/${configuration.repository}/contents/${configuration.file}?ref=${configuration.commit}`]);
});
