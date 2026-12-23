import { spawn } from 'node:child_process';
import { mkdir, writeFile, chmod, lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { invariant, PlatformError } from '../core/errors.ts';
import type { RuntimeVersion } from '../core/contracts.ts';
import type { MutableRoot } from '../storage/checkpoints.ts';

export interface RuntimeLaunch { environment: Record<string, string>; config: object; version: RuntimeVersion }
export interface ManagedRuntimeBoundary {
  start(launch: RuntimeLaunch): Promise<void>;
  /** Resolve only after the entire isolated runtime, browser and tool process boundary has exited. */
  stopAndWait(): Promise<void>;
}
export interface CommandResult { stdout: string; code: number }
export type CommandRunner = (command: string, args: string[], timeoutMs: number) => Promise<CommandResult>;

export const runBoundedCommand: CommandRunner = async (command, args, timeoutMs) => {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
    let stdout = ''; let stderrBytes = 0; let failed = false;
    const fail = (error: Error) => { if (!failed) { failed = true; child.kill('SIGKILL'); reject(error); } };
    const timer = setTimeout(() => fail(new PlatformError('RUNTIME_BOUNDARY_TIMEOUT', 'Runtime process boundary operation timed out.', 503)), timeoutMs);
    child.stdout.on('data', (data: Buffer) => { stdout += data.toString(); if (Buffer.byteLength(stdout) > 1024 * 1024) fail(new PlatformError('RUNTIME_BOUNDARY_OUTPUT', 'Runtime process boundary output exceeded its limit.')); });
    child.stderr.on('data', (data: Buffer) => { stderrBytes += data.length; if (stderrBytes > 1024 * 1024) fail(new PlatformError('RUNTIME_BOUNDARY_OUTPUT', 'Runtime process boundary output exceeded its limit.')); });
    child.on('error', fail);
    child.on('close', code => { clearTimeout(timer); if (!failed) resolve({ stdout, code: code ?? -1 }); });
  });
};

export interface DockerBoundaryOptions {
  name: string;
  image: string;
  trustedConfigDirectory: string;
  agentPackageDirectory?: string;
  roots: MutableRoot[];
  /** Existing dedicated internal network; omitted creates a private local internal network. */
  network?: string;
  dockerBinary?: string;
  command?: CommandRunner;
  stopSeconds?: number;
}

