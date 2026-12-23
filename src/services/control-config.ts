import { constants } from 'node:fs';
import { mkdir, open, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { invariant } from '../core/errors.ts';
import { positiveInteger } from '../core/validate.ts';
import type { PoolConfig } from '../pool/controller.ts';
import type { InstanceRoutingPolicy, InventoryOptions } from '../providers/discovery.ts';
import type { MarketLimits } from '../market/types.ts';
import type { CheckpointLimits } from '../storage/checkpoints.ts';
import { DstackVerifier } from '../providers/attestation.ts';
import { readPrivateJson } from './config-file.ts';
import { S3BackupRepository } from '../backup/s3.ts';
import { resolveControlPoolConfig } from './control-discovery.ts';

export interface ControlBackupCommon { rootEpoch: number; appEpoch: number; binary: string; timeoutMs: number; maxParallel: number }
export interface ControlS3Location { endpoint: string; bucket: string; prefix: string; region: string; pageSize: number; maxPages: number; maxEntries: number }
export type ControlBackupConfiguration = ControlBackupCommon & (
  { kind?: 'directory'; root: string; mountPoint: string } |
  ({ kind: 's3'; credentialsPath: string } & ControlS3Location)
);

export interface ControlConfiguration {
  version: 1;
  port: number;
  certificatePath: string;
  privateKeyPath: string;
  tenantCredentialsPath: string;
  operatorTokenPath?: string;
  dstackEndpoint: string;
  paths: { state: string; authority: string; packages: string; content: string; checkpoints: string; transferStaging: string; gateway: string; provisionJournal: string; bootstrapJournal: string };
  releasePath: string;
  readiness: { verifierOrigin: string; caPath: string; evidenceTimeoutMs: number; healthTimeoutMs: number; readyLifetimeMs: number };
  phala: { apiKeyPath: string; workspace: string; templatePath: string; routing: InstanceRoutingPolicy; apiTimeoutMs: number; provisionTimeoutMs: number; inventory: InventoryOptions };
  bootstrap: { templatePath: string; pinnedKmsSigningKey: string; keyEvidence: 'timestamp-v1' | 'legacy-pinned-root'; timeoutMs: number };
  pool: PoolConfig;
  backup: ControlBackupConfiguration;
  inference: { apiKeyPath: string; policyPath: string; githubProvenanceTokenPath?: string };
  market: { tokenPath: string; policyPath: string; limits: MarketLimits; uploadOrigins: string[]; downloadOrigins: string[] };
  limits: { contentBytes: number; gatewayRecordBytes: number; gatewayThreadBytes: number; checkpoint: CheckpointLimits; checkpointUploads?: number };
  schedulerIntervalMs: number;
  idleTimeoutMs: number;
  requestTimeoutMs: number;
  shutdownTimeoutMs: number;
}
function fields(value: unknown, required: readonly string[], optional: readonly string[] = []): asserts value is Record<string, unknown> {
  invariant(value && typeof value === 'object' && !Array.isArray(value) && required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key)), 'CONTROL_CONFIG', 'Required configuration fields are missing or unknown.');
}
export function canonicalPath(value: unknown): string {
  invariant(typeof value === 'string' && value === resolve(value) && value !== '/' && !/[\x00-\x1f,]/.test(value), 'CONTROL_PATH', 'A canonical absolute path is required.');
  return value;
}
const contains = (root: string, value: string): boolean => value === root || value.startsWith(root + sep);
export function validateControlConfiguration(raw: unknown, configPath: string): ControlConfiguration {
  fields(raw, ['version', 'port', 'certificatePath', 'privateKeyPath', 'tenantCredentialsPath', 'dstackEndpoint', 'paths', 'releasePath', 'readiness', 'phala', 'bootstrap', 'pool', 'backup', 'inference', 'market', 'limits', 'schedulerIntervalMs', 'idleTimeoutMs', 'requestTimeoutMs', 'shutdownTimeoutMs'], ['operatorTokenPath']);
  invariant(raw.version === 1, 'CONTROL_CONFIG', 'Unsupported control configuration version.');
  fields(raw.paths, ['state', 'authority', 'packages', 'content', 'checkpoints', 'transferStaging', 'gateway', 'provisionJournal', 'bootstrapJournal']);
  fields(raw.readiness, ['verifierOrigin', 'caPath', 'evidenceTimeoutMs', 'healthTimeoutMs', 'readyLifetimeMs']);
  fields(raw.phala, ['apiKeyPath', 'workspace', 'templatePath', 'routing', 'apiTimeoutMs', 'provisionTimeoutMs', 'inventory']);
  fields(raw.bootstrap, ['templatePath', 'pinnedKmsSigningKey', 'keyEvidence', 'timeoutMs']);
  fields(raw.pool, ['maxLive', 'desiredReady'], ['maxWorkers', 'maxProvisionConcurrency', 'maxReadinessConcurrency', 'maxDestroyConcurrency', 'maxProvisionAttempts', 'maxReadinessAttempts', 'maxDestroyAttempts', 'retryBaseMs', 'retryMaxMs', 'inventoryMaxAgeMs', 'readinessRefreshAheadMs', 'discoveryTimeoutMs', 'operationRecoveryDelayMs']);
  const backupFields = ['rootEpoch', 'appEpoch', 'binary', 'timeoutMs', 'maxParallel'];
  invariant(raw.backup && typeof raw.backup === 'object' && !Array.isArray(raw.backup), 'CONTROL_CONFIG', 'Explicit backup configuration is required.');
  if ('kind' in raw.backup && raw.backup.kind === 's3') fields(raw.backup, [...backupFields, 'kind', 'credentialsPath', 'endpoint', 'bucket', 'prefix', 'region', 'pageSize', 'maxPages', 'maxEntries']);
  else { fields(raw.backup, [...backupFields, 'root', 'mountPoint'], ['kind']); invariant(raw.backup.kind === undefined || raw.backup.kind === 'directory', 'CONTROL_CONFIG', 'Unsupported backup backend.'); }
  fields(raw.inference, ['apiKeyPath', 'policyPath'], ['githubProvenanceTokenPath']);
  fields(raw.market, ['tokenPath', 'policyPath', 'limits', 'uploadOrigins', 'downloadOrigins']);
  fields(raw.market.limits, ['maxArtifactBytes', 'maxReportBytes', 'operationTimeoutMs', 'maxConcurrentOperations', 'maxDiscoveryPages']);
  fields(raw.limits, ['contentBytes', 'gatewayRecordBytes', 'gatewayThreadBytes', 'checkpoint'], ['checkpointUploads']);
  if (Object.hasOwn(raw.limits, 'checkpointUploads')) positiveInteger(raw.limits.checkpointUploads as number, 1000);
  fields(raw.limits.checkpoint, ['maxFiles', 'maxBytes', 'maxFileBytes', 'maxDepth', 'maxManifestBytes']);
  const config = structuredClone(raw) as unknown as ControlConfiguration;
  const roots = [...Object.values(config.paths), ...(config.backup.kind === 's3' ? [] : [config.backup.root])].map(canonicalPath);
  invariant(roots.every((value, index) => roots.slice(index + 1).every(other => !contains(value, other) && !contains(other, value))), 'CONTROL_PATH', 'State, packages, checkpoints, journals and backup require separate roots.');
  const protectedPaths = [configPath, config.certificatePath, config.privateKeyPath, config.tenantCredentialsPath, config.releasePath, config.readiness.caPath, config.phala.apiKeyPath, config.phala.templatePath, config.bootstrap.templatePath, config.inference.apiKeyPath, config.inference.policyPath, config.market.tokenPath, config.market.policyPath, config.backup.binary, ...(config.operatorTokenPath === undefined ? [] : [config.operatorTokenPath]), ...(config.inference.githubProvenanceTokenPath === undefined ? [] : [config.inference.githubProvenanceTokenPath]), ...(config.backup.kind === 's3' ? [config.backup.credentialsPath] : [])].map(canonicalPath);
  invariant(protectedPaths.every(value => roots.every(root => !contains(root, value))), 'CONTROL_PATH', 'Credentials, configuration and executables cannot live in mutable data roots.');
  if (config.backup.kind === 's3') {
    // Constructor validation is pure; no SDK client, network or credentials lookup.
    new S3BackupRepository({ ...config.backup, environment: { AWS_ACCESS_KEY_ID: 'validation-only', AWS_SECRET_ACCESS_KEY: 'validation-only' } });
  } else {
    canonicalPath(config.backup.mountPoint);
    invariant(contains(config.backup.mountPoint, config.backup.root), 'BACKUP_MOUNT', 'Backup storage must be under its explicit mounted root.');
  }
  canonicalPath(config.dstackEndpoint);
  invariant(config.dstackEndpoint === '/var/run/dstack.sock', 'DSTACK_SOCKET_REQUIRED', 'Use the measured local dstack Unix socket.');
  positiveInteger(config.port, 65535); invariant(config.port > 1024, 'CONTROL_CONFIG', 'Use an unprivileged listener.');
  positiveInteger(config.schedulerIntervalMs, 60_000); positiveInteger(config.idleTimeoutMs, 86_400_000); positiveInteger(config.requestTimeoutMs, 900_000); positiveInteger(config.shutdownTimeoutMs, 300_000);
  positiveInteger(config.pool.maxLive, 1000);
  invariant(Number.isSafeInteger(config.pool.desiredReady) && config.pool.desiredReady >= 0 && config.pool.desiredReady <= config.pool.maxLive, 'CONTROL_CONFIG', 'Explicit ready capacity must fit the account limit.');
  for (const value of [config.backup.rootEpoch, config.backup.appEpoch]) invariant(Number.isSafeInteger(value) && value >= 0, 'BACKUP_KMS', 'Recovery requires explicit dstack key epochs.');
  for (const value of [config.readiness.evidenceTimeoutMs, config.readiness.healthTimeoutMs, config.readiness.readyLifetimeMs, config.phala.apiTimeoutMs, config.phala.provisionTimeoutMs, config.bootstrap.timeoutMs, config.backup.timeoutMs]) positiveInteger(value, 3_600_000);
  config.pool = resolveControlPoolConfig(config.pool, { bootstrapTimeoutMs: config.bootstrap.timeoutMs, apiTimeoutMs: config.phala.apiTimeoutMs });
  positiveInteger(config.backup.maxParallel, 50); positiveInteger(config.limits.contentBytes, 16 * 1024 * 1024); positiveInteger(config.limits.gatewayRecordBytes, 16 * 1024 * 1024); positiveInteger(config.limits.gatewayThreadBytes, 1024 ** 3);
  invariant(config.limits.gatewayThreadBytes >= config.limits.gatewayRecordBytes && config.limits.gatewayRecordBytes >= Math.ceil(config.market.limits.maxArtifactBytes * 4 / 3) + 4096, 'GATEWAY_LIMIT', 'Durable records must fit the explicitly bounded artifact payload.');
  invariant(typeof config.phala.workspace === 'string' && config.phala.workspace.trim().length > 0 && typeof config.bootstrap.pinnedKmsSigningKey === 'string' && /^(02|03)[a-f0-9]{64}$/.test(config.bootstrap.pinnedKmsSigningKey), 'CONTROL_CONFIG', 'Explicit workspace and approved KMS signer are required.');
  invariant(['timestamp-v1', 'legacy-pinned-root'].includes(config.bootstrap.keyEvidence), 'CONTROL_CONFIG', 'Choose the KMS key evidence policy explicitly.');
  new DstackVerifier(config.readiness.verifierOrigin);
  return config;
}
export async function readControlConfiguration(path: string): Promise<ControlConfiguration> { return validateControlConfiguration(await readPrivateJson(path), path); }

