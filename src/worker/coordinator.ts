import type { CheckpointRef, Lease, OperationGuard, RuntimeVersion, ThreadScope, WorkerProvider, WorkerRuntime } from '../core/contracts.ts';
import { createHash } from 'node:crypto';
import { invariant, PlatformError } from '../core/errors.ts';
import { identifier, positiveInteger } from '../core/validate.ts';
import { ThreadContentStore, ThreadLocks } from '../control/content.ts';
import type { ControlStore, MessageRecord, ThreadRecord } from '../control/store.ts';
import type { CheckpointStore, MutableRoot } from '../storage/checkpoints.ts';
import { WorkerSupervisor } from './supervisor.ts';

export interface WorkerContext {
  lease: Lease;
  version: RuntimeVersion;
  manifestRef: string;
  guard: OperationGuard;
}
export interface WorkerResources {
  runtime: WorkerRuntime;
  roots: MutableRoot[];
  collectOutput?: (guard: OperationGuard) => Promise<unknown>;
}
export interface ThreadRunnerOptions {
  store: ControlStore;
  content: ThreadContentStore;
  /** Production composition must provide independently backed-up storage, not just local files. */
  checkpoints: CheckpointStore;
  provider: WorkerProvider;
  createWorker(context: WorkerContext): Promise<WorkerResources>;
  /** Purge all mutable generations for this scope, including workers left by an earlier process. */
  removeWorkerState(scope: ThreadScope, currentWorkerId: string | null): Promise<void>;
  beforeCheckpointCommit?: (lease: Lease, checkpoint: CheckpointRef) => Promise<void>;
  onOutput?: (lease: Lease, messageId: string, output: unknown) => Promise<void>;
  onBackgroundError?: (scope: ThreadScope, error: unknown) => void;
  leaseTtlMs?: number;
}
interface Session {
  lease: Lease;
  controller: AbortController;
  guard: OperationGuard;
  resources?: WorkerResources;
  supervisor?: WorkerSupervisor;
  renewal?: NodeJS.Timeout;
  failed: boolean;
}

/** Single control-store owner. Durable message claims, rather than an in-memory queue, prevent replay. */
export class ThreadRunner {
  private readonly options: ThreadRunnerOptions;
  private readonly locks = new ThreadLocks();
  private readonly admission = new ThreadLocks();
  private readonly sessions = new Map<string, Session>();
  private readonly operations = new Set<Promise<unknown>>();
  private readonly ttl: number;
  private closed = false;

  constructor(options: ThreadRunnerOptions) {
    invariant(typeof options.createWorker === 'function' && typeof options.removeWorkerState === 'function', 'RUNTIME_UNAVAILABLE', 'Worker lifecycle adapters are required.', 503);
    invariant(options.provider.mode === options.store.mode, 'WORKER_MODE', 'Worker provider and control mode differ.');
    this.options = options;
    this.ttl = positiveInteger(options.leaseTtlMs ?? 60_000, 300_000);
    invariant(this.ttl >= 300, 'LEASE_TTL', 'Lease duration is too short.');
  }
  private key(scope: ThreadScope): string { return `${identifier(scope.tenantId)}/${identifier(scope.threadId)}`; }
  private run<T>(scope: ThreadScope, action: () => Promise<T>): Promise<T> {
    invariant(!this.closed, 'RUNNER_CLOSED', 'Thread runner is closed.', 503);
    const operation = this.locks.run(scope, action);
    this.operations.add(operation);
    void operation.then(() => this.operations.delete(operation), () => this.operations.delete(operation));
    return operation;
  }

  /** Optional non-HTTP admission; HTTP callers can persist their own ack and then call dispatch. */
  async accept(scope: ThreadScope, requestKey: string, text: string): Promise<MessageRecord> {
    invariant(!this.closed, 'RUNNER_CLOSED', 'Thread runner is closed.', 503);
    invariant(typeof text === 'string' && text.trim().length > 0, 'INVALID_REQUEST', 'A nonempty text message is required.', 400);
    identifier(requestKey);
    const accepted = await this.admission.run(scope, async () => {
      const thread = this.options.store.getThread(scope);
      invariant(!['deleting', 'deleted'].includes(thread.status), 'THREAD_DELETED', 'Thread is terminal.', 410);
      const prior = this.options.store.findAcceptedMessage(scope, requestKey, `sha256:${createHash('sha256').update(text).digest('hex')}`);
      if (prior) return prior;
      const content = await this.options.content.put(scope, Buffer.from(text));
      return this.options.store.acceptMessage(scope, requestKey, content.digest, content.ref);
    });
    // Nothing may run until both the payload and metadata acknowledgement are durable.
    setImmediate(() => {
      if (!this.closed) void this.dispatch(scope).catch(error => this.options.onBackgroundError?.(scope, error));
    });
    return accepted;
  }

