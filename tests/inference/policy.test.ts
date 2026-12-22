import assert from 'node:assert/strict';
import test from 'node:test';
import { nearClientOptions, NEAR_CHAT_ENDPOINT } from '../../src/inference/near-client.ts';
import { matchDeployment, validatePolicy } from '../../src/inference/policy.ts';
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
