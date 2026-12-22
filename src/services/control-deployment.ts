import { getComposeHash, dumpAppCompose, preprocessAppCompose, type AppCompose } from '@phala/cloud';
import { stringify } from 'yaml';
import { invariant } from '../core/errors.ts';
import { object } from '../providers/attestation.ts';
import { canonicalPath } from './control-config.ts';
import { CONTROL_BACKUP_MOUNT, CONTROL_ENVIRONMENT_KEYS, CONTROL_PUBLIC_PORT, CONTROL_STATE_PATH, CONTROL_VERIFIER_ORIGIN } from './control-env-config.ts';
import { DEFAULT_VERIFIER_IMAGE } from './deployment.ts';

export interface ControlDeploymentOptions {
  controlImage: string;
  /** Explicit backend. Directory source is an existing host mount; S3 has no filesystem substitute. */
  backup: { kind: 'directory'; source: string } | { kind: 's3' };
  verifierImage?: string;
}
function image(value: unknown): string {
  invariant(typeof value === 'string' && value.length <= 512 && /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]{1,5})?\/[A-Za-z0-9]+[A-Za-z0-9._/-]*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:[a-f0-9]{64}$/.test(value) && !value.includes('//') && !value.includes('/../') && !value.includes('/./'), 'CONTROL_DEPLOYMENT', 'Published control and verifier images must be pinned by digest.');
  return value;
}
export function renderControlCompose(options: ControlDeploymentOptions) {
  invariant(options && Object.keys(options).every(key => ['controlImage', 'backup', 'verifierImage'].includes(key)), 'CONTROL_DEPLOYMENT', 'Only explicit control images and a backup backend are accepted.');
  const controlImage = image(options.controlImage), verifierImage = image(options.verifierImage ?? DEFAULT_VERIFIER_IMAGE);
  invariant(options.backup && ['directory', 's3'].includes(options.backup.kind) && Object.keys(options.backup).length === (options.backup.kind === 'directory' ? 2 : 1), 'CONTROL_DEPLOYMENT', 'Choose exactly one explicit backup backend.');
  let backupSource: string | undefined;
  if (options.backup.kind === 'directory') {
    backupSource = canonicalPath(options.backup.source);
    invariant(!/\s|\$/.test(backupSource) && !['/dstack', '/var', '/tmp', '/run', '/proc', '/sys', '/dev', '/etc', '/root', '/home'].some(root => backupSource === root || backupSource!.startsWith(root + '/')), 'CONTROL_DEPLOYMENT', 'Backup must use an explicit separately provisioned persistent host mount.');
  }
  const dockerCompose = stringify({ services: {
    control: {
      image: controlImage, user: '0:0', entrypoint: ['/opt/tee-agents/bin/control-entrypoint'], network_mode: 'host',
      cap_drop: ['ALL'], cap_add: ['SETUID', 'SETGID', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER'], security_opt: ['no-new-privileges:true'], read_only: true,
      tmpfs: ['/tmp:rw,noexec,nosuid,nodev,size=256m,mode=1777', '/run:rw,nosuid,nodev,size=16m,mode=0755'],
      environment: [...CONTROL_ENVIRONMENT_KEYS],
      volumes: [
        { type: 'bind', source: '/var/run/dstack.sock', target: '/var/run/dstack.sock', read_only: true, bind: { create_host_path: false } },
        { type: 'bind', source: CONTROL_STATE_PATH, target: CONTROL_STATE_PATH, bind: { create_host_path: true } },
        ...(backupSource === undefined ? [] : [{ type: 'bind', source: backupSource, target: CONTROL_BACKUP_MOUNT, bind: { create_host_path: false } }]),
      ],
      depends_on: { verifier: { condition: 'service_started' } }, restart: 'unless-stopped', stop_grace_period: '45s', pids_limit: 512, logging: { driver: 'none' },
    },
    verifier: {
      image: verifierImage, command: ['--config', '/etc/dstack/dstack-verifier.toml'],
      ports: [{ target: 8080, published: '8080', host_ip: '127.0.0.1', protocol: 'tcp' }], networks: ['verification'],
      cap_drop: ['ALL'], security_opt: ['no-new-privileges:true'], read_only: true,
      tmpfs: ['/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777'],
      volumes: [{ type: 'volume', source: 'verified-os-cache', target: '/tmp/dstack-verifier/cache' }],
      restart: 'unless-stopped', stop_grace_period: '30s', pids_limit: 256, logging: { driver: 'none' },
    },
  }, networks: { verification: {} }, volumes: { 'verified-os-cache': {} } }, { lineWidth: 0 });
  return Object.freeze({ dockerCompose, environmentKeys: CONTROL_ENVIRONMENT_KEYS, verifierOrigin: CONTROL_VERIFIER_ORIGIN });
}
/** Hash the complete caller-reviewed backend manifest; never silently accept injected scripts. */
export function approveControlManifest(options: ControlDeploymentOptions & { osImage: string; manifest: AppCompose }) {
  const expected = renderControlCompose({ controlImage: options.controlImage, backup: options.backup, ...(options.verifierImage === undefined ? {} : { verifierImage: options.verifierImage }) });
  invariant(/^dstack-(?:0\.(?:[6-9]|[1-9][0-9]+)|[1-9][0-9]*\.[0-9]+)\.[0-9]+(?:[-.][a-z0-9]+)*$/.test(options.osImage), 'CONTROL_DEPLOYMENT', 'An explicit dstack OS supporting guest API v1 is required.');
  const manifest = options.manifest;
  invariant(manifest && Buffer.byteLength(JSON.stringify(manifest)) <= 2 * 1024 * 1024 && manifest.runner === 'docker-compose' && manifest.docker_compose_file === expected.dockerCompose && manifest.kms_enabled === true && manifest.gateway_enabled === true && manifest.tproxy_enabled !== false && manifest.local_key_provider_enabled !== true && (manifest.key_provider === undefined || manifest.key_provider === 'kms') && manifest.no_instance_id === false && manifest.public_logs === false && manifest.public_sysinfo === false && manifest.public_tcbinfo === false, 'CONTROL_DEPLOYMENT', 'Reviewed manifest must preserve the control topology and private KMS identity.');
  invariant(JSON.stringify([...(manifest.allowed_envs ?? [])].sort()) === JSON.stringify(CONTROL_ENVIRONMENT_KEYS), 'CONTROL_DEPLOYMENT', 'Control manifest must allow exactly its two sealed environment fields.');
  const policy = object(manifest.port_policy);
  invariant(policy.restrict_mode === true && Object.keys(policy).every(key => ['restrict_mode', 'ports'].includes(key)) && Array.isArray(policy.ports) && policy.ports.length === 1, 'CONTROL_DEPLOYMENT', 'Only the fixed control TLS listener may be exposed by the gateway.');
  const port = object(policy.ports[0]);
  invariant(port.port === CONTROL_PUBLIC_PORT && port.pp === false && Object.keys(port).every(key => ['port', 'pp'].includes(key)), 'CONTROL_DEPLOYMENT', 'Only the fixed control TLS listener may be exposed by the gateway.');
  const normalized = preprocessAppCompose(structuredClone(manifest), options.osImage.slice('dstack-'.length));
  return { manifest: normalized, serializedManifest: dumpAppCompose(normalized), composeHash: getComposeHash(normalized) };
}
