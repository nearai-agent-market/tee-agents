import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, readdir, realpath, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Lease, RuntimeVersion } from '../core/contracts.ts';
import { invariant } from '../core/errors.ts';
import { digest, identifier } from '../core/validate.ts';
import { collectSource, type AgentManifest } from '../build/bundle.ts';
import type { MutableRoot } from '../storage/checkpoints.ts';
import type { WorkerContext, WorkerResources } from './coordinator.ts';
import { trustedOpenCodeConfig, type TrustedRuntimePolicy } from './config.ts';
import { OpenCodeRuntime } from './opencode.ts';
import { DockerRuntimeBoundary, runBoundedCommand, type CommandRunner } from './processes.ts';
import { sameRpcLease, validateRpcLease } from './rpc.ts';
import { workerTurnTimeout } from './turn-budget.ts';

export interface GuestWorkerFactoryOptions {
  workerId: string;
  /** Package delivery and attested enrollment are performed by the trusted bootstrap. */
  registryRoot: string;
  /** Dedicated to this worker; never shared with another worker or a trusted service. */
  stateRoot: string;
  /** Retained until CVM destruction, separate from registry and mutable state. */
  journalDirectory: string;
  imageDigest: string;
  image?: string;
  /** Existing dedicated internal Docker network, configured by the trusted bootstrap. */
  network: string;
  /** Trusted supervisor budget, not an agent/package/model setting. */
  turnTimeoutMs?: number;
  assertEnrollment(context: WorkerContext): Promise<void>;
  assertDeleted(lease: Lease): Promise<void>;
  policy(context: WorkerContext, manifest: AgentManifest): TrustedRuntimePolicy | Promise<TrustedRuntimePolicy>;
  command?: CommandRunner;
}
interface Assignment { format: 1; workerId: string; lease: Lease; version: RuntimeVersion; manifestRef: string }
interface Terminal { format: 1; workerId: string; lease: Lease }

