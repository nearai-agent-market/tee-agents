import type { IncomingMessage, ServerResponse } from 'node:http';
import { TLSSocket } from 'node:tls';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, opendir, realpath, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { CheckpointRef, Lease, OperationGuard, ThreadScope } from '../core/contracts.ts';
import { invariant, PlatformError, publicError } from '../core/errors.ts';
import { identifier, positiveInteger } from '../core/validate.ts';
import { validateAuthorityCheckpoint } from '../control/worker-authority.ts';
import { connectVerifiedDestination, type ConnectionOptionsVerified, type VerifiedDestination } from '../providers/channel.ts';
import { sameRpcLease, validateRpcLease } from '../worker/rpc.ts';
import { FileCheckpointStore, type CaptureRequest, type CheckpointManifest, type CheckpointStore, type RestoreRequest } from './checkpoints.ts';
import { CheckpointTransferUncertain } from './transfer-diagnostics.ts';

const CHUNK_BYTES = 1024 * 1024;
type TransferAction = 'begin' | 'chunk' | 'commit' | 'manifest' | 'read';
export interface CheckpointTransferOptions {
  files: FileCheckpointStore;
  /** Dedicated single-owner disposable staging; cannot contain or overlap canonical storage. */
  stagingDirectory: string;
  authenticateWorker(request: IncomingMessage): Promise<string>;
  /** Must verify current worker binding, active lease, checkpoint barrier, scope and deployment pins. */
  authorizeUpload(lease: Lease, checkpoint: CheckpointRef): Promise<OperationGuard>;
  /** Must restrict reads to the exact committed restore checkpoint assigned to this lease. */
  authorizeRestore(lease: Lease, checkpoint: CheckpointRef): Promise<OperationGuard>;
  /** Independently back up and commit a verified receipt before acknowledging capture. */
  durableCommit(lease: Lease, checkpoint: CheckpointRef): Promise<void>;
  deletionGuard(scope: ThreadScope): OperationGuard;
  removeDurable(scope: ThreadScope, guard: OperationGuard): Promise<void>;
  maxUploads?: number;
  maxStagedBytes?: number;
  uploadTtlMs?: number;
}
interface Upload {
  id: string; lease: Lease; checkpoint: CheckpointRef; manifest: Buffer; parsed: CheckpointManifest;
  directory: string; fileIndex: number; offset: number; busy: boolean;
  controller: AbortController; expiresAt: number;
}
async function active(guard: OperationGuard): Promise<void> { guard.signal.throwIfAborted(); await guard.assertActive(); guard.signal.throwIfAborted(); }
function object(value: unknown): Record<string, unknown> {
  invariant(value && typeof value === 'object' && !Array.isArray(value), 'TRANSFER_REQUEST', 'Expected transfer object.', 400);
  return value as Record<string, unknown>;
}
function allowed(input: Record<string, unknown>, fields: string[]): void {
  invariant(Object.keys(input).every(key => fields.includes(key)), 'TRANSFER_REQUEST', 'Unknown transfer field.', 400);
}
function bytes(value: unknown, maximum: number): Buffer {
  invariant(typeof value === 'string' && value.length <= Math.ceil(maximum / 3) * 4 && value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value), 'TRANSFER_ENCODING', 'Invalid bounded chunk encoding.', 400);
  const decoded = Buffer.from(value, 'base64');
  invariant(decoded.length <= maximum && decoded.toString('base64') === value, 'TRANSFER_ENCODING', 'Invalid chunk encoding.', 400); return decoded;
}
function sameSnapshot(a: CheckpointRef, b: CheckpointRef): boolean {
  return (['id', 'tenantId', 'threadId', 'generation', 'packageDigest', 'imageDigest', 'runtimeVersion', 'stateFormat', 'digest', 'bytes', 'createdAt', 'interrupted'] as const).every(key => a[key] === b[key]);
}

