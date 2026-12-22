import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { getComposeHash, type AppCompose } from '@phala/cloud';
import { parse } from 'yaml';
import { approveBackupStoreManifest, BACKUP_STORE_ENVIRONMENT, BACKUP_STORE_IMAGE, renderBackupStoreCompose } from '../../src/backup/deployment.ts';

function manifest(): AppCompose {
  return { runner: 'docker-compose', name: 'reviewed-backup', docker_compose_file: renderBackupStoreCompose().dockerCompose,
    kms_enabled: true, gateway_enabled: true, public_logs: false, public_sysinfo: false, public_tcbinfo: false, no_instance_id: false,
    local_key_provider_enabled: false, allowed_envs: [...BACKUP_STORE_ENVIRONMENT], key_provider: 'kms', storage_fs: 'zfs',
    init_script: [], pre_launch_script: '# separately reviewed synthetic script\ntrue\n', port_policy: { restrict_mode: true, ports: [{ port: 8333, pp: false }] } };
}
test('temporary backup exposes only S3 with private encrypted state, scoped sealed keys and no supervisor sockets', () => {
  const rendered = renderBackupStoreCompose(), compose = parse(rendered.dockerCompose), backup = compose.services.backup;
  assert.deepEqual(Object.keys(compose.services), ['backup']); assert.equal(backup.image, BACKUP_STORE_IMAGE);
  assert.equal(backup.network_mode, undefined); assert.equal(backup.privileged, undefined); assert.equal(backup.read_only, true);
  assert.deepEqual(backup.cap_add, ['CHOWN', 'SETUID', 'SETGID']); assert.equal(backup.logging.driver, 'none');
  assert.deepEqual(backup.environment, BACKUP_STORE_ENVIRONMENT); assert.equal(backup.volumes.length, 1);
  assert.equal(backup.volumes[0].source, '/dstack/persistent/tee-agents-backup'); assert.equal(backup.volumes[0].target, '/data');
  assert.deepEqual(backup.ports, [{ target: 8333, published: '8333', protocol: 'tcp' }]);
  assert.ok(backup.command[0].includes('-admin.allowInsecureBind=false')); assert.ok(backup.command[0].includes('-webdav=false'));
  assert.equal(rendered.dockerCompose.includes('/var/run/'), false); assert.equal(rendered.dockerCompose.includes('PHALA_CLOUD'), false);
  assert.equal(backup.command[0].replaceAll('$$', '').includes('$'), false);
  assert.throws(() => renderBackupStoreCompose({ image: 'docker.io/chrislusf/seaweedfs:4.59' }));
  assert.throws(() => renderBackupStoreCompose({ credentials: 'synthetic' } as never));
});
test('entrypoint rejects missing, malformed, oversized and cross-purpose sealed values before starting storage', () => {
  const shell = parse(renderBackupStoreCompose().dockerCompose).services.backup.command[0].replaceAll('$$', '$');
  const valid = { AWS_ACCESS_KEY_ID: 'a'.repeat(32), AWS_SECRET_ACCESS_KEY: 'b'.repeat(64), S3_BUCKET: 'tee-agents-test-owned', TEE_BOOTSTRAP_ID: 'synthetic-nonce' };
  for (const patch of [{ AWS_ACCESS_KEY_ID: '' }, { AWS_SECRET_ACCESS_KEY: '' }, { S3_BUCKET: '' }, { TEE_BOOTSTRAP_ID: '' }, { AWS_SECRET_ACCESS_KEY: 'x"bad' }, { AWS_ACCESS_KEY_ID: 'x'.repeat(129) }, { S3_BUCKET: 'production' }, { S3_BUCKET: 'tee-agents-test-a-' }, { S3_BUCKET: 'tee-agents-test_UPPER' }]) {
    const result = spawnSync('/bin/sh', ['-c', shell], { env: { ...valid, ...patch }, encoding: 'utf8' });
    assert.notEqual(result.status, 0); assert.equal(result.stdout, ''); assert.equal(result.stderr, '');
  }
});
test('complete backup approval retains scripts and rejects public metadata, extra ports and allowlist drift', () => {
  const value = manifest(), before = structuredClone(value), result = approveBackupStoreManifest({ osImage: 'dstack-0.6.7', manifest: value });
  assert.deepEqual(value, before); assert.equal(result.composeHash, getComposeHash(value, '0.6.7'));
  assert.deepEqual(JSON.parse(result.serializedManifest), result.manifest);
  assert.notEqual(approveBackupStoreManifest({ osImage: 'dstack-0.6.7', manifest: { ...value, pre_launch_script: 'true\n' } }).composeHash, result.composeHash);
  for (const patch of [{ public_logs: true }, { public_sysinfo: true }, { no_instance_id: true }, { key_provider: 'local' },
    { allowed_envs: [...BACKUP_STORE_ENVIRONMENT, 'TEE_CONTROL_BOOTSTRAP'] }, { docker_compose_file: String(value.docker_compose_file) + '\n' },
    { port_policy: { restrict_mode: false, ports: [{ port: 8333, pp: false }] } }, { port_policy: { restrict_mode: true, ports: [{ port: 8333, pp: true }] } },
    { port_policy: { restrict_mode: true, ports: [{ port: 8333, pp: false }, { port: 8090, pp: false }] } }]) assert.throws(() => approveBackupStoreManifest({ osImage: 'dstack-0.6.7', manifest: { ...value, ...patch } as AppCompose }));
});
