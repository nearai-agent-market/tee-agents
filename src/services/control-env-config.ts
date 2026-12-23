import { createHash, createPublicKey } from 'node:crypto';
import { join } from 'node:path';
import { invariant } from '../core/errors.ts';
import { identifier, positiveInteger } from '../core/validate.ts';
import { TenantAuthenticator } from '../control/auth.ts';
import { OperatorAuthenticator } from '../control/operator.ts';
import { validatePolicy as validateInferencePolicy } from '../inference/policy.ts';
import type { InferencePolicy } from '../inference/types.ts';
import { createAuthorizedFileTransport } from '../market/files.ts';
import { MarketGateway } from '../market/gateway.ts';
import type { MarketDependencies } from '../market/types.ts';
import { validatePoolRelease, type PoolRelease } from '../pool/readiness.ts';
import { FileProvisionJournal, PhalaWorkerProvider, type PhalaApi, type PhalaTemplate } from '../providers/phala.ts';
import { createPhalaWorkerDiscovery, PhalaAccountInventory, type PhalaDiscoveryApi } from '../providers/discovery.ts';
import { FileCheckpointStore } from '../storage/checkpoints.ts';
import { validateControlConfiguration, type ControlConfiguration, type ControlS3Location } from './control-config.ts';
import { S3BackupRepository, type S3BackupEnvironment } from '../backup/s3.ts';
import { AssignmentPolicy, type AssignmentAuthorization } from './gateway-policy.ts';
import { validateWorkerTemplate, type WorkerTemplate } from './worker-config.ts';
import { assertWorkerTurnRpcBudget } from '../worker/turn-budget.ts';

