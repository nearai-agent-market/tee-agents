import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm, readdir, realpath } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import type { OperationGuard, RuntimeVersion } from '../core/contracts.ts';
import { invariant } from '../core/errors.ts';
import { identifier, digest } from '../core/validate.ts';
import { collectSource, validateBundle, type ValidatedBundle } from './bundle.ts';

export interface BuiltPackage {
  source: ValidatedBundle;
  version: RuntimeVersion;
  manifestRef: string;
  directory: string;
}
async function syncDirectory(directory: string): Promise<void> {
  const file = await open(directory, 'r'); try { await file.sync(); } finally { await file.close(); }
}
async function syncTree(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) if (entry.isDirectory()) await syncTree(join(directory, entry.name));
  await syncDirectory(directory);
}
/** Registry runs only inside the approved build/storage boundary in production. */
export class PackageRegistry {
  readonly root: string;
  readonly imageDigest: string;
  constructor(root: string, imageDigest: string) { this.root = root; this.imageDigest = digest(imageDigest); }
  versionFor(sourceDigest: string): RuntimeVersion {
    digest(sourceDigest);
    const packageDigest = `sha256:${createHash('sha256').update(JSON.stringify({ source: sourceDigest, runtime: '2.6.7', stateFormat: 1, image: this.imageDigest })).digest('hex')}`;
    return { packageDigest, runtimeVersion: '2.6.7', stateFormat: 1, imageDigest: this.imageDigest };
  }
  private async existing(directory: string, source: ValidatedBundle, version: RuntimeVersion): Promise<void> {
    invariant(await realpath(directory) === resolve(directory), 'PACKAGE_CORRUPT', 'Existing package path contains links.', 503);
    const metadata = await open(join(directory, '.package.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await metadata.stat();
      invariant(stat.isFile() && stat.nlink === 1 && stat.size <= 64 * 1024, 'PACKAGE_CORRUPT', 'Existing package metadata is invalid.', 503);
      const bytes = Buffer.alloc(stat.size + 1), read = await metadata.read(bytes, 0, bytes.length, 0), after = await metadata.stat();
      invariant(read.bytesRead === stat.size && stat.ino === after.ino && stat.size === after.size && stat.mtimeMs === after.mtimeMs && stat.ctimeMs === after.ctimeMs, 'PACKAGE_CORRUPT', 'Existing package metadata changed.', 503);
      const prior = JSON.parse(bytes.subarray(0, stat.size).toString()) as Record<string, unknown>;
      invariant(prior && prior.format === 1 && prior.packageDigest === version.packageDigest && prior.sourceDigest === source.digest && prior.imageDigest === version.imageDigest && prior.runtimeVersion === version.runtimeVersion && JSON.stringify(prior.manifest) === JSON.stringify(source.manifest), 'PACKAGE_CORRUPT', 'Existing package identity differs.', 503);
    } finally { await metadata.close(); }
    invariant((await collectSource(directory)).digest === source.digest, 'PACKAGE_CORRUPT', 'Existing package source differs.', 503);
  }
  async publish(tenantId: string, input: unknown, guard?: OperationGuard): Promise<BuiltPackage> {
    const active = async () => { if (guard) { guard.signal.throwIfAborted(); await guard.assertActive(); guard.signal.throwIfAborted(); } };
    await active();
    identifier(tenantId);
    const source = validateBundle(input);
    // Dependency installation belongs to the isolated build-worker executor, not the control process.
    invariant(!source.bundle.files.some(f => ['package.json', 'pyproject.toml'].includes(f.path)), 'BUILD_EXECUTOR_REQUIRED', 'This package needs the isolated dependency-build executor.', 503);
    const version = this.versionFor(source.digest), packageDigest = version.packageDigest;
    const manifestRef = `package-${packageDigest.slice(7)}`;
    const parent = join(this.root, tenantId); const directory = join(parent, manifestRef);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    invariant(await realpath(parent) === resolve(parent), 'PACKAGE_PATH', 'Package registry paths must not contain links.');
    const temporary = join(parent, `.pending-${randomUUID()}`); await mkdir(temporary, { mode: 0o700 });
    try {
      for (const file of source.bundle.files) {
        const parts = file.path.split('/'); parts.pop();
        if (parts.length) await mkdir(join(temporary, ...parts), { recursive: true, mode: 0o755 });
        const fd = await open(join(temporary, file.path), 'wx', file.executable ? 0o555 : 0o444);
        try { await fd.writeFile(Buffer.from(file.content, 'base64')); await fd.sync(); } finally { await fd.close(); }
      }
      const meta = await open(join(temporary, '.package.json'), 'wx', 0o444);
      try { await meta.writeFile(JSON.stringify({ format: 1, sourceDigest: source.digest, packageDigest, imageDigest: this.imageDigest, runtimeVersion: '2.6.7', manifest: source.manifest })); await meta.sync(); } finally { await meta.close(); }
      await syncTree(temporary);
      let exists = false;
      try { await lstat(directory); exists = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      await active();
      try { if (exists) await this.existing(directory, source, version); else await rename(temporary, directory); } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error;
        await this.existing(directory, source, version);
      }
      // Include newly created registry/tenant ancestors before acknowledging publication.
      for (let ancestor = resolve(parent);;) {
        await syncDirectory(ancestor);
        const next = dirname(ancestor); if (next === ancestor) break; ancestor = next;
      }
    } finally { await rm(temporary, { recursive: true, force: true }); }
    await active();
    return { source, manifestRef, directory, version };
  }
}
