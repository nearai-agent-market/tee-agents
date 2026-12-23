import { dumpAppCompose, getComposeHash, preprocessAppCompose, type AppCompose } from '@phala/cloud';
import { stringify } from 'yaml';
import { invariant } from '../core/errors.ts';
import { object } from '../providers/attestation.ts';

export const WORKER_ENVIRONMENT_KEYS = Object.freeze(['TEE_BOOTSTRAP_ID', 'TEE_WORKER_BOOTSTRAP']);
// dstack 0.6.7 mounts the encrypted data disk here. Arbitrary /var/lib
// directories are not persistent; only Docker/containerd paths are remounted.
export const WORKER_STATE_PATH = '/dstack/persistent/tee-agents-worker';
/** Fixed by the reviewed gateway policy; sealed configuration must use this listener. */
export const WORKER_PUBLIC_PORT = 8443;
export const WORKER_VERIFIER_ORIGIN = 'http://127.0.0.1:8080';
export const DEFAULT_VERIFIER_IMAGE = 'ghcr.io/dstack-tee/dstack-verifier:0.6.7@sha256:958fcc04e96d6f0325b53a03a3e7177df5d38c6cf13882b2c7ee60ac64d4d78e';
export interface WorkerDeploymentOptions {
  supervisorImage: string;
  /** Override only with a separately reviewed immutable verifier release. */
  verifierImage?: string;
}
export interface WorkerDeployment {
  dockerCompose: string;
  environmentKeys: readonly string[];
  verifierOrigin: string;
}
function immutableImage(value: unknown): string {
  invariant(typeof value === 'string' && value.length <= 512 && /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]{1,5})?\/(?:[A-Za-z0-9]+[A-Za-z0-9._/-]*)(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:[a-f0-9]{64}$/.test(value) && !value.includes('//') && !value.includes('/../') && !value.includes('/./'), 'DEPLOYMENT_IMAGE', 'A registry repository pinned by immutable digest is required.');
  return value;
}

