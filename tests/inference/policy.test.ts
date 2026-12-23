import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { getSdkError, type ComposeManagerAction, type MeasuredDeployment } from '@nearai/inference-sdk/node';
import { createNearClientFactory, nearClientOptions, NEAR_CHAT_ENDPOINT } from '../../src/inference/near-client.ts';
import { createNearInferenceService } from '../../src/inference/index.ts';
import { matchDeployment, validatePolicy } from '../../src/inference/policy.ts';
import type { ComposeManagerConfiguration } from '../../src/inference/types.ts';
import { guard, policy } from './fixtures.ts';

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

test('optional GitHub provenance token is validated before construction and kept outside policy and inference options', t => {
  const p = policy(), original = JSON.stringify(p), key = 'synthetic-near-account-key';
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('No construction I/O is allowed'); });
  for (const token of [undefined, 'a'.repeat(8), 'b'.repeat(1024)]) {
    const options = nearClientOptions(p, key, token);
    assert.equal(options.apiKey, key); assert.equal(options.maxRetries, 0); assert.equal(options.attestationCacheTimeToLiveMs, 0);
    assert.equal(options.baseUrl, 'https://cloud-api.near.ai/v1/'); assert.equal(options.e2eeVersion, 4);
    if (token) assert(!JSON.stringify(options).includes(token));
    assert.equal(typeof createNearClientFactory(p, key, token), 'function');
    const service = createNearInferenceService({ policy: p, apiKey: key, ...(token === undefined ? {} : { githubProvenanceToken: token }), authorize: async () => guard(), recordEvidence: async () => {} });
    service.gateway.close();
  }
  for (const invalid of ['', 'short', 'x'.repeat(1025), ' leading-space', 'trailing-space ', 'interior space', 'tab\tvalue', 'newline\nvalue', 'return\rvalue', 'control\u0000value', 'delete\u007fvalue', 'unicode-é-value', null, 123, {}]) {
    const token = invalid as unknown as string;
    assert.throws(() => nearClientOptions(p, key, token), { code: 'INFERENCE_POLICY' });
    assert.throws(() => createNearClientFactory(p, key, token), { code: 'INFERENCE_POLICY' });
    assert.throws(() => createNearInferenceService({ policy: p, apiKey: key, githubProvenanceToken: token, authorize: async () => guard(), recordEvidence: async () => {} }), { code: 'INFERENCE_POLICY' });
  }
  assert.equal(JSON.stringify(p), original); assert.equal(fetch.mock.callCount(), 0);
});

test('official image provenance helper receives optional GitHub authorization only at its fixed public endpoint', async t => {
  const p = policy(), approval = p.gatewayDeployments[0]!, digest = 'a'.repeat(64), key = 'synthetic-near-account-key';
  approval.appCompose = JSON.stringify({ docker_compose_file: `services:\n  gateway:\n    image: example.invalid/gateway@sha256:${digest}\n` });
  const measured = { appCompose: approval.appCompose, runtimeMeasurements: { ...approval.measurements } };
  let expectedToken: string | undefined, calls = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    calls++;
    assert.equal(String(input), `https://api.github.com/repos/synthetic/gateway/attestations/sha256%3A${digest}?per_page=100`);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), expectedToken === undefined ? null : `Bearer ${expectedToken}`);
    assert.equal(headers.get('accept'), 'application/vnd.github+json'); assert.equal(init?.redirect, 'error');
    assert(!JSON.stringify([...headers]).includes(key));
    return new Response(null, { status: 503 });
  });
  for (const token of [undefined, 'synthetic-github-provenance-token']) {
    expectedToken = token; const options = nearClientOptions(p, key, token);
    await assert.rejects(async () => options.gatewayVerification!.verifiers!.deployment!(measured), error => {
      assert.equal(getSdkError(error)?.failure.code, 'provenance.image_request_failed'); return true;
    });
  }
  assert.equal(calls, 2);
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

