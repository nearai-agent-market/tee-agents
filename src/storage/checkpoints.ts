import { constants } from 'node:fs';
import { open, opendir, mkdir, lstat, readdir, rename, rm, rmdir } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { CheckpointRef, Lease, OperationGuard, RuntimeVersion, ThreadScope } from '../core/contracts.ts';
import { invariant } from '../core/errors.ts';

export const MUTABLE_ROOTS = ['opencode-data', 'opencode-codemode', 'workspace', 'browser-profile'] as const;
export type MutableRootName = typeof MUTABLE_ROOTS[number];
export interface MutableRoot { name: MutableRootName; directory: string }
export interface CheckpointLimits { maxFiles: number; maxBytes: number; maxFileBytes: number; maxDepth: number; maxManifestBytes: number }
export const DEFAULT_CHECKPOINT_LIMITS: CheckpointLimits = {
  maxFiles: 20_000, maxBytes: 1024 ** 3, maxFileBytes: 256 * 1024 ** 2, maxDepth: 32, maxManifestBytes: 8 * 1024 ** 2,
};
export interface CheckpointFile { root: MutableRootName; path: string; bytes: number; digest: string; mode: number }
export interface CheckpointManifest {
  format: 1;
  checkpoint: Omit<CheckpointRef, 'digest'>;
  roots: MutableRootName[];
  directories: { root: MutableRootName; path: string }[];
  files: CheckpointFile[];
}
export interface CaptureRequest { lease: Lease; version: RuntimeVersion; interrupted: boolean; roots: MutableRoot[]; guard: OperationGuard }
export interface RestoreRequest { checkpoint: CheckpointRef; expectedScope: ThreadScope; expectedVersion: RuntimeVersion; targets: MutableRoot[]; guard: OperationGuard }
export interface SnapshotImportRequest {
  checkpoint: CheckpointRef;
  manifest: Uint8Array;
  /** Exactly the requested bytes, bounded to one MiB; paths never cross the transfer boundary. */
  readChunk(fileIndex: number, offset: number, bytes: number): Promise<Uint8Array>;
  guard: OperationGuard;
}
export interface CheckpointStore {
  capture(request: CaptureRequest): Promise<CheckpointRef>;
  restore(request: RestoreRequest): Promise<CheckpointManifest>;
  removeThread(scope: ThreadScope): Promise<void>;
}
export interface Durability {
  file(handle: FileHandle): Promise<void>;
  directory(directory: string): Promise<void>;
}
const durable: Durability = {
  file: async handle => handle.sync(),
  directory: async directory => {
    const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await handle.sync(); } finally { await handle.close(); }
  },
};

function safeId(value: unknown): asserts value is string {
  invariant(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value), 'CHECKPOINT_ID', 'Invalid storage identifier.');
}
function safeRelative(value: unknown, maxDepth: number): asserts value is string {
  invariant(typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\\\x00-\x1f\x7f]/.test(value), 'CHECKPOINT_PATH', 'Invalid checkpoint path.');
  const parts = value.split('/');
  invariant(parts.length <= maxDepth && parts.every(p => p !== '' && p !== '.' && p !== '..'), 'CHECKPOINT_PATH', 'Invalid checkpoint path.');
}
function knownRoot(value: unknown): asserts value is MutableRootName {
  invariant(typeof value === 'string' && (MUTABLE_ROOTS as readonly string[]).includes(value), 'CHECKPOINT_ROOT', 'Unsupported mutable state root.');
}
function versionValid(version: RuntimeVersion): void {
  invariant(version && version.stateFormat === 1 && [version.packageDigest, version.runtimeVersion, version.imageDigest].every(v => typeof v === 'string' && v.length > 0 && v.length <= 256), 'CHECKPOINT_VERSION', 'Invalid runtime version pins.');
}
function sameVersion(a: RuntimeVersion, b: RuntimeVersion): boolean {
  return a.stateFormat === b.stateFormat && a.packageDigest === b.packageDigest && a.runtimeVersion === b.runtimeVersion && a.imageDigest === b.imageDigest;
}
async function active(guard: OperationGuard): Promise<void> {
  guard.signal.throwIfAborted();
  await guard.assertActive();
  guard.signal.throwIfAborted();
}

