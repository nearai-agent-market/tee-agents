import { createHash } from 'node:crypto';
import type { OperationGuard, ThreadScope } from '../core/contracts.ts';
import { invariant } from '../core/errors.ts';
import { identifier } from '../core/validate.ts';

export interface RepositoryGrant extends ThreadScope {
  owner: string; repository: string; commit: string;
  /** Credential remains in the trusted connector. Never return it to the agent. */
  token: string;
}
export interface RepositorySnapshot {
  format: 1; repository: string; commit: string; digest: string;
  files: { path: string; content: string; executable: boolean }[];
}
export function repositoryPath(value: string): string {
  invariant(typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\x00-\x1f\x7f\\]/.test(value) && !value.startsWith('/') && value.split('/').every(p => p !== '' && p !== '.' && p !== '..' && p !== '.git'), 'REPOSITORY_PATH', 'Unsafe repository path.');
  return value;
}
/** Fixed-origin, immutable, read-only snapshot connector. No git hooks, clone tokens or checkout code execute. */
export class GitHubSourceBroker {
  private readonly fetcher: typeof fetch;
  private active = 0;
  constructor(options: { fetch?: typeof fetch } = {}) { this.fetcher = options.fetch ?? fetch; }
  async snapshot(grant: RepositoryGrant, scope: ThreadScope, guard: OperationGuard): Promise<RepositorySnapshot> {
    identifier(scope.tenantId); identifier(scope.threadId);
    invariant(grant.tenantId === scope.tenantId && grant.threadId === scope.threadId, 'REPOSITORY_SCOPE', 'Repository grant belongs to another thread.', 403);
    invariant(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(grant.owner) && /^[A-Za-z0-9_.-]{1,100}$/.test(grant.repository) && !['.', '..'].includes(grant.repository) && /^[a-f0-9]{40}$/.test(grant.commit), 'REPOSITORY_GRANT', 'A repository and immutable commit SHA are required.');
    invariant(typeof grant.token === 'string' && grant.token.length >= 16 && grant.token.length <= 4096 && !/[\r\n\0]/.test(grant.token), 'REPOSITORY_GRANT', 'A scoped read-only installation credential is required.');
    invariant(this.active < 2, 'REPOSITORY_CAPACITY', 'Repository transfer capacity is exhausted.', 429); this.active++;
    const signal = AbortSignal.any([guard.signal, AbortSignal.timeout(120_000)]);
    const active = async () => { signal.throwIfAborted(); await guard.assertActive(); signal.throwIfAborted(); };
    const get = async (path: string, limit: number): Promise<Record<string, unknown>> => {
      await active();
      const response = await this.fetcher(`https://api.github.com/repos/${grant.owner}/${grant.repository}/${path}`, {
        redirect: 'error', signal, headers: { authorization: `Bearer ${grant.token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'tee-agents-source-broker' },
      });
      invariant(response.ok, 'REPOSITORY_UNAVAILABLE', 'Authorized repository snapshot is unavailable.', 502);
      const reader = response.body?.getReader(); invariant(reader, 'REPOSITORY_RESPONSE', 'Repository response is empty.', 502);
      let total = 0; const chunks: Uint8Array[] = [];
      try {
        for (;;) { const part = await reader.read(); if (part.done) break; total += part.value.length; invariant(total <= limit, 'REPOSITORY_LIMIT', 'Repository response exceeds its limit.', 413); chunks.push(part.value); }
      } catch (error) { await reader.cancel().catch(() => undefined); throw error; } finally { reader.releaseLock(); }
      await active(); const value: unknown = JSON.parse(Buffer.concat(chunks).toString());
      invariant(value && typeof value === 'object' && !Array.isArray(value), 'REPOSITORY_RESPONSE', 'Invalid repository response.', 502); return value as Record<string, unknown>;
    };
    try {
      const commit = await get(`git/commits/${grant.commit}`, 64 * 1024);
      invariant(commit.sha === grant.commit && commit.tree && typeof commit.tree === 'object' && /^[a-f0-9]{40}$/.test(String((commit.tree as { sha?: unknown }).sha)), 'REPOSITORY_IDENTITY', 'Commit identity differs from the grant.');
      const treeId = String((commit.tree as { sha: string }).sha);
      const tree = await get(`git/trees/${treeId}?recursive=1`, 4 * 1024 * 1024);
      invariant(tree.sha === treeId && tree.truncated === false && Array.isArray(tree.tree) && tree.tree.length <= 20_000, 'REPOSITORY_TRUNCATED', 'A complete bounded repository tree is required.', 413);
      const entries = tree.tree as { path: string; mode: string; type: string; sha: string; size?: number }[];
      const files: RepositorySnapshot['files'] = []; let bytes = 0; const paths = new Set<string>();
      for (const entry of entries) {
        repositoryPath(entry.path); invariant(!paths.has(entry.path), 'REPOSITORY_PATH', 'Duplicate repository path.'); paths.add(entry.path);
        if (entry.type === 'tree') { invariant(entry.mode === '040000', 'REPOSITORY_FILE', 'Invalid directory mode.'); continue; }
        invariant(entry.type === 'blob' && ['100644', '100755'].includes(entry.mode) && /^[a-f0-9]{40}$/.test(entry.sha), 'REPOSITORY_FILE', 'Symlinks and submodules are not included in read-only snapshots.');
        invariant(Number.isSafeInteger(entry.size) && entry.size! >= 0 && entry.size! <= 5 * 1024 * 1024 && files.length < 5000 && bytes + entry.size! <= 64 * 1024 * 1024, 'REPOSITORY_LIMIT', 'Repository snapshot exceeds its file or byte limit.', 413);
        const blob = await get(`git/blobs/${entry.sha}`, 8 * 1024 * 1024);
        invariant(blob.sha === entry.sha && blob.encoding === 'base64' && typeof blob.content === 'string' && blob.size === entry.size, 'REPOSITORY_IDENTITY', 'Repository file identity differs.');
        const content = blob.content.replace(/\n/g, ''); const raw = Buffer.from(content, 'base64');
        invariant(raw.toString('base64') === content && raw.length === entry.size, 'REPOSITORY_RESPONSE', 'Repository file encoding differs.');
        bytes += raw.length; files.push({ path: entry.path, content, executable: entry.mode === '100755' });
      }
      files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
      await active();
      return { format: 1, repository: `${grant.owner}/${grant.repository}`, commit: grant.commit, digest: 'sha256:' + createHash('sha256').update(JSON.stringify(files)).digest('hex'), files };
    } finally { this.active--; }
  }
}
