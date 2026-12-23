import { AsyncLocalStorage } from 'node:async_hooks';
import type { IncomingMessage, RequestListener } from 'node:http';
import { join } from 'node:path';
import type { Lease, ThreadScope } from '../core/contracts.ts';
import { invariant, publicError } from '../core/errors.ts';
import { ControlStore } from '../control/store.ts';
import { TenantAuthenticator } from '../control/auth.ts';
import { OperatorAuthenticator } from '../control/operator.ts';
import { createOperatorAssignmentHandler } from '../control/assignments.ts';
import { ThreadContentStore } from '../control/content.ts';
import { PackageRegistry } from '../build/registry.ts';
import { FileCheckpointStore } from '../storage/checkpoints.ts';
import { DirectoryBackupRepository, DstackBackupKeys, ResticBackups } from '../backup/restic.ts';
import { S3BackupRepository, type S3BackupEnvironment } from '../backup/s3.ts';
import { WarmPoolController } from '../pool/controller.ts';
import { validatePoolRelease, type PoolRelease, type ReadinessOptions } from '../pool/readiness.ts';
import { createPhalaApi, FileProvisionJournal, PhalaWorkerProvider, type PhalaTemplate } from '../providers/phala.ts';
import { createPhalaDiscoveryApi, createPhalaWorkerDiscovery, PhalaAccountInventory } from '../providers/discovery.ts';
import { createPhalaBootstrapApi, FileBootstrapJournal, PhalaWorkerBootstrap } from '../providers/bootstrap.ts';
import { connectVerifiedDestination } from '../providers/channel.ts';
import { object } from '../providers/attestation.ts';
import { createNearInferenceService } from '../inference/index.ts';
import { validatePolicy } from '../inference/policy.ts';
import { createControlMarketJournal, createMarketService } from '../market/index.ts';
import type { MarketScope } from '../market/types.ts';
import { createControlBootstrap } from './control-bootstrap.ts';
import { readControlConfiguration, prepareControlDirectories } from './control-config.ts';
import { readPrivateFile, readPrivateJson } from './config-file.ts';
import { AssignmentPolicy } from './gateway-policy.ts';
import { GatewayRecords } from './gateway-records.ts';
import { validateWorkerTemplate } from './worker-config.ts';
import { assertWorkerTurnRpcBudget } from '../worker/turn-budget.ts';
import { admitGatewayCapability, assertGatewayLeaseActive } from './gateway-authorization.ts';
import { validateControlBootstrapReceipt, type ControlBootstrapReceipt } from './control-health.ts';
import { createControlWorkerDiscovery } from './control-discovery.ts';
import { ControlStartupProgress, settleControlStartupCleanup, closeControlOwnedStorage } from './control-startup-state.ts';

const onError = (error: unknown) => { process.stderr.write(`Control service: ${publicError(error).code}\n`); };
async function secret(path: string): Promise<string> {
  const value = (await readPrivateFile(path, 64 * 1024)).toString('utf8').trim();
  invariant(value.length > 0 && !/[\x00-\x1f]/.test(value), 'CONTROL_SECRET', 'A bounded private credential file is required.');
  return value;
}
function capability(request: IncomingMessage): string {
  const value = request.headers.authorization;
  invariant(typeof value === 'string' && /^Bearer [A-Za-z0-9_-]{1,256}$/.test(value), 'UNAUTHORIZED', 'A scoped capability is required.', 401);
  return value.slice(7);
}

