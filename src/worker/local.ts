import { constants } from 'node:fs';
import { mkdir, open, realpath, readdir, rename, rm, lstat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ThreadScope, WorkerProvider } from '../core/contracts.ts';
import { invariant } from '../core/errors.ts';
import { digest, identifier, positiveInteger } from '../core/validate.ts';
import type { ControlStore } from '../control/store.ts';
import { collectSource } from '../build/bundle.ts';
import type { AgentManifest } from '../build/bundle.ts';
import type { MutableRoot } from '../storage/checkpoints.ts';
import type { WorkerContext, WorkerResources } from './coordinator.ts';
import type { TrustedRuntimePolicy } from './config.ts';
import { trustedOpenCodeConfig } from './config.ts';
import { OpenCodeRuntime } from './opencode.ts';
import { DockerRuntimeBoundary, runBoundedCommand } from './processes.ts';
import type { CommandRunner } from './processes.ts';

export interface LocalWorkerFactoryOptions {
  store: ControlStore;
  registryRoot: string;
  stateRoot: string;
  imageDigest: string;
  image?: string;
  network: string;
  policy(context: WorkerContext, manifest: AgentManifest): TrustedRuntimePolicy | Promise<TrustedRuntimePolicy>;
  command?: CommandRunner;
}
interface Ownership { format: 1; workerId: string; scope?: ThreadScope }
async function smallJson(file: string): Promise<unknown> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    invariant(stat.isFile() && stat.nlink === 1 && stat.size <= 64 * 1024, 'LOCAL_STATE', 'Invalid bounded metadata file.');
    const buffer = Buffer.alloc(stat.size + 1);
    const result = await handle.read(buffer, 0, buffer.length, 0);
    invariant(result.bytesRead === stat.size, 'LOCAL_STATE', 'Metadata changed while reading.');
    return JSON.parse(buffer.subarray(0, stat.size).toString());
  } finally { await handle.close(); }
}
async function plainDirectory(directory: string, create = false): Promise<void> {
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  invariant(await realpath(directory) === path.resolve(directory), 'LOCAL_STATE', 'Owned directories must not contain symlink ancestors.');
}

