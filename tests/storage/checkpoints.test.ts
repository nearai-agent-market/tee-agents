import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, symlink, link, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { FileCheckpointStore } from '../../src/storage/checkpoints.ts';
import type { MutableRoot } from '../../src/storage/checkpoints.ts';
import type { Lease, OperationGuard, RuntimeVersion } from '../../src/core/contracts.ts';

const version: RuntimeVersion = { packageDigest: 'sha256:package', runtimeVersion: '2.6.7', stateFormat: 1, imageDigest: 'sha256:image' };
const lease: Lease = { tenantId: 'tenant', threadId: 'thread', workerId: 'worker', generation: 1, epoch: 'epoch', expiresAt: Date.now() + 60_000 };
const guard: OperationGuard = { signal: new AbortController().signal, assertActive: async () => {} };
async function fixture(t: TestContext) {
  const base = await mkdtemp(path.resolve('.test-storage-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const roots: MutableRoot[] = [
    { name: 'opencode-data', directory: path.join(base, 'data') },
    { name: 'opencode-codemode', directory: path.join(base, 'codemode') },
    { name: 'workspace', directory: path.join(base, 'workspace') },
  ];
  for (const root of roots) await mkdir(root.directory);
  await writeFile(path.join(roots[0]!.directory, 'opencode.db'), 'sqlite fixture bytes');
  await writeFile(path.join(roots[1]!.directory, 'session.snapshot'), 'codemode state');
  await mkdir(path.join(roots[2]!.directory, 'empty'));
  await writeFile(path.join(roots[2]!.directory, 'script.sh'), '#!/bin/sh\necho preserved\n', { mode: 0o750 });
  const targets = roots.map(root => ({ ...root, directory: root.directory + '-restore' }));
  for (const target of targets) await mkdir(target.directory);
  const store = new FileCheckpointStore(path.join(base, 'checkpoints'));
  return { base, roots, targets, store };
}

test('checkpoint durably publishes and restores files, empty directories, modes and codemode state', async t => {
  const f = await fixture(t);
  const ref = await f.store.capture({ lease, version, roots: f.roots, interrupted: true, guard });
  const reopened = new FileCheckpointStore(path.join(f.base, 'checkpoints'));
  const manifest = await reopened.restore({ checkpoint: ref, expectedScope: lease, expectedVersion: version, targets: f.targets, guard });
  assert.equal(manifest.checkpoint.interrupted, true);
  assert.equal(await readFile(path.join(f.targets[1]!.directory, 'session.snapshot'), 'utf8'), 'codemode state');
  assert.equal((await stat(path.join(f.targets[2]!.directory, 'script.sh'))).mode & 0o777, 0o750);
  assert.deepEqual(await readdir(path.join(f.targets[2]!.directory, 'empty')), []);
  assert.deepEqual((await readdir(path.join(f.base, 'checkpoints/tenant/thread'))), [ref.id]);
});

test('capture rejects symlinks, hardlinks, file/byte limits and executable trusted roots', async t => {
  const f = await fixture(t);
  const request = { lease, version, roots: f.roots, interrupted: false, guard };
  await symlink('/etc/passwd', path.join(f.roots[2]!.directory, 'link'));
  await assert.rejects(f.store.capture(request), { code: 'CHECKPOINT_LINK' });
  await rm(path.join(f.roots[2]!.directory, 'link'));
  await link(path.join(f.roots[0]!.directory, 'opencode.db'), path.join(f.roots[2]!.directory, 'hardlink'));
  await assert.rejects(f.store.capture(request), { code: 'CHECKPOINT_FILE' });
  await rm(path.join(f.roots[2]!.directory, 'hardlink'));
  const limited = new FileCheckpointStore(path.join(f.base, 'limited'), { limits: { maxBytes: 2 } });
  await assert.rejects(limited.capture(request), { code: 'CHECKPOINT_QUOTA' });
  await assert.rejects(f.store.capture({ ...request, roots: [{ name: 'config' as MutableRoot['name'], directory: f.base }, f.roots[2]!] }), { code: 'CHECKPOINT_ROOT' });
});

test('fsync failure never acknowledges or publishes a checkpoint', async t => {
  const f = await fixture(t);
  const store = new FileCheckpointStore(path.join(f.base, 'failed'), { durability: { file: async () => { throw new Error('injected fsync failure'); }, directory: async () => {} } });
  await assert.rejects(store.capture({ lease, version, roots: f.roots, interrupted: false, guard }), /injected fsync failure/);
  assert.deepEqual(await readdir(path.join(f.base, 'failed/tenant/thread')), []);
  assert.equal(await readFile(path.join(f.roots[0]!.directory, 'opencode.db'), 'utf8'), 'sqlite fixture bytes');
});

test('wrong thread, different pins and nonempty targets are rejected without overwriting data', async t => {
  const f = await fixture(t);
  const ref = await f.store.capture({ lease, version, roots: f.roots, interrupted: false, guard });
  const request = { checkpoint: ref, expectedScope: lease, expectedVersion: version, targets: f.targets, guard };
  await assert.rejects(f.store.restore({ ...request, expectedScope: { tenantId: 'foreign', threadId: 'thread' } }), { code: 'CHECKPOINT_SCOPE' });
  await assert.rejects(f.store.restore({ ...request, expectedVersion: { ...version, runtimeVersion: '2.6.8' } }), { code: 'CHECKPOINT_VERSION' });
  await writeFile(path.join(f.targets[2]!.directory, 'keep'), 'existing');
  await assert.rejects(f.store.restore(request), { code: 'CHECKPOINT_TARGET' });
  assert.equal(await readFile(path.join(f.targets[2]!.directory, 'keep'), 'utf8'), 'existing');
});

test('corrupt payload and traversal manifest fail before making restored state visible', async t => {
  const f = await fixture(t);
  const ref = await f.store.capture({ lease, version, roots: f.roots, interrupted: false, guard });
  const checkpoint = path.join(f.base, 'checkpoints/tenant/thread', ref.id);
  const payload = path.join(checkpoint, 'opencode-data/opencode.db');
  await writeFile(payload, 'sqlite fixture bytex');
  await assert.rejects(f.store.restore({ checkpoint: ref, expectedScope: lease, expectedVersion: version, targets: f.targets, guard }), { code: 'CHECKPOINT_DIGEST' });
  for (const target of f.targets) assert.deepEqual(await readdir(target.directory), []);
  const manifestFile = path.join(checkpoint, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  manifest.files[0].path = '../outside';
  const encoded = JSON.stringify(manifest);
  await writeFile(manifestFile, encoded);
  const modifiedRef = { ...ref, digest: `sha256:${createHash('sha256').update(encoded).digest('hex')}` };
  await assert.rejects(f.store.restore({ checkpoint: modifiedRef, expectedScope: lease, expectedVersion: version, targets: f.targets, guard }), { code: 'CHECKPOINT_PATH' });
  for (const target of f.targets) assert.deepEqual(await readdir(target.directory), []);
});

test('stale guard and aborted operations cannot publish state', async t => {
  const f = await fixture(t);
  let checks = 0;
  const stale: OperationGuard = { signal: new AbortController().signal, assertActive: async () => { if (++checks > 3) throw new Error('stale lease'); } };
  await assert.rejects(f.store.capture({ lease, version, roots: f.roots, interrupted: false, guard: stale }), /stale lease/);
  assert.deepEqual(await readdir(path.join(f.base, 'checkpoints/tenant/thread')), []);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(f.store.capture({ lease, version, roots: f.roots, interrupted: false, guard: { ...guard, signal: controller.signal } }), { name: 'AbortError' });
});

test('removeThread deletes only its scoped live objects', async t => {
  const f = await fixture(t);
  await f.store.capture({ lease, version, roots: f.roots, interrupted: false, guard });
  const other = { ...lease, threadId: 'other' };
  const otherRef = await f.store.capture({ lease: other, version, roots: f.roots, interrupted: false, guard });
  await f.store.removeThread(lease);
  await assert.rejects(stat(path.join(f.base, 'checkpoints/tenant/thread')), { code: 'ENOENT' });
  assert.ok(await stat(path.join(f.base, 'checkpoints/tenant/other', otherRef.id)));
});