  async dispatch(scope: ThreadScope): Promise<void> {
    return this.run(scope, async () => {
      if (!this.options.store.hasPendingMessages(scope)) return;
      const session = await this.session(scope);
      await this.drain(session);
    });
  }
  async resume(scope: ThreadScope): Promise<ThreadRecord> {
    const thread = await this.run(scope, async () => {
      await this.session(scope);
      return this.options.store.getThread(scope);
    });
    void this.dispatch(scope).catch(error => this.options.onBackgroundError?.(scope, error));
    return thread;
  }
  async suspend(scope: ThreadScope): Promise<void> {
    return this.run(scope, async () => {
      if (this.options.store.getThread(scope).status === 'suspended') return;
      const session = await this.session(scope);
      await this.drain(session);
      await session.supervisor!.suspend();
      this.forget(scope, session);
    });
  }

  private async drain(session: Session): Promise<void> {
    invariant(!session.failed && session.supervisor?.phase === 'ready', 'WORKER_QUARANTINED', 'Worker requires recovery before admitting turns.', 503);
    for (;;) {
      await session.guard.assertActive();
      const message = this.options.store.nextMessage(session.lease);
      if (!message) return;
      let text: string;
      try { text = (await this.options.content.read(session.lease, message.contentRef)).toString('utf8'); }
      catch (error) {
        // A corrupt payload cannot turn into a different model request or be automatically retried.
        try { this.options.store.finishTurn(session.lease, message.id, 'interrupted'); }
        finally { await this.quarantine(session, error); }
        throw error;
      }
      try { await session.supervisor!.runTurn(message.id, text); }
      catch (error) {
        if (session.supervisor!.phase !== 'ready') {
          await this.quarantine(session, error);
        }
        throw error;
      }
    }
  }

  private async quarantine(session: Session, error: unknown): Promise<void> {
    session.failed = true;
    session.controller.abort(error);
    if (session.renewal) clearInterval(session.renewal);
    try { this.options.store.checkpointFailed(session.lease); } catch { /* Revocation already fenced this lease. */ }
    await session.resources?.runtime.stop().catch(() => undefined);
  }

  private async session(scope: ThreadScope): Promise<Session> {
    this.options.store.expireLeases();
    const key = this.key(scope);
    const existing = this.sessions.get(key);
    if (existing) {
      try { await existing.guard.assertActive(); }
      catch (error) {
        existing.controller.abort(error);
        if (existing.renewal) clearInterval(existing.renewal);
        await existing.resources?.runtime.stop();
        this.sessions.delete(key);
        throw error;
      }
      invariant(!existing.failed && existing.supervisor?.phase === 'ready', 'WORKER_QUARANTINED', 'Worker requires recovery before admitting turns.', 503);
      return existing;
    }
    const thread = this.options.store.getThread(scope);
    invariant(!['deleting', 'deleted'].includes(thread.status), 'THREAD_DELETED', 'Thread is terminal.', 410);
    // Never attach a second runtime to a live/uncertain lease after a coordinator process restart.
    invariant(['suspended', 'interrupted'].includes(thread.status), 'RECOVERY_REQUIRED', 'The existing worker must be fenced or explicitly recovered before continuation.', 503);
    const deployment = this.options.store.deploymentFor(scope);
    const checkpoint = this.options.store.latestCheckpoint(scope);
    const lease = this.options.store.allocate(scope, this.ttl);
    const controller = new AbortController();
    const guard: OperationGuard = { signal: controller.signal, assertActive: async () => { controller.signal.throwIfAborted(); this.options.store.assertLease(lease); } };
    const session: Session = { lease, controller, guard, failed: false };
    this.sessions.set(key, session);
    session.renewal = setInterval(() => {
      try { controller.signal.throwIfAborted(); Object.assign(lease, this.options.store.renew(lease, this.ttl)); }
      catch (error) {
        controller.abort(error);
        if (session.renewal) clearInterval(session.renewal);
        void session.resources?.runtime.stop().catch(stopError => this.options.onBackgroundError?.(scope, stopError));
      }
    }, Math.floor(this.ttl / 3));
    session.renewal.unref();
    try {
      const resources = await this.options.createWorker({ lease, ...deployment, guard });
      session.resources = resources;
      invariant(Boolean(resources.collectOutput) === Boolean(this.options.onOutput), 'OUTPUT_UNAVAILABLE', 'Output collection and durable output storage must be configured together.', 503);
      await guard.assertActive();
      session.supervisor = new WorkerSupervisor({
        lease, version: deployment.version, runtime: resources.runtime, roots: resources.roots, guard,
        provider: this.options.provider, checkpoints: this.options.checkpoints,
        lifecycle: {
          beginCheckpoint: async current => { this.options.store.beginCheckpoint(current); },
          beforeCheckpointCommit: async (current, ref) => { await this.options.beforeCheckpointCommit?.(current, ref); },
          commitCheckpoint: async (current, ref) => { this.options.store.commitCheckpoint(current, ref); },
          finishSuspend: async (current, id) => { this.options.store.finishSuspend(current, id); if (session.renewal) clearInterval(session.renewal); },
          recordWorkerDestroyed: async id => { this.options.store.recordWorkerDestroyed(id); },
          checkpointFailed: async (current, diagnostic) => { this.options.store.checkpointFailed(current, diagnostic); },
          turnSettled: async (current, messageId, outcome) => {
            await guard.assertActive();
            if (!outcome.interrupted && resources.collectOutput) {
              const output = await resources.collectOutput(guard);
              await guard.assertActive();
              await this.options.onOutput!(current, messageId, output);
              await guard.assertActive();
            }
            this.options.store.finishTurn(current, messageId, outcome.interrupted ? 'interrupted' : 'completed', outcome.diagnostic);
          },
        },
      });
      await session.supervisor.start(checkpoint);
      return session;
    } catch (error) {
      await this.quarantine(session, error);
      throw error;
    }
  }