/** Local functional Docker mode. It provides no confidential-computing or attestation guarantee. */
export class LocalWorkerFactory {
  readonly provider: WorkerProvider;
  private readonly options: LocalWorkerFactoryOptions;
  private readonly command: CommandRunner;
  private readonly image: string;
  constructor(options: LocalWorkerFactoryOptions) {
    invariant(options.store.mode === 'local', 'WORKER_MODE', 'Local workers require explicit local control mode.');
    digest(options.imageDigest);
    this.image = options.image ?? options.imageDigest;
    invariant(this.image === options.imageDigest || this.image.endsWith(`@${options.imageDigest}`), 'RUNTIME_IMAGE', 'Local image and deployment digest differ.');
    invariant(path.isAbsolute(options.stateRoot) && path.isAbsolute(options.registryRoot) && options.stateRoot !== options.registryRoot, 'LOCAL_STATE', 'Separate absolute registry and state paths are required.');
    invariant(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/.test(options.network) && !['host', 'bridge', 'none'].includes(options.network), 'RUNTIME_NETWORK', 'A dedicated internal network is required.');
    this.options = options; this.command = options.command ?? runBoundedCommand;
    this.provider = { mode: 'local', provision: async () => ({ workerId: (await this.prepareCapacity(1))[0]! }), destroy: async id => this.destroy(id) };
  }
  private directory(workerId: string): string {
    invariant(/^local-[a-f0-9-]{36}$/.test(workerId), 'LOCAL_WORKER', 'Worker is not owned by the local factory.');
    return path.join(this.options.stateRoot, workerId);
  }
  private async docker(args: string[]) { return this.command('docker', ['--host=unix:///var/run/docker.sock', ...args], 30_000); }
  private async ownership(workerId: string): Promise<Ownership> {
    const directory = this.directory(workerId); await plainDirectory(directory);
    const value = await smallJson(path.join(directory, '.worker.json')) as Ownership;
    invariant(value.format === 1 && value.workerId === workerId && (!value.scope || (typeof value.scope.tenantId === 'string' && typeof value.scope.threadId === 'string')), 'LOCAL_STATE', 'Worker ownership record differs.');
    return value;
  }
  private async record(value: Ownership): Promise<void> {
    const directory = this.directory(value.workerId);
    const temporary = path.join(directory, `.ownership-${randomUUID()}`);
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, path.join(directory, '.worker.json'));
    const dir = await open(directory, 'r'); try { await dir.sync(); } finally { await dir.close(); }
  }
  async prepareCapacity(count = 1): Promise<string[]> {
    positiveInteger(count, 64);
    invariant(process.getuid?.() === 1000, 'LOCAL_UID', 'This local Docker profile requires host UID 1000.');
    await plainDirectory(this.options.stateRoot, true);
    const image = await this.docker(['image', 'inspect', '--format', '{{.Id}}', this.image]);
    invariant(image.code === 0, 'RUNTIME_IMAGE', 'Pinned local runtime image is unavailable.', 503);
    const network = await this.docker(['network', 'inspect', '--format', '{{.Internal}}', this.options.network]);
    invariant(network.code === 0 && network.stdout.trim() === 'true', 'RUNTIME_NETWORK', 'Local worker network must already exist and be internal.', 503);
    const result: string[] = [];
    for (let index = 0; index < count; index++) {
      const workerId = `local-${randomUUID()}`;
      await mkdir(this.directory(workerId), { mode: 0o700 }); await this.record({ format: 1, workerId });
      const root = await open(this.options.stateRoot, 'r'); try { await root.sync(); } finally { await root.close(); }
      this.options.store.registerReadyWorker({ workerId, endpoint: 'http://127.0.0.1:4096', evidenceRef: 'local-functional-unattested', validUntil: Date.now() + 300_000, mode: 'local' });
      result.push(workerId);
    }
    return result;
  }
  async createWorker(context: WorkerContext): Promise<WorkerResources> {
    await context.guard.assertActive();
    invariant(context.version.imageDigest === this.options.imageDigest && context.version.runtimeVersion === '2.6.7' && context.version.stateFormat === 1, 'RUNTIME_VERSION', 'Worker runtime pins differ.');
    const owned = await this.ownership(context.lease.workerId);
    invariant(!owned.scope, 'LOCAL_WORKER_SPENT', 'A local worker cannot be attached a second time.');
    const agent = path.join(this.options.registryRoot, identifier(context.lease.tenantId), identifier(context.manifestRef));
    await plainDirectory(agent);
    const metadata = await smallJson(path.join(agent, '.package.json')) as Record<string, unknown>;
    const source = await collectSource(agent);
    const packageDigest = `sha256:${createHash('sha256').update(JSON.stringify({ source: source.digest, runtime: '2.6.7', stateFormat: 1, image: this.options.imageDigest })).digest('hex')}`;
    invariant(metadata.format === 1 && metadata.sourceDigest === source.digest && metadata.packageDigest === packageDigest && packageDigest === context.version.packageDigest && metadata.runtimeVersion === context.version.runtimeVersion && metadata.imageDigest === context.version.imageDigest, 'PACKAGE_CORRUPT', 'Pinned package content or runtime metadata differs.', 503);
    const supplied = await this.options.policy(context, source.manifest);
    invariant(!source.manifest.tools.includes('market-mcp') || supplied.market, 'RUNTIME_MCP', 'Declared Market gateway is unavailable.', 503);
    invariant(!source.manifest.tools.includes('browser-local') || supplied.browser, 'RUNTIME_MCP', 'Declared browser runtime is unavailable.', 503);
    const { market, browser, ...basePolicy } = supplied;
    const policy: TrustedRuntimePolicy = {
      ...basePolicy, instructionFiles: [`/agent/${source.manifest.instructions}`],
      localTools: source.manifest.tools.filter((tool): tool is 'shell' | 'files' => tool === 'shell' || tool === 'files'),
      ...(source.manifest.tools.includes('market-mcp') && market ? { market } : {}),
      ...(source.manifest.tools.includes('browser-local') && browser ? { browser } : {}),
    };
    trustedOpenCodeConfig(policy);
    await context.guard.assertActive();
    await this.record({ ...owned, scope: { tenantId: context.lease.tenantId, threadId: context.lease.threadId } });
    const base = this.directory(context.lease.workerId);
    const roots: MutableRoot[] = [
      { name: 'workspace', directory: path.join(base, 'workspace') },
      { name: 'opencode-data', directory: path.join(base, 'data') },
      { name: 'opencode-codemode', directory: path.join(base, 'codemode') },
      ...(policy.browser ? [{ name: 'browser-profile' as const, directory: path.join(base, 'browser') }] : []),
    ];
    for (const root of roots) await mkdir(root.directory, { mode: 0o700 });
    const boundary = new DockerRuntimeBoundary({ name: context.lease.workerId, image: this.image, roots, trustedConfigDirectory: path.join(base, 'trusted'), agentPackageDirectory: agent, network: this.options.network, command: this.command });
    const runtime = new OpenCodeRuntime({ boundary, baseURL: () => boundary.apiURL(), policy });
    return { runtime, roots, collectOutput: async guard => runtime.history(guard) };
  }
  private async destroy(workerId: string): Promise<void> {
    invariant(['destroy_pending', 'destroyed'].includes(this.options.store.workerStatus(workerId) ?? ''), 'SAVE_REQUIRED', 'Local worker destruction requires committed suspension or terminal deletion.');
    // Missing ownership metadata is acceptable only after an earlier confirmed destruction.
    if (this.options.store.workerStatus(workerId) === 'destroyed') return;
    try { await this.ownership(workerId); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // A retry after successful disk removal but before the store acknowledgement is idempotent.
      try { await lstat(this.directory(workerId)); throw error; }
      catch (statError) { if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw statError; }
    }
    const listed = await this.docker(['container', 'ls', '--all', '--filter', `name=^/${workerId}$`, '--format', '{{.ID}}']);
    invariant(listed.code === 0, 'RUNTIME_STOP', 'Cannot inspect local worker processes.', 503);
    if (listed.stdout.trim()) {
      const inspected = await this.docker(['inspect', '--format', '{{index .Config.Labels "io.tee-agents.worker"}}', workerId]);
      invariant(inspected.code === 0 && inspected.stdout.trim() === workerId, 'LOCAL_WORKER', 'Container ownership label differs.');
      const removed = await this.docker(['rm', '--force', workerId]);
      invariant(removed.code === 0, 'RUNTIME_STOP', 'Local worker destruction failed.', 503);
    }
    await rm(this.directory(workerId), { recursive: true, force: true });
  }
  async removeWorkerState(scope: ThreadScope, _workerId: string | null): Promise<void> {
    invariant(this.options.store.authority.contains(scope), 'DELETE_NOT_STARTED', 'State removal requires terminal deletion.');
    await plainDirectory(this.options.stateRoot, true);
    for (const workerId of await readdir(this.options.stateRoot)) {
      if (!/^local-[a-f0-9-]{36}$/.test(workerId)) continue;
      const record = await this.ownership(workerId);
      if (record.scope?.tenantId !== scope.tenantId || record.scope.threadId !== scope.threadId) continue;
      invariant(this.options.store.workerStatus(workerId) === 'destroyed', 'DELETE_PENDING', 'Worker processes must be destroyed before deleting their state.');
      await rm(this.directory(workerId), { recursive: true, force: true });
    }
  }
}