/** Ancestor checks require roots owned by the supervisor and no concurrent writers during capture/restore. */
async function plainDirectory(directory: string, create = false): Promise<string[]> {
  invariant(path.isAbsolute(directory), 'CHECKPOINT_PATH', 'Storage paths must be absolute.');
  const resolved = path.resolve(directory);
  let current = path.parse(resolved).root;
  const created: string[] = [];
  for (const component of resolved.slice(current.length).split('/').filter(Boolean)) {
    current = path.join(current, component);
    if (create) {
      try { await mkdir(current, { mode: 0o700 }); created.push(current); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    const stat = await lstat(current);
    invariant(stat.isDirectory() && !stat.isSymbolicLink(), 'CHECKPOINT_LINK', 'Storage path contains a link or non-directory.');
  }
  return created;
}
async function emptyDirectory(directory: string): Promise<boolean> {
  const handle = await opendir(directory);
  try { return (await handle.read()) === null; } finally { await handle.close(); }
}
function validateRoots(roots: MutableRoot[]): void {
  invariant(roots.length >= 2 && roots.length <= MUTABLE_ROOTS.length, 'CHECKPOINT_ROOT', 'Data and workspace roots are required.');
  const names = new Set<string>();
  const locations: string[] = [];
  for (const root of roots) {
    knownRoot(root.name);
    invariant(!names.has(root.name) && path.isAbsolute(root.directory), 'CHECKPOINT_ROOT', 'Invalid or duplicated state root.');
    names.add(root.name);
    const location = path.resolve(root.directory);
    invariant(locations.every(other => location !== other && !location.startsWith(other + '/') && !other.startsWith(location + '/')), 'CHECKPOINT_ROOT', 'State roots must not overlap.');
    locations.push(location);
  }
  invariant(names.has('opencode-data') && names.has('workspace'), 'CHECKPOINT_ROOT', 'Data and workspace roots are required.');
}

export class FileCheckpointStore implements CheckpointStore {
  readonly root: string;
  readonly limits: CheckpointLimits;
  readonly durability: Durability;
  constructor(root: string, options: { limits?: Partial<CheckpointLimits>; durability?: Durability } = {}) {
    invariant(path.isAbsolute(root), 'CHECKPOINT_PATH', 'Checkpoint storage root must be absolute.');
    this.root = path.resolve(root);
    this.limits = { ...DEFAULT_CHECKPOINT_LIMITS, ...options.limits };
    invariant(Object.values(this.limits).every(v => Number.isSafeInteger(v) && v > 0), 'CHECKPOINT_LIMIT', 'Invalid checkpoint limits.');
    this.durability = options.durability ?? durable;
  }
  private threadPath(scope: ThreadScope): string {
    safeId(scope.tenantId); safeId(scope.threadId);
    return path.join(this.root, scope.tenantId, scope.threadId);
  }

  async capture({ lease, version, interrupted, roots, guard }: CaptureRequest): Promise<CheckpointRef> {
    versionValid(version); validateRoots(roots);
    invariant(Number.isSafeInteger(lease.generation) && lease.generation > 0, 'CHECKPOINT_LEASE', 'Invalid checkpoint generation.');
    await active(guard);
    for (const root of roots) {
      await plainDirectory(root.directory);
      invariant(!this.root.startsWith(path.resolve(root.directory) + '/') && path.resolve(root.directory) !== this.root, 'CHECKPOINT_ROOT', 'Snapshot source cannot contain the checkpoint store.');
    }
    const parent = this.threadPath(lease);
    const createdParents = await plainDirectory(parent, true);
    const id = randomUUID();
    const staging = path.join(parent, `.pending-${id}`);
    await mkdir(staging, { mode: 0o700 });
    let published = false;
    const manifest: CheckpointManifest = {
      format: 1,
      checkpoint: { tenantId: lease.tenantId, threadId: lease.threadId, id, generation: lease.generation, interrupted, createdAt: Date.now(), bytes: 0, ...version },
      roots: roots.map(root => root.name).sort(), directories: [], files: [],
    };
    const directories = new Set([staging]);
    try {
      for (const root of [...roots].sort((a, b) => a.name.localeCompare(b.name))) {
        const destination = path.join(staging, root.name);
        await mkdir(destination, { mode: 0o700 }); directories.add(destination);
        const walk = async (directory: string, prefix: string): Promise<void> => {
          const beforeDirectory = await lstat(directory);
          invariant(beforeDirectory.isDirectory() && !beforeDirectory.isSymbolicLink(), 'CHECKPOINT_LINK', 'Checkpoint directory changed.');
          const entries = await opendir(directory);
          for await (const entry of entries) {
            await active(guard);
            const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
            safeRelative(relative, this.limits.maxDepth);
            const source = path.join(directory, entry.name);
            const target = path.join(destination, relative);
            const stat = await lstat(source);
            invariant(!stat.isSymbolicLink(), 'CHECKPOINT_LINK', 'Checkpoint sources cannot contain links.');
            if (stat.isDirectory()) {
              invariant(manifest.directories.length + manifest.files.length < this.limits.maxFiles, 'CHECKPOINT_QUOTA', 'Checkpoint entry quota exceeded.');
              await mkdir(target, { mode: 0o700 }); directories.add(target);
              manifest.directories.push({ root: root.name, path: relative });
              await walk(source, relative);
            } else {
              invariant(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o7000) === 0, 'CHECKPOINT_FILE', 'Only ordinary files without links or special permissions can be saved.');
              invariant(manifest.directories.length + manifest.files.length < this.limits.maxFiles && stat.size <= this.limits.maxFileBytes && manifest.checkpoint.bytes + stat.size <= this.limits.maxBytes, 'CHECKPOINT_QUOTA', 'Checkpoint byte or file quota exceeded.');
              const copied = await this.copyFile(source, target, guard, stat.size);
              invariant(copied.bytes === stat.size, 'CHECKPOINT_CHANGED', 'Source changed during checkpoint.');
              manifest.files.push({ root: root.name, path: relative, bytes: copied.bytes, digest: copied.digest, mode: stat.mode & 0o777 });
              manifest.checkpoint.bytes += copied.bytes;
            }
          }
          const afterDirectory = await lstat(directory);
          invariant(beforeDirectory.ino === afterDirectory.ino && beforeDirectory.dev === afterDirectory.dev && beforeDirectory.mtimeMs === afterDirectory.mtimeMs && beforeDirectory.ctimeMs === afterDirectory.ctimeMs, 'CHECKPOINT_CHANGED', 'Directory changed during checkpoint.');
        };
        await walk(root.directory, '');
      }
      manifest.directories.sort((a, b) => `${a.root}/${a.path}`.localeCompare(`${b.root}/${b.path}`));
      manifest.files.sort((a, b) => `${a.root}/${a.path}`.localeCompare(`${b.root}/${b.path}`));
      const encoded = Buffer.from(JSON.stringify(manifest));
      invariant(encoded.length <= this.limits.maxManifestBytes, 'CHECKPOINT_QUOTA', 'Checkpoint manifest quota exceeded.');
      const handle = await open(path.join(staging, 'manifest.json'), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(encoded); await this.durability.file(handle); } finally { await handle.close(); }
      for (const directory of [...directories].sort((a, b) => b.length - a.length)) await this.durability.directory(directory);
      await active(guard);
      await rename(staging, path.join(parent, id)); published = true;
      await this.durability.directory(parent);
      // fsync all newly created ancestors before acknowledging a durable object.
      await this.durability.directory(path.dirname(parent));
      await this.durability.directory(this.root);
      await this.durability.directory(path.dirname(this.root));
      for (const directory of createdParents.reverse()) {
        await this.durability.directory(directory);
        await this.durability.directory(path.dirname(directory));
      }
      await active(guard);
      return { ...manifest.checkpoint, digest: `sha256:${createHash('sha256').update(encoded).digest('hex')}` };
    } finally {
      if (!published) await rm(staging, { recursive: true, force: true });
    }
  }

  private async copyFile(source: string, target: string, guard: OperationGuard, expectedBytes: number, expectedDigest?: string, mode = 0o600): Promise<{ bytes: number; digest: string }> {
    const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
    let output: FileHandle | undefined;
    try {
      const before = await input.stat();
      invariant(before.isFile() && before.nlink === 1 && before.size === expectedBytes, 'CHECKPOINT_CHANGED', 'File metadata does not match the checkpoint.');
      output = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(1, expectedBytes)));
      let bytes = 0;
      while (true) {
        await active(guard);
        const read = await input.read(buffer, 0, buffer.length, null);
        if (read.bytesRead === 0) break;
        bytes += read.bytesRead;
        invariant(bytes <= expectedBytes, 'CHECKPOINT_CHANGED', 'File grew during checkpoint.');
        const chunk = buffer.subarray(0, read.bytesRead); hash.update(chunk);
        let written = 0;
        while (written < chunk.length) {
          const result = await output.write(chunk, written, chunk.length - written, null);
          invariant(result.bytesWritten > 0, 'CHECKPOINT_WRITE', 'Unable to write checkpoint file.');
          written += result.bytesWritten;
        }
      }
      const after = await input.stat();
      invariant(bytes === expectedBytes && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs, 'CHECKPOINT_CHANGED', 'File changed during checkpoint.');
      const digest = hash.digest('hex');
      invariant(expectedDigest === undefined || digest === expectedDigest, 'CHECKPOINT_DIGEST', 'Checkpoint file digest mismatch.');
      await output.chmod(mode); await this.durability.file(output);
      return { bytes, digest };
    } finally { await input.close(); await output?.close(); }
  }

  /** Validate exactly the same manifest schema used by ordinary restores. */
  parseManifest(encoded: Uint8Array, checkpoint: CheckpointRef): CheckpointManifest {
    invariant(encoded.byteLength <= this.limits.maxManifestBytes, 'CHECKPOINT_QUOTA', 'Checkpoint manifest quota exceeded.');
    invariant(`sha256:${createHash('sha256').update(encoded).digest('hex')}` === checkpoint.digest, 'CHECKPOINT_DIGEST', 'Checkpoint manifest digest mismatch.');
    let manifest: CheckpointManifest;
    try { manifest = JSON.parse(Buffer.from(encoded).toString()) as CheckpointManifest; } catch { throw new Error('Invalid checkpoint manifest JSON.'); }
    invariant(manifest && Array.isArray(manifest.roots) && manifest.roots.length >= 2 && manifest.roots.length <= MUTABLE_ROOTS.length, 'CHECKPOINT_ROOT', 'Invalid checkpoint root set.');
    const targets = manifest.roots.map(name => ({ name, directory: path.join(this.root, name) }));
    validateRoots(targets);
    this.validateManifest(manifest, checkpoint, targets);
    return manifest;
  }

  /** Immutable supervisor-owned snapshot metadata; caller must authorize this exact checkpoint. */
  async exportManifest(checkpoint: CheckpointRef, guard: OperationGuard): Promise<Buffer> {
    safeId(checkpoint.id);
    await active(guard);
    const source = path.join(this.threadPath(checkpoint), checkpoint.id);
    await plainDirectory(source);
    const handle = await open(path.join(source, 'manifest.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
    let encoded: Buffer;
    try {
      const stat = await handle.stat();
      invariant(stat.isFile() && stat.nlink === 1 && stat.size <= this.limits.maxManifestBytes, 'CHECKPOINT_MANIFEST', 'Invalid checkpoint manifest.');
      encoded = Buffer.alloc(stat.size);
      let position = 0;
      while (position < encoded.length) {
        const read = await handle.read(encoded, position, encoded.length - position, position);
        invariant(read.bytesRead > 0, 'CHECKPOINT_MANIFEST', 'Checkpoint manifest changed.'); position += read.bytesRead;
      }
      invariant((await handle.read(Buffer.alloc(1), 0, 1, position)).bytesRead === 0, 'CHECKPOINT_MANIFEST', 'Checkpoint manifest changed.');
    } finally { await handle.close(); }
    this.parseManifest(encoded, checkpoint); await active(guard); return encoded;
  }

  /** Return one bounded chunk. Import verifies the complete file digest before publication. */
  async readSnapshotChunk(checkpoint: CheckpointRef, fileIndex: number, offset: number, bytes: number, guard: OperationGuard): Promise<Buffer> {
    const manifest = this.parseManifest(await this.exportManifest(checkpoint, guard), checkpoint);
    invariant(Number.isSafeInteger(fileIndex) && fileIndex >= 0 && fileIndex < manifest.files.length, 'CHECKPOINT_CHUNK', 'Invalid file index.');
    const file = manifest.files[fileIndex]!;
    invariant(Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 1024 * 1024 && offset + bytes <= file.bytes, 'CHECKPOINT_CHUNK', 'Invalid checkpoint chunk.');
    const source = path.join(this.threadPath(checkpoint), checkpoint.id, file.root, file.path);
    await plainDirectory(path.dirname(source)); await active(guard);
    const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat();
      invariant(before.isFile() && before.nlink === 1 && before.size === file.bytes, 'CHECKPOINT_CHANGED', 'Snapshot file metadata changed.');
      const result = Buffer.alloc(bytes); let position = 0;
      while (position < bytes) {
        const read = await handle.read(result, position, bytes - position, offset + position);
        invariant(read.bytesRead > 0, 'CHECKPOINT_CHANGED', 'Snapshot file changed.'); position += read.bytesRead;
      }
      const after = await handle.stat();
      invariant(before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs && after.nlink === 1, 'CHECKPOINT_CHANGED', 'Snapshot file changed.');
      await active(guard); return result;
    } finally { await handle.close(); }
  }

  /** Import through bounded reads, then atomically publish a fully checked, fsynced snapshot. */
  async importSnapshot({ checkpoint, manifest: input, readChunk, guard }: SnapshotImportRequest): Promise<void> {
    safeId(checkpoint.id); invariant(input.byteLength <= this.limits.maxManifestBytes, 'CHECKPOINT_QUOTA', 'Checkpoint manifest quota exceeded.');
    const encoded = Buffer.from(input), manifest = this.parseManifest(encoded, checkpoint);
    await active(guard);
    const parent = this.threadPath(checkpoint), created = await plainDirectory(parent, true);
    const target = path.join(parent, checkpoint.id), staging = path.join(parent, `.pending-import-${randomUUID()}`);
    try { await lstat(target); invariant(false, 'CHECKPOINT_EXISTS', 'Immutable checkpoint already exists.'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await mkdir(staging, { mode: 0o700 }); let published = false;
    const directories = new Set([staging]);
    const make = async (directory: string) => {
      for (const made of await plainDirectory(directory, true)) directories.add(made);
      directories.add(directory);
    };
    try {
      for (const root of manifest.roots) await make(path.join(staging, root));
      for (const directory of manifest.directories) await make(path.join(staging, directory.root, directory.path));
      for (let index = 0; index < manifest.files.length; index++) {
        const file = manifest.files[index]!, destination = path.join(staging, file.root, file.path);
        await make(path.dirname(destination)); await active(guard);
        const handle = await open(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try {
          const hash = createHash('sha256'); let offset = 0;
          while (offset < file.bytes) {
            await active(guard); const size = Math.min(1024 * 1024, file.bytes - offset);
            const chunk = await readChunk(index, offset, size);
            invariant(chunk instanceof Uint8Array && chunk.byteLength === size, 'CHECKPOINT_CHUNK', 'Transfer chunk size differs.');
            await active(guard); hash.update(chunk);
            let written = 0;
            while (written < size) {
              const result = await handle.write(chunk, written, size - written, offset + written);
              invariant(result.bytesWritten > 0, 'CHECKPOINT_WRITE', 'Unable to write imported snapshot.'); written += result.bytesWritten;
            }
            offset += size;
          }
          invariant(hash.digest('hex') === file.digest, 'CHECKPOINT_DIGEST', 'Transferred file digest differs.');
          await handle.chmod(file.mode); await this.durability.file(handle);
        } finally { await handle.close(); }
      }
      const handle = await open(path.join(staging, 'manifest.json'), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(encoded); await this.durability.file(handle); } finally { await handle.close(); }
      for (const directory of [...directories].sort((a, b) => b.length - a.length)) await this.durability.directory(directory);
      await active(guard);
      // Publication is immutable. A concurrent import may not replace an existing populated snapshot.
      await rename(staging, target); published = true;
      await this.durability.directory(parent);
      for (const directory of [this.root, path.dirname(this.root), path.dirname(parent)]) await this.durability.directory(directory);
      for (const directory of created.reverse()) {
        await this.durability.directory(directory);
        await this.durability.directory(path.dirname(directory));
      }
      await active(guard);
    } finally { if (!published) await rm(staging, { recursive: true, force: true }); }
  }

  async restore({ checkpoint, expectedScope, expectedVersion, targets, guard }: RestoreRequest): Promise<CheckpointManifest> {
    validateRoots(targets); versionValid(expectedVersion); safeId(checkpoint.id);
    invariant(checkpoint.tenantId === expectedScope.tenantId && checkpoint.threadId === expectedScope.threadId, 'CHECKPOINT_SCOPE', 'Checkpoint belongs to another thread.', 403);
    invariant(sameVersion(checkpoint, expectedVersion), 'CHECKPOINT_VERSION', 'Checkpoint runtime pins do not match.');
    const source = path.join(this.threadPath(expectedScope), checkpoint.id);
    const manifest = this.parseManifest(await this.exportManifest(checkpoint, guard), checkpoint);
    this.validateManifest(manifest, checkpoint, targets);
    const stages = new Map<MutableRootName, string>();
    const installed: MutableRoot[] = [];
    try {
      for (const target of targets) {
        await plainDirectory(target.directory);
        invariant(await emptyDirectory(target.directory), 'CHECKPOINT_TARGET', 'Restore target must be empty.');
        const stage = path.join(path.dirname(target.directory), `.restore-${randomUUID()}`);
        await mkdir(stage, { mode: 0o700 }); stages.set(target.name, stage);
      }
      for (const entry of manifest.directories) {
        await active(guard);
        await mkdir(path.join(stages.get(entry.root)!, entry.path), { recursive: true, mode: 0o700 });
      }
      for (const file of manifest.files) {
        await active(guard);
        const from = path.join(source, file.root, file.path);
        await plainDirectory(path.dirname(from));
        const to = path.join(stages.get(file.root)!, file.path);
        await mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
        await this.copyFile(from, to, guard, file.bytes, file.digest, file.mode);
      }
      // Every directory entry is durable before staged trees become visible.
      for (const stage of stages.values()) {
        const syncTree = async (directory: string): Promise<void> => {
          for (const entry of await readdir(directory, { withFileTypes: true })) if (entry.isDirectory()) await syncTree(path.join(directory, entry.name));
          await this.durability.directory(directory);
        };
        await syncTree(stage);
      }
      await active(guard);
      for (const target of targets) {
        await plainDirectory(target.directory);
        invariant(await emptyDirectory(target.directory), 'CHECKPOINT_TARGET', 'Restore target is no longer empty.');
        await rmdir(target.directory);
        await rename(stages.get(target.name)!, target.directory); installed.push(target);
        await this.durability.directory(path.dirname(target.directory));
      }
      await active(guard);
      return manifest;
    } catch (error) {
      for (const target of installed.reverse()) {
        await rename(target.directory, stages.get(target.name)!);
        await mkdir(target.directory, { mode: 0o700 });
      }
      for (const target of targets) await mkdir(target.directory, { mode: 0o700 }).catch((mkdirError: NodeJS.ErrnoException) => { if (mkdirError.code !== 'EEXIST') throw mkdirError; });
      throw error;
    } finally {
      for (const stage of stages.values()) await rm(stage, { recursive: true, force: true });
    }
  }

  private validateManifest(manifest: CheckpointManifest, ref: CheckpointRef, targets: MutableRoot[]): void {
    invariant(manifest && manifest.format === 1 && manifest.checkpoint && Array.isArray(manifest.roots) && Array.isArray(manifest.files) && Array.isArray(manifest.directories), 'CHECKPOINT_MANIFEST', 'Invalid checkpoint manifest.');
    invariant(Object.keys(manifest).every(key => ['format', 'checkpoint', 'roots', 'directories', 'files'].includes(key)), 'CHECKPOINT_MANIFEST', 'Unknown manifest field.');
    const { digest: ignored, ...withoutDigest } = ref;
    invariant(Object.keys(withoutDigest).every(key => manifest.checkpoint[key as keyof typeof withoutDigest] === withoutDigest[key as keyof typeof withoutDigest]), 'CHECKPOINT_MANIFEST', 'Checkpoint metadata mismatch.');
    invariant(JSON.stringify([...manifest.roots].sort()) === JSON.stringify(targets.map(t => t.name).sort()), 'CHECKPOINT_ROOT', 'Restore root set does not match checkpoint.');
    invariant(manifest.files.length + manifest.directories.length <= this.limits.maxFiles, 'CHECKPOINT_QUOTA', 'Checkpoint entry quota exceeded.');
    const seen = new Set<string>();
    let bytes = 0;
    for (const entry of [...manifest.directories, ...manifest.files]) {
      invariant(entry && typeof entry === 'object' && !Array.isArray(entry), 'CHECKPOINT_MANIFEST', 'Invalid checkpoint entry.');
      knownRoot(entry.root); safeRelative(entry.path, this.limits.maxDepth);
      invariant(manifest.roots.includes(entry.root), 'CHECKPOINT_ROOT', 'Manifest references an absent root.');
      const key = `${entry.root}/${entry.path}`;
      invariant(!seen.has(key), 'CHECKPOINT_PATH', 'Duplicate checkpoint path.'); seen.add(key);
    }
    for (const file of manifest.files) {
      invariant(Number.isSafeInteger(file.bytes) && file.bytes >= 0 && file.bytes <= this.limits.maxFileBytes && /^[0-9a-f]{64}$/.test(file.digest) && Number.isSafeInteger(file.mode) && file.mode >= 0 && file.mode <= 0o777, 'CHECKPOINT_MANIFEST', 'Invalid checkpoint file entry.');
      bytes += file.bytes;
      invariant(bytes <= this.limits.maxBytes, 'CHECKPOINT_QUOTA', 'Checkpoint byte quota exceeded.');
    }
    invariant(bytes === ref.bytes, 'CHECKPOINT_MANIFEST', 'Checkpoint total size mismatch.');
  }

  /** Caller must fence the thread and arrange deletion of independent backup copies first. */
  async removeThread(scope: ThreadScope): Promise<void> {
    const directory = this.threadPath(scope);
    try { await plainDirectory(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    await rm(directory, { recursive: true, force: false });
    await this.durability.directory(path.dirname(directory));
  }
}
