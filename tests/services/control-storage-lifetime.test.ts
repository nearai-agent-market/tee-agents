import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:https';
import { DatabaseSync } from 'node:sqlite';
import { ControlInventoryRefresh } from '../../src/services/control-inventory.ts';
import { closeTrustedServer } from '../../src/services/tls.ts';
import { closeControlOwnedStorage, settleControlStartupCleanup } from '../../src/services/control-startup-state.ts';

function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }

test('HTTP shutdown deadline returns while delayed inventory retains writable SQLite ownership', async t => {
  const db = new DatabaseSync(':memory:'); db.exec('CREATE TABLE coverage(observed_at INTEGER) STRICT;');
  const block = deferred(), began = deferred(); let closes = 0;
  const gate = new ControlInventoryRefresh({ refresh: async () => { began.resolve(); await block.promise; db.prepare('INSERT INTO coverage VALUES (?)').run(123); }, invalidate: async () => {}, onError: error => { throw error; } });
  const server = createServer(); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { block.resolve(); await gate.close(); server.closeAllConnections(); if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())); db.close(); });
  const scan = gate.requestRefresh(); await began.promise;
  const storage = [{ close() { closes++; } }, { close() { closes++; db.close(); } }];
  await assert.rejects(closeControlOwnedStorage(() => closeTrustedServer(server, () => gate.close(), 10), storage), /Trusted service shutdown deadline exceeded/);
  assert.equal(closes, 0); assert.equal(db.prepare('SELECT COUNT(*) AS count FROM coverage').get()!.count, 0);
  block.resolve(); await scan; assert.equal(db.prepare('SELECT observed_at FROM coverage').get()!.observed_at, 123); assert.equal(closes, 0);
});

test('startup rejection and timeout retain storage while later cleanup writes can settle', async () => {
  for (const kind of ['rejected', 'timeout'] as const) {
    const db = new DatabaseSync(':memory:'); db.exec('CREATE TABLE coverage(observed_at INTEGER) STRICT;');
    const block = deferred(), began = deferred(), original = new Error('original startup failure'); let closes = 0;
    const write = (async () => { began.resolve(); await block.promise; db.prepare('INSERT INTO coverage VALUES (?)').run(456); })();
    await began.promise;
    const cleanup = kind === 'rejected' ? () => { throw new Error('internal shutdown deadline'); } : () => write;
    try {
      await assert.rejects(closeControlOwnedStorage(async () => {
        const status = await settleControlStartupCleanup([cleanup], 10);
        assert.equal(status, kind); throw original;
      }, [{ close() { closes++; db.close(); } }]), error => error === original);
      assert.equal(closes, 0); block.resolve(); await write;
      assert.equal(db.prepare('SELECT observed_at FROM coverage').get()!.observed_at, 456);
    } finally { block.resolve(); await write; db.close(); }
  }
});

test('successful settlement closes owned stores only after all pending writes finish', async () => {
  const db = new DatabaseSync(':memory:'); db.exec('CREATE TABLE coverage(observed_at INTEGER) STRICT;');
  const block = deferred(); const calls: string[] = [];
  const stopped = (async () => { await block.promise; db.prepare('INSERT INTO coverage VALUES (?)').run(789); calls.push('settled'); })();
  const closed = closeControlOwnedStorage(() => stopped, [{ close() { assert.equal(db.prepare('SELECT observed_at FROM coverage').get()!.observed_at, 789); calls.push('records'); } }, { close() { db.close(); calls.push('store'); } }]);
  await Promise.resolve(); assert.deepEqual(calls, []); block.resolve(); await closed;
  assert.deepEqual(calls, ['settled', 'records', 'store']);
});
