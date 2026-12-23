import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { GitHubSourceBroker } from '../../src/connectors/github.ts';

const scope = { tenantId: 'tenant', threadId: 'thread' };
const grant = { ...scope, owner: 'example', repository: 'private-repo', commit: 'a'.repeat(40), token: randomBytes(32).toString('hex') };
const guard = { signal: new AbortController().signal, assertActive: async () => {} };
function fixture(mode = '100644', path = 'README.md', truncated = false) {
  const calls: string[] = []; let n = 0;
  const fetcher: typeof fetch = async (url, init) => {
    calls.push(String(url)); assert.equal(init?.redirect, 'error'); assert.equal(init?.method ?? 'GET', 'GET');
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${grant.token}`);
    const body = n++ === 0 ? { sha: grant.commit, tree: { sha: 'b'.repeat(40) } } : n === 2 ? { sha: 'b'.repeat(40), truncated, tree: [{ path, mode, type: 'blob', sha: 'c'.repeat(40), size: 6 }] } : { sha: 'c'.repeat(40), encoding: 'base64', content: Buffer.from('source').toString('base64') + '\n', size: 6 };
    return Response.json(body);
  };
  return { calls, broker: new GitHubSourceBroker({ fetch: fetcher }) };
}
test('immutable snapshot uses only fixed-origin read calls and never returns its credential', async () => {
  const f = fixture(); const snapshot = await f.broker.snapshot(grant, scope, guard);
  assert.equal(Buffer.from(snapshot.files[0]!.content, 'base64').toString(), 'source');
  assert.equal(JSON.stringify(snapshot).includes(grant.token), false);
  assert.ok(f.calls.every(url => url.startsWith('https://api.github.com/repos/example/private-repo/git/')));
});
test('scope, mutable references, traversal, links and partial trees fail closed', async () => {
  await assert.rejects(fixture().broker.snapshot(grant, { ...scope, threadId: 'other' }, guard), /another thread/);
  await assert.rejects(fixture().broker.snapshot({ ...grant, commit: 'main' }, scope, guard), /immutable/);
  for (const [mode, path, truncated] of [['120000', 'link', false], ['100644', '../outside', false], ['100644', 'file', true]] as const) await assert.rejects(fixture(mode, path, truncated).broker.snapshot(grant, scope, guard));
});
test('revocation while reading a snapshot prevents protected output', async () => {
  let checks = 0;
  await assert.rejects(fixture().broker.snapshot(grant, scope, { ...guard, assertActive: async () => { if (++checks > 3) throw new Error('revoked'); } }), /revoked/);
});
