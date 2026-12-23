import { randomBytes, X509Certificate } from 'node:crypto';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import type { Server } from 'node:https';
import { isDeepStrictEqual } from 'node:util';
import { DstackClient } from '@phala/dstack-sdk';
import type { CheckpointRef, Lease, OperationGuard } from '../core/contracts.ts';
import { invariant, PlatformError } from '../core/errors.ts';
import { digest, identifier, positiveInteger } from '../core/validate.ts';
import { hex } from '../providers/attestation.ts';
import type { ConnectionOptionsVerified } from '../providers/channel.ts';
import type { EvidenceAttester } from '../providers/evidence.ts';
import { PackageRegistry } from '../build/registry.ts';
import { downloadWorkerPackage, type DownloadWorkerPackageOptions } from '../build/transfer.ts';
import { FileCheckpointStore, type CheckpointLimits, type CheckpointStore } from '../storage/checkpoints.ts';
import { RemoteCheckpointStore, type RemoteCheckpointOptions } from '../storage/transfer.ts';
import { WorkerAuthorityClient, type WorkerAuthorityClientOptions } from '../worker/authority-client.ts';
import { GuestWorkerFactory, type GuestWorkerFactoryOptions } from '../worker/guest.ts';
import { workerTurnTimeout } from '../worker/turn-budget.ts';
import { sameRpcLease, validateRpcLease, WorkerRpcService, type WorkerEnrollment, type WorkerRpcAction } from '../worker/rpc.ts';
import type { WorkerContext } from '../worker/coordinator.ts';
import type { WorkerLifecycle } from '../worker/supervisor.ts';
import { createGuestRelay, type GuestRelayOptions } from './relay.ts';
import type { GatewayFailureDiagnostic } from '../worker/gateway-diagnostics.ts';
import { createWorkerService } from './worker.ts';
import { closeTrustedServer, type ServiceTlsIdentity } from './tls.ts';

type Destination = Omit<ConnectionOptionsVerified, 'clientIdentity'>;
export interface WorkerBootstrapOptions {
  workerId: string;
  bootstrapId?: string;
  environmentDigest?: string;
  /** Optional expected identity; the advertised value always comes from local dstack info. */
  expectedInstanceId?: string;
  imageDigest: string;
  image?: string;
  network: string;
  identity: ServiceTlsIdentity;
  certificatePath: string;
  dstackEndpoint: string;
  paths: { registryRoot: string; stateRoot: string; rpcJournalDirectory: string; factoryJournalDirectory: string; checkpointRoot: string };
  connections: { authority: Destination; packages: Destination; storage: Destination; gateway: Destination };
  /** Dedicated numeric private bridge address; deployment must enforce its firewall policy. */
  relay: { host: string; port: number; origin: string };
  modelProfiles: Readonly<Record<string, { model: string; contextTokens: number; outputTokens: number }>>;
  checkpointLimits?: Partial<CheckpointLimits>;
  /** Trusted whole-turn wait; independent of the listener's HTTP body timeout below. */
  turnTimeoutMs?: number;
  requestTimeoutMs?: number;
}
export interface BootstrapAuthority {
  authorize(token: string, action: WorkerRpcAction, lease: Lease): Promise<void>;
  assertLease(lease: Lease, signal?: AbortSignal): Promise<void>;
  assertSuspended(lease: Lease, checkpoint: CheckpointRef): Promise<void>;
  assertDeleted(lease: Lease): Promise<void>;
  assertEnrollment(enrollment: WorkerEnrollment): Promise<void>;
  recordOutput(lease: Lease, messageId: string, output: unknown): Promise<void>;
  recordGatewayFailure(lease: Lease, messageId: string, diagnostic: GatewayFailureDiagnostic, signal?: AbortSignal): Promise<void>;
  gatewayCapability(lease: Lease, purpose: 'inference' | 'market', signal?: AbortSignal): Promise<string>;
  lifecycle: WorkerLifecycle;
  close(): void;
}
type GuestFactory = Pick<GuestWorkerFactory, 'createWorker' | 'preflight' | 'stopAssignedRuntime' | 'deleteSession'>;
interface RemoteSnapshots extends CheckpointStore { close(): void }
interface RelayHandle { close(): Promise<void> }
/** Trusted composition seams for tests; production callers should use the defaults. */
export interface WorkerBootstrapDependencies {
  readInstanceId?(): Promise<string>;
  attester?: EvidenceAttester;
  createFactory?(options: GuestWorkerFactoryOptions): GuestFactory;
  connectAuthority?(options: WorkerAuthorityClientOptions): Promise<BootstrapAuthority>;
  downloadPackage?(options: DownloadWorkerPackageOptions): ReturnType<typeof downloadWorkerPackage>;
  connectCheckpoints?(options: RemoteCheckpointOptions): Promise<RemoteSnapshots>;
  startRelay?(options: GuestRelayOptions, address: WorkerBootstrapOptions['relay']): Promise<RelayHandle>;
}
export interface WorkerBootstrap { server: Server; rpc: WorkerRpcService; close(): Promise<void> }