export const CONTROL_STATE_PATH = '/dstack/persistent/tee-agents-control';
export const CONTROL_BACKUP_MOUNT = '/mnt/tee-agents-backup';
export const CONTROL_PUBLIC_PORT = 8443;
export const CONTROL_VERIFIER_ORIGIN = 'http://127.0.0.1:8080';
export const CONTROL_ENVIRONMENT_KEYS = Object.freeze(['TEE_BOOTSTRAP_ID', 'TEE_CONTROL_BOOTSTRAP']);
export const CONTROL_BOOTSTRAP_MAX_BYTES = 480 * 1024;
export interface ControlSettings {
  readiness: Omit<ControlConfiguration['readiness'], 'caPath'>;
  phala: Omit<ControlConfiguration['phala'], 'apiKeyPath' | 'templatePath'>;
  bootstrap: Omit<ControlConfiguration['bootstrap'], 'templatePath'>;
  pool: ControlConfiguration['pool'];
  backup: Pick<ControlConfiguration['backup'], 'rootEpoch' | 'appEpoch' | 'timeoutMs' | 'maxParallel'> & ({ kind?: 'directory' } | ({ kind: 's3' } & ControlS3Location));
  market: Pick<ControlConfiguration['market'], 'limits' | 'uploadOrigins' | 'downloadOrigins'>;
  limits: ControlConfiguration['limits'];
  schedulerIntervalMs: number;
  idleTimeoutMs: number;
  requestTimeoutMs: number;
  shutdownTimeoutMs: number;
}
export interface SealedControlConfiguration {
  version: 1;
  gatewayDomain: string;
  tlsRootSpkiSha256: string;
  settings: ControlSettings;
  documents: {
    tenants: { tenants: { tenantId: string; token: string }[] };
    release: PoolRelease;
    phalaTemplate: PhalaTemplate;
    workerTemplate: WorkerTemplate;
    inferencePolicy: InferencePolicy;
    marketPolicy: { assignments: AssignmentAuthorization[] };
  };
  credentials: { phalaApiKey: string; nearApiKey: string; marketToken: string; githubProvenanceToken?: string; operatorToken?: string; backupS3?: S3BackupEnvironment };
}
function fields(raw: unknown, names: readonly string[]): asserts raw is Record<string, unknown> {
  invariant(raw && typeof raw === 'object' && !Array.isArray(raw) && names.every(key => Object.hasOwn(raw, key)) && Object.keys(raw).every(key => names.includes(key)), 'CONTROL_BOOTSTRAP', 'Sealed control configuration has missing or unknown fields.');
}
/** Fixed trusted paths; sealed inputs cannot select files, executables or storage mounts. */
export function controlConfiguration(value: SealedControlConfiguration, privateDirectory: string, identity: { certificatePath: string; keyPath: string }, root = CONTROL_STATE_PATH): ControlConfiguration {
  const file = (name: string) => join(privateDirectory, name);
  return validateControlConfiguration({
    version: 1, port: CONTROL_PUBLIC_PORT, dstackEndpoint: '/var/run/dstack.sock', certificatePath: identity.certificatePath, privateKeyPath: identity.keyPath,
    tenantCredentialsPath: file('tenants.json'), releasePath: file('release.json'),
    ...(value.credentials.operatorToken === undefined ? {} : { operatorTokenPath: file('operator-token') }),
    paths: Object.fromEntries(['state', 'authority', 'packages', 'content', 'checkpoints', 'transferStaging', 'gateway', 'provisionJournal', 'bootstrapJournal'].map(name => [name, join(root, name)])),
    ...value.settings,
    readiness: { ...value.settings.readiness, caPath: file('root-ca.pem') },
    phala: { ...value.settings.phala, apiKeyPath: file('phala-token'), templatePath: file('phala-template.json') },
    bootstrap: { ...value.settings.bootstrap, templatePath: file('worker-template.json') },
    backup: value.settings.backup.kind === 's3' ? { ...value.settings.backup, credentialsPath: file('backup-s3.json'), binary: '/usr/local/bin/restic' }
      : { ...value.settings.backup, root: join(CONTROL_BACKUP_MOUNT, 'repositories'), mountPoint: CONTROL_BACKUP_MOUNT, binary: '/usr/local/bin/restic' },
    inference: { apiKeyPath: file('near-token'), policyPath: file('inference-policy.json'),
      ...(value.credentials.githubProvenanceToken === undefined ? {} : { githubProvenanceTokenPath: file('github-provenance-token') }) },
    market: { ...value.settings.market, tokenPath: file('market-token'), policyPath: file('assignments.json') },
  }, file('control.json'));
}
/** Pure validation. No file, cloud, dstack or inference operation occurs here. */
export function validateSealedControlConfiguration(raw: unknown): SealedControlConfiguration {
  fields(raw, ['version', 'gatewayDomain', 'tlsRootSpkiSha256', 'settings', 'documents', 'credentials']);
  invariant(raw.version === 1 && Buffer.byteLength(JSON.stringify(raw)) <= CONTROL_BOOTSTRAP_MAX_BYTES, 'CONTROL_BOOTSTRAP', 'The sealed control configuration is unsupported or oversized.');
  invariant(typeof raw.gatewayDomain === 'string' && raw.gatewayDomain.split('.').length >= 2 && raw.gatewayDomain.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) && `${'a'.repeat(40)}-${CONTROL_PUBLIC_PORT}s.${raw.gatewayDomain}`.length <= 253, 'CONTROL_BOOTSTRAP', 'A canonical exact-instance gateway domain is required.');
  invariant(typeof raw.tlsRootSpkiSha256 === 'string' && /^[a-f0-9]{64}$/.test(raw.tlsRootSpkiSha256), 'CONTROL_BOOTSTRAP', 'An independently approved KMS root CA pin is required.');
  fields(raw.settings, ['readiness', 'phala', 'bootstrap', 'pool', 'backup', 'market', 'limits', 'schedulerIntervalMs', 'idleTimeoutMs', 'requestTimeoutMs', 'shutdownTimeoutMs']);
  fields(raw.documents, ['tenants', 'release', 'phalaTemplate', 'workerTemplate', 'inferencePolicy', 'marketPolicy']);
  const backup = raw.settings.backup;
  invariant(backup && typeof backup === 'object' && !Array.isArray(backup), 'CONTROL_BOOTSTRAP', 'Explicit backup configuration is required.');
  const s3 = 'kind' in backup && backup.kind === 's3';
  invariant(raw.credentials && typeof raw.credentials === 'object' && !Array.isArray(raw.credentials), 'CONTROL_BOOTSTRAP', 'Explicit trusted credentials are required.');
  fields(raw.credentials, ['phalaApiKey', 'nearApiKey', 'marketToken', ...(s3 ? ['backupS3'] : []), ...(Object.hasOwn(raw.credentials, 'operatorToken') ? ['operatorToken'] : []), ...(Object.hasOwn(raw.credentials, 'githubProvenanceToken') ? ['githubProvenanceToken'] : [])]);
  for (const key of ['phalaApiKey', 'nearApiKey', 'marketToken']) { const secret = raw.credentials[key]; invariant(typeof secret === 'string' && secret.length >= 8 && Buffer.byteLength(secret) <= 64 * 1024 && secret.trim() === secret && !/[\x00-\x20\x7f]/.test(secret), 'CONTROL_SECRET', 'A bounded literal credential is required.'); }
  if (Object.hasOwn(raw.credentials, 'githubProvenanceToken')) invariant(typeof raw.credentials.githubProvenanceToken === 'string' && /^[\x21-\x7e]{8,1024}$/.test(raw.credentials.githubProvenanceToken), 'CONTROL_SECRET', 'A bounded literal GitHub provenance credential is required.');
  const value = structuredClone(raw) as unknown as SealedControlConfiguration;
  // Extra generated-path fields must not be hidden by materialization overrides.
  fields(value.settings.readiness, ['verifierOrigin', 'evidenceTimeoutMs', 'healthTimeoutMs', 'readyLifetimeMs']);
  fields(value.settings.phala, ['workspace', 'routing', 'apiTimeoutMs', 'provisionTimeoutMs', 'inventory']);
  fields(value.settings.bootstrap, ['pinnedKmsSigningKey', 'keyEvidence', 'timeoutMs']);
  fields(value.settings.backup as unknown, ['rootEpoch', 'appEpoch', 'timeoutMs', 'maxParallel', ...(s3 ? ['kind', 'endpoint', 'bucket', 'prefix', 'region', 'pageSize', 'maxPages', 'maxEntries'] : Object.hasOwn(value.settings.backup, 'kind') ? ['kind'] : [])]);
  if (value.settings.backup.kind === 's3') new S3BackupRepository({ ...value.settings.backup, environment: value.credentials.backupS3! });
  else invariant(value.settings.backup.kind === undefined || value.settings.backup.kind === 'directory', 'CONTROL_BOOTSTRAP', 'Unsupported backup backend.');
  fields(value.settings.market, ['limits', 'uploadOrigins', 'downloadOrigins']);
  invariant(value.settings.readiness.verifierOrigin === CONTROL_VERIFIER_ORIGIN, 'CONTROL_BOOTSTRAP', 'Use the measured local control verifier.');
  const pending = join(CONTROL_STATE_PATH, 'private', 'validation');
  const config = controlConfiguration(value, pending, { certificatePath: join(pending, 'certificate.pem'), keyPath: join(pending, 'key.pem') });
  positiveInteger(config.readiness.evidenceTimeoutMs, 120_000); positiveInteger(config.readiness.healthTimeoutMs, 300_000); positiveInteger(config.readiness.readyLifetimeMs, 300_000);
  positiveInteger(config.phala.apiTimeoutMs, 120_000); positiveInteger(config.bootstrap.timeoutMs, 300_000);
  invariant(/^[A-Za-z0-9_-]{1,128}$/.test(config.phala.workspace), 'CONTROL_BOOTSTRAP', 'An explicit bounded Phala workspace is required.');
  for (const [key, number] of Object.entries(config.pool)) if (key !== 'desiredReady') positiveInteger(number, key.includes('Ms') ? 3_600_000 : 1000);
  invariant((config.pool.retryMaxMs ?? 60_000) >= (config.pool.retryBaseMs ?? 1000) && (config.pool.readinessRefreshAheadMs ?? 30_000) < config.readiness.readyLifetimeMs, 'CONTROL_BOOTSTRAP', 'Invalid pool retry or readiness refresh interval.');
  fields(value.documents.tenants, ['tenants']);
  invariant(Array.isArray(value.documents.tenants.tenants) && value.documents.tenants.tenants.length <= 1000, 'CONTROL_BOOTSTRAP', 'An explicit bounded tenant credential list is required.');
  for (const tenant of value.documents.tenants.tenants) fields(tenant, ['tenantId', 'token']);
  new TenantAuthenticator(value.documents.tenants.tenants);
  if (Object.hasOwn(value.credentials, 'operatorToken')) new OperatorAuthenticator(value.credentials.operatorToken!, [
    ...value.documents.tenants.tenants.map(tenant => tenant.token), value.credentials.phalaApiKey, value.credentials.nearApiKey, value.credentials.marketToken,
    ...(value.credentials.githubProvenanceToken === undefined ? [] : [value.credentials.githubProvenanceToken]),
    ...Object.values(value.credentials.backupS3 ?? {}),
  ]);
  fields(value.documents.marketPolicy, ['assignments']);
  new AssignmentPolicy(value.documents.marketPolicy.assignments, () => { throw new Error('No thread lookup during validation.'); });
  invariant(Array.isArray(value.settings.market.uploadOrigins) && value.settings.market.uploadOrigins.length <= 32 && Array.isArray(value.settings.market.downloadOrigins) && value.settings.market.downloadOrigins.length <= 32, 'CONTROL_BOOTSTRAP', 'Market file origins must be bounded.');
  createAuthorizedFileTransport({ ...value.settings.market, marketToken: value.credentials.marketToken });
  new MarketGateway({} as MarketDependencies, value.settings.market.limits);
  new FileCheckpointStore(config.paths.checkpoints, { limits: config.limits.checkpoint });
  value.documents.release = { ...validatePoolRelease(value.documents.release) };
  value.documents.workerTemplate = validateWorkerTemplate(value.documents.workerTemplate);
  assertWorkerTurnRpcBudget(value.documents.workerTemplate.turnTimeoutMs, config.requestTimeoutMs);
  invariant(value.documents.inferencePolicy?.limits && Object.hasOwn(value.documents.inferencePolicy.limits, 'maxConcurrentRequests'), 'CONTROL_BOOTSTRAP', 'Explicit inference concurrency is required.');
  value.documents.inferencePolicy = validateInferencePolicy(value.documents.inferencePolicy);
  const { release, workerTemplate, phalaTemplate, inferencePolicy } = value.documents;
  invariant(release.imageDigest === workerTemplate.imageDigest && phalaTemplate.approvedComposeHash === release.composeHash && phalaTemplate.approvedOsImageHash === release.osImageHash && workerTemplate.tlsRootSpkiSha256 === value.tlsRootSpkiSha256, 'CONTROL_BOOTSTRAP', 'Worker template, release and approved KMS root must agree.');
  const der = Buffer.from(release.keyProviderId, 'hex');
  try { invariant(der.length <= 256 && createPublicKey({ key: der, type: 'spki', format: 'der' }).export({ type: 'spki', format: 'der' }).equals(der) && createHash('sha256').update(der).digest('hex') === value.tlsRootSpkiSha256, 'CONTROL_BOOTSTRAP', 'Worker KMS key and root CA pin must agree.'); }
  catch { invariant(false, 'CONTROL_BOOTSTRAP', 'Worker KMS key and root CA pin must agree.'); }
  invariant(config.phala.routing.kind === 'gateway-passthrough' && config.phala.routing.guestPort === workerTemplate.port && config.phala.routing.gatewayDomains.includes(workerTemplate.gatewayDomain), 'CONTROL_BOOTSTRAP', 'The worker template must match its approved route.');
  for (const profile of Object.values(workerTemplate.modelProfiles)) invariant(profile.model === inferencePolicy.model && profile.contextTokens <= inferencePolicy.limits.maxTotalTokens && profile.outputTokens <= inferencePolicy.limits.maxOutputTokens, 'CONTROL_BOOTSTRAP', 'Worker model limits differ from the approved inference policy.');
  invariant(JSON.stringify([...(phalaTemplate.environmentKeys ?? [])].sort()) === JSON.stringify(['TEE_BOOTSTRAP_ID', 'TEE_WORKER_BOOTSTRAP']), 'CONTROL_BOOTSTRAP', 'Worker provisioning must allow exactly its two bootstrap fields.');
  // Constructors validate the existing provider/routing contracts without invoking adapters.
  const unavailable = new Proxy({}, { get: () => () => { throw new Error('No adapter calls during sealed validation.'); } });
  invariant(config.phala.inventory && typeof config.phala.inventory === 'object' && !Array.isArray(config.phala.inventory) && Object.keys(config.phala.inventory).every(key => ['pageSize', 'maxPages', 'maxItems', 'timeoutMs'].includes(key)), 'CONTROL_BOOTSTRAP', 'Inventory limits contain unknown fields.');
  new PhalaAccountInventory({ api: unavailable as PhalaDiscoveryApi, inventory: config.phala.inventory, sink: { observeAccount: async () => { throw new Error('No inventory effects during validation.'); } } });
  new PhalaWorkerProvider({ api: unavailable as PhalaApi, journal: new FileProvisionJournal(config.paths.provisionJournal), template: phalaTemplate, timeoutMs: config.phala.provisionTimeoutMs });
  createPhalaWorkerDiscovery({ api: unavailable as PhalaDiscoveryApi, routing: config.phala.routing, timeoutMs: config.phala.apiTimeoutMs });
  return value;
}
export function decodeControlEnvironment(environment: NodeJS.ProcessEnv): { bootstrapId: string; environmentDigest: string; configuration: SealedControlConfiguration } {
  const encoded = environment.TEE_CONTROL_BOOTSTRAP, bootstrapId = environment.TEE_BOOTSTRAP_ID;
  delete environment.TEE_CONTROL_BOOTSTRAP; delete environment.TEE_BOOTSTRAP_ID;
  invariant(typeof encoded === 'string' && Buffer.byteLength(encoded) > 0 && Buffer.byteLength(encoded) <= CONTROL_BOOTSTRAP_MAX_BYTES && typeof bootstrapId === 'string', 'CONTROL_BOOTSTRAP_PENDING', 'Control awaits its bounded sealed configuration.', 503);
  identifier(bootstrapId);
  const environmentDigest = createHash('sha256').update(JSON.stringify([{ key: 'TEE_BOOTSTRAP_ID', value: bootstrapId }, { key: 'TEE_CONTROL_BOOTSTRAP', value: encoded }].sort((a, b) => a.key.localeCompare(b.key)))).digest('hex');
  let raw: unknown; try { raw = JSON.parse(encoded); } catch { invariant(false, 'CONTROL_BOOTSTRAP', 'Cannot parse sealed control configuration.'); }
  return { bootstrapId, environmentDigest, configuration: validateSealedControlConfiguration(raw) };
}
