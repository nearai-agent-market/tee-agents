import { createHash } from 'node:crypto';
import type { Lease, OperationGuard, ThreadScope, WorkerProvider } from '../core/contracts.ts';
import { invariant, PlatformError } from '../core/errors.ts';
import { identifier, positiveInteger } from '../core/validate.ts';
import { ThreadContentStore, ThreadLocks } from '../control/content.ts';
import type { ControlStore, MessageRecord, ThreadRecord } from '../control/store.ts';
import type { WorkerContext } from './coordinator.ts';
import type { RemoteWorkerClient } from './remote.ts';
import { sameRpcLease } from './rpc.ts';

export type RemoteThreadClient = Pick<RemoteWorkerClient, 'enroll' | 'turn' | 'suspend' | 'close'>;
export interface RemoteThreadRunnerOptions {
  store: ControlStore;
  content: ThreadContentStore;
  provider: WorkerProvider;
  /** Must establish the verified channel bound to this worker, lease and deployment. */
  connect(context: WorkerContext): Promise<RemoteThreadClient>;
  /** Purge all mutable generations, including ones left by an earlier controller. */
  removeWorkerState(scope: ThreadScope, currentWorkerId: string | null): Promise<void>;
  removeCheckpoints(scope: ThreadScope): Promise<void>;
  /** Shared with authority output writes and HTTP admission/deletion. */
  contentLocks?: ThreadLocks;
  onBackgroundError?: (scope: ThreadScope, error: unknown) => void;
  leaseTtlMs?: number;
  shutdownTimeoutMs?: number;
}
interface Session {
  lease: Lease;
  controller: AbortController;
  guard: OperationGuard;
  client?: RemoteThreadClient;
  renewal?: NodeJS.Timeout;
  failed: boolean;
}

/** Durable control owner for remote workers. Only worker callbacks commit turns and snapshots. */
export class RemoteThreadRunner {
  private readonly options: RemoteThreadRunnerOptions;
  private readonly locks = new ThreadLocks();
  private readonly admission: ThreadLocks;
  private readonly sessions = new Map<string, Session>();
  private readonly operations = new Set<Promise<unknown>>();
  private readonly ttl: number;
  private readonly shutdownTimeout: number;
  private closed = false;
  private closing?: Promise<void>;

