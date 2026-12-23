import assert from 'node:assert/strict';
import test from 'node:test';
import { parse } from 'yaml';
import { getComposeHash, type AppCompose } from '@phala/cloud';
import { renderControlCompose, approveControlManifest } from '../../src/services/control-deployment.ts';
import { CONTROL_ENVIRONMENT_KEYS } from '../../src/services/control-env-config.ts';

const options = { controlImage: `registry.example/control@sha256:${'ab'.repeat(32)}`, backup: { kind: 'directory' as const, source: '/mnt/independent-backup' } };
function manifest(): AppCompose {
  return { runner: 'docker-compose', name: 'reviewed-control', docker_compose_file: renderControlCompose(options).dockerCompose,
    kms_enabled: true, gateway_enabled: true, public_logs: false, public_sysinfo: false, public_tcbinfo: false, no_instance_id: false,
    local_key_provider_enabled: false, allowed_envs: [...CONTROL_ENVIRONMENT_KEYS], secure_time: true, key_provider: 'kms',
    storage_fs: 'zfs', init_script: [], pre_launch_script: '# synthetic reviewed fixture\ntrue\n', port_policy: { restrict_mode: true, ports: [{ port: 8443, pp: false }] },
  };
}
test('control deployment uses fixed encrypted state, explicit existing backup bind and no agent privileges', () => {
  const rendered = renderControlCompose(options), compose = parse(rendered.dockerCompose), control = compose.services.control;
  assert.deepEqual(Object.keys(compose.services).sort(), ['control', 'verifier']);
  assert.equal(control.network_mode, 'host'); assert.equal(control.read_only, true); assert.equal(control.privileged, undefined);
  assert.equal(control.cap_add.includes('NET_ADMIN'), false); assert.deepEqual(control.cap_drop, ['ALL']);
  assert.deepEqual(control.entrypoint, ['/opt/tee-agents/bin/control-entrypoint']);
  assert.deepEqual(control.environment, ['TEE_BOOTSTRAP_ID', 'TEE_CONTROL_BOOTSTRAP']);
  assert.deepEqual(control.volumes.map((v: { source: string; target: string }) => [v.source, v.target]), [
    ['/var/run/dstack.sock', '/var/run/dstack.sock'], ['/dstack/persistent/tee-agents-control', '/dstack/persistent/tee-agents-control'], ['/mnt/independent-backup', '/mnt/tee-agents-backup'],
  ]);
  assert.equal(control.volumes[2].bind.create_host_path, false);
  assert.equal(rendered.dockerCompose.includes('/var/run/docker.sock'), false); assert.equal(rendered.dockerCompose.includes('${'), false);
  assert.deepEqual(compose.services.verifier.ports, [{ target: 8080, published: '8080', host_ip: '127.0.0.1', protocol: 'tcp' }]);
  assert.equal(control.logging.driver, 'none'); assert.equal(compose.services.verifier.logging.driver, 'none');
});

test('renderer rejects mutable images, environment literals and substitute primary storage paths', () => {
  for (const source of ['/dstack/persistent/backup', '/var/lib/backup', '/tmp/backup', '/mnt/a/../backup', '/mnt/${BACKUP}', '/mnt/private\nvalue']) assert.throws(() => renderControlCompose({ ...options, backup: { kind: 'directory', source } }));
  assert.throws(() => renderControlCompose({ ...options, controlImage: 'registry.example/control:latest' }));
  assert.throws(() => renderControlCompose({ ...options, credentials: { token: 'synthetic' } } as never));
});

test('explicit S3 topology has no backup filesystem bind and cannot accept secret or mount options', () => {
  const rendered = renderControlCompose({ controlImage: options.controlImage, backup: { kind: 's3' } });
  const control = parse(rendered.dockerCompose).services.control;
  assert.equal(control.volumes.length, 2); assert.equal(rendered.dockerCompose.includes('/mnt/tee-agents-backup'), false);
  assert.deepEqual(control.environment, ['TEE_BOOTSTRAP_ID', 'TEE_CONTROL_BOOTSTRAP']);
  for (const backup of [undefined, {}, { kind: 's3', source: '/mnt/backup' }, { kind: 's3', credentials: 'synthetic' }, { kind: 'directory' }, { kind: 'unknown' }]) assert.throws(() => renderControlCompose({ controlImage: options.controlImage, backup } as never));
  const reviewed = manifest(); reviewed.docker_compose_file = rendered.dockerCompose;
  assert.doesNotThrow(() => approveControlManifest({ controlImage: options.controlImage, backup: { kind: 's3' }, osImage: 'dstack-0.6.7', manifest: reviewed }));
  assert.throws(() => approveControlManifest({ ...options, osImage: 'dstack-0.6.7', manifest: reviewed }));
});

test('complete reviewed manifest retains all scripts in the official SDK hash and refuses topology drift', () => {
  const reviewed = manifest(), before = structuredClone(reviewed);
  const result = approveControlManifest({ ...options, osImage: 'dstack-0.6.7', manifest: reviewed });
  assert.deepEqual(reviewed, before); assert.equal(result.composeHash, getComposeHash(reviewed, '0.6.7'));
  assert.deepEqual(JSON.parse(result.serializedManifest), result.manifest);
  const changed = approveControlManifest({ ...options, osImage: 'dstack-0.6.7', manifest: { ...reviewed, pre_launch_script: '# separately reviewed fixture\ntrue\n' } });
  assert.notEqual(changed.composeHash, result.composeHash);
  for (const patch of [
    { docker_compose_file: String(reviewed.docker_compose_file) + '\n# changed' }, { public_logs: true }, { no_instance_id: true }, { tproxy_enabled: false }, { key_provider: 'local' },
    { allowed_envs: [...CONTROL_ENVIRONMENT_KEYS, 'PHALA_CLOUD_API_KEY'] }, { port_policy: { restrict_mode: false, ports: [{ port: 8443, pp: false }] } },
    { port_policy: { restrict_mode: true, ports: [{ port: 8443, pp: false }, { port: 8090, pp: false }] } }, { port_policy: { restrict_mode: true, ports: [{ port: 8443, pp: true }] } },
  ]) assert.throws(() => approveControlManifest({ ...options, osImage: 'dstack-0.6.7', manifest: { ...reviewed, ...patch } as AppCompose }));
});