/** Fixed trusted guest topology. No credentials, source or arbitrary environment values are accepted. */
export function renderWorkerCompose(options: WorkerDeploymentOptions): WorkerDeployment {
  invariant(options && Object.keys(options).every(key => ['supervisorImage', 'verifierImage'].includes(key)), 'DEPLOYMENT_CONFIG', 'Only reviewed supervisor and verifier image references are accepted.');
  const supervisorImage = immutableImage(options.supervisorImage), verifierImage = immutableImage(options.verifierImage ?? DEFAULT_VERIFIER_IMAGE);
  const compose = {
    services: {
      supervisor: {
        image: supervisorImage,
        user: '0:0',
        entrypoint: ['/opt/tee-agents/bin/worker-entrypoint'],
        network_mode: 'host',
        // Root is used only by the measured network initializer; entrypoint drops
        // to UID1000 before starting the trusted Node supervisor.
        cap_drop: ['ALL'], cap_add: ['NET_ADMIN', 'SETUID', 'SETGID', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER'],
        security_opt: ['no-new-privileges:true'],
        read_only: true,
        tmpfs: ['/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777', '/run:rw,nosuid,nodev,size=16m,mode=0755'],
        environment: [...WORKER_ENVIRONMENT_KEYS],
        volumes: [
          { type: 'bind', source: '/var/run/dstack.sock', target: '/var/run/dstack.sock', read_only: true, bind: { create_host_path: false } },
          { type: 'bind', source: '/var/run/docker.sock', target: '/var/run/docker.sock', read_only: true, bind: { create_host_path: false } },
          // Host Docker creates sibling runtimes: identical host/container paths
          // are required for every runtime bind mount below this private root.
          { type: 'bind', source: WORKER_STATE_PATH, target: WORKER_STATE_PATH, bind: { create_host_path: true } },
        ],
        depends_on: { verifier: { condition: 'service_started' } },
        restart: 'unless-stopped', stop_grace_period: '45s', pids_limit: 512,
        logging: { driver: 'none' },
      },
      verifier: {
        image: verifierImage,
        command: ['--config', '/etc/dstack/dstack-verifier.toml'],
        ports: [{ target: 8080, published: '8080', host_ip: '127.0.0.1', protocol: 'tcp' }],
        networks: ['verification'],
        cap_drop: ['ALL'], security_opt: ['no-new-privileges:true'], read_only: true,
        tmpfs: ['/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777'],
        volumes: [{ type: 'volume', source: 'verified-os-cache', target: '/tmp/dstack-verifier/cache' }],
        restart: 'unless-stopped', stop_grace_period: '30s', pids_limit: 256,
        logging: { driver: 'none' },
      },
    },
    // Collateral and reviewed OS-image downloads require egress. Agent runtimes
    // join a separate, internal bridge created and fenced by the initializer.
    networks: { verification: {} },
    volumes: { 'verified-os-cache': {} },
  };
  const dockerCompose = stringify(compose, { lineWidth: 0 });
  invariant(!dockerCompose.includes('${'), 'DEPLOYMENT_CONFIG', 'Worker compose must not interpolate configuration values.');
  return Object.freeze({ dockerCompose, environmentKeys: WORKER_ENVIRONMENT_KEYS, verifierOrigin: WORKER_VERIFIER_ORIGIN });
}

export interface ApprovedWorkerManifest {
  manifest: AppCompose;
  serializedManifest: string;
  composeHash: string;
}
/**
 * Explicit reviewed AppComposeV2 defaults, with this worker's fixed private
 * topology. Source: Phala's backend-generated minimal fixture at
 * https://github.com/Phala-Network/phala-cloud/blob/3d8010546c2b00c25df53b36e8f0ddf93c64a0b6/test-vectors/app_compose_hash.json
 * A server-selected script or policy must still fail the prepared-hash check.
 */
export function createWorkerManifest(options: WorkerDeploymentOptions & { osImage: string }): ApprovedWorkerManifest {
  invariant(options && Object.keys(options).every(key => ['supervisorImage', 'verifierImage', 'osImage'].includes(key)), 'DEPLOYMENT_CONFIG', 'Only reviewed image references and an explicit OS release are accepted.');
  const deployment = renderWorkerCompose({ supervisorImage: options.supervisorImage, ...(options.verifierImage === undefined ? {} : { verifierImage: options.verifierImage }) });
  return approveWorkerManifest({ ...options, manifest: {
    name: 'tee-agents-worker-v1', runner: 'docker-compose', docker_compose_file: deployment.dockerCompose,
    allowed_envs: [...WORKER_ENVIRONMENT_KEYS], features: ['kms', 'tproxy-net'],
    kms_enabled: true, gateway_enabled: true, tproxy_enabled: true, local_key_provider_enabled: false,
    no_instance_id: false, public_logs: false, public_sysinfo: false, public_tcbinfo: false,
    secure_time: false, storage_fs: 'zfs', manifest_version: '3', init_script: [],
    port_policy: { restrict_mode: true, ports: [{ port: WORKER_PUBLIC_PORT, pp: false }] },
  } });
}
/**
 * Validate and hash a COMPLETE reviewed backend manifest, including its scripts,
 * key-provider, time/storage and port policy fields. This does not discover or
 * invent server defaults, and does not attest a deployed worker.
 */
export function approveWorkerManifest(options: WorkerDeploymentOptions & { osImage: string; manifest: AppCompose }): ApprovedWorkerManifest {
  const { osImage, manifest } = options;
  invariant(typeof osImage === 'string' && /^dstack-(?:0\.(?:[6-9]|[1-9][0-9]+)|[1-9][0-9]*\.[0-9]+)\.[0-9]+(?:[-.][a-z0-9]+)*$/.test(osImage), 'DEPLOYMENT_OS', 'An explicit dstack OS release supporting guest API v1 is required.');
  const expected = renderWorkerCompose({ supervisorImage: options.supervisorImage, ...(options.verifierImage === undefined ? {} : { verifierImage: options.verifierImage }) });
  const row = object(manifest);
  invariant(row.runner === 'docker-compose' && row.docker_compose_file === expected.dockerCompose && row.kms_enabled === true && row.gateway_enabled === true && row.public_logs === false && row.public_sysinfo === false && row.public_tcbinfo === false && row.no_instance_id === false && row.local_key_provider_enabled !== true && (row.key_provider === undefined || row.key_provider === 'kms') && row.tproxy_enabled !== false, 'DEPLOYMENT_MANIFEST', 'Reviewed manifest must preserve the rendered worker topology, private metadata and KMS identity.');
  invariant(Array.isArray(row.allowed_envs) && JSON.stringify([...row.allowed_envs].sort()) === JSON.stringify(WORKER_ENVIRONMENT_KEYS), 'DEPLOYMENT_MANIFEST', 'Reviewed manifest must declare exactly the two sealed supervisor bootstrap fields.');
  const policy = object(row.port_policy);
  invariant(policy.restrict_mode === true && Object.keys(policy).every(key => key === 'restrict_mode' || key === 'ports') && Array.isArray(policy.ports) && policy.ports.length === 1, 'DEPLOYMENT_MANIFEST', 'The worker gateway must expose only its fixed TLS port.');
  const port = object(policy.ports[0]);
  invariant(port.port === WORKER_PUBLIC_PORT && port.pp === false && Object.keys(port).every(key => key === 'port' || key === 'pp'), 'DEPLOYMENT_MANIFEST', 'The worker gateway requires direct TLS on its fixed public port.');
  invariant(Buffer.byteLength(JSON.stringify(row)) <= 2 * 1024 * 1024, 'DEPLOYMENT_MANIFEST', 'Reviewed app manifest exceeds the bounded configuration limit.');
  // Preserve all provided vendor fields; the SDK alone owns wire normalization.
  const normalized = preprocessAppCompose(structuredClone(manifest), osImage.slice('dstack-'.length));
  const serializedManifest = dumpAppCompose(normalized);
  const composeHash = getComposeHash(normalized);
  invariant(/^[a-f0-9]{64}$/.test(composeHash), 'DEPLOYMENT_MANIFEST', 'Vendor compose hashing returned an invalid digest.');
  return { manifest: normalized, serializedManifest, composeHash };
}