  constructor(options: RemoteThreadRunnerOptions) {
    invariant([options.connect, options.removeWorkerState, options.removeCheckpoints].every(fn => typeof fn === 'function'), 'RUNTIME_UNAVAILABLE', 'Remote lifecycle adapters are required.', 503);
    invariant(options.provider.mode === options.store.mode, 'WORKER_MODE', 'Worker provider and control mode differ.');
    this.options = options;
    this.admission = options.contentLocks ?? new ThreadLocks();
    this.ttl = positiveInteger(options.leaseTtlMs ?? 60_000, 300_000);
    invariant(this.ttl >= 300, 'LEASE_TTL', 'Lease duration is too short.');
    this.shutdownTimeout = positiveInteger(options.shutdownTimeoutMs ?? 5000, 60_000);
  }
  private key(scope: ThreadScope): string { return `${identifier(scope.tenantId)}/${identifier(scope.threadId)}`; }
  private run<T>(scope: ThreadScope, action: () => Promise<T>): Promise<T> {
    invariant(!this.closed, 'RUNNER_CLOSED', 'Thread runner is closed.', 503);
    const operation = this.locks.run(scope, async () => {
      invariant(!this.closed, 'RUNNER_CLOSED', 'Thread runner is closed.', 503);
      return action();
    });
    this.operations.add(operation);
    void operation.then(() => this.operations.delete(operation), () => this.operations.delete(operation));
    return operation;
  }
  /** Abort local waits even if an injected transport ignores cancellation; never replay the request. */
  private async wait<T>(session: Session, operation: Promise<T>): Promise<T> {
    const signal = session.controller.signal;
    let abort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
    try { return await Promise.race([operation, cancelled]); }
    finally { signal.removeEventListener('abort', abort); }
  }
  async accept(scope: ThreadScope, requestKey: string, text: string): Promise<MessageRecord> {
    invariant(!this.closed, 'RUNNER_CLOSED', 'Thread runner is closed.', 503);
    invariant(typeof text === 'string' && text.trim().length > 0, 'INVALID_REQUEST', 'A nonempty text message is required.', 400);
    identifier(requestKey);
    const accepted = await this.admission.run(scope, async () => {
      const prior = this.options.store.findAcceptedMessage(scope, requestKey, `sha256:${createHash('sha256').update(text).digest('hex')}`);
      if (prior) return prior;
      const saved = await this.options.content.put(scope, Buffer.from(text));
      return this.options.store.acceptMessage(scope, requestKey, saved.digest, saved.ref);
    });
    setImmediate(() => {
      if (!this.closed) void this.dispatch(scope).catch(error => this.options.onBackgroundError?.(scope, error));
    });
    return accepted;
  }
  async dispatch(scope: ThreadScope): Promise<void> {
    return this.run(scope, async () => {
      if (!this.options.store.hasPendingMessages(scope)) return;
      await this.drain(await this.session(scope));
    });
  }
  async resume(scope: ThreadScope): Promise<ThreadRecord> {
    const thread = await this.run(scope, async () => { await this.session(scope); return this.options.store.getThread(scope); });
    if (!this.closed) void this.dispatch(scope).catch(error => this.options.onBackgroundError?.(scope, error));
    return thread;
  }
  async suspend(scope: ThreadScope): Promise<void> {
    return this.run(scope, async () => {
      if (this.options.store.getThread(scope).status === 'suspended') { await this.finishDestruction(scope); return; }
      const session = await this.session(scope);
      await this.drain(session);
      try {
        const result = await this.wait(session, session.client!.suspend(`suspend-${session.lease.generation}`));
        invariant(result.status === 'suspended' && result.checkpoint, 'RPC_COMMIT_REQUIRED', 'Worker did not return a committed suspension.');
        this.options.store.assertSuspended(session.lease, result.checkpoint);
      } catch (error) {
        // A lost reply is safe only when this exact assignment already committed its suspension.
        const committed = this.options.store.suspendedWorker(scope);
        if (!committed || !sameRpcLease(committed.lease, session.lease)) {
          this.quarantine(session, error);
          throw error;
        }
        this.options.store.assertSuspended(session.lease, committed.checkpoint);
      }
      this.forget(scope, session);
      await this.finishDestruction(scope, session.lease);
    });
  }
  private async finishDestruction(scope: ThreadScope, expected?: Lease): Promise<void> {
    const receipt = this.options.store.suspendedWorker(scope);
    if (!receipt) return;
    invariant(!expected || sameRpcLease(expected, receipt.lease), 'WORKER_MISMATCH', 'Suspended worker differs from the requested assignment.');
    this.options.store.assertSuspended(receipt.lease, receipt.checkpoint);
    if (this.options.store.workerStatus(receipt.lease.workerId) === 'destroyed') return;
    await this.options.provider.destroy(receipt.lease.workerId);
    this.options.store.recordWorkerDestroyed(receipt.lease.workerId);
  }
  private async drain(session: Session): Promise<void> {
    invariant(!session.failed && session.client, 'WORKER_QUARANTINED', 'Worker requires recovery before admitting turns.', 503);
    for (;;) {
      await session.guard.assertActive();
      const message = this.options.store.nextMessage(session.lease);
      if (!message) return;
      let text: string;
      try { text = (await this.options.content.read(session.lease, message.contentRef)).toString('utf8'); }
      catch (error) {
        try { this.options.store.finishTurn(session.lease, message.id, 'interrupted'); }
        finally { this.quarantine(session, error); }
        throw error;
      }
      try {
        await session.guard.assertActive();
        const result = await this.wait(session, session.client.turn(message.id, text));
        await session.guard.assertActive();
        invariant(result.status === 'completed' && result.checkpoint, 'RPC_COMMIT_REQUIRED', 'Completed turn requires a committed checkpoint.');
        this.options.store.assertCommittedTurn(session.lease, message.id, result.checkpoint);
      } catch (error) {
        // The durable claim stays inflight/settled as recorded by callbacks. Transport failure is not retry permission.
        this.quarantine(session, error);
        throw error;
      }
    }
  }
  private quarantine(session: Session, error: unknown): void {
    session.failed = true;
    try { this.options.store.checkpointFailed(session.lease); } catch { /* An already revoked lease remains fenced. */ }
    if (session.renewal) clearInterval(session.renewal);
    session.controller.abort(error);
    session.client?.close();
  }
  private async session(scope: ThreadScope): Promise<Session> {
    this.options.store.expireLeases();
    const key = this.key(scope), existing = this.sessions.get(key);
    if (existing) {
      invariant(!existing.failed, 'WORKER_QUARANTINED', 'Worker requires recovery before admitting turns.', 503);
      try { await existing.guard.assertActive(); }
      catch (error) { this.quarantine(existing, error); throw error; }
      return existing;
    }
    let thread = this.options.store.getThread(scope);
    invariant(!['deleting', 'deleted'].includes(thread.status), 'THREAD_DELETED', 'Thread is terminal.', 410);
    if (thread.status === 'suspended') {
      await this.finishDestruction(scope);
      thread = this.options.store.getThread(scope);
    }
    let lease = this.options.store.currentLease(scope);
    if (lease) {
      invariant(thread.status === 'active' && thread.activeOperations === 0 && !thread.needsCheckpoint && this.options.store.workerStatus(lease.workerId) === 'leased', 'RECOVERY_REQUIRED', 'Uncertain work cannot be reattached or replayed.', 503);
    } else {
      invariant(['suspended', 'interrupted'].includes(thread.status), 'RECOVERY_REQUIRED', 'The existing worker must be explicitly recovered before continuation.', 503);
      lease = this.options.store.allocate(scope, this.ttl);
    }
    const deployment = this.options.store.deploymentFor(scope);
    const checkpoint = this.options.store.enrollmentCheckpoint(lease);
    const controller = new AbortController();
    const guard: OperationGuard = { signal: controller.signal, assertActive: async () => {
      controller.signal.throwIfAborted();
      this.options.store.assertLease(lease);
      invariant(this.options.store.workerStatus(lease.workerId) === 'leased', 'WORKER_QUARANTINED', 'Worker requires explicit recovery.', 503);
    } };
    const session: Session = { lease, controller, guard, failed: false };
    this.sessions.set(key, session);
    session.renewal = setInterval(() => {
      try { controller.signal.throwIfAborted(); Object.assign(lease, this.options.store.renew(lease, this.ttl)); }
      catch (error) { this.quarantine(session, error); }
    }, Math.floor(this.ttl / 3));
    session.renewal.unref();
    try {
      const connecting = this.options.connect({ lease, ...deployment, guard });
      // A late connection after shutdown may not retain a socket or start enrollment.
      void connecting.then(client => { if (controller.signal.aborted) client.close(); }, () => undefined);
      session.client = await this.wait(session, connecting);
      await guard.assertActive();
      const result = await this.wait(session, session.client.enroll(`enroll-${lease.generation}`, deployment.version, deployment.manifestRef, checkpoint));
      invariant(result.status === 'ready', 'RECOVERY_REQUIRED', 'Worker did not confirm a ready runtime.', 503);
      await guard.assertActive();
      return session;
    } catch (error) { this.quarantine(session, error); throw error; }
  }
  private forget(scope: ThreadScope, session: Session): void {
    if (session.renewal) clearInterval(session.renewal);
    session.controller.abort(new PlatformError('WORKER_STOPPED', 'Worker has stopped.'));
    session.client?.close();
    if (this.sessions.get(this.key(scope)) === session) this.sessions.delete(this.key(scope));
  }
  /** The API must commit its terminal tombstone before invoking deletion cleanup. */
  async removeContent(scope: ThreadScope, workerId: string | null): Promise<void> {
    const assertDeleted = () => {
      const thread = this.options.store.getThread(scope);
      this.options.store.assertDeletionSafe(scope);
      invariant(thread.status === 'deleting' && this.options.store.authority.contains(scope), 'DELETE_NOT_STARTED', 'Deletion must be durably fenced first.');
      invariant(thread.workerId === workerId, 'WORKER_MISMATCH', 'Deletion worker differs from the fenced thread.');
    };
    assertDeleted();
    const session = this.sessions.get(this.key(scope));
    if (session) this.forget(scope, session);
    await this.run(scope, async () => {
      for (const worker of this.options.store.workersForThread(scope)) {
        assertDeleted(); await this.options.provider.destroy(worker);
        this.options.store.recordWorkerDestroyed(worker);
      }
      assertDeleted(); await this.options.removeWorkerState(scope, workerId);
      assertDeleted(); await this.options.removeCheckpoints(scope);
    });
  }
  async delete(scope: ThreadScope): Promise<void> {
    const deletion = await this.admission.run(scope, async () => {
      if (this.options.store.getThread(scope).status === 'deleted') return undefined;
      return this.options.store.beginDeletion(scope);
    });
    if (!deletion) return;
    // Output callbacks may already be waiting for this same admission lock.
    // The durable tombstone fences them; release it before waiting on RPC work.
    await this.removeContent(scope, deletion.workerId);
    await this.admission.run(scope, async () => {
      if (this.options.store.getThread(scope).status === 'deleted') return;
      this.options.store.assertDeletionSafe(scope);
      await this.options.content.removeThread(scope);
      this.options.store.completeDeletion(scope);
    });
  }
  /** Closing transport preserves idle workers for explicit reattachment; it never destroys unsaved state. */
  async close(): Promise<void> {
    this.closing ??= (async () => {
      this.closed = true;
      for (const session of this.sessions.values()) this.forget(session.lease, session);
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...this.operations]),
          new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new PlatformError('SHUTDOWN_TIMEOUT', 'Remote operations did not settle before shutdown.', 503)), this.shutdownTimeout); }),
        ]);
      } finally { if (timer) clearTimeout(timer); }
    })();
    return this.closing;
  }
}
