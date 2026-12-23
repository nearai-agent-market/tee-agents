import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { parse } from 'yaml';
import { invariant } from '../core/errors.ts';

export interface AgentManifest {
  apiVersion: 'tee-agents/v1'; name: string; runtime: 'opencode@2.6.7';
  instructions: string; modelProfile: string; include: string[];
  tools: ('shell' | 'files' | 'browser-local' | 'market-mcp')[];
}
export interface SourceFile { path: string; content: string; executable: boolean }
export interface SourceBundle { format: 1; files: SourceFile[] }
export interface ValidatedBundle { bundle: SourceBundle; manifest: AgentManifest; digest: string; bytes: number }
const MAX_FILES = 4096; const MAX_BYTES = 8 * 1024 * 1024;
const forbidden = /(^|\/)(?:\.git|\.ssh|\.aws|\.config|\.package\.json|node_modules|dist|\.env(?:\..*)?|\.npmrc|credentials(?:\.json)?|id_rsa|id_ed25519)(\/|$)/i;
const secret = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b|\bAKIA[0-9A-Z]{16}\b|\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/;

export function sourcePath(path: string): string {
  invariant(typeof path === 'string' && path.length <= 240 && /^[a-zA-Z0-9_.\/-]+$/.test(path) && !path.startsWith('/') && path.split('/').every(part => part.length > 0 && !['.', '..'].includes(part)) && !forbidden.test(path), 'UNSAFE_SOURCE_PATH', 'Source contains a forbidden or unsafe path.');
  return path;
}
function manifestFrom(text: string): AgentManifest {
  let value: unknown;
  try { value = parse(text, { maxAliasCount: 0, uniqueKeys: true }); } catch { invariant(false, 'INVALID_MANIFEST', 'agent.yaml must be valid YAML without aliases.'); }
  invariant(value && typeof value === 'object' && !Array.isArray(value), 'INVALID_MANIFEST', 'agent.yaml must contain an object.');
  const m = value as Record<string, unknown>;
  invariant(Object.keys(m).every(key => ['apiVersion', 'name', 'runtime', 'instructions', 'modelProfile', 'include', 'tools'].includes(key)), 'INVALID_MANIFEST', 'Unsupported agent.yaml field.');
  invariant(m.apiVersion === 'tee-agents/v1' && m.runtime === 'opencode@2.6.7', 'INVALID_MANIFEST', 'Unsupported manifest or runtime version.');
  invariant(typeof m.name === 'string' && /^[a-z][a-z0-9-]{0,62}$/.test(m.name), 'INVALID_MANIFEST', 'Invalid agent name.');
  invariant(typeof m.instructions === 'string', 'INVALID_MANIFEST', 'instructions is required.'); sourcePath(m.instructions);
  invariant(typeof m.modelProfile === 'string' && /^[a-z][a-z0-9-]{0,62}$/.test(m.modelProfile), 'INVALID_MANIFEST', 'An approved modelProfile is required.');
  invariant(Array.isArray(m.include) && m.include.length > 0 && m.include.length <= 128 && m.include.every(path => typeof path === 'string'), 'INVALID_MANIFEST', 'include must list explicit files or directories.');
  for (const path of m.include) sourcePath(path as string);
  invariant(Array.isArray(m.tools) && m.tools.every(tool => ['shell', 'files', 'browser-local', 'market-mcp'].includes(String(tool))) && new Set(m.tools).size === m.tools.length, 'INVALID_MANIFEST', 'Unsupported or duplicate tool capability.');
  return m as unknown as AgentManifest;
}
export function validateBundle(input: unknown): ValidatedBundle {
  invariant(input && typeof input === 'object' && !Array.isArray(input), 'INVALID_BUNDLE', 'Expected a source bundle.');
  const b = input as Record<string, unknown>;
  invariant(b.format === 1 && Object.keys(b).every(key => ['format', 'files'].includes(key)) && Array.isArray(b.files) && b.files.length > 0 && b.files.length <= MAX_FILES, 'INVALID_BUNDLE', 'Invalid source bundle.');
  let bytes = 0; const paths = new Set<string>(); const files: SourceFile[] = [];
  for (const item of b.files) {
    invariant(item && typeof item === 'object' && !Array.isArray(item), 'INVALID_BUNDLE', 'Invalid source entry.');
    const f = item as Record<string, unknown>;
    invariant(Object.keys(f).every(key => ['path', 'content', 'executable'].includes(key)) && typeof f.path === 'string' && typeof f.content === 'string' && typeof f.executable === 'boolean', 'INVALID_BUNDLE', 'Invalid source entry.');
    sourcePath(f.path); invariant(!paths.has(f.path), 'INVALID_BUNDLE', 'Duplicate source path.'); paths.add(f.path);
    invariant(f.content.length <= Math.ceil(MAX_BYTES / 3) * 4, 'INVALID_BUNDLE', 'Invalid source encoding.');
    const raw = Buffer.from(f.content, 'base64');
    invariant(raw.toString('base64') === f.content, 'INVALID_BUNDLE', 'Source encoding must be canonical base64.');
    bytes += raw.length;
    invariant(bytes <= MAX_BYTES, 'SOURCE_TOO_LARGE', 'Source bundle exceeds 8 MiB.', 413);
    invariant(!secret.test(raw.toString('utf8')), 'SOURCE_SECRET', 'Source appears to contain a credential; configure secrets separately.');
    files.push({ path: f.path, content: f.content, executable: f.executable });
  }
  const config = files.find(file => file.path === 'agent.yaml');
  invariant(config, 'INVALID_MANIFEST', 'agent.yaml is required.');
  const manifest = manifestFrom(Buffer.from(config.content, 'base64').toString('utf8'));
  invariant(paths.has(manifest.instructions), 'INVALID_MANIFEST', 'Instructions are missing from the source bundle.');
  invariant(files.every(file => file.path === 'agent.yaml' || manifest.include.some(path => file.path === path || file.path.startsWith(`${path}/`))), 'UNDECLARED_SOURCE', 'Source contains files outside manifest.include.');
  invariant(!paths.has('package.json') || paths.has('package-lock.json'), 'LOCKFILE_REQUIRED', 'Node dependencies require package-lock.json.');
  invariant(!paths.has('pyproject.toml') || paths.has('uv.lock'), 'LOCKFILE_REQUIRED', 'Python dependencies require uv.lock.');
  files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  const bundle: SourceBundle = { format: 1, files };
  return { bundle, manifest, digest: `sha256:${createHash('sha256').update(JSON.stringify(bundle)).digest('hex')}`, bytes };
}
export async function collectSource(directory: string): Promise<ValidatedBundle> {
  const root = await realpath(resolve(directory));
  async function read(path: string): Promise<SourceFile> {
    sourcePath(path); const target = join(root, path);
    invariant(!relative(root, target).startsWith('..'), 'UNSAFE_SOURCE_PATH', 'Source escapes its checkout.');
    invariant(await realpath(target) === target, 'UNSAFE_SOURCE_FILE', 'Source symlink ancestors are not supported.');
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat(); invariant(stat.isFile() && stat.nlink === 1 && stat.size <= MAX_BYTES, 'UNSAFE_SOURCE_FILE', 'Only bounded regular source files without links are allowed.');
      const bytes = await file.readFile();
      const after = await file.stat();
      invariant(await realpath(target) === target && bytes.length <= MAX_BYTES && bytes.length === stat.size && stat.ino === after.ino && stat.size === after.size && stat.mtimeMs === after.mtimeMs && stat.ctimeMs === after.ctimeMs, 'SOURCE_CHANGED', 'Source changed while collecting; retry deployment.');
      return { path, content: bytes.toString('base64'), executable: Boolean(stat.mode & 0o111) };
    } finally { await file.close(); }
  }
  const config = await read('agent.yaml');
  const manifest = manifestFrom(Buffer.from(config.content, 'base64').toString('utf8'));
  const files = new Map<string, SourceFile>([['agent.yaml', config]]); let bytes = 0;
  async function visit(path: string): Promise<void> {
    sourcePath(path); const stat = await lstat(join(root, path));
    invariant(await realpath(join(root, path)) === join(root, path), 'UNSAFE_SOURCE_FILE', 'Source symlink ancestors are not supported.');
    invariant(!stat.isSymbolicLink(), 'UNSAFE_SOURCE_FILE', 'Source symlinks are not supported.');
    if (stat.isDirectory()) { for (const child of await readdir(join(root, path))) await visit(`${path}/${child}`); return; }
    if (files.has(path)) return;
    const file = await read(path); bytes += Buffer.from(file.content, 'base64').length;
    invariant(files.size < MAX_FILES && bytes <= MAX_BYTES, 'SOURCE_TOO_LARGE', 'Source bundle is too large.', 413); files.set(path, file);
  }
  for (const path of manifest.include) await visit(path);
  return validateBundle({ format: 1, files: [...files.values()] });
}
