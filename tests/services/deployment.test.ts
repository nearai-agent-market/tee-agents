import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getComposeHash, preprocessAppCompose, type AppCompose } from '@phala/cloud';
import { parse } from 'yaml';
import { approveWorkerManifest, createWorkerManifest, renderWorkerCompose, WORKER_ENVIRONMENT_KEYS, WORKER_STATE_PATH, WORKER_PUBLIC_PORT, DEFAULT_VERIFIER_IMAGE } from '../../src/services/deployment.ts';

const supervisorImage = 'registry.example/tee-agents/services@sha256:' + '12'.repeat(32);
// Canonical minimal backend fixture and golden hash published by Phala:
// https://github.com/Phala-Network/phala-cloud/blob/3d8010546c2b00c25df53b36e8f0ddf93c64a0b6/test-vectors/app_compose_hash.json
const vendorMinimal: AppCompose = {
  allowed_envs: [], docker_compose_file: 'services:\n  app:\n    image: nginx:latest\n', features: ['kms', 'tproxy-net'],
  gateway_enabled: true, init_script: [], kms_enabled: true, local_key_provider_enabled: false, manifest_version: '3',
  name: 'minimal', no_instance_id: false, public_logs: true, public_sysinfo: true, public_tcbinfo: true,
  runner: 'docker-compose', secure_time: false, storage_fs: 'zfs', tproxy_enabled: true,
};
function reviewedManifest(): AppCompose {
  return { runner: 'docker-compose', name: 'reviewed-worker', docker_compose_file: renderWorkerCompose({ supervisorImage }).dockerCompose,
    kms_enabled: true, gateway_enabled: true, public_logs: false, public_sysinfo: false, public_tcbinfo: false, no_instance_id: false,
    allowed_envs: [...WORKER_ENVIRONMENT_KEYS], secure_time: true, key_provider: 'kms', key_provider_id: 'reviewed-provider',
    storage_fs: 'zfs', init_script: [], pre_launch_script: '# reviewed public script\ntrue\n',
    port_policy: { restrict_mode: true, ports: [{ port: WORKER_PUBLIC_PORT, pp: false }] },
  };
}

test('worker topology exposes only trusted supervisor sockets and identical sibling-runtime state paths', () => {
  const deployment = renderWorkerCompose({ supervisorImage });
  const compose = parse(deployment.dockerCompose);
  const supervisor = compose.services.supervisor, verifier = compose.services.verifier;
  assert.equal(supervisor.network_mode, 'host'); assert.equal(supervisor.user, '0:0');
  assert.deepEqual(supervisor.entrypoint, ['/opt/tee-agents/bin/worker-entrypoint']);
  assert(supervisor.cap_add.includes('NET_ADMIN')); assert.equal(supervisor.privileged, undefined);
  assert.deepEqual(supervisor.environment, [...WORKER_ENVIRONMENT_KEYS]); assert.equal(deployment.dockerCompose.includes('${'), false);
  assert.equal(WORKER_STATE_PATH, '/dstack/persistent/tee-agents-worker');
  assert.deepEqual(supervisor.volumes.map((v: { source: string; target: string }) => [v.source, v.target]), [
    ['/var/run/dstack.sock', '/var/run/dstack.sock'], ['/var/run/docker.sock', '/var/run/docker.sock'], [WORKER_STATE_PATH, WORKER_STATE_PATH],
  ]);
  assert.equal(verifier.volumes.some((v: { source: string }) => v.source.includes('sock') || v.source.includes(WORKER_STATE_PATH)), false);
  assert.equal(supervisor.logging.driver, 'none'); assert.equal(verifier.logging.driver, 'none');
  assert.equal(supervisor.read_only, true); assert.equal(verifier.read_only, true);
  assert.equal(compose.services.agent, undefined); assert.equal(supervisor.ports, undefined);
});

test('verifier is pinned and published only on host loopback, with separate egress network and cache', () => {
  const deployment = renderWorkerCompose({ supervisorImage }), compose = parse(deployment.dockerCompose), verifier = compose.services.verifier;
  assert.equal(verifier.image, DEFAULT_VERIFIER_IMAGE);
  assert.deepEqual(verifier.ports, [{ target: 8080, published: '8080', host_ip: '127.0.0.1', protocol: 'tcp' }]);
  assert.equal(deployment.verifierOrigin, 'http://127.0.0.1:8080');
  assert.deepEqual(verifier.networks, ['verification']); assert.equal(compose.networks.verification.internal, undefined);
  assert.equal(verifier.environment, undefined); assert.equal(verifier.network_mode, undefined);
  assert.deepEqual(verifier.cap_drop, ['ALL']);
  assert.deepEqual(verifier.volumes, [{ type: 'volume', source: 'verified-os-cache', target: '/tmp/dstack-verifier/cache' }]);
});