/** Trusted storage boundary. Canonical snapshots are never served without fresh restore authorization. */
export class CheckpointTransferService {
  private readonly options: CheckpointTransferOptions;
  private readonly uploads = new Map<string, Upload>();
  private readonly maximum: number;
  private readonly byteLimit: number;
  private readonly ttl: number;
  private readonly requestLimit: number;
  private readonly operations = new Map<Promise<unknown>, ThreadScope | undefined>();
  private initialized?: Promise<void>;
  private reserved = 0;
  private closed = false;
  constructor(options: CheckpointTransferOptions) {
    invariant([options.authenticateWorker, options.authorizeUpload, options.authorizeRestore, options.durableCommit, options.deletionGuard, options.removeDurable].every(fn => typeof fn === 'function'), 'TRANSFER_UNAVAILABLE', 'Authenticated storage and independent durability adapters are required.', 503);
    invariant(path.isAbsolute(options.stagingDirectory), 'TRANSFER_PATH', 'Staging must use an absolute supervisor-owned directory.');
    const staging = path.resolve(options.stagingDirectory), root = options.files.root;
    invariant(staging !== root && !staging.startsWith(root + path.sep) && !root.startsWith(staging + path.sep), 'TRANSFER_PATH', 'Staging and canonical snapshot storage must not overlap.');
    this.options = { ...options, stagingDirectory: staging };
    this.maximum = positiveInteger(options.maxUploads ?? 8, 1000);
    this.byteLimit = positiveInteger(options.maxStagedBytes ?? 4 * 1024 ** 3, 1024 ** 4);
    this.ttl = positiveInteger(options.uploadTtlMs ?? 300_000, 900_000);
    this.requestLimit = Math.ceil(Math.max(CHUNK_BYTES, options.files.limits.maxManifestBytes) / 3) * 4 + 16 * 1024;
    invariant(this.requestLimit <= 64 * 1024 * 1024, 'TRANSFER_LIMIT', 'Manifest transport limit exceeds its maximum.');
  }
  private async init(): Promise<void> {
    this.initialized ??= (async () => {
      await mkdir(this.options.stagingDirectory, { recursive: true, mode: 0o700 });
      invariant(await realpath(this.options.stagingDirectory) === this.options.stagingDirectory, 'TRANSFER_PATH', 'Staging ancestors must not contain links.');
      const stat = await lstat(this.options.stagingDirectory);
      invariant(stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'TRANSFER_PATH', 'Staging must be private supervisor storage.');
      // Upload IDs are process-local and never replayed after restart. Discard only
      // this service's strictly named unpublished staging, never canonical snapshots.
      const entries = await opendir(this.options.stagingDirectory); let count = 0;
      for await (const entry of entries) {
        invariant(++count <= 1000 && /^transfer-stage-[A-Za-z0-9]{6}$/.test(entry.name) && entry.isDirectory() && !entry.isSymbolicLink(), 'TRANSFER_RECOVERY_REQUIRED', 'Staging contains unknown entries; explicit recovery is required.', 503);
        const directory = path.join(this.options.stagingDirectory, entry.name), current = await lstat(directory);
        invariant(current.isDirectory() && !current.isSymbolicLink(), 'TRANSFER_PATH', 'Staging entry changed.');
        await rm(directory, { recursive: true, force: false });
      }
    })();
    await this.initialized;
  }
  private guard(upload: Upload, authority: OperationGuard): OperationGuard {
    return { signal: AbortSignal.any([authority.signal, upload.controller.signal]), assertActive: async () => {
      invariant(!this.closed && Date.now() < upload.expiresAt, 'TRANSFER_EXPIRED', 'Upload is no longer active.', 409);
      upload.controller.signal.throwIfAborted(); await active(authority);
    } };
  }
  private async dispose(upload: Upload): Promise<void> {
    upload.controller.abort(new PlatformError('TRANSFER_CLOSED', 'Upload is closed.'));
    if (this.uploads.delete(upload.id)) this.reserved -= upload.checkpoint.bytes;
    await rm(upload.directory, { recursive: true, force: true });
  }
  private advance(upload: Upload): void {
    while (upload.fileIndex < upload.parsed.files.length && upload.offset === upload.parsed.files[upload.fileIndex]!.bytes) { upload.fileIndex++; upload.offset = 0; }
  }
  async execute(action: TransferAction, raw: unknown, workerId: string): Promise<Record<string, unknown>> {
    invariant(!this.closed, 'TRANSFER_CLOSED', 'Checkpoint transfer is closed.', 503);
    let scope: ThreadScope | undefined;
    try { const lease = validateRpcLease(object(raw).lease); scope = { tenantId: lease.tenantId, threadId: lease.threadId }; } catch { /* Invalid requests cannot mutate storage. */ }
    const operation = this.perform(action, raw, workerId);
    this.operations.set(operation, scope); void operation.then(() => this.operations.delete(operation), () => this.operations.delete(operation));
    return operation;
  }
  private async perform(action: TransferAction, raw: unknown, workerId: string): Promise<Record<string, unknown>> {
    invariant(['begin', 'chunk', 'commit', 'manifest', 'read'].includes(action), 'NOT_FOUND', 'Transfer route not found.', 404);
    invariant(Buffer.byteLength(JSON.stringify(raw)) <= this.requestLimit, 'TRANSFER_LIMIT', 'Transfer request exceeds its byte limit.', 413);
    const input = object(raw), lease = validateRpcLease(input.lease), checkpoint = validateAuthorityCheckpoint(input.checkpoint);
    identifier(workerId); invariant(lease.workerId === workerId, 'WRONG_WORKER', 'Storage request belongs to another worker.', 403);
    invariant(checkpoint.tenantId === lease.tenantId && checkpoint.threadId === lease.threadId, 'CHECKPOINT_SCOPE', 'Checkpoint belongs to another thread.', 403);
    const uploadAction = ['begin', 'chunk', 'commit'].includes(action);
    if (uploadAction) invariant(checkpoint.generation === lease.generation, 'CHECKPOINT_MISMATCH', 'Upload generation differs.');
    const extras: Record<TransferAction, string[]> = { begin: ['manifest'], chunk: ['uploadId', 'fileIndex', 'offset', 'data'], commit: ['uploadId'], manifest: [], read: ['fileIndex', 'offset', 'bytes'] };
    allowed(input, ['lease', 'checkpoint', ...extras[action]]);
    const authority = await (uploadAction ? this.options.authorizeUpload(lease, checkpoint) : this.options.authorizeRestore(lease, checkpoint));
    await active(authority);
    if (action === 'manifest') {
      const encoded = await this.options.files.exportManifest(checkpoint, authority);
      await active(authority); return { manifest: encoded.toString('base64') };
    }
    if (action === 'read') {
      const chunk = await this.options.files.readSnapshotChunk(checkpoint, input.fileIndex as number, input.offset as number, input.bytes as number, authority);
      await active(authority); return { data: chunk.toString('base64') };
    }
    await this.init();
    for (const upload of this.uploads.values()) if (!upload.busy && upload.expiresAt <= Date.now()) await this.dispose(upload);
    if (action === 'begin') {
      const manifest = bytes(input.manifest, this.options.files.limits.maxManifestBytes), parsed = this.options.files.parseManifest(manifest, checkpoint);
      invariant(this.uploads.size < this.maximum && this.reserved + checkpoint.bytes <= this.byteLimit, 'TRANSFER_CAPACITY', 'Checkpoint staging capacity is exhausted.', 429);
      invariant(![...this.uploads.values()].some(upload => sameRpcLease(upload.lease, lease)), 'TRANSFER_BUSY', 'This worker already has an unresolved upload.', 409);
      // Reserve before asynchronous creation so simultaneous requests cannot oversubscribe capacity.
      const upload: Upload = { id: randomUUID(), lease: { ...lease }, checkpoint: { ...checkpoint }, manifest, parsed, directory: '', fileIndex: 0, offset: 0, busy: true, controller: new AbortController(), expiresAt: Date.now() + this.ttl };
      this.uploads.set(upload.id, upload); this.reserved += checkpoint.bytes;
      try {
        upload.directory = await mkdtemp(path.join(this.options.stagingDirectory, 'transfer-stage-'));
        this.advance(upload); await active(this.guard(upload, authority)); upload.busy = false;
        return { uploadId: upload.id };
      } catch (error) {
        if (upload.directory) await this.dispose(upload);
        else { this.uploads.delete(upload.id); this.reserved -= checkpoint.bytes; }
        throw error;
      }
    }
    identifier(input.uploadId as string); const upload = this.uploads.get(input.uploadId as string);
    invariant(upload && sameRpcLease(upload.lease, lease) && sameSnapshot(upload.checkpoint, checkpoint), 'TRANSFER_UNKNOWN', 'Upload does not match this assignment.', 409);
    invariant(!upload.busy, 'TRANSFER_BUSY', 'Upload has another in-flight operation.', 409);
    upload.busy = true; const guard = this.guard(upload, authority);
    try {
      await active(guard);
      if (action === 'chunk') {
        const chunk = bytes(input.data, CHUNK_BYTES), file = upload.parsed.files[upload.fileIndex];
        invariant(file && input.fileIndex === upload.fileIndex && input.offset === upload.offset && chunk.length > 0 && upload.offset + chunk.length <= file.bytes, 'TRANSFER_ORDER', 'Chunk does not match the next expected byte range.', 409);
        const handle = await open(path.join(upload.directory, String(upload.fileIndex)), constants.O_WRONLY | constants.O_NOFOLLOW | (upload.offset === 0 ? constants.O_CREAT | constants.O_EXCL : 0), 0o600);
        try {
          const stat = await handle.stat(); invariant(stat.isFile() && stat.nlink === 1 && stat.size === upload.offset, 'TRANSFER_CHANGED', 'Staged file changed.');
          await active(guard); let written = 0;
          while (written < chunk.length) {
            const result = await handle.write(chunk, written, chunk.length - written, upload.offset + written);
            invariant(result.bytesWritten > 0, 'TRANSFER_WRITE', 'Unable to write upload.'); written += result.bytesWritten;
          }
        } finally { await handle.close(); }
        upload.offset += chunk.length; this.advance(upload); await active(guard); return { ok: true };
      }
      invariant(upload.fileIndex === upload.parsed.files.length, 'TRANSFER_INCOMPLETE', 'Upload does not contain every declared file.', 409);
      await this.options.files.importSnapshot({ checkpoint, manifest: upload.manifest, guard, readChunk: async (index, offset, size) => {
        const handle = await open(path.join(upload.directory, String(index)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = await handle.stat(); invariant(stat.isFile() && stat.nlink === 1 && stat.size === upload.parsed.files[index]!.bytes, 'TRANSFER_CHANGED', 'Staged file changed.');
          const result = Buffer.alloc(size); let position = 0;
          while (position < size) { const read = await handle.read(result, position, size - position, offset + position); invariant(read.bytesRead > 0, 'TRANSFER_CHANGED', 'Staged file changed.'); position += read.bytesRead; }
          return result;
        } finally { await handle.close(); }
      } });
      await active(guard); await this.options.durableCommit(lease, checkpoint); await active(guard);
      await this.dispose(upload); return { ok: true };
    } catch (error) { await this.dispose(upload); throw error; }
    finally { upload.busy = false; }
  }
  readonly handler = (request: IncomingMessage, response: ServerResponse): void => {
    void (async () => {
      invariant(request.socket instanceof TLSSocket && request.socket.encrypted, 'TLS_REQUIRED', 'Checkpoint transfer requires TLS.', 400);
      const match = /^\/v1\/checkpoints\/(begin|chunk|commit|manifest|read)$/.exec(request.url ?? '');
      invariant(request.method === 'POST' && match, 'NOT_FOUND', 'Transfer route not found.', 404);
      const workerId = await this.options.authenticateWorker(request);
      invariant(request.headers['content-type']?.split(';')[0] === 'application/json', 'CONTENT_TYPE', 'Expected JSON.', 415);
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of request) { size += chunk.length; invariant(size <= this.requestLimit, 'TRANSFER_LIMIT', 'Transfer request exceeds its byte limit.', 413); chunks.push(Buffer.from(chunk)); }
      let raw: unknown; try { raw = JSON.parse(Buffer.concat(chunks).toString()); } catch { invariant(false, 'TRANSFER_REQUEST', 'Invalid JSON.', 400); }
      const result = await this.execute(match[1] as TransferAction, raw, workerId);
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(result));
    })().catch(error => {
      const safe = publicError(error), code = /^[A-Z0-9_]{1,64}$/.test(safe.code) ? safe.code : 'TRANSFER_FAILED';
      if (!response.headersSent) response.writeHead(safe.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: { code, message: 'Checkpoint transfer failed; preserve worker state.' } }));
      else response.destroy();
    });
  };
  /** Controller-only terminal cleanup; worker protocol intentionally has no deletion route. */
  async removeThread(scope: ThreadScope): Promise<void> {
    const guard = this.options.deletionGuard(scope); await active(guard);
    for (const upload of this.uploads.values()) if (upload.lease.tenantId === scope.tenantId && upload.lease.threadId === scope.threadId) upload.controller.abort(new PlatformError('THREAD_DELETED', 'Thread is terminal.', 410));
    await Promise.allSettled([...this.operations].filter(([, operationScope]) => operationScope?.tenantId === scope.tenantId && operationScope.threadId === scope.threadId).map(([operation]) => operation)); await active(guard);
    for (const upload of [...this.uploads.values()]) if (upload.lease.tenantId === scope.tenantId && upload.lease.threadId === scope.threadId) await this.dispose(upload);
    await this.options.removeDurable(scope, guard); await active(guard);
    await this.options.files.removeThread(scope); await active(guard);
  }
  async close(): Promise<void> {
    this.closed = true;
    for (const upload of this.uploads.values()) upload.controller.abort(new PlatformError('TRANSFER_CLOSED', 'Transfer service closed.', 503));
    await Promise.allSettled([...this.operations.keys()]);
    for (const upload of [...this.uploads.values()]) await this.dispose(upload);
  }
}

