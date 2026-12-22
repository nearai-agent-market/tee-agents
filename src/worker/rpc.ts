import type { IncomingMessage, ServerResponse } from 'node:http';
import { TLSSocket } from 'node:tls';
import { constants } from 'node:fs';
import { mkdir, open, realpath, readdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { CheckpointRef, Lease, OperationGuard, RuntimeVersion } from '../core/contracts.ts';
import { invariant, PlatformError, publicError } from '../core/errors.ts';
import { digest, identifier, positiveInteger } from '../core/validate.ts';
import type { CheckpointStore } from '../storage/checkpoints.ts';
import type { WorkerContext, WorkerResources } from './coordinator.ts';
import { WorkerSupervisor } from './supervisor.ts';
import type { WorkerLifecycle } from './supervisor.ts';

export type WorkerRpcAction = 'enroll' | 'turn' | 'suspend' | 'cancel' | 'delete';
export interface WorkerRpcResult {
  status: 'ready' | 'completed' | 'suspended' | 'cancelled' | 'deleted';
  checkpoint?: CheckpointRef;
  output?: unknown;
}
export interface WorkerRpcEnvelope { operationId: string; lease: Lease }
export interface WorkerEnrollment extends WorkerRpcEnvelope { version: RuntimeVersion; manifestRef: string; checkpoint?: CheckpointRef }
export interface WorkerTurn extends WorkerRpcEnvelope { messageId: string; text: string }
type Request = WorkerRpcEnvelope | WorkerEnrollment | WorkerTurn;
export interface WorkerRpcOptions {
  workerId: string;
  /** Trusted worker-private journal, outside customer-writable roots and retained until CVM destruction. */
  journalDirectory: string;
  authorize(token: string, action: WorkerRpcAction, lease: Lease): Promise<void>;
  assertLease(lease: Lease): Promise<void>;
  assertSuspended(lease: Lease, checkpoint: CheckpointRef): Promise<void>;
  assertDeleted(lease: Lease): Promise<void>;
  /** Match deployment pins, manifest reference and restore checkpoint against authoritative thread metadata. */
  assertEnrollment(enrollment: WorkerEnrollment): Promise<void>;
  createWorker(context: WorkerContext): Promise<WorkerResources>;
  recordOutput(lease: Lease, messageId: string, output: unknown): Promise<void>;
  /** Verify the entire assigned process boundary is stopped, including after an RPC-process restart. */
  stopAssignedRuntime(lease: Lease): Promise<void>;
  lifecycle: WorkerLifecycle;
  checkpoints: CheckpointStore;
  /** Terminal local session cleanup only. Infrastructure destruction belongs to the controller. */
  deleteSession(lease: Lease): Promise<void>;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  maxOperations?: number;
}
interface Assignment { format: 1; everAssigned: true; enrollment: WorkerEnrollment }
interface Operation { format: 1; digest: string; state: 'running' | 'complete' | 'uncertain'; result?: WorkerRpcResult }
interface Session { lease: Lease; controller: AbortController; resources: WorkerResources; supervisor: WorkerSupervisor }
function object(value: unknown): Record<string, unknown> {
  invariant(value !== null && typeof value === 'object' && !Array.isArray(value), 'RPC_REQUEST', 'Expected a request object.', 400);
  return value as Record<string, unknown>;
}
export function validateRpcLease(value: unknown): Lease {
  const lease = object(value);
  invariant(Object.keys(lease).every(key => ['tenantId', 'threadId', 'workerId', 'generation', 'epoch', 'expiresAt'].includes(key)), 'RPC_REQUEST', 'Unknown lease field.', 400);
  for (const key of ['tenantId', 'threadId', 'workerId', 'epoch']) identifier(lease[key] as string);
  positiveInteger(lease.generation as number); positiveInteger(lease.expiresAt as number);
  return lease as unknown as Lease;
}
function version(value: unknown): RuntimeVersion {
  const pin = object(value);
  invariant(Object.keys(pin).every(key => ['packageDigest', 'imageDigest', 'runtimeVersion', 'stateFormat'].includes(key)) && pin.runtimeVersion === '2.6.7' && pin.stateFormat === 1, 'RPC_VERSION', 'Unsupported worker runtime pins.');
  digest(pin.packageDigest as string); digest(pin.imageDigest as string); return pin as unknown as RuntimeVersion;
}
export function sameRpcLease(a: Lease, b: Lease): boolean {
  return a.tenantId === b.tenantId && a.threadId === b.threadId && a.workerId === b.workerId && a.generation === b.generation && a.epoch === b.epoch;
}
function requestValue(action: WorkerRpcAction, raw: unknown): Request {
  const input = object(raw);
  const extra = action === 'enroll' ? ['version', 'manifestRef', 'checkpoint'] : action === 'turn' ? ['messageId', 'text'] : [];
  invariant(Object.keys(input).every(key => ['operationId', 'lease', ...extra].includes(key)), 'RPC_REQUEST', 'Unknown worker request field.', 400);
  identifier(input.operationId as string); const lease = validateRpcLease(input.lease);
  if (action === 'enroll') {
    version(input.version); identifier(input.manifestRef as string);
    if (input.checkpoint !== undefined) {
      const ref = object(input.checkpoint); identifier(ref.id as string); digest(ref.digest as string);
      invariant(Object.keys(ref).every(key => ['id', 'tenantId', 'threadId', 'generation', 'packageDigest', 'imageDigest', 'runtimeVersion', 'stateFormat', 'digest', 'bytes', 'createdAt', 'interrupted'].includes(key)), 'RPC_REQUEST', 'Unknown checkpoint field.', 400);
      digest(ref.packageDigest as string); digest(ref.imageDigest as string);
      positiveInteger(ref.generation as number); positiveInteger(ref.createdAt as number);
      invariant(ref.runtimeVersion === '2.6.7' && ref.stateFormat === 1 && typeof ref.interrupted === 'boolean' && Number.isSafeInteger(ref.bytes) && (ref.bytes as number) >= 0, 'RPC_REQUEST', 'Invalid checkpoint metadata.', 400);
      invariant(ref.tenantId === lease.tenantId && ref.threadId === lease.threadId, 'CHECKPOINT_MISMATCH', 'Restore checkpoint belongs to another thread.');
    }
  }
  if (action === 'turn') {
    identifier(input.messageId as string);
    invariant(input.operationId === input.messageId && typeof input.text === 'string' && input.text.trim().length > 0, 'RPC_REQUEST', 'Turn operation must use its message ID and nonempty text.', 400);
  }
  return input as unknown as Request;
}

/** Fail-closed RPC worker core. Bootstrapping TLS/evidence and authoritative callback transport are separate requirements. */
export class WorkerRpcService {
  private readonly options: WorkerRpcOptions;
  private readonly requestLimit: number;
  private readonly responseLimit: number;
  private readonly operationLimit: number;
  private assignment: Assignment | undefined;
  private terminalLease: Lease | undefined;
  private session: Session | undefined;
  private initialized: Promise<void> | undefined;
  private active: { key: string; digest: string; promise: Promise<WorkerRpcResult> } | undefined;
  private closed = false;
  private terminating = false;
  constructor(options: WorkerRpcOptions) {
    identifier(options.workerId);
    invariant(path.isAbsolute(options.journalDirectory), 'RPC_JOURNAL', 'Worker journal requires an absolute owned path.');
    invariant([options.authorize, options.assertLease, options.assertSuspended, options.assertDeleted, options.assertEnrollment, options.createWorker, options.recordOutput, options.stopAssignedRuntime, options.deleteSession, options.lifecycle?.commitCheckpoint, options.lifecycle?.turnSettled].every(fn => typeof fn === 'function'), 'RPC_UNAVAILABLE', 'Authoritative worker lifecycle adapters are required.', 503);
    this.options = options;
    this.requestLimit = positiveInteger(options.maxRequestBytes ?? 1_048_576, 8 * 1024 * 1024);
    this.responseLimit = positiveInteger(options.maxResponseBytes ?? 4 * 1024 * 1024, 16 * 1024 * 1024);
    this.operationLimit = positiveInteger(options.maxOperations ?? 10_000, 100_000);
  }
  private async init(): Promise<void> {
    this.initialized ??= (async () => {
      invariant(await realpath(path.dirname(this.options.journalDirectory)) === path.dirname(path.resolve(this.options.journalDirectory)), 'RPC_JOURNAL', 'Journal parent must already exist without links.');
      try { await mkdir(this.options.journalDirectory, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      const parent = await open(path.dirname(this.options.journalDirectory), 'r'); try { await parent.sync(); } finally { await parent.close(); }
      invariant(await realpath(this.options.journalDirectory) === path.resolve(this.options.journalDirectory), 'RPC_JOURNAL', 'Journal path must not contain links.');
      try {
        const saved = object(await this.read('assignment.json'));
        invariant(saved.format === 1 && saved.everAssigned === true, 'RPC_JOURNAL', 'Invalid single-assignment journal.');
        const enrollment = requestValue('enroll', saved.enrollment) as WorkerEnrollment;
        invariant(enrollment.lease.workerId === this.options.workerId, 'RPC_JOURNAL', 'Journal belongs to another worker.');
        this.assignment = { format: 1, everAssigned: true, enrollment };
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      try {
        const terminal = object(await this.read('terminal.json'));
        invariant(terminal.format === 1 && terminal.terminal === true, 'RPC_JOURNAL', 'Invalid terminal worker journal.');
        this.terminalLease = validateRpcLease(terminal.lease);
        invariant(this.terminalLease.workerId === this.options.workerId && (!this.assignment || sameRpcLease(this.assignment.enrollment.lease, this.terminalLease)), 'RPC_JOURNAL', 'Terminal worker identity differs.');
        this.terminating = true;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    })();
    return this.initialized;
  }
  private async read(name: string): Promise<unknown> {
    const handle = await open(path.join(this.options.journalDirectory, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat(); invariant(stat.isFile() && stat.nlink === 1 && stat.size <= this.responseLimit + this.requestLimit, 'RPC_JOURNAL', 'Invalid worker journal entry.');
      const bytes = Buffer.alloc(stat.size + 1); const result = await handle.read(bytes, 0, bytes.length, 0);
      invariant(result.bytesRead === stat.size, 'RPC_JOURNAL', 'Worker journal entry changed.'); return JSON.parse(bytes.subarray(0, stat.size).toString());
    } finally { await handle.close(); }
  }
  private async write(name: string, value: unknown, immutable = false): Promise<void> {
    const encoded = JSON.stringify(value);
    invariant(Buffer.byteLength(encoded) <= this.responseLimit + this.requestLimit, 'RPC_RESPONSE_LIMIT', 'Worker journal entry exceeds its limit.', 413);
    const target = path.join(this.options.journalDirectory, name);
    const temporary = immutable ? target : path.join(this.options.journalDirectory, `.pending-${randomUUID()}`);
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(encoded); await handle.sync(); } finally { await handle.close(); }
    if (!immutable) await rename(temporary, target);
    const directory = await open(this.options.journalDirectory, 'r'); try { await directory.sync(); } finally { await directory.close(); }
  }
  private key(action: WorkerRpcAction, request: Request): string { return `op-${action}-${request.operationId}.json`; }
  private fingerprint(action: WorkerRpcAction, request: Request): string {
    const lease = request.lease;
    const canonical = (value: unknown): unknown => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b, 'en')).map(([key, item]) => [key, canonical(item)])) : value;
    return createHash('sha256').update(JSON.stringify(canonical({ action, ...request, lease: { tenantId: lease.tenantId, threadId: lease.threadId, workerId: lease.workerId, generation: lease.generation, epoch: lease.epoch } }))).digest('hex');
  }
  private async finalGuard(action: WorkerRpcAction, request: Request, result: WorkerRpcResult): Promise<void> {
    if (action === 'delete') return this.options.assertDeleted(request.lease);
    if (action === 'suspend') {
      invariant(result.checkpoint, 'RPC_COMMIT_REQUIRED', 'Suspension is missing its committed checkpoint.');
      return this.options.assertSuspended(request.lease, result.checkpoint);
    }
    return this.options.assertLease(request.lease);
  }
  async execute(action: WorkerRpcAction, raw: unknown, token: string): Promise<WorkerRpcResult> {
    invariant(!this.closed, 'RPC_CLOSED', 'Worker RPC service is closed.', 503);
    invariant(Buffer.byteLength(JSON.stringify(raw)) <= this.requestLimit, 'RPC_REQUEST_LIMIT', 'Worker request exceeds its limit.', 413);
    const request = requestValue(action, raw);
    invariant(request.lease.workerId === this.options.workerId, 'WRONG_WORKER', 'Request belongs to another worker.');
    invariant(typeof token === 'string' && token.length >= 16 && token.length <= 4096 && !/[\r\n]/.test(token), 'UNAUTHORIZED', 'A scoped controller capability is required.', 401);
    await this.options.authorize(token, action, request.lease);
    await this.init();
    if (this.assignment) invariant(sameRpcLease(this.assignment.enrollment.lease, request.lease), 'WORKER_SPENT', 'A worker can serve only its first assigned thread and generation.');
    if (this.terminalLease) invariant(sameRpcLease(this.terminalLease, request.lease), 'WORKER_SPENT', 'A terminated worker cannot be reassigned.');
    const key = this.key(action, request), fingerprint = this.fingerprint(action, request);
    let prior: Operation | undefined;
    try { prior = await this.read(key) as Operation; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (prior) {
      invariant(prior.format === 1 && prior.digest === fingerprint, 'IDEMPOTENCY_CONFLICT', 'Operation ID was used with different content.');
      if (prior.state === 'complete' && prior.result) {
        if (action === 'enroll') invariant(!this.terminating && this.session?.supervisor.phase === 'ready', 'RECOVERY_REQUIRED', 'The assigned runtime must be explicitly recovered after process restart.', 503);
        await this.finalGuard(action, request, prior.result); return prior.result;
      }
      if (this.active?.key === key && this.active.digest === fingerprint) {
        const result = await this.active.promise; await this.finalGuard(action, request, result); return result;
      }
      invariant(false, 'OPERATION_UNCERTAIN', 'An earlier operation is unresolved and cannot be replayed.', 503);
    }
    if (action === 'delete') await this.options.assertDeleted(request.lease);
    else await this.options.assertLease(request.lease);
    if (this.active?.key === key) {
      invariant(this.active.digest === fingerprint, 'IDEMPOTENCY_CONFLICT', 'Operation ID was used with different content.');
      const result = await this.active.promise; await this.finalGuard(action, request, result); return result;
    }
    invariant(!this.active || action === 'cancel' || action === 'delete', 'WORKER_BUSY', 'Worker already has an active operation.');
    invariant((await readdir(this.options.journalDirectory)).length <= this.operationLimit, 'RPC_OPERATION_LIMIT', 'Worker operation journal is full.', 429);
    if (this.active?.key === key && this.active.digest === fingerprint) {
      const result = await this.active.promise; await this.finalGuard(action, request, result); return result;
    }
    invariant(!this.active || action === 'cancel' || action === 'delete', 'WORKER_BUSY', 'Worker already has an active operation.');
    invariant(!this.terminating || action === 'delete', 'OPERATION_CANCELLED', 'Worker admission is permanently closed.');
    if (action === 'cancel' || action === 'delete') this.terminating = true;
    const operation = (async (): Promise<WorkerRpcResult> => {
      await this.write(key, { format: 1, digest: fingerprint, state: 'running' } satisfies Operation, true);
      try {
        const result = await this.perform(action, request);
        invariant(Buffer.byteLength(JSON.stringify(result)) <= this.responseLimit, 'RPC_RESPONSE_LIMIT', 'Worker response exceeds its limit.', 413);
        await this.finalGuard(action, request, result);
        await this.write(key, { format: 1, digest: fingerprint, state: 'complete', result } satisfies Operation);
        await this.finalGuard(action, request, result);
        return result;
      } catch (error) {
        await this.write(key, { format: 1, digest: fingerprint, state: 'uncertain' } satisfies Operation).catch(() => undefined);
        throw error;
      }
    })();
    if (action !== 'cancel' && action !== 'delete') this.active = { key, digest: fingerprint, promise: operation };
    try { return await operation; } finally { if (this.active?.promise === operation) this.active = undefined; }
  }
  private async perform(action: WorkerRpcAction, request: Request): Promise<WorkerRpcResult> {
    if (action === 'enroll') {
      invariant(!this.assignment, 'RECOVERY_REQUIRED', 'An assigned worker cannot start another runtime after process restart.', 503);
      const enrollment = request as WorkerEnrollment;
      await this.options.assertEnrollment(enrollment);
      const assignment: Assignment = { format: 1, everAssigned: true, enrollment };
      await this.write('assignment.json', assignment, true); this.assignment = assignment;
      const controller = new AbortController();
      const guard: OperationGuard = { signal: controller.signal, assertActive: async () => { invariant(!this.closed && !this.terminating, 'OPERATION_CANCELLED', 'Worker admission is closed.'); controller.signal.throwIfAborted(); await this.options.assertLease(enrollment.lease); } };
      let output: unknown;
      let committed: CheckpointRef | undefined;
      const resources = await this.options.createWorker({ lease: enrollment.lease, version: enrollment.version, manifestRef: enrollment.manifestRef, guard });
      await guard.assertActive();
      const journal = path.resolve(this.options.journalDirectory);
      invariant(resources.roots.every(root => {
        const directory = path.resolve(root.directory);
        return directory !== journal && !journal.startsWith(directory + path.sep) && !directory.startsWith(journal + path.sep);
      }), 'RPC_JOURNAL', 'Assignment journal must be separate from every mutable runtime root.');
      invariant(resources.collectOutput, 'OUTPUT_UNAVAILABLE', 'Remote worker requires output collection.', 503);
      const supervisor = new WorkerSupervisor({ lease: enrollment.lease, version: enrollment.version, guard, roots: resources.roots, runtime: resources.runtime, checkpoints: this.options.checkpoints, destructionOwner: 'controller',
        lifecycle: {
          beginCheckpoint: async lease => this.options.lifecycle.beginCheckpoint(lease),
          beforeCheckpointCommit: async (lease, ref) => this.options.lifecycle.beforeCheckpointCommit?.(lease, ref),
          finishSuspend: async (lease, id) => this.options.lifecycle.finishSuspend(lease, id),
          recordWorkerDestroyed: async id => this.options.lifecycle.recordWorkerDestroyed(id),
          checkpointFailed: async (lease, diagnostic) => this.options.lifecycle.checkpointFailed?.(lease, diagnostic),
          turnSettled: async (lease, messageId, outcome) => {
            output = undefined; committed = undefined;
            if (!outcome.interrupted) {
              output = await resources.collectOutput!(guard); await guard.assertActive();
              invariant(Buffer.byteLength(JSON.stringify(output)) <= this.responseLimit / 2, 'RPC_RESPONSE_LIMIT', 'Worker output exceeds its limit.', 413);
              await this.options.recordOutput(lease, messageId, output); await guard.assertActive();
            }
            await this.options.lifecycle.turnSettled?.(lease, messageId, outcome);
          },
          commitCheckpoint: async (lease, ref) => { await this.options.lifecycle.commitCheckpoint(lease, ref); committed = ref; },
        },
      });
      this.session = { lease: enrollment.lease, resources, controller, supervisor };
      // Output getters are scoped to this supervisor and only used after its committed runTurn returns.
      this.output = () => ({ output, committed });
      await supervisor.start(enrollment.checkpoint);
      return { status: 'ready' };
    }
    if (action === 'delete' || action === 'cancel') {
      if (!this.terminalLease) {
        await this.write('terminal.json', { format: 1, terminal: true, lease: request.lease }, true);
        this.terminalLease = request.lease;
      }
      this.session?.controller.abort(new PlatformError(action === 'delete' ? 'THREAD_DELETED' : 'OPERATION_CANCELLED', 'Worker operation was fenced.'));
      await this.session?.resources.runtime.stop();
      await this.options.stopAssignedRuntime(request.lease);
      await this.active?.promise.catch(() => undefined);
      if (action === 'delete') await this.options.deleteSession(request.lease);
      else await this.options.lifecycle.checkpointFailed?.(request.lease);
      return { status: action === 'delete' ? 'deleted' : 'cancelled' };
    }
    invariant(this.session && this.session.supervisor.phase === 'ready', 'RECOVERY_REQUIRED', 'The assigned runtime is unavailable; automatic replay is forbidden.', 503);
    if (action === 'turn') {
      const turn = request as WorkerTurn;
      try {
        const checkpoint = await this.session.supervisor.runTurn(turn.messageId, turn.text);
        const settled = this.output!();
        invariant(settled.committed?.id === checkpoint.id, 'RPC_COMMIT_REQUIRED', 'Output requires an acknowledged control-plane checkpoint commit.');
        return { status: 'completed', checkpoint, output: settled.output };
      } catch (error) {
        this.session.controller.abort(error);
        await this.session.resources.runtime.stop().catch(() => undefined);
        await this.options.lifecycle.checkpointFailed?.(request.lease).catch(() => undefined);
        throw error;
      }
    }
    const checkpoint = await this.session.supervisor.suspend();
    return { status: 'suspended', checkpoint };
  }
  private output: (() => { output: unknown; committed: CheckpointRef | undefined }) | undefined;
  /** Trusted health projection; a persisted assignment can never report unassigned after restart. */
  async health(): Promise<{ everAssigned: boolean; threadId: string | null; phase: string; activeOperations: number }> {
    await this.init();
    const lease = this.assignment?.enrollment.lease ?? this.terminalLease;
    return {
      everAssigned: Boolean(lease), threadId: lease?.threadId ?? null,
      phase: this.closed ? 'closed' : this.terminating ? 'terminal' : this.session?.supervisor.phase ?? (lease ? 'recovery-required' : 'unassigned'),
      activeOperations: this.active ? 1 : 0,
    };
  }
  readonly handler = (request: IncomingMessage, response: ServerResponse): void => {
    void (async () => {
      invariant(request.socket instanceof TLSSocket && request.socket.encrypted, 'TLS_REQUIRED', 'Worker RPC requires TLS.', 400);
      const match = /^\/v1\/worker\/(enroll|turn|suspend|cancel|delete)$/.exec(request.url ?? '');
      invariant(request.method === 'POST' && match, 'NOT_FOUND', 'Worker RPC route not found.', 404);
      invariant(request.headers['content-type']?.split(';')[0] === 'application/json', 'CONTENT_TYPE', 'Expected JSON.', 415);
      const auth = request.headers.authorization; invariant(auth?.startsWith('Bearer '), 'UNAUTHORIZED', 'Controller authentication is required.', 401);
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of request) { size += chunk.length; invariant(size <= this.requestLimit, 'RPC_REQUEST_LIMIT', 'Worker request exceeds its limit.', 413); chunks.push(Buffer.from(chunk)); }
      let input: unknown; try { input = JSON.parse(Buffer.concat(chunks).toString()); } catch { invariant(false, 'RPC_REQUEST', 'Invalid JSON.', 400); }
      const result = await this.execute(match[1] as WorkerRpcAction, input, auth!.slice(7));
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(result));
    })().catch(error => { const result = publicError(error); if (!response.headersSent) response.writeHead(result.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: { code: result.code, message: result.message } })); else response.destroy(); });
  };
  async close(): Promise<void> {
    this.closed = true; this.session?.controller.abort(new PlatformError('RPC_CLOSED', 'Worker RPC stopped.'));
    await this.session?.resources.runtime.stop(); await this.active?.promise.catch(() => undefined);
  }
}
