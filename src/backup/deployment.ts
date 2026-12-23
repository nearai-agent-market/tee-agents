import { dumpAppCompose, getComposeHash, preprocessAppCompose, type AppCompose } from '@phala/cloud';
import { stringify } from 'yaml';
import { invariant } from '../core/errors.ts';
import { object } from '../providers/attestation.ts';

/** Official SeaweedFS 4.59 linux/amd64 manifest, source revision 60e76eee9075655a9020b59f1251431b2241f40a. */
export const BACKUP_STORE_IMAGE = 'docker.io/chrislusf/seaweedfs@sha256:0ae9cc12ad39b7e8a6dcbe492051e4087cb260dc42c6dbcf006eca3a81a94c44';
export const BACKUP_STORE_PORT = 8333;
export const BACKUP_STORE_STATE = '/dstack/persistent/tee-agents-backup';
export const BACKUP_STORE_ENVIRONMENT = Object.freeze(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'S3_BUCKET', 'TEE_BOOTSTRAP_ID']);

// Only shell builtins handle credential values. Neither the command line nor the
// measured Compose contains their values. An explicit config overrides the
// vendor's persisted-credential/environment fallback and scopes access to one
// bucket. Never start the unauthenticated vendor default while awaiting envs.
const startup = `set -eu
umask 077
for key in AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY S3_BUCKET TEE_BOOTSTRAP_ID; do
  case "$key" in
    AWS_ACCESS_KEY_ID) value="$AWS_ACCESS_KEY_ID" ;;
    AWS_SECRET_ACCESS_KEY) value="$AWS_SECRET_ACCESS_KEY" ;;
    S3_BUCKET) value="$S3_BUCKET" ;;
    TEE_BOOTSTRAP_ID) value="$TEE_BOOTSTRAP_ID" ;;
  esac
  case "$value" in ''|*[!a-zA-Z0-9_-]*) exit 1 ;; esac
  [ "\${#value}" -le 128 ] || exit 1
done
[ "\${#AWS_ACCESS_KEY_ID}" -ge 20 ] && [ "\${#AWS_SECRET_ACCESS_KEY}" -ge 32 ] || exit 1
case "$S3_BUCKET" in tee-agents-test-*) ;; *) exit 1 ;; esac
case "$S3_BUCKET" in *[!a-z0-9-]*|*-) exit 1 ;; esac
[ "\${#S3_BUCKET}" -le 63 ] || exit 1
printf '{"identities":[{"name":"owned-backup-test","credentials":[{"accessKey":"%s","secretKey":"%s"}],"actions":["Read:%s","Write:%s","List:%s","Tagging:%s","Admin:%s"]}]}' "$AWS_ACCESS_KEY_ID" "$AWS_SECRET_ACCESS_KEY" "$S3_BUCKET" "$S3_BUCKET" "$S3_BUCKET" "$S3_BUCKET" "$S3_BUCKET" > /tmp/tee-backup-s3.json
chown seaweed:seaweed /tmp/tee-backup-s3.json
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY value
exec /entrypoint.sh mini -dir=/data -ip=127.0.0.1 -ip.bind=0.0.0.0 -s3.port=8333 -s3.config=/tmp/tee-backup-s3.json -s3.autoCreateBucket=false -s3.iam.readOnly=true -webdav=false -vector=false -admin.ui=false -admin.allowInsecureBind=false -admin.port.legacy=0 -admin.worker.ip=127.0.0.1 -master.volumeSizeLimitMB=64 -volume.max=16
`;

