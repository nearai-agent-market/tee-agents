import { spawn } from 'node:child_process';
import { mkdir, readdir, lstat, rm } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { DstackClient } from '@phala/dstack-sdk';
import type { ThreadScope, OperationGuard } from '../core/contracts.ts';
import { invariant, PlatformError } from '../core/errors.ts';
import { backupDeadlineCode, type BackupPhase } from './deadlines.ts';
import { identifier } from '../core/validate.ts';

export interface BackupKeys { password(scope: ThreadScope): Promise<string> }
export class DstackBackupKeys implements BackupKeys {
  private readonly client: DstackClient;
  private readonly rootEpoch: number;
  private readonly appEpoch: number;
  constructor(options: { socket: string; rootEpoch: number; appEpoch: number }) {
    invariant(isAbsolute(options.socket) && !options.socket.includes('://'), 'BACKUP_KMS', 'Use the local dstack Unix socket.');
    invariant([options.rootEpoch, options.appEpoch].every(n => Number.isSafeInteger(n) && n >= 0), 'BACKUP_KMS', 'Pin key epochs for recovery.');
    this.client = new DstackClient(options.socket, { timeoutMs: 10_000 }); this.rootEpoch = options.rootEpoch; this.appEpoch = options.appEpoch;
  }
  async password(scope: ThreadScope): Promise<string> {
    const domain = `tee-agents/restic/v1/${identifier(scope.tenantId)}/${identifier(scope.threadId)}`;
    const result = await this.client.getKey(domain, 'ed25519', this.rootEpoch, this.appEpoch);
    invariant(result.key.length === 32 && result.root_epoch === this.rootEpoch && result.app_epoch === this.appEpoch, 'BACKUP_KMS', 'Backup key epochs differ from the recovery policy.', 503);
    return Buffer.from(result.key).toString('hex');
  }
}
export interface BackupRepository {
  /** One repository per thread. Credentials must be environment entries, never URL userinfo. */
  location(scope: ThreadScope): Promise<{ repository: string; environment: Record<string, string> }>;
  /** Remove the complete thread prefix and confirm absence, including retained object versions. */
  purgeAndConfirm(scope: ThreadScope, deletionGuard: OperationGuard): Promise<void>;
}
/** Local integration adapter. Production uses an independently backed durable mount or object backend. */
export class DirectoryBackupRepository implements BackupRepository {
  readonly root: string;
  constructor(root: string) { invariant(isAbsolute(root), 'BACKUP_PATH', 'Backup root must be absolute.'); this.root = resolve(root); }
  private path(scope: ThreadScope): string { return join(this.root, identifier(scope.tenantId), identifier(scope.threadId)); }
  async location(scope: ThreadScope) { return { repository: this.path(scope), environment: {} }; }
  async purgeAndConfirm(scope: ThreadScope, guard?: OperationGuard): Promise<void> {
    const target = this.path(scope);
    if (guard) { await guard.assertActive(); guard.signal.throwIfAborted(); }
    await rm(target, { recursive: true, force: true });
    try { await lstat(target); throw new PlatformError('BACKUP_DELETE_PENDING', 'Backup removal is not confirmed.', 503); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (guard) { await guard.assertActive(); guard.signal.throwIfAborted(); }
  }
}
export interface BackupReceipt extends ThreadScope { snapshotId: string; sourcePath: string; format: 1 }
interface RunResult { code: number; output: string }
export type ResticRunner = (args: string[], environment: Record<string, string>, signal: AbortSignal) => Promise<RunResult>;

interface BackupWaiter {
  key: string;
  signal: AbortSignal;
  admit(release: () => void): void;
  reject(error: Error): void;
  aborted(): void;
}
const MAX_QUEUED_BACKUPS = 100;
const cancelled = () => new PlatformError('BACKUP_CANCELLED', 'Backup operation cancelled or its deadline elapsed.', 503);

/** Abort bounds the caller; the underlying operation still owns its slot until settled. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort = () => {};
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(cancelled()); signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    })]);
  } finally { signal.removeEventListener('abort', onAbort); }
}

function nativeRunner(binary: string): ResticRunner {
  return async (args, environment, signal) => new Promise<RunResult>((resolveResult, reject) => {
    signal.throwIfAborted();
    const processHandle = spawn(binary, args, { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...environment }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; let errorBytes = 0; let failure: Error | undefined; let killTimer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => { failure ??= new PlatformError('BACKUP_CANCELLED', 'Backup operation cancelled.', 503); processHandle.kill('SIGTERM'); killTimer ??= setTimeout(() => processHandle.kill('SIGKILL'), 1000); };
    signal.addEventListener('abort', abort, { once: true });
    processHandle.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); if (Buffer.byteLength(output) > 1024 * 1024) abort(); });
    processHandle.stderr.on('data', (chunk: Buffer) => { errorBytes += chunk.length; if (errorBytes > 1024 * 1024) abort(); });
    processHandle.once('error', () => { failure = new PlatformError('BACKUP_EXECUTOR', 'Backup executor could not start.', 503); });
    processHandle.once('close', code => { signal.removeEventListener('abort', abort); if (killTimer) clearTimeout(killTimer); if (failure) reject(failure); else resolveResult({ code: code ?? -1, output }); });
  });
}

/** Restic owns encryption. This wrapper owns thread isolation, bounded operations and deletion checks. */
export class ResticBackups {
  private readonly repository: BackupRepository;
  private readonly keys: BackupKeys;
  private readonly run: ResticRunner;
  private readonly timeoutMs: number;
  private readonly maxParallel: number;
  private active = 0;
  private readonly busyThreads = new Set<string>();
  private readonly waiting: BackupWaiter[] = [];
  constructor(options: { repository: BackupRepository; keys: BackupKeys; binary?: string; runner?: ResticRunner; timeoutMs?: number; maxParallel?: number }) {
    this.repository = options.repository; this.keys = options.keys; this.run = options.runner ?? nativeRunner(options.binary ?? 'restic');
    this.timeoutMs = options.timeoutMs ?? 300_000; this.maxParallel = options.maxParallel ?? 4;
    invariant(Number.isSafeInteger(this.timeoutMs) && this.timeoutMs > 0 && this.timeoutMs <= 3_600_000 && Number.isSafeInteger(this.maxParallel) && this.maxParallel > 0 && this.maxParallel <= 50, 'BACKUP_LIMIT', 'Invalid backup limits.');
  }
  private admit(scope: ThreadScope, signal: AbortSignal): Promise<() => void> {
    const key = `${identifier(scope.tenantId)}/${identifier(scope.threadId)}`;
    if (signal.aborted) return Promise.reject(cancelled());
    // Same-thread waiters count too; there is no separate unbounded lock queue.
    invariant(this.waiting.length < MAX_QUEUED_BACKUPS, 'BACKUP_CAPACITY', 'The bounded backup queue is full.', 429);
    return new Promise<() => void>((admit, reject) => {
      const waiter: BackupWaiter = { key, signal, admit, reject, aborted: () => {
        const index = this.waiting.indexOf(waiter);
        if (index >= 0) { this.waiting.splice(index, 1); signal.removeEventListener('abort', waiter.aborted); reject(cancelled()); this.schedule(); }
      } };
      signal.addEventListener('abort', waiter.aborted, { once: true });
      this.waiting.push(waiter); this.schedule();
    });
  }
  private schedule(): void {
    while (this.active < this.maxParallel) {
      // FIFO among eligible threads; a busy thread cannot block unrelated work.
      const index = this.waiting.findIndex(waiter => !this.busyThreads.has(waiter.key));
      if (index < 0) return;
      const waiter = this.waiting.splice(index, 1)[0]!;
      waiter.signal.removeEventListener('abort', waiter.aborted);
      if (waiter.signal.aborted) { waiter.reject(cancelled()); continue; }
      this.active++; this.busyThreads.add(waiter.key);
      let held = true;
      waiter.admit(() => {
        if (!held) return; held = false;
        this.active--; this.busyThreads.delete(waiter.key); this.schedule();
      });
    }
  }
  private async operation<T>(scope: ThreadScope, guard: OperationGuard, action: (command: (args: string[], allowed?: number[]) => Promise<RunResult>, operationGuard: OperationGuard, phase: (value: BackupPhase) => void) => Promise<T>): Promise<T> {
    // One absolute deadline includes admission, per-thread waiting, KMS, location
    // and every command. Timeout never starts a replacement or retries a command.
    const deadline = new AbortController(), timer = setTimeout(() => deadline.abort(), this.timeoutMs);
    let phase: BackupPhase = 'queue';
    const signal = AbortSignal.any([guard.signal, deadline.signal]);
    const operationGuard = { signal, assertActive: async () => { if (signal.aborted) throw cancelled(); await guard.assertActive(); if (signal.aborted) throw cancelled(); } };
    const work = (async () => {
      const release = await this.admit(scope, signal);
      try {
        phase = 'authority';
        await operationGuard.assertActive();
        phase = 'key';
        const password = await this.keys.password(scope);
        phase = 'authority';
        await operationGuard.assertActive();
        invariant(typeof password === 'string' && password.length >= 32 && !/[\n\r\0]/.test(password), 'BACKUP_KEY', 'A strong backup password is required.', 503);
        phase = 'repository'; const target = await this.repository.location(scope);
        phase = 'authority';
        await operationGuard.assertActive();
        invariant(target.repository.length > 0 && !/[\n\r\0]/.test(target.repository) && !/:\/\/[^/]*@/.test(target.repository), 'BACKUP_REPOSITORY', 'Invalid backup repository.');
        const allowedEnvironment = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_DEFAULT_REGION', 'RESTIC_REST_USERNAME', 'RESTIC_REST_PASSWORD', 'RESTIC_CACERT'];
        invariant(Object.keys(target.environment).every(key => allowedEnvironment.includes(key)), 'BACKUP_ENVIRONMENT', 'Unapproved backup environment field.');
        const environment = { ...target.environment, RESTIC_PASSWORD: password, RESTIC_REPOSITORY: target.repository };
        // Keep the restic and purge clients on the same explicit HTTPS endpoint.
        const backendOptions = target.repository.startsWith('s3:https://') ? ['-o', 's3.bucket-lookup=path', '-o', 's3.disable-dualstack=true'] : [];
        const command = async (args: string[], allowed = [0]) => {
          phase = 'authority';
          await operationGuard.assertActive();
          const verb = args[0];
          invariant(typeof verb === 'string' && ['snapshots', 'init', 'backup', 'check', 'restore', 'forget', 'prune'].includes(verb), 'BACKUP_EXECUTOR', 'Unapproved backup command.');
          phase = verb as BackupPhase;
          const result = await this.run(['--json', '--no-cache', ...backendOptions, ...args], environment, signal);
          invariant(allowed.includes(result.code), 'BACKUP_FAILED', `Backup command failed (${result.code}); content is preserved.`, 503);
          phase = 'authority';
          await operationGuard.assertActive(); return result;
        };
        return await action(command, operationGuard, value => { phase = value; });
      } finally { release(); }
    })();
    try { return await untilAborted(work, signal); }
    catch (error) {
      if (deadline.signal.aborted && !guard.signal.aborted && error instanceof PlatformError && error.code === 'BACKUP_CANCELLED') {
        throw new PlatformError(backupDeadlineCode[phase], 'Backup operation deadline elapsed; preserve worker state.', 503);
      }
      throw error;
    }
    finally { clearTimeout(timer); }
  }
  async save(scope: ThreadScope, source: string, guard: OperationGuard): Promise<BackupReceipt> {
    invariant(isAbsolute(source) && !/[\n\r\0:]/.test(source), 'BACKUP_PATH', 'Invalid backup source path.');
    const stat = await lstat(source); invariant(stat.isDirectory() && !stat.isSymbolicLink(), 'BACKUP_PATH', 'Backup source must be a quiesced directory.');
    return this.operation(scope, guard, async command => {
      const current = await command(['snapshots'], [0, 10]);
      if (current.code === 10) await command(['init', '--repository-version', '2']);
      const result = await command(['backup', '--host', 'tee-agents', '--tag', 'thread-state-v1', '--', source]);
      const lines = result.output.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
      const summary = lines.find(line => line.message_type === 'summary');
      invariant(typeof summary?.snapshot_id === 'string' && /^[a-f0-9]{64}$/.test(summary.snapshot_id), 'BACKUP_RECEIPT', 'Backup did not produce a valid snapshot receipt.', 503);
      await command(['check']);
      return { tenantId: scope.tenantId, threadId: scope.threadId, snapshotId: summary.snapshot_id, sourcePath: source, format: 1 };
    });
  }
  async restore(scope: ThreadScope, receipt: BackupReceipt, target: string, guard: OperationGuard): Promise<void> {
    invariant(receipt.tenantId === scope.tenantId && receipt.threadId === scope.threadId && receipt.format === 1 && /^[a-f0-9]{64}$/.test(receipt.snapshotId), 'BACKUP_SCOPE', 'Backup receipt belongs to a different thread.');
    invariant(isAbsolute(target) && isAbsolute(receipt.sourcePath) && !/[\n\r\0:]/.test(receipt.sourcePath), 'BACKUP_PATH', 'Invalid restore path.');
    await mkdir(target, { recursive: true, mode: 0o700 });
    const stat = await lstat(target); invariant(stat.isDirectory() && !stat.isSymbolicLink() && (await readdir(target)).length === 0, 'BACKUP_TARGET', 'Restore requires an empty directory.');
    await this.operation(scope, guard, async command => { await command(['restore', `${receipt.snapshotId}:${receipt.sourcePath}`, '--target', target, '--verify']); });
  }
  async removeThread(scope: ThreadScope, deletionGuard: OperationGuard): Promise<void> {
    await this.operation(scope, deletionGuard, async (command, operationGuard, phase) => {
      const result = await command(['snapshots'], [0, 10]);
      if (result.code !== 10) {
        const snapshots = JSON.parse(result.output) as { id: string }[];
        invariant(Array.isArray(snapshots) && snapshots.every(s => /^[a-f0-9]{64}$/.test(s.id)), 'BACKUP_RECEIPT', 'Invalid backup snapshot listing.');
        for (let i = 0; i < snapshots.length; i += 100) await command(['forget', ...snapshots.slice(i, i + 100).map(s => s.id)]);
        await command(['prune']);
        const remaining = JSON.parse((await command(['snapshots'])).output) as unknown[];
        invariant(Array.isArray(remaining) && remaining.length === 0, 'BACKUP_DELETE_PENDING', 'Backup snapshots still exist.', 503);
      }
      phase('authority'); await operationGuard.assertActive();
      phase('purge');
      await this.repository.purgeAndConfirm(scope, operationGuard);
      phase('authority');
      await operationGuard.assertActive();
    });
  }
}
