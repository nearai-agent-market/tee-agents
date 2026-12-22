import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink, rename, link, open } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ThreadContentStore } from '../../src/control/content.ts';

const scope = { tenantId: 'tenant', threadId: 'thread' };
async function fixture(t: TestContext, limit = 1024) {
  const directory = await mkdtemp(join(tmpdir(), 'tee-content-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'new-parent', 'content');
  return { directory, root, content: new ThreadContentStore(root, limit) };
}

test('nested content survives reopen and removal is idempotent', async t => {
  const f = await fixture(t);
  const saved = await f.content.put(scope, Buffer.from('durable protected bytes'));
  const reopened = new ThreadContentStore(f.root);
  assert.equal((await reopened.read(scope, saved.ref)).toString(), 'durable protected bytes');
  assert.deepEqual(await readdir(join(f.root, scope.tenantId, scope.threadId)), [saved.ref]);
  await reopened.removeThread(scope); await reopened.removeThread(scope);
  assert.deepEqual(await readdir(join(f.root, scope.tenantId)), []);
});

test('content reads reject leaf symlinks, ancestor symlinks and hard links', async t => {
  const f = await fixture(t); const bytes = Buffer.from('same bytes even with a valid digest');
  const saved = await f.content.put(scope, bytes);
  const blob = join(f.root, scope.tenantId, scope.threadId, saved.ref);
  const outside = join(f.directory, 'outside'); await writeFile(outside, bytes);
  await rm(blob); await symlink(outside, blob);
  await assert.rejects(() => f.content.read(scope, saved.ref), { code: 'ELOOP' });
  await rm(blob); await link(outside, blob);
  await assert.rejects(() => f.content.read(scope, saved.ref), /bounded regular file/);
  await rm(blob); await writeFile(blob, bytes);
  const moved = join(f.directory, 'moved-tenant'); await rename(join(f.root, scope.tenantId), moved);
  await symlink(moved, join(f.root, scope.tenantId));
  await assert.rejects(() => f.content.read(scope, saved.ref), { code: 'ENOTDIR' });
  await assert.rejects(() => f.content.put(scope, bytes), { code: 'ENOTDIR' });
  await assert.rejects(() => f.content.removeThread(scope), { code: 'ENOTDIR' });
  assert.deepEqual(await readFile(join(moved, scope.threadId, saved.ref)), bytes);
});

test('bounded content read rejects oversized files before reading and detects corruption', async t => {
  const f = await fixture(t, 128);
  const saved = await f.content.put(scope, Buffer.from('original'));
  await assert.rejects(() => f.content.read(scope, saved.ref, 4), /bounded regular file/);
  const blob = join(f.root, scope.tenantId, scope.threadId, saved.ref);
  const file = await open(blob, 'r+'); try { await file.truncate(32 * 1024 * 1024); } finally { await file.close(); }
  await assert.rejects(() => f.content.read(scope, saved.ref), /bounded regular file/);
  await writeFile(blob, 'changed'); await assert.rejects(() => f.content.read(scope, saved.ref), /integrity/);
  await rm(blob); await mkdir(blob); await assert.rejects(() => f.content.read(scope, saved.ref), /bounded regular file/);
});

test('concurrent first writes create complete private ancestry without pending files', async t => {
  const f = await fixture(t);
  const writes = await Promise.all(['one', 'two'].map(value => f.content.put(scope, Buffer.from(value))));
  assert.deepEqual((await readdir(join(f.root, scope.tenantId, scope.threadId))).sort(), writes.map(write => write.ref).sort());
  for (const [index, saved] of writes.entries()) assert.equal((await f.content.read(scope, saved.ref)).toString(), ['one', 'two'][index]);
  const expected = `blob-${createHash('sha256').update('one').digest('hex')}`;
  assert.equal(writes[0]!.ref, expected);
});
