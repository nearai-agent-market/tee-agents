import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { FileCheckpointStore } from '../../src/storage/checkpoints.ts';
import { BackedCheckpointStore } from '../../src/backup/checkpoints.ts';
import { DirectoryBackupRepository, ResticBackups, type BackupReceipt } from '../../src/backup/restic.ts';
import type { CheckpointRef } from '../../src/core/contracts.ts';
import { existsSync } from 'node:fs';

const binary = process.env.RESTIC_BINARY ?? '.tools/bin/restic';
test('checkpoint survives complete primary-storage loss; backup failure never acknowledges capture', { skip: !existsSync(binary), timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'tee-backed-checkpoint-')); t.after(() => rm(root, { recursive: true, force: true }));
  const lease = { tenantId: 'tenant', threadId: 'thread', workerId: 'worker', generation: 1, epoch: 'epoch', expiresAt: Date.now() + 100_000 };
  const version = { packageDigest: 'sha256:' + 'a'.repeat(64), imageDigest: 'sha256:' + 'b'.repeat(64), runtimeVersion: '2.6.7', stateFormat: 1 as const };
  const guard = { signal: new AbortController().signal, assertActive: async () => {} };
  const roots = [{ name: 'workspace' as const, directory: join(root, 'workspace') }, { name: 'opencode-data' as const, directory: join(root, 'data') }];
  for (const item of roots) await mkdir(item.directory);
  await writeFile(join(roots[0]!.directory, 'source.txt'), 'state that must survive loss');
  const receipts = new Map<string, BackupReceipt>();
  const repository = new DirectoryBackupRepository(join(root, 'independent-backup'));
  const password = randomBytes(32).toString('hex');
  const backups = new ResticBackups({ repository, binary, keys: { password: async () => password } });
  const files = new FileCheckpointStore(join(root, 'primary'));
  const store = new BackedCheckpointStore({ files, backups, receipts: {
    put: async (ref, receipt) => { receipts.set(ref.id, receipt); },
    get: async ref => { const receipt = receipts.get(ref.id); assert.ok(receipt); return receipt; },
    remove: async () => { receipts.clear(); },
  }, deletionGuard: () => guard });
  const ref = await store.capture({ lease, version, interrupted: false, roots, guard });
  assert.ok(receipts.has(ref.id));
  await rm(files.root, { recursive: true });
  for (const item of roots) { await rm(item.directory, { recursive: true }); await mkdir(item.directory); }
  await store.restore({ checkpoint: ref, expectedScope: lease, expectedVersion: version, targets: roots, guard });
  assert.equal(await readFile(join(roots[0]!.directory, 'source.txt'), 'utf8'), 'state that must survive loss');
  await store.removeThread(lease); assert.equal(receipts.size, 0);

  let published = false;
  const failure = new BackedCheckpointStore({ files, backups: new ResticBackups({ repository, keys: { password: async () => { throw new Error('key service offline'); } } }), receipts: {
    put: async () => { published = true; }, get: async (_ref: CheckpointRef) => { throw new Error('missing'); }, remove: async () => {},
  }, deletionGuard: () => guard });
  await assert.rejects(failure.capture({ lease, version, interrupted: false, roots, guard }), /key service offline/);
  assert.equal(published, false);
});