  private forget(scope: ThreadScope, session: Session): void {
    if (session.renewal) clearInterval(session.renewal);
    session.controller.abort(new PlatformError('WORKER_STOPPED', 'Worker has stopped.'));
    if (this.sessions.get(this.key(scope)) === session) this.sessions.delete(this.key(scope));
  }

  /** API adapter: caller must persist the terminal tombstone before invoking this method. */
  async removeContent(scope: ThreadScope, workerId: string | null): Promise<void> {
    const assertSafe = () => this.options.store.assertDeletionSafe(scope);
    assertSafe();
    const thread = this.options.store.getThread(scope);
    invariant(thread.status === 'deleting' && this.options.store.authority.contains(scope), 'DELETE_NOT_STARTED', 'Deletion must be durably fenced first.');
    invariant(thread.workerId === workerId, 'WORKER_MISMATCH', 'Deletion worker differs from the fenced thread.');
    const session = this.sessions.get(this.key(scope));
    if (session) {
      session.controller.abort(new PlatformError('THREAD_DELETED', 'Thread is terminal.', 410));
      if (session.renewal) clearInterval(session.renewal);
      await session.resources?.runtime.stop();
    }
    await this.run(scope, async () => {
      const workers = this.options.store.workersForThread(scope);
      for (const boundWorker of workers) {
        assertSafe();
        await this.options.provider.destroy(boundWorker);
        this.options.store.recordWorkerDestroyed(boundWorker);
      }
      for (const boundWorker of workers) { assertSafe(); await this.options.removeWorkerState(scope, boundWorker); }
      // Include state whose worker was already destroyed by a prior failed cleanup attempt.
      assertSafe(); await this.options.removeWorkerState(scope, workerId);
      assertSafe(); await this.options.checkpoints.removeThread(scope);
      if (session) this.forget(scope, session);
    });
  }
  /** Standalone terminal deletion. HTTP composition uses removeContent within its own admission lock. */
  async delete(scope: ThreadScope): Promise<void> {
    await this.admission.run(scope, async () => {
      if (this.options.store.getThread(scope).status === 'deleted') return;
      const { workerId } = this.options.store.beginDeletion(scope);
      await this.removeContent(scope, workerId);
      this.options.store.assertDeletionSafe(scope);
      await this.options.content.removeThread(scope);
      this.options.store.completeDeletion(scope);
    });
  }
  /** Stop this controller without treating an unsaved worker as safely destroyed. */
  async close(): Promise<void> {
    this.closed = true;
    for (const session of this.sessions.values()) {
      session.controller.abort(new PlatformError('RUNNER_CLOSED', 'Thread runner is closed.', 503));
      if (session.renewal) clearInterval(session.renewal);
    }
    const stopped = await Promise.allSettled([...this.sessions.values()].map(session => session.resources?.runtime.stop()));
    await Promise.allSettled([...this.operations]);
    const failure = stopped.find(result => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }
}
