import { createHash, generateKeyPairSync } from 'node:crypto';
import { createWorkerManifest } from '../../src/services/deployment.ts';
import type { SealedControlConfiguration } from '../../src/services/control-env-config.ts';
import { policy } from '../inference/fixtures.ts';

export const controlInstance = '11'.repeat(20);
const rootDer = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ type: 'spki', format: 'der' });
/** Local structure-only fixture. No cloud identity, credential, or attestation is real. */
export function sealedControl(): SealedControlConfiguration {
  const worker = createWorkerManifest({ supervisorImage: `registry.example/services@sha256:${'22'.repeat(32)}`, osImage: 'dstack-0.6.7' });
  const inferencePolicy = policy(); inferencePolicy.limits.maxConcurrentRequests = 4;
  const tlsRootSpkiSha256 = createHash('sha256').update(rootDer).digest('hex');
  const destination = () => ({ origin: `https://${controlInstance}-8443s.gateway.example`, verifierOrigin: 'http://127.0.0.1:8080', policy: {
    expectedInstanceId: controlInstance, allowedAdvisoryIds: [], releases: [{ appId: 'aa'.repeat(20), composeHash: 'bb'.repeat(32), osImageHash: 'cc'.repeat(32), keyProviderId: rootDer.toString('hex'), minimumAppEpoch: 0 }],
  } });
  return {
    version: 1, gatewayDomain: 'gateway.example', tlsRootSpkiSha256,
    settings: {
      readiness: { verifierOrigin: 'http://127.0.0.1:8080', evidenceTimeoutMs: 30000, healthTimeoutMs: 5000, readyLifetimeMs: 120000 },
      phala: { workspace: 'synthetic-workspace', routing: { kind: 'gateway-passthrough', gatewayDomains: ['gateway.example'], guestPort: 8443 }, apiTimeoutMs: 30000, provisionTimeoutMs: 60000, inventory: {} },
      bootstrap: { pinnedKmsSigningKey: '02' + 'a'.repeat(64), keyEvidence: 'timestamp-v1', timeoutMs: 60000 }, pool: { maxLive: 5, desiredReady: 1 },
      backup: { rootEpoch: 0, appEpoch: 0, timeoutMs: 300000, maxParallel: 4 },
      market: { limits: { maxArtifactBytes: 131072, maxReportBytes: 131072, operationTimeoutMs: 60000, maxConcurrentOperations: 8, maxDiscoveryPages: 5 }, uploadOrigins: ['https://uploads.example.test'], downloadOrigins: ['https://market.near.ai'] },
      limits: { contentBytes: 4194304, gatewayRecordBytes: 1048576, gatewayThreadBytes: 16777216, checkpoint: { maxFiles: 20000, maxBytes: 1073741824, maxFileBytes: 268435456, maxDepth: 32, maxManifestBytes: 8388608 } },
      schedulerIntervalMs: 1000, idleTimeoutMs: 600000, requestTimeoutMs: 300000, shutdownTimeoutMs: 30000,
    },
    documents: {
      tenants: { tenants: [{ tenantId: 'synthetic-tenant', token: 'synthetic-tenant-token-for-local-tests' }] },
      release: { id: 'synthetic-release', composeHash: worker.composeHash, osImageHash: '33'.repeat(32), keyProviderId: rootDer.toString('hex'), minimumAppEpoch: 0, allowedAdvisoryIds: [], runtimeVersion: '2.6.7', imageDigest: `sha256:${'44'.repeat(32)}`, stateFormat: 1 },
      phalaTemplate: { namePrefix: 'synthetic', dockerCompose: worker.manifest.docker_compose_file!, instanceType: 'tdx.medium', osImage: 'dstack-0.6.7', approvedOsImageHash: '33'.repeat(32), approvedComposeHash: worker.composeHash, diskSizeGb: 20, kms: 'phala', environmentKeys: ['TEE_BOOTSTRAP_ID', 'TEE_WORKER_BOOTSTRAP'], appCompose: worker.manifest },
      workerTemplate: { image: `registry.example/runtime@sha256:${'44'.repeat(32)}`, imageDigest: `sha256:${'44'.repeat(32)}`, gatewayDomain: 'gateway.example', port: 8443, tlsRootSpkiSha256, dstackEndpoint: '/var/run/dstack.sock', modelProfiles: { confidential: { model: inferencePolicy.model, contextTokens: 8192, outputTokens: 1024 } }, connections: { authority: destination(), packages: destination(), storage: destination(), gateway: destination() } },
      inferencePolicy, marketPolicy: { assignments: [] },
    },
    credentials: { phalaApiKey: 'synthetic-phala-local-fixture', nearApiKey: 'synthetic-near-local-fixture', marketToken: 'aat_' + 'ab'.repeat(16) },
  };
}
export function controlEnvironment(value = sealedControl(), bootstrapId = 'synthetic-bootstrap'): NodeJS.ProcessEnv {
  return { TEE_BOOTSTRAP_ID: bootstrapId, TEE_CONTROL_BOOTSTRAP: JSON.stringify(value), RETAINED_PUBLIC_FIELD: 'public' };
}
export function sealedControlS3(): SealedControlConfiguration {
  const value = sealedControl();
  value.settings.backup = { ...value.settings.backup, kind: 's3', endpoint: 'https://s3.synthetic.example', bucket: 'synthetic-backups', prefix: 'tee-agents/control-one', region: 'us-east-1', pageSize: 1000, maxPages: 100, maxEntries: 10000 };
  value.credentials.backupS3 = { AWS_ACCESS_KEY_ID: 'synthetic-access-key', AWS_SECRET_ACCESS_KEY: 'synthetic-secret-key', AWS_SESSION_TOKEN: 'synthetic-session-token' };
  return value;
}