test('renderer rejects mutable references, embedded environment/secrets and unexpected topology options', () => {
  for (const image of ['local:latest', 'registry.example/services:latest', 'sha256:' + '11'.repeat(32), 'https://registry.example/repo@sha256:' + '11'.repeat(32), 'registry.example/a\nenvironment: SECRET=value@sha256:' + '11'.repeat(32), 'registry.example/${SECRET}@sha256:' + '11'.repeat(32)]) {
    assert.throws(() => renderWorkerCompose({ supervisorImage: image }), { code: 'DEPLOYMENT_IMAGE' });
  }
  assert.throws(() => renderWorkerCompose({ supervisorImage, environment: { PHALA_KEY: 'synthetic-only' } } as never), { code: 'DEPLOYMENT_CONFIG' });
  assert.equal(renderWorkerCompose({ supervisorImage }).dockerCompose, renderWorkerCompose({ supervisorImage }).dockerCompose);
});

test('complete worker constructor preserves the published backend fixture contract and stable measured release', () => {
  assert.equal(getComposeHash(vendorMinimal, '0.6.7'), '7a48a5d0429e7c5fa83b99cf8645db9547c29e941aba5de6e92cfa2603f17595');
  const result = createWorkerManifest({ supervisorImage, osImage: 'dstack-0.6.7' });
  assert.deepEqual(result.manifest, {
    ...vendorMinimal, name: 'tee-agents-worker-v1', docker_compose_file: renderWorkerCompose({ supervisorImage }).dockerCompose,
    allowed_envs: [...WORKER_ENVIRONMENT_KEYS], public_logs: false, public_sysinfo: false, public_tcbinfo: false,
    port_policy: { restrict_mode: true, ports: [{ port: 8443, pp: false }] },
  });
  assert.deepEqual(JSON.parse(result.serializedManifest), result.manifest);
  assert.equal(result.composeHash, '9be6dc37ef10c1fe732752756f3041e4713c1bde8169ed481c5f6d4a3dd917b6');
  assert.throws(() => createWorkerManifest({ supervisorImage, osImage: 'dstack-0.6.7', name: 'varying-worker-name' } as never), { code: 'DEPLOYMENT_CONFIG' });
});

test('complete reviewed manifest is normalized and hashed by the pinned vendor implementation', () => {
  const manifest = reviewedManifest(), before = structuredClone(manifest);
  const result = approveWorkerManifest({ supervisorImage, osImage: 'dstack-0.6.7', manifest });
  assert.deepEqual(manifest, before);
  assert.deepEqual(result.manifest, preprocessAppCompose(manifest, '0.6.7'));
  assert.equal(result.composeHash, getComposeHash(manifest, '0.6.7'));
  assert.equal(result.manifest.manifest_version, '3'); assert.equal(result.manifest.tproxy_enabled, true);
  assert.deepEqual(result.manifest.init_script, []); assert.equal(result.manifest.pre_launch_script, manifest.pre_launch_script);
  assert.equal(result.manifest.key_provider_id, 'reviewed-provider'); assert.equal(result.manifest.storage_fs, 'zfs');
  assert.deepEqual(JSON.parse(result.serializedManifest), result.manifest);
  const changed = approveWorkerManifest({ supervisorImage, osImage: 'dstack-0.6.7', manifest: { ...manifest, pre_launch_script: '# separately reviewed script\ntrue\n' } });
  assert.notEqual(changed.composeHash, result.composeHash);
});

test('manifest approval rejects topology, public-data, key-provider and bootstrap-allowlist drift', () => {
  const manifest = reviewedManifest();
  for (const patch of [
    { docker_compose_file: String(manifest.docker_compose_file) + '\n# changed' }, { public_logs: true }, { public_sysinfo: true }, { public_tcbinfo: true },
    { no_instance_id: true }, { kms_enabled: false }, { key_provider: 'local' }, { local_key_provider_enabled: true }, { tproxy_enabled: false },
    { runner: 'bash' }, { allowed_envs: ['TEE_BOOTSTRAP_ID'] }, { allowed_envs: [...WORKER_ENVIRONMENT_KEYS, 'PHALA_CLOUD_API_KEY'] },
    { port_policy: { restrict_mode: false, ports: [{ port: 8443, pp: false }] } },
    { port_policy: { restrict_mode: true, ports: [{ port: 8090, pp: false }, { port: 8443, pp: false }] } },
    { port_policy: { restrict_mode: true, ports: [{ port: 8443, pp: true }] } },
    { port_policy: { restrict_mode: true, ports: [{ port: 9443, pp: false }] } },
    { port_policy: { restrict_mode: true, ports: [] } },
  ]) assert.throws(() => approveWorkerManifest({ supervisorImage, osImage: 'dstack-0.6.7', manifest: { ...manifest, ...patch } as AppCompose }), { code: 'DEPLOYMENT_MANIFEST' });
  assert.throws(() => approveWorkerManifest({ supervisorImage, osImage: 'dstack-0.5.11', manifest }), { code: 'DEPLOYMENT_OS' });
  assert.throws(() => approveWorkerManifest({ supervisorImage, osImage: 'latest', manifest }), { code: 'DEPLOYMENT_OS' });
});