function distinctPaths(paths: WorkerBootstrapOptions['paths']): void {
  const values = Object.values(paths);
  invariant(values.every(value => path.isAbsolute(value) && path.resolve(value) === value && value !== path.parse(value).root && !/[\x00-\x1f,]/.test(value)) && values.every((value, index) => values.slice(index + 1).every(other => value !== other && !value.startsWith(other + path.sep) && !other.startsWith(value + path.sep))), 'BOOTSTRAP_PATH', 'Worker package, runtime, journals and checkpoints require separate canonical absolute paths.');
}
function privateAddress(host: string): boolean {
  if (isIP(host) !== 4) return false;
  const parts = host.split('.').map(Number);
  return parts[0] === 10 || (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) || (parts[0] === 192 && parts[1] === 168);
}
async function startRelay(options: GuestRelayOptions, address: WorkerBootstrapOptions['relay']): Promise<RelayHandle> {
  const relay = createGuestRelay(options);
  try {
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => reject(error);
      relay.server.once('error', failed);
      relay.server.listen(address.port, address.host, () => { relay.server.removeListener('error', failed); resolve(); });
    });
    const listening = relay.server.address();
    invariant(listening && typeof listening !== 'string' && listening.address === address.host && listening.port === address.port, 'RELAY_ADDRESS', 'Relay did not bind its approved bridge endpoint.');
    return relay;
  } catch (error) { await relay.close(); throw error; }
}