/** Real adapters only. Calling this function admits live cloud work after startup; tests never call it. */
export async function startControl(configPath: string, receipt?: ControlBootstrapReceipt, progress = new ControlStartupProgress()) {
  progress.advance('service_configuration');
  const bootstrapReceipt = receipt === undefined ? undefined : validateControlBootstrapReceipt(receipt);
  process.umask(0o077);
  const config = await readControlConfiguration(configPath);
  progress.advance('service_files');
  const [certificate, key, ca, tenantFile, releaseFile, phalaTemplate, workerTemplateFile, inferencePolicyFile, assignmentFile, phalaKey, nearKey, marketToken, githubProvenanceToken] = await Promise.all([
    readPrivateFile(config.certificatePath, 128 * 1024), readPrivateFile(config.privateKeyPath, 64 * 1024), readPrivateFile(config.readiness.caPath, 128 * 1024),
    readPrivateJson(config.tenantCredentialsPath), readPrivateJson(config.releasePath), readPrivateJson(config.phala.templatePath), readPrivateJson(config.bootstrap.templatePath),
    readPrivateJson(config.inference.policyPath), readPrivateJson(config.market.policyPath), secret(config.phala.apiKeyPath), secret(config.inference.apiKeyPath), secret(config.market.tokenPath),
    config.inference.githubProvenanceTokenPath === undefined ? undefined : readPrivateFile(config.inference.githubProvenanceTokenPath, 1024).then(bytes => {
      const token = bytes.toString('utf8');
      invariant(/^[\x21-\x7e]{8,1024}$/.test(token), 'CONTROL_SECRET', 'A bounded literal GitHub provenance credential is required.');
      return token;
    }),
  ]);
  const backupEnvironment = config.backup.kind === 's3' ? await readPrivateJson(config.backup.credentialsPath) as unknown as S3BackupEnvironment : undefined;
  progress.advance('service_policy');
  const backupRepository = config.backup.kind === 's3'
    ? new S3BackupRepository({ ...config.backup, environment: backupEnvironment! })
    : new DirectoryBackupRepository(config.backup.root);
  const workerTemplate = validateWorkerTemplate(workerTemplateFile);
  assertWorkerTurnRpcBudget(workerTemplate.turnTimeoutMs, config.requestTimeoutMs);
  const release = validatePoolRelease(releaseFile as unknown as PoolRelease);
  invariant(Object.hasOwn(object(inferencePolicyFile.limits), 'maxConcurrentRequests'), 'INFERENCE_POLICY', 'Control startup requires explicit inference concurrency.');
  const inferencePolicy = validatePolicy(inferencePolicyFile);
  invariant(Array.isArray(tenantFile.tenants) && Object.keys(tenantFile).length === 1, 'AUTH_CONFIG_REQUIRED', 'Tenant file requires an explicit tenants list.');
  const auth = new TenantAuthenticator(tenantFile.tenants as { tenantId: string; token: string }[]);
  const operatorAuth = config.operatorTokenPath === undefined ? undefined : new OperatorAuthenticator(await secret(config.operatorTokenPath), [
    ...(tenantFile.tenants as { token: string }[]).map(entry => entry.token), phalaKey, nearKey, marketToken,
    ...(githubProvenanceToken === undefined ? [] : [githubProvenanceToken]),
    ...Object.values(backupEnvironment ?? {}).filter((value): value is string => typeof value === 'string'),
  ]);
  invariant(Object.keys(assignmentFile).length === 1 && Array.isArray(assignmentFile.assignments), 'MARKET_POLICY', 'Assignment policy file requires an explicit assignments list.');
  invariant(workerTemplate.imageDigest === release.imageDigest && typeof workerTemplate.image === 'string' && workerTemplate.image.endsWith('@' + release.imageDigest) && workerTemplate.port === config.phala.routing.guestPort && config.phala.routing.kind === 'gateway-passthrough' && config.phala.routing.gatewayDomains.includes(String(workerTemplate.gatewayDomain)), 'BOOTSTRAP_CONFIG', 'Worker template must match the pinned release and exact routing policy.');
  const profiles = workerTemplate.modelProfiles;
  for (const profile of Object.values(profiles)) {
    invariant(profile.model === inferencePolicy.model && profile.contextTokens <= inferencePolicy.limits.maxTotalTokens && profile.outputTokens <= inferencePolicy.limits.maxOutputTokens, 'MODEL_PROFILE', 'Worker model limits must match the approved inference policy.');
  }
  invariant(phalaTemplate.approvedComposeHash === release.composeHash && phalaTemplate.approvedOsImageHash === release.osImageHash, 'UNAPPROVED_RELEASE', 'Provisioning template and approved release differ.');
  invariant(Array.isArray(phalaTemplate.environmentKeys) && JSON.stringify([...phalaTemplate.environmentKeys].sort()) === JSON.stringify(['TEE_BOOTSTRAP_ID', 'TEE_WORKER_BOOTSTRAP']), 'BOOTSTRAP_CONFIG', 'Initial measured compose must allow exactly the two supervisor bootstrap fields.');
  progress.advance('service_storage');
  await prepareControlDirectories(config);
  const lifetime = new AbortController();
  progress.resourcesAcquired();
  const store = progress.construct(() => new ControlStore({ path: join(config.paths.state, 'control.db'), authorityDirectory: config.paths.authority, mode: 'phala', maxWorkers: config.pool.maxLive }));
  let records: GatewayRecords | undefined;
  let service: ReturnType<typeof createControlBootstrap> | undefined;
  let pool: WarmPoolController | undefined;
  let inference: ReturnType<typeof createNearInferenceService> | undefined;
  const active = (lease: Lease): void => assertGatewayLeaseActive(store, lifetime.signal, lease);
  const assertScope = (scope: ThreadScope & { assignmentId?: string }): void => {
    lifetime.signal.throwIfAborted();
    invariant(!store.authority.contains(scope) && !['deleting', 'deleted'].includes(store.getThread(scope).status), 'THREAD_DELETED', 'Thread is terminal.');
    if (scope.assignmentId !== undefined) invariant(store.assignmentFor(scope) === scope.assignmentId, 'MARKET_SCOPE', 'Assignment does not match the thread.');
  };
  try {
    progress.advance('service_gateways');
    records = progress.construct(() => new GatewayRecords({ path: join(config.paths.gateway, 'gateway.db'), maxRecordBytes: config.limits.gatewayRecordBytes, maxThreadBytes: config.limits.gatewayThreadBytes, assertScope,
      assertDeleted: scope => { store.assertDeletionSafe(scope); invariant(store.authority.contains(scope) && store.getThread(scope).status === 'deleting' && store.workersForThread(scope).every(worker => store.workerStatus(worker) === 'destroyed'), 'WORKER_DELETE_PENDING', 'Destroy every assigned worker before removing gateway records.'); },
    }));
    const durable = records;
    const assignments = new AssignmentPolicy(assignmentFile.assignments, scope => store.getThread(scope).packageDigest, Date.now, {
      deploymentFor: scope => store.getThread(scope), bindingFor: scope => store.assignmentBinding(scope),
    });
    for (const approval of assignments.approvals) {
      assignments.allowedTools(approval); store.bindAssignment(approval, approval.assignmentId);
    }
    const admitted = (request: IncomingMessage, purpose: 'inference' | 'market') => admitGatewayCapability({ store, signal: lifetime.signal, token: capability(request), purpose, authorizeAssignment: scope => { assignments.allowedTools(scope); } });
    const inferenceContext = new AsyncLocalStorage<Lease>();
    inference = progress.construct(() => createNearInferenceService({ apiKey: nearKey, policy: inferencePolicy, ...(githubProvenanceToken === undefined ? {} : { githubProvenanceToken }), authorize: async request => admitted(request, 'inference').guard,
      recordEvidence: async evidence => {
        const lease = inferenceContext.getStore(); invariant(lease, 'GATEWAY_SCOPE', 'Inference evidence requires its admitted thread.');
        active(lease); await durable.recordEvidence({ tenantId: lease.tenantId, threadId: lease.threadId }, evidence);
      },
    }));
    const inferenceService = inference;
    const inferenceHandler: RequestListener = (request, response) => {
      const context = admitted(request, 'inference');
      return inferenceContext.run(context.lease, () => inferenceService.handler(request, response));
    };
    const journal = createControlMarketJournal({
      prepareOutbox(lease, kind, key, ref) { active(lease); return store.prepareOutbox(lease, kind, key, ref); },
      transitionOutbox(lease, id, status) { active(lease); store.transitionOutbox(lease, id, status); },
      reconcileOutbox(lease, id, proof, outcome) { active(lease); store.reconcileOutbox(lease, id, proof, outcome); },
    }, durable);
    const market = createMarketService({ marketToken, uploadOrigins: config.market.uploadOrigins, downloadOrigins: config.market.downloadOrigins, limits: config.market.limits, journal, artifacts: durable,
      authorize: async request => {
        const admission = admitted(request, 'market');
        invariant(admission.assignmentId, 'MARKET_SCOPE', 'Market requires an assignment.');
        const scope: MarketScope = { tenantId: admission.lease.tenantId, threadId: admission.lease.threadId, assignmentId: admission.assignmentId };
        return { ...scope, lease: admission.lease, guard: admission.guard, allowedTools: assignments.allowedTools(scope) };
      },
      approveOutput: (context, kind, value) => assignments.approveOutput(context, kind, value),
      log: event => { process.stdout.write(`Market operation: ${event.outcome}\n`); },
    });
    // Authenticated read-only tool discovery must complete before serving MCP requests.
    progress.advance('market_discovery');
    await market.gateway.initialize(lifetime.signal);
    progress.advance('worker_adapters');
    const cloud = { apiKey: phalaKey, workspace: config.phala.workspace, timeoutMs: config.phala.apiTimeoutMs };
    const provisionJournal = new FileProvisionJournal(config.paths.provisionJournal);
    const provider = new PhalaWorkerProvider({ api: createPhalaApi(cloud), journal: provisionJournal, template: phalaTemplate as unknown as PhalaTemplate, timeoutMs: config.phala.provisionTimeoutMs });
    const discoveryApi = createPhalaDiscoveryApi(cloud);
    const inventory = new PhalaAccountInventory({ api: discoveryApi, sink: store.pool, inventory: config.phala.inventory });
    const discovery = createPhalaWorkerDiscovery({ api: discoveryApi, routing: config.phala.routing, timeoutMs: config.phala.apiTimeoutMs });
    const readiness: ReadinessOptions = { verifierOrigin: config.readiness.verifierOrigin, ca, evidenceTimeoutMs: config.readiness.evidenceTimeoutMs, healthTimeoutMs: config.readiness.healthTimeoutMs, readyLifetimeMs: config.readiness.readyLifetimeMs };
    const bootstrapApi = createPhalaBootstrapApi(cloud);
    const workerBootstrap = new PhalaWorkerBootstrap({ api: bootstrapApi, journal: new FileBootstrapJournal(config.paths.bootstrapJournal), pinnedKmsSigningKey: config.bootstrap.pinnedKmsSigningKey, keyEvidence: config.bootstrap.keyEvidence, environmentKeys: ['TEE_WORKER_BOOTSTRAP', 'TEE_BOOTSTRAP_ID'], timeoutMs: config.bootstrap.timeoutMs,
      environment: async worker => [{ key: 'TEE_WORKER_BOOTSTRAP', value: JSON.stringify({ ...workerTemplate, workerId: worker.workerId }) }],
      observe: async (worker, bootstrapId, signal) => {
        const target = await discovery(worker.workerId, signal); if (!target) return null;
        invariant(target.appId === worker.appId, 'BOOTSTRAP_TARGET', 'Worker app changed during bootstrap.');
        const destination = await connectVerifiedDestination({ origin: target.origin, verifierOrigin: readiness.verifierOrigin, ca, signal, evidenceTimeoutMs: readiness.evidenceTimeoutMs!, requestTimeoutMs: readiness.healthTimeoutMs!, maxResponseBytes: 16 * 1024,
          policy: { releases: [{ appId: target.appId, composeHash: release.composeHash, osImageHash: release.osImageHash, keyProviderId: release.keyProviderId, minimumAppEpoch: release.minimumAppEpoch }], expectedInstanceId: target.instanceId, allowedAdvisoryIds: release.allowedAdvisoryIds },
        });
        try {
          const response = await destination.request('/v1/health', { signal }); if (response.status !== 200) return null;
          const health = object(await response.json());
          invariant(health.schema === 'tee-agents/worker-health@1' && health.workerId === worker.workerId && health.instanceId === target.instanceId && health.bootstrapId === bootstrapId && health.runtimeVersion === release.runtimeVersion && health.imageDigest === release.imageDigest && health.stateFormat === release.stateFormat, 'BOOTSTRAP_OBSERVATION', 'Attested bootstrap health differs from the enrolled configuration.');
          invariant(typeof health.environmentDigest === 'string' && /^[a-f0-9]{64}$/.test(health.environmentDigest), 'BOOTSTRAP_OBSERVATION', 'Attested health must include its actual bootstrap configuration digest.');
          if (health.phase !== 'unassigned' || health.everAssigned !== false || health.threadId !== null || health.activeOperations !== 0 || health.browserReady !== true || health.toolsReady !== true) return null;
          signal.throwIfAborted(); return { ...worker, instanceId: target.instanceId, bootstrapId, environmentDigest: health.environmentDigest };
        } finally { destination.close(); }
      },
    });
    pool = progress.construct(() => new WarmPoolController({ provider, inventory: store.pool, release, readiness, config: config.pool,
      discover: createControlWorkerDiscovery({ composeHash: release.composeHash, api: bootstrapApi, bootstrap: workerBootstrap, discover: discovery, signal: lifetime.signal }),
    }));
    const initializedPool = pool;
    const backups = new ResticBackups({ repository: backupRepository, keys: new DstackBackupKeys({ socket: config.dstackEndpoint, rootEpoch: config.backup.rootEpoch, appEpoch: config.backup.appEpoch }), binary: config.backup.binary, timeoutMs: config.backup.timeoutMs, maxParallel: config.backup.maxParallel });
    progress.advance('service_construction');
    service = progress.construct(() => createControlBootstrap({ store, auth, content: new ThreadContentStore(config.paths.content, config.limits.contentBytes), registry: new PackageRegistry(config.paths.packages, release.imageDigest), files: new FileCheckpointStore(config.paths.checkpoints, { limits: config.limits.checkpoint }), backups, stagingDirectory: config.paths.transferStaging,
      ...(config.limits.checkpointUploads === undefined ? {} : { maxConcurrentCheckpointUploads: config.limits.checkpointUploads }),
      ...(bootstrapReceipt === undefined ? {} : { bootstrapReceipt }),
      ...(operatorAuth === undefined ? {} : { operator: { auth: operatorAuth, journal: provisionJournal, template: phalaTemplate as unknown as PhalaTemplate,
        assignments: createOperatorAssignmentHandler({ auth: operatorAuth, store, policy: assignments }), messageReceipts: durable, reportReceipts: durable, inferenceEvidence: durable } }),
      provider, pool: initializedPool, refreshInventory: async () => { const result = await inventory.observe(lifetime.signal); invariant(result.complete, 'POOL_INVENTORY_UNKNOWN', 'Complete account inventory is required before provisioning.'); },
      release, readiness, identity: { cert: certificate, key }, certificatePath: config.certificatePath, dstackEndpoint: config.dstackEndpoint, modelProfiles: new Set(Object.keys(profiles)), inference: inferenceHandler, market: market.handler,
      removeGatewayState: scope => durable.removeThread(scope), onError, schedulerIntervalMs: config.schedulerIntervalMs, idleTimeoutMs: config.idleTimeoutMs, requestTimeoutMs: config.requestTimeoutMs,
    }));
    const running = service;
    progress.advance('listener');
    await progress.beforeAdmission();
    await new Promise<void>((resolve, reject) => {
      running.server.once('error', reject); running.server.listen(config.port, '0.0.0.0', () => { progress.admissionStarted(); running.server.removeListener('error', reject); resolve(); });
    });
    progress.advance('serving');
    running.startScheduler();
    let closing: Promise<void> | undefined;
    return { server: running.server, shutdownTimeoutMs: config.shutdownTimeoutMs,
      close(): Promise<void> {
        closing ??= (async () => {
          lifetime.abort(); inferenceService.gateway.close();
          await closeControlOwnedStorage(async () => { await running.close(); await inferenceService.gateway.whenRequestsSettled(); }, [durable, store]);
        })(); return closing;
      },
    };
  } catch (error) {
    // Preserve the original failure. A rejected or unfinished cleanup must never
    // qualify this process for a replacement diagnostic listener.
    lifetime.abort(); let settled = true;
    try { inference?.gateway.close(); } catch { settled = false; }
    try {
      await closeControlOwnedStorage(async () => {
        const cleanup = await settleControlStartupCleanup([
          () => service?.close(), () => pool?.close(), () => inference?.gateway.whenRequestsSettled(),
        ], config.shutdownTimeoutMs);
        // A rejection can itself be an internal HTTP deadline while a scan still
        // owns SQLite. Neither that case nor a timeout permits closing storage.
        if (!settled || cleanup !== 'complete') throw error;
      }, [...(records ? [records] : []), store]);
      progress.cleanupConfirmed();
    } catch { /* Preserve the original failure and retain uncertain storage ownership. */ }
    throw error;
  }
}
