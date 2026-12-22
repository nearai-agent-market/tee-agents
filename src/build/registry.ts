import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm, readFile, readdir } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import type { RuntimeVersion } from '../core/contracts.ts';
import { invariant } from '../core/errors.ts';
import { identifier, digest } from '../core/validate.ts';
import { validateBundle, type ValidatedBundle } from './bundle.ts';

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
  async publish(tenantId: string, input: unknown): Promise<BuiltPackage> {
    identifier(tenantId);
    const source = validateBundle(input);
    // Dependency installation belongs to the isolated build-worker executor, not the control process.
    invariant(!source.bundle.files.some(f => ['package.json', 'pyproject.toml'].includes(f.path)), 'BUILD_EXECUTOR_REQUIRED', 'This package needs the isolated dependency-build executor.', 503);
    const packageDigest = `sha256:${createHash('sha256').update(JSON.stringify({ source: source.digest, runtime: '2.6.7', stateFormat: 1, image: this.imageDigest })).digest('hex')}`;
    const manifestRef = `package-${packageDigest.slice(7)}`;
    const parent = join(this.root, tenantId); const directory = join(parent, manifestRef);
    await mkdir(parent, { recursive: true, mode: 0o700 });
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
      try { await rename(temporary, directory); } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error;
        const prior = JSON.parse(await readFile(join(directory, '.package.json'), 'utf8')) as { packageDigest?: string };
        invariant(prior.packageDigest === packageDigest, 'PACKAGE_CORRUPT', 'Existing package identity differs.', 503);
      }
      // Include newly created registry/tenant ancestors before acknowledging publication.
      for (let ancestor = resolve(parent);;) {
        await syncDirectory(ancestor);
        const next = dirname(ancestor); if (next === ancestor) break; ancestor = next;
      }
    } finally { await rm(temporary, { recursive: true, force: true }); }
    return { source, manifestRef, directory, version: { packageDigest, runtimeVersion: '2.6.7', stateFormat: 1, imageDigest: this.imageDigest } };
  }
}