function separate(a: string, b: string): boolean {
  return a !== b && !a.startsWith(b + path.sep) && !b.startsWith(a + path.sep);
}
async function syncDirectory(directory: string): Promise<void> {
  const file = await open(directory, 'r'); try { await file.sync(); } finally { await file.close(); }
}
async function directory(directory: string, create = false): Promise<void> {
  if (create) {
    invariant(await realpath(path.dirname(directory)) === path.dirname(directory), 'GUEST_STATE', 'Owned directory parents must exist without links.');
    try { await mkdir(directory, { mode: 0o700 }); await syncDirectory(path.dirname(directory)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const stat = await lstat(directory);
  invariant(stat.isDirectory() && !stat.isSymbolicLink() && await realpath(directory) === directory, 'GUEST_STATE', 'Owned directories must not contain links.');
}
async function boundedJson(file: string): Promise<Record<string, unknown>> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    invariant(stat.isFile() && stat.nlink === 1 && stat.size <= 64 * 1024, 'GUEST_STATE', 'Invalid bounded worker metadata.');
    const bytes = Buffer.alloc(stat.size + 1), result = await handle.read(bytes, 0, bytes.length, 0), after = await handle.stat();
    invariant(result.bytesRead === stat.size && stat.ino === after.ino && stat.size === after.size && stat.mtimeMs === after.mtimeMs && stat.ctimeMs === after.ctimeMs, 'GUEST_STATE', 'Worker metadata changed while reading.');
    const value = JSON.parse(bytes.subarray(0, stat.size).toString()) as unknown;
    invariant(value !== null && typeof value === 'object' && !Array.isArray(value), 'GUEST_STATE', 'Invalid worker metadata object.');
    return value as Record<string, unknown>;
  } finally { await handle.close(); }
}

/** Trusted guest-side factory. Attestation, network enforcement and secret delivery are bootstrap responsibilities. */
export class GuestWorkerFactory {
  private readonly options: GuestWorkerFactoryOptions;
  private readonly image: string;
  private readonly command: CommandRunner;
  private readonly containerName: string;
  private readonly turnTimeoutMs: number;
  private creating = false;
  private terminal = false;
  private runtime: OpenCodeRuntime | undefined;
  private starting: Promise<void> | undefined;
  private probing: Promise<{ browserReady: true; toolsReady: true }> | undefined;

  constructor(options: GuestWorkerFactoryOptions) {
    identifier(options.workerId); digest(options.imageDigest);
    this.turnTimeoutMs = workerTurnTimeout(options.turnTimeoutMs);
    this.image = options.image ?? options.imageDigest;
    invariant(/^(?:[A-Za-z0-9./:_-]+@)?sha256:[0-9a-f]{64}$/.test(this.image) && (this.image === options.imageDigest || this.image.endsWith(`@${options.imageDigest}`)), 'RUNTIME_IMAGE', 'Guest image must match its immutable deployment digest.');
    const roots = [options.registryRoot, options.stateRoot, options.journalDirectory];
    invariant(roots.every(root => path.isAbsolute(root) && path.resolve(root) === root && root !== path.parse(root).root && !/[\x00-\x1f,]/.test(root)) && roots.every((root, index) => roots.slice(index + 1).every(other => separate(root, other))), 'GUEST_STATE', 'Registry, state and journal require separate canonical absolute paths.');
    invariant(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/.test(options.network) && !['host', 'bridge', 'none'].includes(options.network), 'RUNTIME_NETWORK', 'A dedicated internal network is required.');
    invariant([options.assertEnrollment, options.assertDeleted, options.policy].every(callback => typeof callback === 'function'), 'GUEST_AUTHORITY', 'Authoritative enrollment, deletion and policy callbacks are required.');
    this.options = { ...options }; this.command = options.command ?? runBoundedCommand;
    this.containerName = `guest-${createHash('sha256').update(options.workerId).digest('hex').slice(0, 48)}`;
  }
  private async docker(args: string[]) { return this.command('docker', ['--host=unix:///var/run/docker.sock', ...args], 30_000); }
  private validateLease(lease: Lease): void {
    validateRpcLease(lease);
    invariant(lease.workerId === this.options.workerId, 'WRONG_WORKER', 'Lease belongs to another guest worker.');
  }
  private validateVersion(version: RuntimeVersion): void {
    digest(version.packageDigest);
    invariant(version.imageDigest === this.options.imageDigest && version.runtimeVersion === '2.6.7' && version.stateFormat === 1, 'RUNTIME_VERSION', 'Guest runtime pins differ.');
  }
  private async journal<T extends Assignment | Terminal>(name: string): Promise<T | undefined> {
    await directory(this.options.journalDirectory, true);
    let value: Record<string, unknown>;
    try { value = await boundedJson(path.join(this.options.journalDirectory, name)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
    invariant(value.format === 1 && value.workerId === this.options.workerId, 'GUEST_STATE', 'Guest journal ownership differs.');
    this.validateLease(value.lease as Lease);
    if (name === 'assignment.json') { this.validateVersion(value.version as RuntimeVersion); identifier(value.manifestRef as string); }
    return value as unknown as T;
  }
  private async writeJournal(name: string, value: Assignment | Terminal): Promise<void> {
    await directory(this.options.journalDirectory);
    const handle = await open(path.join(this.options.journalDirectory, name), 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); } finally { await handle.close(); }
    await syncDirectory(this.options.journalDirectory);
  }
  private async active(context: WorkerContext): Promise<void> {
    invariant(!this.terminal, 'GUEST_WORKER_SPENT', 'Guest runtime admission is permanently closed.');
    context.guard.signal.throwIfAborted(); await context.guard.assertActive(); context.guard.signal.throwIfAborted();
    invariant(!await this.journal<Terminal>('terminal.json'), 'GUEST_WORKER_SPENT', 'Guest runtime admission is permanently closed.');
  }
  private async assertEmptyState(): Promise<void> {
    await directory(this.options.stateRoot, true);
    invariant((await readdir(this.options.stateRoot)).length === 0, 'GUEST_STATE', 'Unassigned guest has unexpected runtime state.');
  }
  private async inspectConfiguration(): Promise<void> {
    const image = await this.docker(['image', 'inspect', '--format', this.image === this.options.imageDigest ? '{{.Id}}' : '{{json .RepoDigests}}', this.image]);
    invariant(image.code === 0 && (this.image === this.options.imageDigest ? image.stdout.trim() === this.options.imageDigest : (() => { const refs: unknown = JSON.parse(image.stdout); return Array.isArray(refs) && refs.includes(this.image); })()), 'RUNTIME_IMAGE', 'Pinned guest runtime image is unavailable.', 503);
    const network = await this.docker(['network', 'inspect', '--format', '{{.Internal}}', this.options.network]);
    invariant(network.code === 0 && network.stdout.trim() === 'true', 'RUNTIME_NETWORK', 'Guest worker network must already exist and be internal.', 503);
  }
  /** Executes the pinned runtime and renders local HTML in Chromium without network or host mounts. */
  async preflight(): Promise<{ browserReady: true; toolsReady: true }> {
    if (this.probing) return this.probing;
    const operation = this.probe(); this.probing = operation;
    try { return await operation; } finally { if (this.probing === operation) this.probing = undefined; }
  }
  private async probe(): Promise<{ browserReady: true; toolsReady: true }> {
    await this.inspectConfiguration();
    const name = `guest-probe-${randomUUID()}`;
    const script = `
      import assert from 'node:assert/strict';
      import { access, writeFile, readFile } from 'node:fs/promises';
      import { constants } from 'node:fs';
      import { execFileSync } from 'node:child_process';
      import { chromium } from '/opt/tee-agents/node_modules/playwright-core/index.mjs';
      const deadline = setTimeout(() => process.exit(1), 20000);
      assert.equal(execFileSync('/usr/local/bin/opencode', ['--version'], { timeout: 5000, maxBuffer: 4096 }).toString().trim(), 'opencode v2.6.7');
      assert.equal(execFileSync('/bin/sh', ['-c', 'printf guest-tool-ready'], { timeout: 5000 }).toString(), 'guest-tool-ready');
      await access('/opt/tee-agents/bin/browser-mcp', constants.X_OK);
      await writeFile('/tmp/guest-probe', 'guest-file-ready');
      assert.equal(await readFile('/tmp/guest-probe', 'utf8'), 'guest-file-ready');
      const browser = await chromium.launch({ headless: true, chromiumSandbox: false, timeout: 10000, args: ['--disable-background-networking'] });
      try { const page = await browser.newPage(); await page.setContent('<body>guest-browser-ready</body>'); assert.equal(await page.locator('body').innerText(), 'guest-browser-ready'); }
      finally { await browser.close(); }
      clearTimeout(deadline);
      process.stdout.write(JSON.stringify({ browserReady: true, toolsReady: true, runtimeVersion: '2.6.7' }));
    `;
    try {
      const result = await this.docker(['run', '--rm', '--name', name, '--label', `io.tee-agents.probe=${name}`, '--read-only', '--init', '--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '128', '--memory', '1g', '--cpus', '1', '--network', 'none', '--tmpfs', '/tmp:rw,nosuid,nodev,size=268435456,uid=1000,gid=1000', '--env', 'HOME=/tmp/guest-home', '--env', 'XDG_DATA_HOME=/tmp/guest-data', '--env', 'XDG_CACHE_HOME=/tmp/guest-cache', '--env', 'XDG_CONFIG_HOME=/tmp/guest-config', '--workdir', '/tmp', '--entrypoint', 'node', this.image, '--input-type=module', '-e', script]);
      invariant(result.code === 0, 'GUEST_PREFLIGHT', 'Pinned runtime, local tools or browser probe failed.', 503);
      const value = JSON.parse(result.stdout) as Record<string, unknown>;
      invariant(value.browserReady === true && value.toolsReady === true && value.runtimeVersion === '2.6.7', 'GUEST_PREFLIGHT', 'Guest readiness probe returned invalid evidence.', 503);
      return { browserReady: true, toolsReady: true };
    } finally {
      const listed = await this.docker(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}']);
      invariant(listed.code === 0, 'GUEST_PREFLIGHT', 'Cannot verify disposable probe cleanup.', 503);
      if (listed.stdout.trim()) {
        const owner = await this.docker(['inspect', '--format', '{{index .Config.Labels "io.tee-agents.probe"}}', name]);
        invariant(owner.code === 0 && owner.stdout.trim() === name, 'GUEST_PREFLIGHT', 'Disposable probe ownership differs.', 503);
        const removed = await this.docker(['rm', '--force', name]);
        invariant(removed.code === 0, 'GUEST_PREFLIGHT', 'Disposable probe cleanup failed.', 503);
      }
    }
  }
  private async assertPackageTree(agent: string, files: string[]): Promise<void> {
    const allowed = new Set([...files, '.package.json']), directories = new Set<string>();
    for (const file of files) { let parent = path.posix.dirname(file); while (parent !== '.') { directories.add(parent); parent = path.posix.dirname(parent); } }
    let visited = 0;
    const visit = async (relative: string): Promise<void> => {
      for await (const entry of await opendir(path.join(agent, relative))) {
        invariant(++visited <= allowed.size + directories.size, 'PACKAGE_CORRUPT', 'Package contains too many entries.');
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        invariant(!entry.isSymbolicLink() && (entry.isDirectory() ? directories.has(name) : entry.isFile() && allowed.has(name)), 'PACKAGE_CORRUPT', 'Package contains undeclared or unsafe content.');
        if (entry.isDirectory()) await visit(name);
      }
    };
    await visit('');
  }
  async createWorker(input: WorkerContext): Promise<WorkerResources> {
    invariant(!this.creating, 'GUEST_WORKER_BUSY', 'Guest assignment is already in progress.');
    this.creating = true;
    try {
      this.validateLease(input.lease); this.validateVersion(input.version); identifier(input.manifestRef);
      const context: WorkerContext = { ...input, lease: { ...input.lease }, version: { ...input.version } };
      await this.active(context); await this.options.assertEnrollment(context);
      invariant(process.getuid?.() === 1000, 'GUEST_UID', 'Guest supervisor must run as UID 1000 for the fixed runtime mount identity.');
      const assignment = await this.journal<Assignment>('assignment.json'), terminal = await this.journal<Terminal>('terminal.json');
      invariant(!assignment && !terminal, 'GUEST_WORKER_SPENT', 'An assigned or terminated guest cannot be enrolled again.');
      await directory(this.options.registryRoot); await this.assertEmptyState();
      const agent = path.join(this.options.registryRoot, identifier(context.lease.tenantId), context.manifestRef);
      await directory(agent);
      const metadata = await boundedJson(path.join(agent, '.package.json')), source = await collectSource(agent);
      const packageDigest = `sha256:${createHash('sha256').update(JSON.stringify({ source: source.digest, runtime: '2.6.7', stateFormat: 1, image: this.options.imageDigest })).digest('hex')}`;
      invariant(Object.keys(metadata).every(key => ['format', 'sourceDigest', 'packageDigest', 'imageDigest', 'runtimeVersion', 'manifest'].includes(key)) && metadata.format === 1 && metadata.sourceDigest === source.digest && metadata.packageDigest === packageDigest && packageDigest === context.version.packageDigest && metadata.runtimeVersion === context.version.runtimeVersion && metadata.imageDigest === context.version.imageDigest && JSON.stringify(metadata.manifest) === JSON.stringify(source.manifest), 'PACKAGE_CORRUPT', 'Pinned package content or runtime metadata differs.', 503);
      await this.assertPackageTree(agent, source.bundle.files.map(file => file.path));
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
      await this.inspectConfiguration();
      await this.assertNoContainer();
      await this.active(context); await this.options.assertEnrollment(context); await this.active(context);
      await this.writeJournal('assignment.json', { format: 1, workerId: this.options.workerId, lease: context.lease, version: context.version, manifestRef: context.manifestRef });
      await this.active(context);
      const roots: MutableRoot[] = [
        { name: 'workspace', directory: path.join(this.options.stateRoot, 'workspace') },
        { name: 'opencode-data', directory: path.join(this.options.stateRoot, 'data') },
        { name: 'opencode-codemode', directory: path.join(this.options.stateRoot, 'codemode') },
        ...(policy.browser ? [{ name: 'browser-profile' as const, directory: path.join(this.options.stateRoot, 'browser') }] : []),
      ];
      for (const root of roots) { await this.active(context); await mkdir(root.directory, { mode: 0o700 }); }
      await syncDirectory(this.options.stateRoot);
      const boundary = new DockerRuntimeBoundary({ name: this.containerName, image: this.image, roots, trustedConfigDirectory: path.join(this.options.stateRoot, 'trusted'), agentPackageDirectory: agent, network: this.options.network, command: this.command });
      const runtime = new OpenCodeRuntime({ boundary, baseURL: () => boundary.apiURL(), policy, turnTimeoutMs: this.turnTimeoutMs }); this.runtime = runtime;
      return {
        roots,
        runtime: {
          start: async (lease, version) => {
            this.validateLease(lease); this.validateVersion(version);
            invariant(sameRpcLease(lease, context.lease) && version.packageDigest === context.version.packageDigest, 'GUEST_OWNERSHIP', 'Runtime start belongs to another assignment.');
            invariant(!this.starting, 'RUNTIME_RUNNING', 'Guest runtime is already starting.');
            const start = (async () => {
              await this.active(context); await this.options.assertEnrollment(context); await this.active(context);
              await directory(agent); for (const root of roots) await directory(root.directory);
              await this.active(context); await runtime.start(lease, version);
              try { await this.active(context); } catch (error) { await runtime.stop(); throw error; }
            })();
            this.starting = start;
            return start.finally(() => { if (this.starting === start) this.starting = undefined; });
          },
          runTurn: async (id, text, guard) => { await this.active(context); await runtime.runTurn(id, text, guard); },
          quiesce: async () => runtime.quiesce(), stop: async () => { this.terminal = true; await this.stopRuntime(); },
        },
        collectOutput: async guard => { await this.active(context); const output = await runtime.history(guard); await this.active(context); return output; },
      };
    } finally { this.creating = false; }
  }
  private async existingContainer(): Promise<boolean> {
    const result = await this.docker(['container', 'ls', '--all', '--filter', `name=^/${this.containerName}$`, '--format', '{{.ID}}']);
    invariant(result.code === 0, 'RUNTIME_STOP', 'Cannot inspect guest runtime processes.', 503);
    invariant(result.stdout.trim().split('\n').filter(Boolean).length <= 1, 'GUEST_OWNERSHIP', 'Runtime container identity is ambiguous.');
    return Boolean(result.stdout.trim());
  }
  private async assertNoContainer(): Promise<void> { invariant(!await this.existingContainer(), 'GUEST_OWNERSHIP', 'Unassigned guest already has a runtime container.'); }
  private async stopRuntime(): Promise<void> {
    await this.starting?.catch(() => undefined);
    await this.runtime?.stop();
  }
  async stopAssignedRuntime(lease: Lease): Promise<void> {
    this.validateLease(lease);
    const assignment = await this.journal<Assignment>('assignment.json'), terminal = await this.journal<Terminal>('terminal.json');
    invariant((!assignment || sameRpcLease(assignment.lease, lease)) && (!terminal || sameRpcLease(terminal.lease, lease)), 'GUEST_OWNERSHIP', 'Cleanup belongs to another assignment.');
    this.terminal = true;
    if (!terminal) {
      try { await this.writeJournal('terminal.json', { format: 1, workerId: this.options.workerId, lease }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const raced = await this.journal<Terminal>('terminal.json');
        invariant(raced && sameRpcLease(raced.lease, lease), 'GUEST_OWNERSHIP', 'Concurrent terminal cleanup differs.');
      }
    }
    await this.stopRuntime();
    if (!await this.existingContainer()) return;
    invariant(assignment, 'GUEST_OWNERSHIP', 'Cannot stop a container without its durable assignment.');
    const inspected = await this.docker(['inspect', '--format', '{{json .Config}}', this.containerName]);
    invariant(inspected.code === 0, 'GUEST_OWNERSHIP', 'Cannot establish runtime container ownership.');
    const config = JSON.parse(inspected.stdout) as { Image?: string; Labels?: Record<string, string> };
    invariant(config.Image === this.image && config.Labels?.['io.tee-agents.worker'] === this.containerName, 'GUEST_OWNERSHIP', 'Runtime image or ownership label differs.');
    const stopped = await this.docker(['stop', '--time', '10', this.containerName]);
    invariant(stopped.code === 0, 'RUNTIME_STOP', 'Guest runtime did not stop.', 503);
    const stateResult = await this.docker(['inspect', '--format', '{{json .State}}', this.containerName]);
    invariant(stateResult.code === 0, 'RUNTIME_STOP', 'Cannot verify guest process termination.', 503);
    const state = JSON.parse(stateResult.stdout) as { Running?: boolean; Pid?: number; ExitCode?: number; OOMKilled?: boolean };
    invariant(state.Running === false && state.Pid === 0 && (state.ExitCode === 0 || state.ExitCode === 143) && state.OOMKilled === false, 'RUNTIME_STOP', 'Guest runtime did not terminate cleanly; state must be preserved.', 503);
    const removed = await this.docker(['rm', this.containerName]);
    invariant(removed.code === 0, 'RUNTIME_STOP', 'Stopped guest runtime could not be retired.', 503);
  }
  /** Terminal local cleanup only; no checkpoint failure or ordinary shutdown authorizes state deletion. */
  async deleteSession(lease: Lease): Promise<void> {
    this.validateLease(lease); await this.options.assertDeleted(lease);
    await this.stopAssignedRuntime(lease);
    const assignment = await this.journal<Assignment>('assignment.json');
    try {
      await directory(this.options.stateRoot);
      invariant(assignment || (await readdir(this.options.stateRoot)).length === 0, 'GUEST_OWNERSHIP', 'Cannot delete state without its durable assignment.');
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    await this.options.assertDeleted(lease);
    await rm(this.options.stateRoot, { recursive: true, force: true }); await syncDirectory(path.dirname(this.options.stateRoot));
  }
}