export interface RemoteCheckpointOptions { files: FileCheckpointStore; connection: ConnectionOptionsVerified; lease: Lease; chunkBytes?: number }
/** Worker-side storage: only snapshot bytes and scoped metadata cross the verified channel. */
export class RemoteCheckpointStore implements CheckpointStore {
  private readonly options: RemoteCheckpointOptions;
  private destination: VerifiedDestination;
  private readonly chunkBytes: number;
  private closed = false;
  private constructor(options: RemoteCheckpointOptions, destination: VerifiedDestination) {
    this.options = { ...options, lease: { ...options.lease }, connection: { ...options.connection } }; this.destination = destination;
    this.chunkBytes = positiveInteger(options.chunkBytes ?? CHUNK_BYTES, CHUNK_BYTES);
  }
  static async connect(options: RemoteCheckpointOptions): Promise<RemoteCheckpointStore> {
    validateRpcLease(options.lease); positiveInteger(options.chunkBytes ?? CHUNK_BYTES, CHUNK_BYTES);
    invariant(options.connection.clientIdentity?.cert && options.connection.clientIdentity.key && options.connection.policy.expectedInstanceId, 'STORAGE_IDENTITY_REQUIRED', 'Storage requires supervisor TLS identity and a pinned service instance.');
    return new RemoteCheckpointStore(options, await connectVerifiedDestination({ ...options.connection, maxResponseBytes: 64 * 1024 * 1024 }));
  }
  private async request(action: TransferAction, checkpoint: CheckpointRef, guard: OperationGuard, fields: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    invariant(!this.closed, 'TRANSFER_CLOSED', 'Remote checkpoint client is closed.', 503); await active(guard);
    // The native channel bounds the entire response by both request timeout and
    // remaining identity lifetime. Refresh before dispatch, never after an
    // uncertain POST, so an old identity does not prematurely truncate commit.
    const operationWindow = Math.max(1000, Math.min(this.options.connection.requestTimeoutMs ?? 30_000, this.options.connection.identityLifetimeMs ?? 60_000) - 1000);
    if (Date.now() >= this.destination.validUntil - operationWindow) {
      const destination = await connectVerifiedDestination({ ...this.options.connection, signal: guard.signal, maxResponseBytes: 64 * 1024 * 1024 });
      if (this.closed) { destination.close(); throw new PlatformError('TRANSFER_CLOSED', 'Remote checkpoint client is closed.', 503); }
      this.destination.close(); this.destination = destination;
    }
    await active(guard);
    let response: Response;
    try { response = await this.destination.request(`/v1/checkpoints/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lease: this.options.lease, checkpoint, ...fields }), signal: guard.signal }); }
    catch (error) { throw new CheckpointTransferUncertain(action, error); }
    const result = object(await response.json());
    if (!response.ok) {
      const error = result.error && typeof result.error === 'object' ? result.error as Record<string, unknown> : {};
      throw new PlatformError(typeof error.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : 'TRANSFER_FAILED', 'Storage rejected the transfer; preserve worker state.', response.status);
    }
    allowed(result, action === 'begin' ? ['uploadId'] : action === 'manifest' ? ['manifest'] : action === 'read' ? ['data'] : ['ok']);
    if (action === 'chunk' || action === 'commit') invariant(result.ok === true, 'TRANSFER_RESPONSE', 'Invalid storage acknowledgment.', 502);
    await active(guard); return result;
  }
  async capture(request: CaptureRequest): Promise<CheckpointRef> {
    invariant(sameRpcLease(request.lease, this.options.lease), 'WRONG_WORKER', 'Capture belongs to another assignment.', 403);
    const checkpoint = await this.options.files.capture(request);
    const manifest = await this.options.files.exportManifest(checkpoint, request.guard), parsed = this.options.files.parseManifest(manifest, checkpoint);
    const started = await this.request('begin', checkpoint, request.guard, { manifest: manifest.toString('base64') });
    identifier(started.uploadId as string);
    for (let index = 0; index < parsed.files.length; index++) {
      const file = parsed.files[index]!;
      for (let offset = 0; offset < file.bytes; offset += this.chunkBytes) {
        const chunk = await this.options.files.readSnapshotChunk(checkpoint, index, offset, Math.min(this.chunkBytes, file.bytes - offset), request.guard);
        await this.request('chunk', checkpoint, request.guard, { uploadId: started.uploadId, fileIndex: index, offset, data: chunk.toString('base64') });
      }
    }
    await this.request('commit', checkpoint, request.guard, { uploadId: started.uploadId }); await active(request.guard); return checkpoint;
  }
  async restore(request: RestoreRequest): Promise<CheckpointManifest> {
    invariant(request.expectedScope.tenantId === this.options.lease.tenantId && request.expectedScope.threadId === this.options.lease.threadId, 'CHECKPOINT_SCOPE', 'Restore belongs to another thread.', 403);
    const checkpoint = request.checkpoint, result = await this.request('manifest', checkpoint, request.guard);
    const manifest = bytes(result.manifest, this.options.files.limits.maxManifestBytes);
    await this.options.files.importSnapshot({ checkpoint, manifest, guard: request.guard, readChunk: async (fileIndex, offset, size) => {
      const result = await this.request('read', checkpoint, request.guard, { fileIndex, offset, bytes: size });
      const chunk = bytes(result.data, CHUNK_BYTES); invariant(chunk.length === size, 'TRANSFER_RESPONSE', 'Downloaded chunk size differs.', 502); return chunk;
    } });
    return this.options.files.restore(request);
  }
  async removeThread(_scope: ThreadScope): Promise<void> { throw new PlatformError('CONTROLLER_ONLY', 'Snapshot deletion is owned by the controller.', 403); }
  close(): void { this.closed = true; this.destination.close(); }
}