test('post-deployment restart approval is explicit, bounded, exact and copied without legacy defaults', () => {
  const { p, configuration } = managerFixture();
  const before = JSON.stringify(configuration), legacy = validatePolicy(p);
  assert.equal(JSON.stringify(legacy.modelDeployments[0]!.provenance.configuration), before);
  assert.equal(Object.hasOwn(legacy.modelDeployments[0]!.provenance.configuration!, 'postDeploymentActions'), false);
  const invalid = [undefined, null, [], {}, Array.from({ length: 17 }, () => ({ action: 'docker_restart', container: 'ingress' })),
    [{ action: 'docker_restart' }], [{ container: 'ingress' }], [{ action: 'compose_restart', container: 'ingress' }],
    [{ action: 'docker_restart', container: 'ingress', timestamp: '2026-01-01T00:00:00Z' }],
    ...['', '*', 'ingress*', '-flag', 'a/b', 'a b', 'a\n', 'é', 'x'.repeat(256)].map(container => [{ action: 'docker_restart', container }]),
  ];
  for (const actions of invalid) {
    const changed = structuredClone(p); Object.assign(changed.modelDeployments[0]!.provenance.configuration!, { postDeploymentActions: actions });
    assert.throws(() => validatePolicy(changed), { code: 'INFERENCE_POLICY' });
  }
  configuration.postDeploymentActions = Array.from({ length: 16 }, () => ({ action: 'docker_restart', container: 'a'.repeat(255) }));
  const approved = validatePolicy(p);
  configuration.postDeploymentActions[0]!.container = 'changed-after-validation';
  assert.equal(approved.modelDeployments[0]!.provenance.configuration!.postDeploymentActions!.length, 16);
  assert.equal(approved.modelDeployments[0]!.provenance.configuration!.postDeploymentActions![0]!.container, 'a'.repeat(255));
});

test('omitted approval rejects restart; exact ordered full tail allows only the approved containers', () => {
  const { p, configuration, measured, approval } = managerFixture();
  const first: ComposeManagerAction = { action: 'docker_restart', container: 'ingress', timestamp: '2026-01-01T00:00:01.123456789+00:00' };
  const second: ComposeManagerAction = { action: 'docker_restart', container: 'proxy', timestamp: '2026-01-01T00:00:00Z' };
  const withTail = (...tail: ComposeManagerAction[]) => ({ ...measured, composeManager: { ...measured.composeManager!, actions: [...measured.composeManager!.actions, ...tail] } });
  assert.throws(() => matchDeployment(p.modelDeployments, withTail(first)), { code: 'INFERENCE_POLICY' });
  configuration.postDeploymentActions = [{ action: 'docker_restart', container: 'ingress' }, { action: 'docker_restart', container: 'proxy' }];
  validatePolicy(p);
  assert.equal(matchDeployment(p.modelDeployments, withTail(first, second)), approval);
  // Signed array order is authoritative; timestamps never reorder approvals.
  assert.equal(matchDeployment(p.modelDeployments, withTail(
    { action: 'compose_stage', timestamp: first.timestamp, file: 'later.yaml' }, first,
    { action: 'compose_manager_started', timestamp: first.timestamp, image: 'example.invalid/manager@sha256:' + '4'.repeat(64) }, second,
    { action: 'compose_stage', timestamp: first.timestamp, file: 'next.yaml' },
  )), approval);
  for (const tail of [[], [first], [second, first], [first, second, first], [first, Object.assign(structuredClone(second), { container: 'other' })],
    [first, Object.assign(structuredClone(second), { action: 'compose_down' })], [first, Object.assign(structuredClone(second), { action: 'unknown_mutation' })],
  ]) assert.throws(() => matchDeployment(p.modelDeployments, withTail(...tail)), { code: 'INFERENCE_POLICY' });
  configuration.postDeploymentActions = [{ action: 'docker_restart', container: 'ingress' }, { action: 'docker_restart', container: 'ingress' }];
  assert.equal(matchDeployment(p.modelDeployments, withTail(first, first)), approval); // Two restarts need two explicit entries.
});

test('observed restart requires exactly three fields and a valid bounded UTC timestamp', () => {
  const { p, configuration, measured, approval } = managerFixture();
  configuration.postDeploymentActions = [{ action: 'docker_restart', container: 'ingress' }];
  const check = (action: unknown) => matchDeployment(p.modelDeployments, { ...measured, composeManager: { ...measured.composeManager!, actions: [...measured.composeManager!.actions, action as ComposeManagerAction] } });
  const restart = { action: 'docker_restart', container: 'ingress', timestamp: '2026-01-01T00:00:01Z' };
  for (const timestamp of ['2026-01-01T00:00:01Z', '2026-01-01T00:00:01+00:00', '2026-01-01T00:00:01.123456789+00:00', '2024-02-29T23:59:59.1Z']) assert.equal(check({ ...restart, timestamp }), approval);
  for (const timestamp of [undefined, null, [], 0, '', '2026-01-01', '2026-01-01T00:00:01', '2026-01-01T00:00:01-00:00', '2026-01-01T01:00:01+01:00',
    '2026-01-01T00:00:01Z extra', '2026-02-29T00:00:01Z', '2026-04-31T00:00:01Z', '2026-01-01T24:00:01Z', '2026-01-01T00:60:01Z',
    '2026-01-01T00:00:60Z', '2026-01-01T00:00:01.1234567890Z', 'x'.repeat(100000),
  ]) assert.throws(() => check({ ...restart, timestamp }), { code: 'INFERENCE_POLICY' });
  for (const action of [null, [], { action: 'docker_restart', container: 'ingress' }, { ...restart, container: ['ingress'] },
    { ...restart, command: 'extra' }, { ...restart, file: 'other.yaml' }, { ...restart, action: 'docker_clean' },
  ]) assert.throws(() => check(action), { code: 'INFERENCE_POLICY' });
});

