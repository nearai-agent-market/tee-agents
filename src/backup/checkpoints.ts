import { lstat, mkdir, rename, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { CheckpointRef, OperationGuard, ThreadScope } from '../core/contracts.ts';
import { invariant } from '../core/errors.ts';
import { identifier } from '../core/validate.ts';
import { FileCheckpointStore, type CaptureRequest, type CheckpointManifest, type CheckpointStore, type RestoreRequest } from '../storage/checkpoints.ts';
import { ResticBackups, type BackupReceipt } from './restic.ts';

export interface BackupReceipts {
  put(checkpoint: CheckpointRef, receipt: BackupReceipt): Promise<void>;
  get(checkpoint: CheckpointRef): Promise<BackupReceipt>;
  remove(scope: ThreadScope): Promise<void>;
}
/** A checkpoint is returned for control-plane commit only after its independent backup succeeds. */
export class BackedCheckpointStore implements CheckpointStore {
  private readonly files: FileCheckpointStore;
  private readonly backups: ResticBackups;
  private readonly receipts: BackupReceipts;
  private readonly deletionGuard: (scope: ThreadScope) => OperationGuard;
  constructor(options: { files: FileCheckpointStore; backups: ResticBackups; receipts: BackupReceipts; deletionGuard: (scope: ThreadScope) => OperationGuard }) {
    this.files = options.files; this.backups = options.backups; this.receipts = options.receipts; this.deletionGuard = options.deletionGuard;
  }
  private directory(checkpoint: CheckpointRef): string { return join(this.files.root, identifier(checkpoint.tenantId), identifier(checkpoint.threadId), identifier(checkpoint.id)); }
  async capture(request: CaptureRequest): Promise<CheckpointRef> {
    const ref = await this.files.capture(request);
    const receipt = await this.backups.save(ref, this.directory(ref), request.guard);
    await request.guard.assertActive(); request.guard.signal.throwIfAborted();
    await this.receipts.put(ref, receipt);
    await request.guard.assertActive(); request.guard.signal.throwIfAborted();
    return ref;
  }
  async restore(request: RestoreRequest): Promise<CheckpointManifest> {
    invariant(request.checkpoint.tenantId === request.expectedScope.tenantId && request.checkpoint.threadId === request.expectedScope.threadId, 'CHECKPOINT_SCOPE', 'Checkpoint belongs to another thread.', 403);
    await this.ensureSnapshot(request.checkpoint, request.guard);
    // Manifest and every file digest are still checked by the normal checkpoint reader.
    return this.files.restore(request);
  }
  /** Rehydrate trusted primary storage before an authorized remote-worker download. */
  async ensureSnapshot(checkpoint: CheckpointRef, guard: OperationGuard): Promise<void> {
    await guard.assertActive(); guard.signal.throwIfAborted();
    const destination = this.directory(checkpoint);
    let missing = false;
    try { await lstat(destination); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') missing = true; else throw error; }
    if (missing) {
      const receipt = await this.receipts.get(checkpoint);
      const stage = join(dirname(destination), '.backup-restore-' + randomUUID());
      await mkdir(stage, { recursive: true, mode: 0o700 });
      try {
        await this.backups.restore(checkpoint, receipt, stage, guard);
        await guard.assertActive(); guard.signal.throwIfAborted();
        await rename(stage, destination);
      } finally { await rm(stage, { recursive: true, force: true }); }
    }
    await this.files.exportManifest(checkpoint, guard);
    await guard.assertActive(); guard.signal.throwIfAborted();
  }
  async removeThread(scope: ThreadScope): Promise<void> {
    const guard = this.deletionGuard(scope);
    await guard.assertActive(); guard.signal.throwIfAborted();
    await this.backups.removeThread(scope, guard);
    await this.files.removeThread(scope);
    await this.receipts.remove(scope);
  }
}