/** Local container boundary only; this class does not establish a TEE or attest a network policy. */
export class DockerRuntimeBoundary implements ManagedRuntimeBoundary {
  readonly options: DockerBoundaryOptions;
  private created = false;
  private ownsNetwork = false;
  private stopping: Promise<void> | undefined;
  private readonly command: CommandRunner;
  constructor(options: DockerBoundaryOptions) {
    invariant(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/.test(options.name), 'RUNTIME_CONTAINER', 'Invalid runtime container name.');
    invariant(/^(?:[A-Za-z0-9./:_-]+@)?sha256:[0-9a-f]{64}$/.test(options.image), 'RUNTIME_IMAGE', 'A digest-pinned runtime image is required.');
    invariant(!options.network || /^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/.test(options.network), 'RUNTIME_NETWORK', 'Invalid runtime network.');
    invariant(!['host', 'bridge', 'none'].includes(options.network ?? ''), 'RUNTIME_NETWORK', 'A dedicated internal network is required.');
    const paths = [options.trustedConfigDirectory, ...(options.agentPackageDirectory ? [options.agentPackageDirectory] : []), ...options.roots.map(r => r.directory)];
    invariant(paths.every(p => path.isAbsolute(p) && !/[\r\n,]/.test(p)), 'RUNTIME_PATH', 'Invalid runtime mount path.');
    const trusted = path.resolve(options.trustedConfigDirectory);
    invariant(options.roots.every(r => trusted !== path.resolve(r.directory) && !trusted.startsWith(path.resolve(r.directory) + '/') && !path.resolve(r.directory).startsWith(trusted + '/')), 'RUNTIME_CONFIG', 'Trusted configuration must be separate from mutable state.');
    if (options.agentPackageDirectory) {
      const agent = path.resolve(options.agentPackageDirectory);
      invariant(options.roots.every(r => agent !== path.resolve(r.directory) && !agent.startsWith(path.resolve(r.directory) + '/') && !path.resolve(r.directory).startsWith(agent + '/')), 'RUNTIME_CONFIG', 'Pinned agent package must be separate from mutable state.');
    }
    this.options = options; this.command = options.command ?? runBoundedCommand;
  }
  private get network(): string { return this.options.network ?? `${this.options.name}-internal`; }
  private async docker(args: string[], timeoutMs = 30_000): Promise<CommandResult> {
    return this.command(this.options.dockerBinary ?? 'docker', ['--host=unix:///var/run/docker.sock', ...args], timeoutMs);
  }
  /** Private bridge endpoint obtained from the owned container, never a customer-provided address. */
  async apiURL(): Promise<string> {
    invariant(this.created, 'RUNTIME_STOPPED', 'Runtime container is not started.');
    const inspected = await this.docker(['inspect', '--format', '{{json .NetworkSettings.Networks}}', this.options.name]);
    invariant(inspected.code === 0, 'RUNTIME_API', 'Cannot inspect the private runtime endpoint.', 503);
    const networks = JSON.parse(inspected.stdout) as Record<string, { IPAddress?: string }>;
    const address = networks[this.network]?.IPAddress;
    invariant(typeof address === 'string' && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)\d{1,3}(?:\.\d{1,3}){1,2}$/.test(address) && address.split('.').length === 4 && address.split('.').every(part => Number(part) <= 255), 'RUNTIME_API', 'Runtime has no supported private IPv4 address.', 503);
    return `http://${address}:4096/`;
  }
  async start(launch: RuntimeLaunch): Promise<void> {
    invariant(!this.created && !this.stopping, 'RUNTIME_RUNNING', 'Runtime container already exists or is stopping.');
    invariant(launch.version.imageDigest === this.options.image || this.options.image.endsWith('@' + launch.version.imageDigest), 'RUNTIME_IMAGE', 'Runtime image does not match the pinned release.');
    let network = await this.docker(['network', 'inspect', '--format', '{{json .Internal}}', this.network]);
    if (network.code !== 0 && !this.options.network) {
      const created = await this.docker(['network', 'create', '--internal', '--driver', 'bridge', this.network]);
      invariant(created.code === 0, 'RUNTIME_NETWORK', 'Unable to create the private runtime network.', 503);
      this.ownsNetwork = true;
      network = await this.docker(['network', 'inspect', '--format', '{{json .Internal}}', this.network]);
    }
    invariant(network.code === 0 && network.stdout.trim() === 'true', 'RUNTIME_NETWORK', 'Runtime network must be explicitly internal.', 503);
    await mkdir(this.options.trustedConfigDirectory, { recursive: true, mode: 0o700 });
    invariant(!(await lstat(this.options.trustedConfigDirectory)).isSymbolicLink(), 'RUNTIME_CONFIG', 'Trusted configuration directory cannot be a link.');
    invariant((await readdir(this.options.trustedConfigDirectory)).every(name => name === 'opencode.json'), 'RUNTIME_CONFIG', 'Unexpected executable/configuration content in the trusted directory.');
    const configFile = path.join(this.options.trustedConfigDirectory, 'opencode.json');
    try { invariant((await lstat(configFile)).isFile() && !(await lstat(configFile)).isSymbolicLink(), 'RUNTIME_CONFIG', 'Trusted configuration file cannot be a link.'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await writeFile(configFile, JSON.stringify(launch.config), { mode: 0o600 }); await chmod(configFile, 0o600);
    const args = ['run', '--detach', '--log-driver', 'none', '--name', this.options.name, '--label', `io.tee-agents.worker=${this.options.name}`, '--read-only', '--init', '--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '256', '--memory', '2g', '--cpus', '2', '--network', this.network, '--dns', '127.0.0.1', '--dns-option', 'attempts:1', '--dns-option', 'timeout:1', '--sysctl', 'net.ipv6.conf.all.disable_ipv6=1', '--sysctl', 'net.ipv6.conf.default.disable_ipv6=1', '--tmpfs', '/tmp:rw,nosuid,nodev,size=268435456,uid=1000,gid=1000', '--tmpfs', '/state/cache/opencode:rw,nosuid,nodev,size=268435456,uid=1000,gid=1000', '--mount', `type=bind,src=${this.options.trustedConfigDirectory},dst=/etc/opencode,readonly`, '--workdir', '/workspace'];
    const paths: Record<string, string> = { 'opencode-data': '/state/data/opencode', 'opencode-codemode': '/state/cache/opencode/codemode', workspace: '/workspace', 'browser-profile': '/browser-profile' };
    const instructions = (launch.config as { instructions?: unknown[] }).instructions ?? [];
    invariant(instructions.length === 0 || this.options.agentPackageDirectory, 'RUNTIME_CONFIG', 'Pinned package instructions require a read-only agent mount.');
    if (this.options.agentPackageDirectory) {
      const stat = await lstat(this.options.agentPackageDirectory);
      invariant(stat.isDirectory() && !stat.isSymbolicLink(), 'RUNTIME_CONFIG', 'Pinned agent package must be a directory without links.');
      args.push('--mount', `type=bind,src=${this.options.agentPackageDirectory},dst=/agent,readonly`);
    }
    invariant(this.options.roots.some(r => r.name === 'workspace') && this.options.roots.some(r => r.name === 'opencode-data'), 'RUNTIME_ROOT', 'Runtime data and workspace mounts are required.');
    for (const root of this.options.roots) {
      invariant(paths[root.name], 'RUNTIME_ROOT', 'Unsupported runtime mount.');
      await mkdir(root.directory, { recursive: true, mode: 0o700 });
      args.push('--mount', `type=bind,src=${root.directory},dst=${paths[root.name]}`);
    }
    for (const [key, value] of Object.entries(launch.environment)) args.push('--env', `${key}=${value}`);
    args.push('--entrypoint', 'opencode', this.options.image, 'serve', '--hostname', '0.0.0.0', '--port', '4096');
    const result = await this.docker(args);
    invariant(result.code === 0, 'RUNTIME_START', 'Runtime container failed to start.', 503);
    this.created = true;
  }
  async stopAndWait(): Promise<void> {
    if (this.stopping) return this.stopping;
    const operation = this.stopRuntime(); this.stopping = operation;
    try { await operation; } finally { if (this.stopping === operation) this.stopping = undefined; }
  }
  private async stopRuntime(): Promise<void> {
    if (!this.created) return;
    const seconds = this.options.stopSeconds ?? 10;
    const stopped = await this.docker(['stop', '--time', String(seconds), this.options.name], (seconds + 10) * 1000);
    invariant(stopped.code === 0, 'RUNTIME_STOP', 'Runtime container did not stop.', 503);
    const inspected = await this.docker(['inspect', '--format', '{{json .State}}', this.options.name]);
    invariant(inspected.code === 0, 'RUNTIME_STOP', 'Cannot verify runtime process termination.', 503);
    const state = JSON.parse(inspected.stdout) as { Running?: boolean; Pid?: number; ExitCode?: number; OOMKilled?: boolean };
    invariant(state.Running === false && state.Pid === 0, 'RUNTIME_STOP', 'Runtime processes are still active.', 503);
    invariant(state.ExitCode === 0 || state.ExitCode === 143, 'RUNTIME_STOP_FORCED', 'Runtime shutdown was not clean; worker is quarantined.', 503);
    invariant(!state.OOMKilled, 'RUNTIME_STOP_FORCED', 'Runtime exhausted memory; worker is quarantined.', 503);
    const removed = await this.docker(['rm', this.options.name]);
    invariant(removed.code === 0, 'RUNTIME_STOP', 'Stopped runtime could not be retired.', 503);
    this.created = false;
    if (this.ownsNetwork) {
      const removedNetwork = await this.docker(['network', 'rm', this.network]);
      invariant(removedNetwork.code === 0, 'RUNTIME_NETWORK', 'Private runtime network cleanup failed.', 503);
      this.ownsNetwork = false;
    }
  }
}
