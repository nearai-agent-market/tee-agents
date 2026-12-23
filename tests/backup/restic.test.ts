import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { ResticBackups, DirectoryBackupRepository, type ResticRunner } from '../../src/backup/restic.ts';
import type { OperationGuard } from '../../src/core/contracts.ts';

const scope = { tenantId: 'tenant-a', threadId: 'thread-a' };
const guard = (): OperationGuard => ({ signal: new AbortController().signal, assertActive: async () => {} });
const binary = process.env.RESTIC_BINARY ?? resolve('.tools/bin/restic');

test('real restic encrypted backup restores into a fresh directory and deletes its entire repository', { skip: !existsSync(binary), timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'tee-backup-')); t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source'); await mkdir(source);
  const phrase = `private-backup-fixture-${randomBytes(20).toString('hex')}`;
  await writeFile(join(source, 'state.txt'), phrase);
  const password = randomBytes(32).toString('hex');
  const repository = new DirectoryBackupRepository(join(root, 'independent-backup'));
  const backups = new ResticBackups({ repository, keys: { password: async () => password }, binary, timeoutMs: 120_000 });
  const receipt = await backups.save(scope, source, guard());
  assert.match(receipt.snapshotId, /^[a-f0-9]{64}$/);
  const { repository: location } = await repository.location(scope);
  async function checkCiphertext(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await checkCiphertext(path);
      else assert.equal((await readFile(path)).includes(Buffer.from(phrase)), false);
    }
  }
  await checkCiphertext(location);
  await rm(source, { recursive: true });
  const restored = join(root, 'fresh-control');
  await backups.restore(scope, receipt, restored, guard());
  assert.equal(await readFile(join(restored, 'state.txt'), 'utf8'), phrase);
  await backups.removeThread(scope, guard());
  assert.equal(existsSync(location), false);
});

test('different thread restore, canceled save and credential-bearing repository URL fail closed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tee-backup-')); t.after(() => rm(root, { recursive: true, force: true }));
  let calls = 0;
  const runner: ResticRunner = async () => { calls++; return { code: 0, output: '[]' }; };
  const backups = new ResticBackups({ repository: new DirectoryBackupRepository(join(root, 'repo')), keys: { password: async () => randomBytes(32).toString('hex') }, runner });
  await assert.rejects(backups.restore(scope, { ...scope, threadId: 'foreign', snapshotId: 'a'.repeat(64), sourcePath: root, format: 1 }, join(root, 'restore'), guard()), /different thread/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(backups.save(scope, root, { ...guard(), signal: controller.signal }));
  assert.equal(calls, 0);
  const unsafe = new ResticBackups({ repository: { location: async () => ({ repository: 'rest:https://username:secret@backup.invalid/thread', environment: {} }), purgeAndConfirm: async () => {} }, keys: { password: async () => randomBytes(32).toString('hex') }, runner });
  await assert.rejects(unsafe.save(scope, root, guard()), /repository/); assert.equal(calls, 0);
});

test('two overlapping thread backups complete and restore with one actual restic slot', { skip: !existsSync(binary), timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'tee-backup-parallel-')); t.after(() => rm(root, { recursive: true, force: true }));
  // Real repositories require stable per-thread passwords across save and restore.
  const passwords = new Map<string, string>();
  const stable = new ResticBackups({ repository: new DirectoryBackupRepository(join(root, 'stable-backup')), keys: { password: async value => {
    let password = passwords.get(value.threadId); if (!password) { password = randomBytes(32).toString('hex'); passwords.set(value.threadId, password); } return password;
  } }, binary, maxParallel: 1, timeoutMs: 60_000 });
  const inputs = await Promise.all(['one', 'two'].map(async threadId => { const source = join(root, threadId); await mkdir(source); await writeFile(join(source, 'state.txt'), threadId); return { scope: { tenantId: 'tenant', threadId }, source }; }));
  const receipts = await Promise.all(inputs.map(item => stable.save(item.scope, item.source, guard())));
  await Promise.all(inputs.map(async (item, index) => {
    const restored = join(root, 'restored-' + item.scope.threadId); await stable.restore(item.scope, receipts[index]!, restored, guard());
    assert.equal(await readFile(join(restored, 'state.txt'), 'utf8'), item.scope.threadId);
  }));
});

test('failed remote purge keeps deletion pending even when snapshots are gone', async () => {
  let purge = 0;
  const backups = new ResticBackups({ repository: { location: async () => ({ repository: '/synthetic-backup/thread-a', environment: {} }), purgeAndConfirm: async () => { purge++; throw new Error('simulated unavailable backend'); } }, keys: { password: async () => randomBytes(32).toString('hex') }, runner: async () => ({ code: 0, output: '[]' }) });
  await assert.rejects(backups.removeThread(scope, guard()), /simulated/); assert.equal(purge, 1);
});