test('approved restarts cannot hide a later global deployment or mismatching configuration', () => {
  const { p, configuration, measured, up } = managerFixture();
  configuration.postDeploymentActions = [{ action: 'docker_restart', container: 'ingress' }];
  const restart: ComposeManagerAction = { action: 'docker_restart', container: 'ingress', timestamp: '2026-01-01T00:00:01Z' };
  for (const change of [{ commit: '5'.repeat(40) }, { file: 'prod/other.yaml' }, { file_sha256: '6'.repeat(64) }, { services: ['proxy'] }]) {
    const actions = [...measured.composeManager!.actions, restart, Object.assign(structuredClone(up), change, { timestamp: '2020-01-01T00:00:00Z' }), restart];
    assert.throws(() => matchDeployment(p.modelDeployments, { ...measured, composeManager: { ...measured.composeManager!, actions } }), { code: 'INFERENCE_POLICY' });
  }
  const laterWithoutApprovedRestart = [...measured.composeManager!.actions, restart, { ...up }];
  assert.throws(() => matchDeployment(p.modelDeployments, { ...measured, composeManager: { ...measured.composeManager!, actions: laterWithoutApprovedRestart } }), { code: 'INFERENCE_POLICY' });
});

test('explicit restart scope still reaches unchanged official pinned-file provenance checks', async t => {
  const { p, configuration, measured } = managerFixture();
  configuration.postDeploymentActions = [{ action: 'docker_restart', container: 'ingress' }];
  const accepted = { ...measured, composeManager: { ...measured.composeManager!, actions: [...measured.composeManager!.actions,
    { action: 'docker_restart', container: 'ingress', timestamp: '2026-01-01T00:00:01.123+00:00' }] } };
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => { requests.push(String(input)); return new Response('services: {}\n'); });
  const options = nearClientOptions(p, 'synthetic-sdk-fixture-key');
  await assert.rejects(async () => options.deploymentPolicy!({ model: p.model, deployment: accepted }), error => {
    assert.equal(getSdkError(error)?.failure.code, 'provenance.compose_file_hash_mismatch'); return true;
  });
  assert.deepEqual(requests, [`https://api.github.com/repos/${configuration.repository}/contents/${configuration.file}?ref=${configuration.commit}`]);
  requests.length = 0;
  const wrong = structuredClone(accepted); wrong.composeManager.actions.at(-1)!.container = 'unapproved';
  await assert.rejects(async () => options.deploymentPolicy!({ model: p.model, deployment: wrong }), { code: 'INFERENCE_POLICY' });
  assert.equal(requests.length, 0);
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

test('official Compose Manager helper carries optional GitHub token through pinned-file and image provenance reads', async t => {
  const { p, measured, configuration, up } = managerFixture(), key = 'synthetic-near-account-key';
  const digest = 'a'.repeat(64), compose = `services:\n  model:\n    image: example.invalid/model@sha256:${digest}\n`;
  configuration.services = ['model']; up.services = ['model'];
  configuration.fileSha256 = createHash('sha256').update(compose).digest('hex'); up.file_sha256 = configuration.fileSha256;
  const fileUrl = `https://api.github.com/repos/${configuration.repository}/contents/${configuration.file}?ref=${configuration.commit}`;
  const imageUrl = `https://api.github.com/repos/synthetic/model/attestations/sha256%3A${digest}?per_page=100`;
  let expectedToken: string | undefined; const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input); requests.push(url);
    assert([fileUrl, imageUrl].includes(url)); assert.equal(init?.redirect, 'error');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), expectedToken === undefined ? null : `Bearer ${expectedToken}`);
    assert(!JSON.stringify([...headers]).includes(key));
    return url === fileUrl ? new Response(compose) : new Response(null, { status: 503 });
  });
  for (const token of [undefined, 'synthetic-github-provenance-token']) {
    expectedToken = token; const options = nearClientOptions(p, key, token);
    await assert.rejects(async () => options.deploymentPolicy!({ model: p.model, deployment: measured }), error => {
      assert.equal(getSdkError(error)?.failure.code, 'provenance.image_request_failed'); return true;
    });
  }
  assert.deepEqual(requests, [fileUrl, imageUrl, fileUrl, imageUrl]);
});
