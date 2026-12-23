import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { RequestListener } from 'node:http';
import type { CheckpointRef, Lease, OperationGuard, ThreadScope, WorkerProvider } from '../core/contracts.ts';
import { invariant } from '../core/errors.ts';
import { positiveInteger } from '../core/validate.ts';
import { ControlStore } from '../control/store.ts';
import type { TenantAuthenticator } from '../control/auth.ts';
import { ThreadContentStore, ThreadLocks } from '../control/content.ts';
import { PackageRegistry } from '../build/registry.ts';
import { validateBundle } from '../build/bundle.ts';
import { WorkerPackageService } from '../build/transfer.ts';
import { FileCheckpointStore } from '../storage/checkpoints.ts';
import { CheckpointTransferService } from '../storage/transfer.ts';
import { BackedCheckpointStore } from '../backup/checkpoints.ts';
import { ResticBackups, type BackupReceipt } from '../backup/restic.ts';
import { RemoteThreadRunner } from '../worker/remote-coordinator.ts';
import { RemoteWorkerClient } from '../worker/remote.ts';
import type { WarmPoolController } from '../pool/controller.ts';
import { validatePoolRelease, type PoolRelease, type ReadinessOptions } from '../pool/readiness.ts';
import type { EvidenceAttester } from '../providers/evidence.ts';
import { createControlService } from './control.ts';
import { closeTrustedServer, createWorkerPeerAuthenticator, type ServiceTlsIdentity } from './tls.ts';
import { validateControlBootstrapReceipt, type ControlBootstrapReceipt } from './control-health.ts';
import { createOperatorHandler, OperatorPoolService, type OperatorAuthenticator } from '../control/operator.ts';
import { createOperatorCheckpointHandler } from '../control/operator-checkpoints.ts';
import { createOperatorEffectsHandler } from '../control/operator-effects.ts';
import { createOperatorMessageReceiptHandler } from '../control/operator-message-receipt.ts';
import { createOperatorReportReceiptHandler } from '../control/operator-report-receipt.ts';
import { createOperatorInferenceHandler } from '../control/operator-inference.ts';
import { createOperatorInventoryHandler } from '../control/operator-inventory.ts';
import type { GatewayRecords } from './gateway-records.ts';
import type { DurableMarketRecords } from '../market/adapters.ts';
import type { PhalaTemplate, ProvisionJournal } from '../providers/phala.ts';
import { ControlInventoryRefresh } from './control-inventory.ts';

export interface ControlBootstrapOptions {
  store: ControlStore;
  auth: TenantAuthenticator;
  content: ThreadContentStore;
  registry: PackageRegistry;
  files: FileCheckpointStore;
  backups: ResticBackups;
  stagingDirectory: string;
  /** Trusted concurrent checkpoint uploads (1..1000); defaults to eight. Staged bytes and TTL are unchanged. */
  maxConcurrentCheckpointUploads?: number;
  provider: WorkerProvider;
  pool: Pick<WarmPoolController, 'tick' | 'close'>;
  operator?: { auth: OperatorAuthenticator; journal: ProvisionJournal; template: PhalaTemplate; assignments?: RequestListener; messageReceipts?: Pick<DurableMarketRecords, 'getResult'>; reportReceipts?: Pick<DurableMarketRecords, 'getResult'>; inferenceEvidence?: Pick<GatewayRecords, 'summarizeInferenceEvidence'> };
  /** Complete account inventory, including external CVMs, must be refreshed before provisioning. */
  refreshInventory(): Promise<void>;
  release: PoolRelease;
  readiness: ReadinessOptions;
  identity: ServiceTlsIdentity;
  certificatePath: string;
  dstackEndpoint: string;
  bootstrapReceipt?: ControlBootstrapReceipt;
  modelProfiles: ReadonlySet<string>;
  inference: RequestListener;
  market: RequestListener;
  /** Remove trusted gateway artifact/journal state after all thread workers are destroyed. */
  removeGatewayState(scope: ThreadScope): Promise<void>;
  onError(error: unknown): void;
  schedulerIntervalMs?: number;
  idleTimeoutMs?: number;
  requestTimeoutMs?: number;
}

