import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { ResticBackups } from '../../src/backup/restic.ts';
import { checkpointFailureDiagnostic } from '../../src/worker/checkpoint-diagnostics.ts';

for (const [blocked, code] of [['init', 'BACKUP_INIT_TIMEOUT'], ['backup', 'BACKUP_SAVE_TIMEOUT'], ['check', 'BACKUP_CHECK_TIMEOUT']] as const) {
  test(`backup deadline identifies ${blocked}, preserves scope and never proceeds after cancellation`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tee-backup-deadline-'));
    const calls: string[] = []; let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const backups = new ResticBackups({ timeoutMs: 40, maxParallel: 1,
      keys: { password: async () => 'synthetic-only-password-material-32-characters' },
      repository: { location: async () => ({ repository: '/synthetic-private-location', environment: {} }), purgeAndConfirm: async () => { throw new Error('purge must not run'); } },
      runner: async args => {
        const command = args[2]!; calls.push(command);
        if (command === blocked) await held;
        if (command === 'snapshots') return { code: 10, output: '' };
        return { code: 0, output: command === 'backup' ? JSON.stringify({ message_type: 'summary', snapshot_id: 'a'.repeat(64) }) : '' };
      },
    });
    try {
      await assert.rejects(backups.save({ tenantId: 'tenant', threadId: 'thread' }, directory, { signal: new AbortController().signal, assertActive: async () => {} }), error => {
        assert.deepEqual(checkpointFailureDiagnostic('capture', error), { stage: 'capture', code });
        assert.equal(String(error).includes(directory), false); assert.equal(String(error).includes('synthetic-private-location'), false);
        return true;
      });
      const atTimeout = [...calls]; assert.equal(calls.at(-1), blocked);
      release(); await new Promise<void>(resolve => setImmediate(resolve)); assert.deepEqual(calls, atTimeout);
    } finally { release(); await rm(directory, { recursive: true, force: true }); }
  });
}
