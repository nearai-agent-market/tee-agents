import type { CheckpointRef, Lease, OperationGuard, RuntimeVersion, WorkerProvider, WorkerRuntime } from '../core/contracts.ts';
import { invariant } from '../core/errors.ts';
import type { CheckpointStore, MutableRoot } from '../storage/checkpoints.ts';
import { checkpointFailureDiagnostic, type CheckpointFailureDiagnostic, type CheckpointFailureStage } from './checkpoint-diagnostics.ts';
import { turnFailureDiagnostic, type TurnFailureDiagnostic, type TurnFailureStage } from './turn-diagnostics.ts';

export interface WorkerLifecycle {
  beginCheckpoint(lease: Lease): Promise<void>;
  /** Optional independent durability step; failure must prevent metadata commit and worker deletion. */
  beforeCheckpointCommit?(lease: Lease, checkpoint: CheckpointRef): Promise<void>;
  commitCheckpoint(lease: Lease, checkpoint: CheckpointRef): Promise<void>;
  finishSuspend(lease: Lease, checkpointId: string): Promise<void>;
  recordWorkerDestroyed(workerId: string): Promise<void>;
  checkpointFailed?(lease: Lease, diagnostic?: CheckpointFailureDiagnostic): Promise<void>;
  /** Clear the control-plane active-operation record before its checkpoint transaction. */
  turnSettled?(lease: Lease, messageId: string, outcome: { interrupted: boolean; diagnostic?: TurnFailureDiagnostic }): Promise<void>;
}
export interface SupervisorOptions {
  lease: Lease;
  version: RuntimeVersion;
  runtime: WorkerRuntime;
  provider?: WorkerProvider;
  /** A remote worker must return its committed suspension receipt before its controller destroys the CVM. */
  destructionOwner?: 'supervisor' | 'controller';
  checkpoints: CheckpointStore;
  roots: MutableRoot[];
  guard: OperationGuard;
  lifecycle: WorkerLifecycle;
}
export type WorkerPhase = 'stopped' | 'ready' | 'running' | 'checkpointing' | 'quarantined' | 'suspended';

/** One supervisor belongs to one permanently leased worker, never a tenant-reusable pool slot. */
export class WorkerSupervisor {
  readonly options: SupervisorOptions;
  private currentPhase: WorkerPhase = 'stopped';
  private latest: CheckpointRef | undefined;
  constructor(options: SupervisorOptions) {
    invariant(options.destructionOwner === 'controller' || options.provider, 'WORKER_PROVIDER_REQUIRED', 'Supervisor-owned destruction requires a worker provider.');
    this.options = options;
  }
  get phase(): WorkerPhase { return this.currentPhase; }
  get checkpoint(): CheckpointRef | undefined { return this.latest; }
  private async active(): Promise<void> {
    this.options.guard.signal.throwIfAborted();
    await this.options.guard.assertActive();
    this.options.guard.signal.throwIfAborted();
  }

  async start(checkpoint?: CheckpointRef): Promise<void> {
    invariant(this.currentPhase === 'stopped', 'WORKER_BUSY', 'Worker is not stopped.');
    this.currentPhase = 'checkpointing';
    try {
      await this.active();
      if (checkpoint) {
        await this.options.checkpoints.restore({ checkpoint, expectedScope: this.options.lease, expectedVersion: this.options.version, targets: this.options.roots, guard: this.options.guard });
        this.latest = checkpoint;
      }
      await this.active();
      await this.options.runtime.start(this.options.lease, this.options.version);
      await this.active();
      this.currentPhase = 'ready';
    } catch (error) {
      this.currentPhase = 'quarantined';
      await this.options.runtime.stop().catch(() => undefined);
      throw error;
    }
  }

  async runTurn(messageId: string, text: string): Promise<CheckpointRef> {
    invariant(this.currentPhase === 'ready', 'WORKER_BUSY', 'Worker is not admitting turns.');
    this.currentPhase = 'running';
    let turnError: unknown;
    let stage: TurnFailureStage = 'authorize';
    let diagnostic: TurnFailureDiagnostic | undefined;
    try {
      await this.active();
      stage = 'runtime';
      await this.options.runtime.runTurn(messageId, text, this.options.guard);
    } catch (error) { turnError = error; diagnostic = turnFailureDiagnostic(stage, error); }
    let saved: CheckpointRef;
    let checkpointStarted = false;
    try {
      await this.options.lifecycle.turnSettled?.(this.options.lease, messageId, { interrupted: diagnostic !== undefined, ...(diagnostic ? { diagnostic } : {}) });
      checkpointStarted = true;
      saved = await this.save(false, diagnostic !== undefined);
    } catch (error) {
      if (!checkpointStarted) await this.options.lifecycle.checkpointFailed?.(this.options.lease, checkpointFailureDiagnostic('begin', error)).catch(() => undefined);
      this.currentPhase = 'quarantined';
      throw error;
    }
    if (diagnostic !== undefined) throw turnError;
    return saved;
  }

  async suspend(interrupted = false): Promise<CheckpointRef> {
    invariant(this.currentPhase === 'ready' || this.currentPhase === 'quarantined', 'WORKER_BUSY', 'Active work prevents suspension.');
    return this.save(true, interrupted || this.currentPhase === 'quarantined');
  }

  private async save(suspend: boolean, interrupted: boolean): Promise<CheckpointRef> {
    this.currentPhase = 'checkpointing';
    let stage: CheckpointFailureStage = 'begin';
    try {
      await this.options.lifecycle.beginCheckpoint(this.options.lease);
      // Runtime's barrier must terminate the whole tool/browser boundary, including detached PTYs.
      stage = 'quiesce';
      await this.options.runtime.quiesce();
      await this.active();
      stage = 'capture';
      const ref = await this.options.checkpoints.capture({ lease: this.options.lease, version: this.options.version, interrupted, roots: this.options.roots, guard: this.options.guard });
      await this.active();
      stage = 'backup';
      await this.options.lifecycle.beforeCheckpointCommit?.(this.options.lease, ref);
      await this.active();
      stage = 'commit';
      await this.options.lifecycle.commitCheckpoint(this.options.lease, ref);
      this.latest = ref;
      if (suspend) {
        stage = 'suspend';
        await this.active();
        await this.options.lifecycle.finishSuspend(this.options.lease, ref.id);
        // Only a successful authoritative commit + suspend transition permits normal deletion.
        if (this.options.destructionOwner !== 'controller') {
          await this.options.provider!.destroy(this.options.lease.workerId);
          await this.options.lifecycle.recordWorkerDestroyed(this.options.lease.workerId);
        }
        this.currentPhase = 'suspended';
      } else {
        stage = 'restart';
        await this.active();
        await this.options.runtime.start(this.options.lease, this.options.version);
        await this.active();
        this.currentPhase = 'ready';
      }
      return ref;
    } catch (error) {
      // A failed save/commit preserves the CVM and state. No destroy in a finally block.
      await this.options.lifecycle.checkpointFailed?.(this.options.lease, checkpointFailureDiagnostic(stage, error)).catch(() => undefined);
      this.currentPhase = 'quarantined';
      throw error;
    }
  }
}