/** Runnable trusted guest composition. It creates a TLS listener; the caller owns listen()/signals. */
export async function createWorkerBootstrap(options: WorkerBootstrapOptions, dependencies: WorkerBootstrapDependencies = {}): Promise<WorkerBootstrap> {
  identifier(options.workerId); digest(options.imageDigest); distinctPaths(options.paths);
  const turnTimeoutMs = workerTurnTimeout(options.turnTimeoutMs);
  invariant((options.bootstrapId === undefined) === (options.environmentDigest === undefined), 'BOOTSTRAP_CONFIG', 'Bootstrap receipt and environment digest must be supplied together.');
  if (options.bootstrapId !== undefined) { identifier(options.bootstrapId); invariant(/^[a-f0-9]{64}$/.test(options.environmentDigest!), 'BOOTSTRAP_CONFIG', 'Bootstrap environment digest is invalid.'); }
  invariant(options.dstackEndpoint.startsWith('/') && !/[\x00-\x1f]/.test(options.dstackEndpoint), 'DSTACK_SOCKET_REQUIRED', 'Bootstrap requires its local dstack socket.');
  positiveInteger(options.relay.port, 65535);
  invariant(privateAddress(options.relay.host) && options.relay.origin === `http://${options.relay.host}:${options.relay.port}`, 'RELAY_ADDRESS', 'Relay origin must exactly match its dedicated numeric bridge listener.');
  invariant(Object.keys(options.modelProfiles).length > 0 && Object.keys(options.modelProfiles).every(name => /^[a-z][a-z0-9-]{0,62}$/.test(name)), 'MODEL_PROFILE', 'Approved model profiles are required.');
  for (const profile of Object.values(options.modelProfiles)) invariant(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(profile.model) && Number.isSafeInteger(profile.contextTokens) && profile.contextTokens > 0 && Number.isSafeInteger(profile.outputTokens) && profile.outputTokens > 0 && profile.outputTokens <= profile.contextTokens, 'MODEL_PROFILE', 'Invalid approved model profile.');
  const identity = { cert: Buffer.from(options.identity.cert), key: Buffer.from(options.identity.key) };
  invariant(new X509Certificate(await readFile(options.certificatePath)).raw.equals(new X509Certificate(identity.cert).raw), 'TLS_IDENTITY_INVALID', 'Evidence certificate differs from the serving TLS identity.');
  const lifetime = new AbortController();
  const connection = (kind: keyof WorkerBootstrapOptions['connections']): ConnectionOptionsVerified => {
    const config = options.connections[kind];
    invariant(config.policy.expectedInstanceId, 'SERVICE_IDENTITY_REQUIRED', 'Every trusted upstream requires an expected service instance.');
    const url = new URL(config.origin);
    invariant(url.protocol === 'https:' && url.origin === config.origin && !url.username && !url.password, 'SERVICE_ORIGIN', 'Trusted upstreams require bare HTTPS origins.');
    return { ...config, clientIdentity: identity, signal: lifetime.signal };
  };
  const connections = { authority: connection('authority'), packages: connection('packages'), storage: connection('storage'), gateway: connection('gateway') };
  for (const root of Object.values(options.paths)) {
    const parent = path.dirname(root); await mkdir(parent, { recursive: true, mode: 0o700 });
    invariant(await realpath(parent) === parent, 'BOOTSTRAP_PATH', 'Trusted worker roots cannot have symlink ancestors.');
  }
  let dstack: DstackClient | undefined;
  const localDstack = () => dstack ??= new DstackClient(options.dstackEndpoint, { timeoutMs: 10_000 });
  const instanceId = hex(await (dependencies.readInstanceId?.() ?? localDstack().info().then(info => Buffer.from(info.instance_id).toString('hex'))), 20);
  if (options.expectedInstanceId !== undefined) invariant(instanceId === hex(options.expectedInstanceId, 20), 'WORKER_IDENTITY_MISMATCH', 'Local dstack identity differs from the configured worker.');
  const registry = new PackageRegistry(options.paths.registryRoot, options.imageDigest);
  const files = new FileCheckpointStore(options.paths.checkpointRoot, options.checkpointLimits === undefined ? {} : { limits: options.checkpointLimits });
  let bound: { lease: Lease; authority: BootstrapAuthority } | undefined;
  let enrollment: WorkerEnrollment | undefined;
  let checkpoints: RemoteSnapshots | undefined;
  let relay: RelayHandle | undefined;
  let closed = false;
  let resourcesStarted = false;
  let closing: Promise<void> | undefined;
  const authority = (lease: Lease): BootstrapAuthority => {
    invariant(bound && sameRpcLease(bound.lease, lease), 'WORKER_UNBOUND', 'Worker has no authorized binding for this assignment.', 403);
    return bound.authority;
  };
  const currentEnrollment = (context: WorkerContext): WorkerEnrollment => {
    invariant(enrollment && sameRpcLease(enrollment.lease, context.lease) && enrollment.manifestRef === context.manifestRef && isDeepStrictEqual(enrollment.version, context.version), 'ENROLLMENT_MISMATCH', 'Runtime context differs from its authoritative enrollment.');
    return enrollment;
  };
  const guarded = (lease: Lease, runtimeSignal: AbortSignal): OperationGuard => {
    const signal = AbortSignal.any([runtimeSignal, lifetime.signal]);
    return { signal, assertActive: async () => {
      invariant(!closed, 'BOOTSTRAP_CLOSED', 'Worker bootstrap is closed.', 503); signal.throwIfAborted(); await authority(lease).assertLease(lease, signal); signal.throwIfAborted();
    } };
  };
  let relayCapabilities: { inference: string; market?: string } | undefined;
  const factory = (dependencies.createFactory ?? (config => new GuestWorkerFactory(config)))({
    workerId: options.workerId, registryRoot: options.paths.registryRoot, stateRoot: options.paths.stateRoot,
    journalDirectory: options.paths.factoryJournalDirectory, imageDigest: options.imageDigest, ...(options.image === undefined ? {} : { image: options.image }), network: options.network,
    turnTimeoutMs,
    assertEnrollment: async context => authority(context.lease).assertEnrollment(currentEnrollment(context)),
    assertDeleted: async lease => authority(lease).assertDeleted(lease),
    policy: async (context, manifest) => {
      await authority(context.lease).assertEnrollment(currentEnrollment(context));
      const profile = Object.hasOwn(options.modelProfiles, manifest.modelProfile) ? options.modelProfiles[manifest.modelProfile] : undefined;
      invariant(profile && relay && relayCapabilities, 'MODEL_PROFILE', 'Assigned model profile or relay is unavailable.');
      return {
        gatewayURL: `${options.relay.origin}/v1`, approvedGatewayOrigin: options.relay.origin, gatewayCapability: relayCapabilities.inference, ...profile,
        ...(manifest.tools.includes('market-mcp') ? { market: { url: `${options.relay.origin}/mcp`, approvedOrigin: options.relay.origin, capability: relayCapabilities.market! } } : {}),
        ...(manifest.tools.includes('browser-local') ? { browser: { command: ['/opt/tee-agents/bin/browser-mcp'] } } : {}),
      };
    },
  });
  const lifecycle: WorkerLifecycle = {
    beginCheckpoint: async lease => authority(lease).lifecycle.beginCheckpoint(lease),
    beforeCheckpointCommit: async (lease, checkpoint) => authority(lease).lifecycle.beforeCheckpointCommit?.(lease, checkpoint),
    commitCheckpoint: async (lease, checkpoint) => authority(lease).lifecycle.commitCheckpoint(lease, checkpoint),
    finishSuspend: async (lease, id) => authority(lease).lifecycle.finishSuspend(lease, id),
    recordWorkerDestroyed: async () => { throw new PlatformError('CONTROLLER_ONLY', 'CVM destruction belongs to the controller.', 403); },
    checkpointFailed: async (lease, diagnostic) => authority(lease).lifecycle.checkpointFailed?.(lease, diagnostic),
    turnSettled: async (lease, id, outcome) => authority(lease).lifecycle.turnSettled?.(lease, id, outcome),
  };
  const requireCheckpoints = (): RemoteSnapshots => { invariant(checkpoints, 'STORAGE_UNAVAILABLE', 'Assigned remote checkpoint storage is unavailable.', 503); return checkpoints; };
  const rpc = new WorkerRpcService({
    workerId: options.workerId, journalDirectory: options.paths.rpcJournalDirectory,
    authorize: async (token, action, lease) => {
      invariant(!closed, 'BOOTSTRAP_CLOSED', 'Worker bootstrap is closed.', 503); validateRpcLease(lease);
      if (bound) { await authority(lease).authorize(token, action, lease); return; }
      const candidate = await (dependencies.connectAuthority ?? WorkerAuthorityClient.connect)({ connection: connections.authority, lease });
      try {
        await candidate.authorize(token, action, lease);
        const existing = bound as { lease: Lease; authority: BootstrapAuthority } | undefined;
        invariant(!closed && (!existing || sameRpcLease(existing.lease, lease)), 'WORKER_UNBOUND', 'Worker was concurrently bound to another assignment.', 403);
        if (existing) candidate.close(); else bound = { lease: { ...lease }, authority: candidate };
      } catch (error) { candidate.close(); throw error; }
    },
    assertLease: async lease => authority(lease).assertLease(lease),
    assertSuspended: async (lease, checkpoint) => authority(lease).assertSuspended(lease, checkpoint),
    assertDeleted: async lease => authority(lease).assertDeleted(lease),
    assertEnrollment: async value => { await authority(value.lease).assertEnrollment(value); enrollment = structuredClone(value); },
    createWorker: async context => {
      invariant(!closed && !resourcesStarted, 'WORKER_SPENT', 'Guest resources cannot be assigned twice.'); resourcesStarted = true;
      try {
      const value = currentEnrollment(context), guard = guarded(context.lease, context.guard.signal);
      const built = await (dependencies.downloadPackage ?? downloadWorkerPackage)({ connection: connections.packages, lease: context.lease, manifestRef: context.manifestRef, version: context.version, registry, guard });
      invariant(built.manifestRef === value.manifestRef && isDeepStrictEqual(built.version, value.version), 'PACKAGE_MISMATCH', 'Downloaded package differs from enrollment.');
      await guard.assertActive();
      checkpoints = await (dependencies.connectCheckpoints ?? RemoteCheckpointStore.connect)({ files, connection: connections.storage, lease: context.lease });
      await guard.assertActive();
      let activeMessageId: string | undefined;
      relayCapabilities = { inference: randomBytes(32).toString('base64url'), ...(built.source.manifest.tools.includes('market-mcp') ? { market: randomBytes(32).toString('base64url') } : {}) };
      relay = await (dependencies.startRelay ?? startRelay)({ connection: connections.gateway, lease: context.lease, guard, capabilities: relayCapabilities,
        assertActive: async signal => authority(context.lease).assertLease(context.lease, signal),
        diagnostics: { captureMessageId: () => activeMessageId,
          record: (messageId, diagnostic, signal) => authority(context.lease).recordGatewayFailure(context.lease, messageId, diagnostic, signal) },
        gatewayCapability: async (lease, purpose, signal) => authority(lease).gatewayCapability(lease, purpose, signal) }, options.relay);
      await guard.assertActive();
      const resources = await factory.createWorker(context), runtime = resources.runtime;
      return { ...resources, runtime: {
        start: (lease, version) => runtime.start(lease, version), stop: () => runtime.stop(), quiesce: () => runtime.quiesce(),
        runTurn: async (messageId, text, turnGuard) => {
          invariant(activeMessageId === undefined, 'RUNTIME_BUSY', 'Another turn is already running.');
          activeMessageId = messageId;
          try { await runtime.runTurn(messageId, text, turnGuard); }
          finally { activeMessageId = undefined; }
        },
      } };
      } catch (error) { try { await relay?.close(); } finally { checkpoints?.close(); } throw error; }
    },
    recordOutput: async (lease, messageId, output) => authority(lease).recordOutput(lease, messageId, output),
    stopAssignedRuntime: async lease => { await factory.stopAssignedRuntime(lease); await relay?.close(); },
    deleteSession: async lease => { await factory.deleteSession(lease); await authority(lease).assertDeleted(lease); await files.removeThread(lease); await authority(lease).assertDeleted(lease); },
    lifecycle,
    checkpoints: {
      capture: async request => requireCheckpoints().capture(request), restore: async request => requireCheckpoints().restore(request),
      removeThread: async () => { throw new PlatformError('CONTROLLER_ONLY', 'Canonical snapshot deletion belongs to the controller.', 403); },
    },
  });
  const stop = async () => {
    closed = true; lifetime.abort(new PlatformError('BOOTSTRAP_CLOSED', 'Worker bootstrap is closed.', 503));
    const results = await Promise.allSettled([rpc.close(), relay?.close()]);
    try { checkpoints?.close(); } finally { bound?.authority.close(); }
    const failed = results.find(result => result.status === 'rejected'); if (failed?.status === 'rejected') throw failed.reason;
  };
  let server: Server;
  try {
    server = await createWorkerService({ workerId: options.workerId, ...(options.bootstrapId === undefined ? {} : { bootstrapId: options.bootstrapId, environmentDigest: options.environmentDigest! }), instanceId, imageDigest: options.imageDigest, identity, certificatePath: options.certificatePath, dstackEndpoint: options.dstackEndpoint, rpc, preflight: () => factory.preflight(), ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }) }, dependencies.attester ?? localDstack());
  } catch (error) { await stop(); throw error; }
  return { server, rpc, close: async () => { closing ??= server.listening ? closeTrustedServer(server, stop) : stop(); await closing; } };
}
