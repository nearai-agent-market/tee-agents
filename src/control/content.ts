import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm, type FileHandle } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { ThreadScope } from '../core/contracts.ts';
import { invariant } from '../core/errors.ts';
import { identifier } from '../core/validate.ts';

function descriptorPath(directory: FileHandle, child?: string): string {
  return `/proc/self/fd/${directory.fd}${child === undefined ? '' : `/${child}`}`;
}
/** Linux directory descriptors pin every ancestor against symlink replacement. */
async function openDirectory(path: string, create: boolean): Promise<FileHandle> {
  let directory = await open('/', constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    for (const component of resolve(path).split('/').filter(Boolean)) {
      const target = descriptorPath(directory, component);
      let child: FileHandle;
      try { child = await open(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
      catch (error) {
        if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        try { await mkdir(target, { mode: 0o700 }); }
        catch (mkdirError) { if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError; }
        child = await open(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      }
      // Sync even an existing component: another concurrent admission may just have created it.
      if (create) { try { await child.sync(); await directory.sync(); } catch (syncError) { await child.close(); throw syncError; } }
      await directory.close(); directory = child;
    }
    return directory;
  } catch (error) { await directory.close(); throw error; }
}

/** Content lives outside metadata backups. A deployment must supply encrypted per-thread backup. */
export class ThreadContentStore {
  private readonly root: string;
  private readonly maxBytes: number;
  constructor(root: string, maxBytes = 1_048_576) {
    invariant(Number.isSafeInteger(maxBytes) && maxBytes > 0 && maxBytes <= 16 * 1024 * 1024, 'CONTENT_CONFIG', 'Content limit must be at most 16 MiB.');
    this.root = resolve(root); this.maxBytes = maxBytes;
  }
  private directory(scope: ThreadScope): string { return join(this.root, identifier(scope.tenantId), identifier(scope.threadId)); }
  async put(scope: ThreadScope, bytes: Uint8Array): Promise<{ ref: string; digest: string }> {
    invariant(bytes.byteLength <= this.maxBytes, 'CONTENT_TOO_LARGE', 'Message exceeds the content limit.', 413);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const ref = `blob-${hash}`; const directory = await openDirectory(this.directory(scope), true);
    const temporary = descriptorPath(directory, `.pending-${randomUUID()}`);
    try {
      const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
      await rename(temporary, descriptorPath(directory, ref));
      await directory.sync();
    } finally {
      try { await rm(temporary, { force: true }); } finally { await directory.close(); }
    }
    return { ref, digest: `sha256:${hash}` };
  }
  async read(scope: ThreadScope, ref: string, maxBytes = this.maxBytes): Promise<Buffer> {
    identifier(ref);
    invariant(/^blob-[a-f0-9]{64}$/.test(ref), 'INVALID_CONTENT_REF', 'Invalid content reference.');
    invariant(Number.isSafeInteger(maxBytes) && maxBytes > 0, 'CONTENT_CONFIG', 'Content read limit must be positive.');
    const limit = Math.min(maxBytes, this.maxBytes);
    const directory = await openDirectory(this.directory(scope), false);
    try {
      // NONBLOCK prevents an unexpected FIFO from hanging before the regular-file check.
      const file = await open(descriptorPath(directory, ref), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const before = await file.stat();
        invariant(before.isFile() && before.nlink === 1 && before.size <= limit, 'CONTENT_CORRUPT', 'Content is not a bounded regular file.', 503);
        const bytes = Buffer.alloc(before.size); let offset = 0;
        while (offset < bytes.length) {
          const result = await file.read(bytes, offset, bytes.length - offset, offset);
          if (result.bytesRead === 0) break;
          offset += result.bytesRead;
        }
        const extra = await file.read(Buffer.alloc(1), 0, 1, bytes.length);
        const after = await file.stat();
        invariant(offset === bytes.length && extra.bytesRead === 0 && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs && after.nlink === 1 && `blob-${createHash('sha256').update(bytes).digest('hex')}` === ref, 'CONTENT_CORRUPT', 'Content integrity check failed.', 503);
        return bytes;
      } finally { await file.close(); }
    } finally { await directory.close(); }
  }
  async removeThread(scope: ThreadScope): Promise<void> {
    identifier(scope.threadId);
    let tenant: FileHandle;
    try { tenant = await openDirectory(join(this.root, identifier(scope.tenantId)), false); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    try { await rm(descriptorPath(tenant, scope.threadId), { recursive: true, force: true }); await tenant.sync(); }
    finally { await tenant.close(); }
  }
}

/** Serialize local acceptance/deletion so a late upload cannot recreate deleted content. */
export class ThreadLocks {
  private readonly tails = new Map<string, Promise<void>>();
  async run<T>(scope: ThreadScope, action: () => Promise<T>): Promise<T> {
    const key = `${identifier(scope.tenantId)}/${identifier(scope.threadId)}`;
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => held);
    this.tails.set(key, tail);
    await previous;
    try { return await action(); } finally { release(); if (this.tails.get(key) === tail) this.tails.delete(key); }
  }
}