/** Checks a real separate filesystem mount; its operational failure domain still needs recovery evidence. */
export async function prepareControlDirectories(config: ControlConfiguration): Promise<void> {
  if (config.backup.kind !== 's3') {
    const mount = canonicalPath(config.backup.mountPoint);
    invariant(await realpath(mount) === mount, 'BACKUP_MOUNT', 'Backup mount cannot contain links.');
    const entries = (await readFile('/proc/self/mountinfo', 'utf8')).split('\n').map(line => line.split(' '));
    const found = entries.find(parts => parts[4]?.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8))) === mount);
    const filesystem = found?.[found.indexOf('-') + 1];
    invariant(found && filesystem && !['tmpfs', 'ramfs', 'overlay'].includes(filesystem), 'BACKUP_MOUNT', 'The explicit persistent backup mount is not mounted.');
  }
  for (const root of [...Object.values(config.paths), ...(config.backup.kind === 's3' ? [] : [config.backup.root])]) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    invariant(await realpath(root) === root, 'CONTROL_PATH', 'Trusted roots cannot contain links.');
    const handle = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { const metadata = await handle.stat(); invariant((metadata.mode & 0o077) === 0 && metadata.uid === process.getuid?.(), 'CONTROL_PATH', 'Trusted roots must be private and owned by the service.'); await handle.sync(); }
    finally { await handle.close(); }
    const parent = await open(dirname(root), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await parent.sync(); } finally { await parent.close(); }
  }
  if (config.backup.kind !== 's3') {
    const backupDevice = (await stat(config.backup.root)).dev;
    invariant((await Promise.all(Object.values(config.paths).map(path => stat(path)))).every(primary => primary.dev !== backupDevice), 'BACKUP_MOUNT', 'Backup must use a separate mounted filesystem from all primary state roots.');
  }
  // SQLite must not follow pre-existing files supplied outside the trusted owner.
  for (const file of [join(config.paths.state, 'control.db'), join(config.paths.gateway, 'gateway.db')]) {
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        const handle = await open(file + suffix, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try { const metadata = await handle.stat(); invariant(metadata.isFile() && metadata.nlink === 1 && (metadata.mode & 0o077) === 0 && metadata.uid === process.getuid?.(), 'CONTROL_PATH', 'Database files must be owned private regular files.'); }
        finally { await handle.close(); }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }
}
