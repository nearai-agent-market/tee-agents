import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { ControlStore } from './store.ts';
import { TenantAuthenticator } from './auth.ts';
import { ThreadContentStore } from './content.ts';
import { createControlServer } from './api.ts';
import { PackageRegistry } from '../build/registry.ts';
import { invariant, publicError } from '../core/errors.ts';
import { LocalWorkerFactory } from '../worker/local.ts';
import { ThreadRunner } from '../worker/coordinator.ts';
import type { TrustedRuntimePolicy } from '../worker/config.ts';
import { FileCheckpointStore } from '../storage/checkpoints.ts';
import { BackedCheckpointStore } from '../backup/checkpoints.ts';
import { DirectoryBackupRepository, ResticBackups } from '../backup/restic.ts';
import { validateBundle } from '../build/bundle.ts';
import type { ThreadScope } from '../core/contracts.ts';

try {
  invariant(process.env.TEE_MODE === 'local', 'DEPLOYMENT_REQUIRED', 'This entry point is local-only. Production requires the attested service composition.', 503);
  const root = resolve(process.env.TEE_STATE_DIRECTORY ?? '.state');
  const authValue = process.env.TEE_TENANT_CREDENTIALS;
  invariant(authValue, 'AUTH_CONFIG_REQUIRED', 'Configure TEE_TENANT_CREDENTIALS securely.', 503);
  const entries = JSON.parse(authValue) as { tenantId: string; token: string }[];
  invariant(Array.isArray(entries), 'AUTH_CONFIG_REQUIRED', 'Tenant credentials must be an array.', 503);
  const auth = new TenantAuthenticator(entries);
  const store = new ControlStore({ path: `${root}/control.db`, authorityDirectory: `${root}/authority`, mode: 'local' });
  const imageDigest = process.env.TEE_RUNTIME_IMAGE_DIGEST;
  invariant(imageDigest, 'RUNTIME_RELEASE_REQUIRED', 'Configure the digest of the local runtime image.', 503);
  const registry = new PackageRegistry(`${root}/packages`, imageDigest);
  const content = new ThreadContentStore(`${root}/content`, 4 * 1024 * 1024);
  const policyFile = process.env.TEE_LOCAL_POLICY_FILE;
  const network = process.env.TEE_LOCAL_NETWORK;
  invariant(policyFile && network, 'RUNTIME_CONFIG_REQUIRED', 'Local execution requires TEE_LOCAL_POLICY_FILE and an existing TEE_LOCAL_NETWORK.', 503);
  const profiles = JSON.parse(await readFile(policyFile, 'utf8')) as Record<string, TrustedRuntimePolicy>;
  const files = new FileCheckpointStore(`${root}/checkpoints`);
  const backupRoot = process.env.TEE_LOCAL_BACKUP_DIRECTORY;
  const backupPassword = process.env.TEE_LOCAL_BACKUP_PASSWORD;
  invariant(backupRoot && backupPassword && backupPassword.length >= 32, 'BACKUP_CONFIG_REQUIRED', 'Configure a separate local backup directory and password outside source control.', 503);
  invariant(!resolve(backupRoot).startsWith(root + '/') && resolve(backupRoot) !== root, 'BACKUP_CONFIG_REQUIRED', 'Keep the backup repository outside the primary state directory.', 503);
  const checkpoints = new BackedCheckpointStore({ files, backups: new ResticBackups({ repository: new DirectoryBackupRepository(resolve(backupRoot)), keys: { password: async () => backupPassword }, binary: process.env.RESTIC_BINARY ?? 'restic' }), receipts: {
    put: async (ref, receipt) => { store.putBackupReceipt(ref, receipt); },
    get: async ref => store.getBackupReceipt(ref), remove: async scope => { store.removeBackupReceipts(scope); },
  }, deletionGuard: scope => ({ signal: AbortSignal.timeout(300_000), assertActive: async () => { invariant(store.authority.contains(scope) && store.getThread(scope).status === 'deleting', 'DELETE_NOT_STARTED', 'Deletion is not terminal.'); } }) });
  const factory = new LocalWorkerFactory({ store, registryRoot: registry.root, stateRoot: `${root}/workers`, imageDigest, network, policy: (_context, manifest) => {
    const policy = profiles[manifest.modelProfile]; invariant(policy, 'MODEL_PROFILE_UNAVAILABLE', 'The requested model profile is not configured.', 503); return policy;
  } });
  const runner = new ThreadRunner({ store, content, checkpoints, provider: factory.provider,
    createWorker: context => factory.createWorker(context), removeWorkerState: (scope, worker) => factory.removeWorkerState(scope, worker),
    onOutput: async (lease, messageId, output) => { const saved = await content.put(lease, Buffer.from(JSON.stringify(output))); store.recordOutput(lease, messageId, saved.ref); },
    onBackgroundError: (_scope, error) => { process.stderr.write(`Local worker: ${publicError(error).code}\n`); },
  });
  let preparing: Promise<unknown> | undefined;
  let closing = false;
  const capacity = async (scope: ThreadScope) => {
    invariant(!closing, 'SERVER_CLOSING', 'Service is shutting down.', 503);
    if (!['suspended', 'interrupted'].includes(store.getThread(scope).status)) return;
    if (store.readyWorkerCount() > 0) return;
    preparing ??= factory.prepareCapacity(1).finally(() => { preparing = undefined; }); await preparing;
  };
  const server = createControlServer({ store, auth, content, deploy: async (tenantId, bundle) => {
    invariant(profiles[validateBundle(bundle).manifest.modelProfile], 'MODEL_PROFILE_UNAVAILABLE', 'The requested model profile is not configured.', 503);
    const built = await registry.publish(tenantId, bundle);
    const deploymentId = store.createDeployment(tenantId, built.version, built.manifestRef);
    return { deploymentId, packageDigest: built.version.packageDigest, sourceDigest: built.source.digest, mode: 'local' };
  }, resume: async scope => { await capacity(scope); return runner.resume(scope); }, suspend: scope => runner.suspend(scope),
  dispatch: async scope => { if (!closing && store.hasPendingMessages(scope)) { await capacity(scope); await runner.dispatch(scope); } },
  removeContent: (scope, worker) => runner.removeContent(scope, worker) });
  const scheduled = new Map<string, Promise<unknown>>();
  const schedule = (scope: ThreadScope, action: () => Promise<unknown>) => {
    const key = `${scope.tenantId}/${scope.threadId}`;
    if (scheduled.has(key) || closing) return;
    const work = action().catch(error => process.stderr.write(`Local scheduler: ${publicError(error).code}\n`)).finally(() => { scheduled.delete(key); });
    scheduled.set(key, work);
  };
  const timer = setInterval(() => {
    if (closing) return;
    try {
      store.expireLeases();
      for (const scope of store.pendingScopes()) schedule(scope, async () => { await capacity(scope); await runner.dispatch(scope); });
      for (const scope of store.idleCandidates()) schedule(scope, () => runner.suspend(scope));
    } catch (error) { process.stderr.write(`Local scheduler: ${publicError(error).code}\n`); }
  }, 5000); timer.unref();
  const port = Number(process.env.PORT ?? 3400); invariant(Number.isInteger(port) && port > 1024 && port <= 65535, 'INVALID_PORT', 'Invalid service port.');
  server.listen(port, '127.0.0.1', () => process.stdout.write(`Local control API listening on http://127.0.0.1:${port}; this mode provides no TEE guarantee.\n`));
  const stop = () => {
    if (closing) return; closing = true; clearInterval(timer);
    const httpClosed = new Promise<void>(resolve => { server.close(() => resolve()); server.closeIdleConnections(); });
    void (async () => {
      try {
        const results = await Promise.allSettled([runner.close(), ...scheduled.values(), httpClosed]);
        const failure = results.find(result => result.status === 'rejected');
        if (failure?.status === 'rejected') throw failure.reason;
      }
      finally { store.close(); }
    })().catch(error => { process.stderr.write(`Local shutdown: ${publicError(error).code}\n`); process.exitCode = 1; });
  };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
} catch (error) { const safe = publicError(error); process.stderr.write(`${safe.code}: ${safe.message}\n`); process.exitCode = 1; }