export interface BackupStoreDeploymentOptions { image?: string }
/** Temporary, single-node ciphertext storage. This is not an independent provider backup. */
export function renderBackupStoreCompose(options: BackupStoreDeploymentOptions = {}) {
  invariant(options && Object.keys(options).every(key => key === 'image'), 'BACKUP_DEPLOYMENT', 'Only the reviewed official storage image may be configured.');
  const image = options.image ?? BACKUP_STORE_IMAGE;
  invariant(/^docker\.io\/chrislusf\/seaweedfs@sha256:[a-f0-9]{64}$/.test(image), 'BACKUP_DEPLOYMENT', 'The official storage image must be pinned by digest.');
  const dockerCompose = stringify({ services: { backup: {
    image, platform: 'linux/amd64', user: '0:0', working_dir: '/data', entrypoint: ['/bin/sh', '-c'],
    // Compose $$ is a literal dollar sign; substitution happens only in the
    // guest shell after the sealed environment has been delivered.
    command: [startup.replaceAll('$', () => '$$')], environment: [...BACKUP_STORE_ENVIRONMENT],
    ports: [{ target: BACKUP_STORE_PORT, published: String(BACKUP_STORE_PORT), protocol: 'tcp' }], networks: ['storage'],
    volumes: [{ type: 'bind', source: BACKUP_STORE_STATE, target: '/data', bind: { create_host_path: true } }],
    cap_drop: ['ALL'], cap_add: ['CHOWN', 'SETUID', 'SETGID'], security_opt: ['no-new-privileges:true'], read_only: true,
    tmpfs: ['/tmp:rw,noexec,nosuid,nodev,size=128m,mode=1777'],
    restart: 'unless-stopped', stop_grace_period: '30s', pids_limit: 256, logging: { driver: 'none' },
  } }, networks: { storage: {} } }, { lineWidth: 0 });
  return Object.freeze({ dockerCompose, environmentKeys: BACKUP_STORE_ENVIRONMENT, port: BACKUP_STORE_PORT });
}

/** Require the complete, separately reviewed backend manifest, including scripts. */
export function approveBackupStoreManifest(options: BackupStoreDeploymentOptions & { osImage: string; manifest: AppCompose }) {
  const expected = renderBackupStoreCompose(options.image === undefined ? {} : { image: options.image });
  invariant(/^dstack-(?:0\.(?:[6-9]|[1-9][0-9]+)|[1-9][0-9]*\.[0-9]+)\.[0-9]+(?:[-.][a-z0-9]+)*$/.test(options.osImage), 'BACKUP_DEPLOYMENT', 'An explicit supported dstack OS is required.');
  const manifest = options.manifest;
  invariant(manifest && Buffer.byteLength(JSON.stringify(manifest)) <= 2 * 1024 * 1024 && manifest.runner === 'docker-compose' && manifest.docker_compose_file === expected.dockerCompose && manifest.kms_enabled === true && manifest.gateway_enabled === true && manifest.tproxy_enabled !== false && manifest.local_key_provider_enabled !== true && (manifest.key_provider === undefined || manifest.key_provider === 'kms') && manifest.no_instance_id === false && manifest.public_logs === false && manifest.public_sysinfo === false && manifest.public_tcbinfo === false, 'BACKUP_DEPLOYMENT', 'Reviewed manifest must preserve the storage topology and private KMS identity.');
  invariant(JSON.stringify([...(manifest.allowed_envs ?? [])].sort()) === JSON.stringify(BACKUP_STORE_ENVIRONMENT), 'BACKUP_DEPLOYMENT', 'The storage environment allowlist must be exact.');
  const policy = object(manifest.port_policy);
  invariant(policy.restrict_mode === true && Object.keys(policy).every(key => ['restrict_mode', 'ports'].includes(key)) && Array.isArray(policy.ports) && policy.ports.length === 1, 'BACKUP_DEPLOYMENT', 'Only the S3 port may be exposed by the gateway.');
  const port = object(policy.ports[0]);
  invariant(port.port === BACKUP_STORE_PORT && port.pp === false && Object.keys(port).every(key => ['port', 'pp'].includes(key)), 'BACKUP_DEPLOYMENT', 'Only the S3 port without a proxy prefix may be exposed.');
  const normalized = preprocessAppCompose(structuredClone(manifest), options.osImage.slice('dstack-'.length));
  return { manifest: normalized, serializedManifest: dumpAppCompose(normalized), composeHash: getComposeHash(normalized) };
}