/** Single durable control owner. No source, paths or account credentials are supplied by agents. */
export function createControlBootstrap(options: ControlBootstrapOptions, attester?: EvidenceAttester) {
  const maxUploads = Object.hasOwn(options, 'maxConcurrentCheckpointUploads') ? positiveInteger(options.maxConcurrentCheckpointUploads!, 1000) : 8;
  const bootstrapReceipt = options.bootstrapReceipt === undefined ? undefined : validateControlBootstrapReceipt(options.bootstrapReceipt);
  invariant(options.store.mode === 'phala' && options.provider.mode === 'phala', 'DEPLOYMENT_REQUIRED', 'Remote service composition requires Phala adapters.');
  validatePoolRelease(options.release);
  invariant(options.registry.imageDigest === options.release.imageDigest && options.modelProfiles.size > 0, 'RUNTIME_RELEASE_REQUIRED', 'Registry and approved worker release must agree.');
  const interval = positiveInteger(options.schedulerIntervalMs ?? 1000, 60_000);
  const idleTimeout = positiveInteger(options.idleTimeoutMs ?? 600_000, 86_400_000);
  const profiles = new Set(options.modelProfiles), locks = new ThreadLocks();
  const lifetime = new AbortController(); let closing = false;
  const inventory = new ControlInventoryRefresh({ refresh: options.refreshInventory, onError: options.onError,
    invalidate: async () => {
      const coverage = options.store.pool.accountCoverage();
      options.store.pool.observeAccount([], false, Math.max(Date.now(), coverage.observedAt));
    },
  });
  let operator: RequestListener | undefined;
  if (options.operator) {
    invariant('drainAndRetireUnused' in options.pool && typeof options.pool.drainAndRetireUnused === 'function', 'OPERATOR_CONFIG', 'Operator management requires an explicit pool retirement adapter.');
    const pool = new OperatorPoolService({ store: options.store, pool: options.pool as Pick<WarmPoolController, 'drainAndRetireUnused' | 'tick'>, journal: options.operator.journal, template: options.operator.template, release: options.release });
    operator = createOperatorHandler({ auth: options.operator.auth, pool, checkpoints: createOperatorCheckpointHandler({ auth: options.operator.auth, store: options.store, files: options.files, signal: lifetime.signal }),
      inventory: createOperatorInventoryHandler({ auth: options.operator.auth, refresh: () => inventory.requestRefresh(), coverage: () => options.store.pool.accountCoverage(), signal: lifetime.signal }),
      effects: createOperatorEffectsHandler({ auth: options.operator.auth, store: options.store, signal: lifetime.signal }),
      ...(options.operator.messageReceipts === undefined ? {} : { messageReceipt: createOperatorMessageReceiptHandler({ auth: options.operator.auth, store: options.store, records: options.operator.messageReceipts, signal: lifetime.signal }) }),
      ...(options.operator.reportReceipts === undefined ? {} : { reportReceipt: createOperatorReportReceiptHandler({ auth: options.operator.auth, store: options.store, records: options.operator.reportReceipts, signal: lifetime.signal }) }),
      ...(options.operator.inferenceEvidence === undefined ? {} : { inference: createOperatorInferenceHandler({ auth: options.operator.auth, store: options.store, records: options.operator.inferenceEvidence, signal: lifetime.signal }) }),
      ...(options.operator.assignments === undefined ? {} : { assignments: options.operator.assignments }) });
  }
  const { store, files } = options;
  const active = (lease: Lease): void => {
    lifetime.signal.throwIfAborted(); store.assertWorkerBinding(lease);
    const thread = store.assertLease(lease);
    invariant(store.workerStatus(lease.workerId) === 'leased' && ['active', 'checkpointing'].includes(thread.status), 'WORKER_QUARANTINED', 'Worker admission is closed.');
  };
  const guard = (lease: Lease, check: () => void = () => {}): OperationGuard => ({ signal: lifetime.signal, assertActive: async () => { active(lease); check(); } });
  const deletionGuard = (scope: ThreadScope): OperationGuard => ({ signal: lifetime.signal, assertActive: async () => {
    lifetime.signal.throwIfAborted();
    invariant(store.authority.contains(scope) && store.getThread(scope).status === 'deleting', 'DELETE_NOT_STARTED', 'Deletion is not terminal.');
    store.assertDeletionSafe(scope);
  } });
  const uploadGuard = (lease: Lease, checkpoint: CheckpointRef): OperationGuard => guard(lease, () => {
    const thread = store.getThread(lease);
    invariant(thread.status === 'checkpointing' && thread.activeOperations === 0, 'NOT_QUIESCED', 'Checkpoint requires a settled process barrier.');
    invariant(checkpoint.tenantId === lease.tenantId && checkpoint.threadId === lease.threadId && checkpoint.generation === lease.generation && checkpoint.packageDigest === thread.packageDigest && checkpoint.imageDigest === thread.imageDigest && checkpoint.runtimeVersion === thread.runtimeVersion && checkpoint.stateFormat === thread.stateFormat, 'CHECKPOINT_MISMATCH', 'Checkpoint pins or scope differ.');
  });
  const backed = new BackedCheckpointStore({ files, backups: options.backups, receipts: {
    put: async (checkpoint, receipt) => { store.putBackupReceipt(checkpoint, receipt); },
    get: async checkpoint => store.getBackupReceipt(checkpoint),
    remove: async scope => { store.removeBackupReceipts(scope); },
  }, deletionGuard });
  const authenticateWorker = createWorkerPeerAuthenticator(store.pool);
  const transfer = new CheckpointTransferService({ files, stagingDirectory: options.stagingDirectory, maxUploads, authenticateWorker,
    authorizeUpload: async (lease, checkpoint) => { const result = uploadGuard(lease, checkpoint); await result.assertActive(); return result; },
    authorizeRestore: async (lease, checkpoint) => {
      const result = guard(lease, () => invariant(isDeepStrictEqual(store.enrollmentCheckpoint(lease), checkpoint), 'CHECKPOINT_MISMATCH', 'Restore is limited to the exact assigned checkpoint.'));
      await result.assertActive(); await backed.ensureSnapshot(checkpoint, result); return result;
    },
    durableCommit: async (lease, checkpoint) => {
      const authority = uploadGuard(lease, checkpoint); await authority.assertActive();
      const receipt = await options.backups.save(checkpoint, join(files.root, checkpoint.tenantId, checkpoint.threadId, checkpoint.id), authority);
      await authority.assertActive(); store.putBackupReceipt(checkpoint, receipt);
    }, deletionGuard,
    removeDurable: async (scope, authority) => {
      await options.backups.removeThread(scope, authority); await authority.assertActive(); store.removeBackupReceipts(scope);
    },
  });
  const verifyBackup = async (lease: Lease, checkpoint: CheckpointRef, receipt: BackupReceipt): Promise<void> => {
    const authority = uploadGuard(lease, checkpoint); await authority.assertActive();
    // Only the trusted transfer service creates this receipt after restic backup+check.
    // Worker-supplied backup-put cannot replace it with an unobserved assertion.
    invariant(isDeepStrictEqual(store.getBackupReceipt(checkpoint), receipt), 'BACKUP_UNVERIFIED', 'Receipt does not match the independently completed backup.');
    await files.exportManifest(checkpoint, authority); await authority.assertActive();
  };
  const packages = new WorkerPackageService({ store, registry: options.registry, authenticateWorker });
  const runner = new RemoteThreadRunner({ store, content: options.content, contentLocks: locks, provider: options.provider,
    connect: async context => {
      await context.guard.assertActive();
      const entries = (await store.pool.snapshot()).entries.filter(entry => entry.workerId === context.lease.workerId);
      invariant(entries.length === 1 && entries[0]!.state === 'leased' && entries[0]!.everAssigned && entries[0]!.ready, 'WORKER_IDENTITY_REQUIRED', 'Assigned worker has no attested enrollment.');
      const evidence = entries[0]!.ready!, release = options.release;
      invariant(evidence.releaseId === release.id && evidence.imageDigest === context.version.imageDigest && evidence.runtimeVersion === context.version.runtimeVersion && evidence.stateFormat === context.version.stateFormat && evidence.identity.composeHash === release.composeHash && evidence.identity.osImageHash === release.osImageHash && evidence.identity.keyProviderId === release.keyProviderId, 'UNAPPROVED_RELEASE', 'Assigned worker differs from the approved release.');
      return RemoteWorkerClient.connect({ connection: {
        origin: evidence.origin, verifierOrigin: options.readiness.verifierOrigin,
        ...(options.readiness.ca === undefined ? {} : { ca: options.readiness.ca }),
        ...(options.readiness.evidenceTimeoutMs === undefined ? {} : { evidenceTimeoutMs: options.readiness.evidenceTimeoutMs }),
        requestTimeoutMs: options.requestTimeoutMs ?? 300_000,
        identityLifetimeMs: 300_000,
        policy: { releases: [{ appId: evidence.identity.appId, composeHash: release.composeHash, osImageHash: release.osImageHash, keyProviderId: release.keyProviderId, minimumAppEpoch: release.minimumAppEpoch }], expectedInstanceId: evidence.identity.instanceId, allowedAdvisoryIds: release.allowedAdvisoryIds },
      }, lease: context.lease, version: context.version, guard: context.guard,
        authorization: async (action, lease) => store.issueWorkerRpcCapability(lease, action, 60_000),
        assertSuspended: async (lease, checkpoint) => { store.assertSuspended(lease, checkpoint); },
        assertDeleted: async lease => { store.assertDeletedWorker(lease); },
      });
    },
    removeWorkerState: async scope => {
      await deletionGuard(scope).assertActive();
      invariant(store.workersForThread(scope).every(worker => store.workerStatus(worker) === 'destroyed'), 'WORKER_DELETE_PENDING', 'All assigned CVMs must be destroyed before removing trusted gateway state.');
      await options.removeGatewayState(scope); await deletionGuard(scope).assertActive();
    },
    removeCheckpoints: scope => transfer.removeThread(scope),
    onBackgroundError: (_scope, error) => options.onError(error),
  });
  const pending = new Map<string, Promise<unknown>>();
  const schedule = (scope: ThreadScope, operation: () => Promise<unknown>) => {
    const key = `${scope.tenantId}/${scope.threadId}`;
    if (closing || pending.has(key)) return;
    const task = operation().catch(options.onError).finally(() => pending.delete(key)); pending.set(key, task);
  };
  let tickRunning: Promise<void> | undefined;
  const tick = (): Promise<void> => {
    if (closing) return Promise.resolve();
    tickRunning ??= (async () => {
      // Local fencing must keep working when management listing is slow or rate-limited.
      store.expireLeases();
      const expiring = store.expiringWorkerCandidates();
      const retiring = new Set(expiring.map(scope => `${scope.tenantId}/${scope.threadId}`));
      for (const scope of expiring) schedule(scope, () => runner.suspend(scope));
      for (const scope of store.pendingScopes()) if (!retiring.has(`${scope.tenantId}/${scope.threadId}`)) schedule(scope, () => runner.dispatch(scope));
      for (const scope of store.idleCandidates(idleTimeout)) schedule(scope, () => runner.suspend(scope));
      const snapshot = await store.pool.snapshot(); if (closing) return;
      await inventory.tick(snapshot.mode); if (closing) return;
      // Pool provisioning still requires fresh complete coverage. Independently authorized
      // cleanup can progress after an inventory failure or while the pool is draining.
      await options.pool.tick();
    })().finally(() => { tickRunning = undefined; }); return tickRunning;
  };
  const server = createControlService({ identity: options.identity, certificatePath: options.certificatePath, dstackEndpoint: options.dstackEndpoint, verifyBackup,
    ...(bootstrapReceipt === undefined ? {} : { bootstrapReceipt }),
    inference: options.inference, market: options.market, packages: packages.handler, checkpoints: transfer.handler,
    ...(operator === undefined ? {} : { operator }),
    ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
    api: { store, auth: options.auth, content: options.content, locks,
      deploy: async (tenantId, bundle) => {
        invariant(!closing && profiles.has(validateBundle(bundle).manifest.modelProfile), 'MODEL_PROFILE_UNAVAILABLE', 'The requested model profile is unavailable.', 503);
        const built = await options.registry.publish(tenantId, bundle);
        invariant(!closing, 'SERVER_CLOSING', 'Service is shutting down.', 503);
        return { deploymentId: store.createDeployment(tenantId, built.version, built.manifestRef), packageDigest: built.version.packageDigest, sourceDigest: built.source.digest, mode: 'phala' };
      }, resume: scope => runner.resume(scope), suspend: scope => runner.suspend(scope),
      dispatch: scope => runner.dispatch(scope), removeContent: (scope, worker) => runner.removeContent(scope, worker),
    },
  }, attester);
  let timer: NodeJS.Timeout | undefined, closeOperation: Promise<void> | undefined;
  return { server, runner, transfer, packages, tick,
    startScheduler() {
      invariant(!closing && !timer && server.listening, 'SCHEDULER_STATE', 'Start the scheduler once, after listening.');
      timer = setInterval(() => { void tick().catch(options.onError); }, interval); timer.unref();
    },
    close(): Promise<void> {
      closeOperation ??= (async () => {
        closing = true; if (timer) clearInterval(timer); lifetime.abort();
        const stop = async () => {
          const results = await Promise.allSettled([runner.close(), transfer.close(), options.pool.close(), inventory.close(), tickRunning, ...pending.values()]);
          const failed = results.find(result => result.status === 'rejected'); if (failed?.status === 'rejected') throw failed.reason;
        };
        if (server.listening) await closeTrustedServer(server, stop); else await stop();
        // Caller closes gateways/store after this resolves; no unsaved worker is destroyed.
      })(); return closeOperation;
    },
  };
}
