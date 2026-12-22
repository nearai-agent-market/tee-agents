import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPhalaApi, FileProvisionJournal, PhalaWorkerProvider, type PhalaApi, type PhalaTemplate, type CloudWorker, type ProvisionJournal } from '../../src/providers/phala.ts';

const template: PhalaTemplate = { namePrefix: 'test-worker', dockerCompose: 'services:\n  supervisor:\n    image: registry.example/supervisor@sha256:' + '11'.repeat(32) + '\n', instanceType: 'tdx.medium', osImage: 'dstack-0.6.7', approvedOsImageHash: 'cc'.repeat(32), approvedComposeHash: 'bb'.repeat(32), diskSizeGb: 20, kms: 'phala' };
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'tee-provision-test-'));
  const journal = new FileProvisionJournal(directory);
  const calls = { prepared: 0, committed: 0, deleted: 0, names: [] as string[] };
  let created: CloudWorker | null = null;
  const api: PhalaApi = {
    async findByName(name) { calls.names.push(name); return created?.name === name ? created : null; },
    async findById(id) { return created?.id === id ? created : null; },
    async prepare(input) {
      calls.prepared++;
      assert.equal(input.compose_file?.public_logs, false);
      assert.deepEqual(input.env_keys, []);
      assert.deepEqual(input.ssh_key_ids, []);
      assert.equal(input.guest_agent_gateway_access, 'closed');
      return { appId: 'aa'.repeat(20), composeHash: template.approvedComposeHash, token: 'test-only-one-time-token', osImageHash: template.approvedOsImageHash };
    },
    async commit(input) {
      calls.committed++;
      assert.equal(input.app_id, 'aa'.repeat(20));
      assert.equal(input.compose_hash, template.approvedComposeHash);
      assert.equal(input.token, 'test-only-one-time-token');
      created = { id: 'worker-1', name: calls.names.at(-1)!, appId: 'aa'.repeat(20), status: 'starting' };
      return created;
    },
    async destroy() { calls.deleted++; created = null; },
  };
  return { api, calls, journal, directory, provider: new PhalaWorkerProvider({ api, journal, template }), async close() { await rm(directory, { recursive: true, force: true }); } };
}

test('one committed worker for concurrent retries and after provider restart; not marked ready', async () => {
  const f = await fixture();
  try {
    const results = await Promise.all(Array.from({ length: 10 }, () => f.provider.provision('request-1')));
    assert.deepEqual(results, Array.from({ length: 10 }, () => ({ workerId: 'worker-1' })));
    assert.equal(f.calls.prepared, 1);
    assert.equal(f.calls.committed, 1);
    const restarted = new PhalaWorkerProvider({ api: f.api, journal: f.journal, template });
    assert.deepEqual(await restarted.provision('request-1'), { workerId: 'worker-1' });
    assert.equal(f.calls.committed, 1);
    const record = await f.journal.get('request-1');
    assert.equal(record!.worker!.status, 'starting');
    assert.equal('ready' in results[0]!, false);
    const [file] = await readdir(f.directory);
    assert.equal((await stat(join(f.directory, file!))).mode & 0o777, 0o600);
  } finally { await f.close(); }
});

test('lost commit response is reconciled by recorded app identity without a second create', async () => {
  const f = await fixture();
  try {
    const commit = f.api.commit;
    f.api.commit = async (input, signal) => { await commit(input, signal); throw new Error('lost response'); };
    await assert.rejects(f.provider.provision('request-2'), /reconcile/);
    assert.equal((await f.journal.get('request-2'))!.phase, 'committing');
    const restarted = new PhalaWorkerProvider({ api: f.api, journal: f.journal, template });
    assert.deepEqual(await restarted.provision('request-2'), { workerId: 'worker-1' });
    assert.equal(f.calls.committed, 1);
  } finally { await f.close(); }
});

test('an unresolved create stays unresolved across restart and never creates another worker', async () => {
  const f = await fixture();
  try {
    f.api.commit = async () => { f.calls.committed++; throw new Error('uncertain'); };
    await assert.rejects(f.provider.provision('request-3'));
    const restarted = new PhalaWorkerProvider({ api: f.api, journal: f.journal, template });
    await assert.rejects(restarted.provision('request-3'), /unresolved/);
    assert.equal(f.calls.committed, 1);
    assert.equal(f.calls.prepared, 1);
  } finally { await f.close(); }
});

test('unknown prepared measurements block cloud commit', async () => {
  const f = await fixture();
  try {
    const prepare = f.api.prepare;
    f.api.prepare = async (input, signal) => ({ ...await prepare(input, signal), composeHash: 'ff'.repeat(32) });
    await assert.rejects(f.provider.provision('request-4'), /approved release/);
    assert.equal(f.calls.committed, 0);
  } finally { await f.close(); }
});

test('failure to persist commit intent prevents the side effect', async () => {
  const f = await fixture();
  try {
    const journal: ProvisionJournal = { get: id => f.journal.get(id), async put(record) { if (record.phase === 'committing') throw new Error('disk full'); await f.journal.put(record); } };
    const provider = new PhalaWorkerProvider({ api: f.api, journal, template });
    await assert.rejects(provider.provision('request-5'));
    assert.equal(f.calls.committed, 0);
  } finally { await f.close(); }
});

test('changed template cannot reuse an old provisioning request', async () => {
  const f = await fixture();
  try {
    await f.provider.provision('request-6');
    const changed = new PhalaWorkerProvider({ api: f.api, journal: f.journal, template: { ...template, diskSizeGb: 40 } });
    await assert.rejects(changed.provision('request-6'), /cannot change/);
    assert.equal(f.calls.committed, 1);
  } finally { await f.close(); }
});

test('deadline aborts SDK operations and error does not expose request credentials', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture();
  try {
    const entered = deferred();
    f.api.prepare = async (_input, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('secret api key request context')), { once: true }); entered.resolve();
    });
    const provider = new PhalaWorkerProvider({ api: f.api, journal: f.journal, template, timeoutMs: 20 });
    const result = provider.provision('request-7');
    const rejected = assert.rejects(result, error => error instanceof Error && !error.message.includes('secret') && error.message.includes('timed out'));
    await entered.promise; t.mock.timers.tick(20); await rejected;
    assert.equal(f.calls.committed, 0);
  } finally { await f.close(); }
});

test('deadline during durable intent prevents calling the SDK with an already aborted signal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture();
  try {
    const entered = deferred(); const release = deferred();
    const journal: ProvisionJournal = { get: id => f.journal.get(id), async put(record) {
      if (record.phase === 'preparing') { entered.resolve(); await release.promise; }
      await f.journal.put(record);
    } };
    const provider = new PhalaWorkerProvider({ api: f.api, journal, template, timeoutMs: 20 });
    const rejected = assert.rejects(provider.provision('delayed-intent'), /timed out/);
    await entered.promise; t.mock.timers.tick(20); release.resolve(); await rejected;
    assert.equal(f.calls.prepared, 0); assert.equal(f.calls.committed, 0);
    assert.equal((await f.journal.get('delayed-intent'))!.phase, 'preparing');
  } finally { await f.close(); }
});

test('deadline also bounds an SDK adapter that ignores abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture();
  try {
    const entered = deferred();
    f.api.prepare = async () => { entered.resolve(); return new Promise(() => {}); };
    const provider = new PhalaWorkerProvider({ api: f.api, journal: f.journal, template, timeoutMs: 20 });
    const rejected = assert.rejects(provider.provision('ignores-abort'), /timed out/);
    await entered.promise; t.mock.timers.tick(20); await rejected;
    assert.equal(f.calls.committed, 0);
  } finally { await f.close(); }
});

test('delete acceptance is not deletion confirmation; still-present workers stay unavailable', async () => {
  const f = await fixture();
  try {
    await f.provider.provision('request-8');
    const remove = f.api.destroy;
    f.api.destroy = async () => { f.calls.deleted++; };
    await assert.rejects(f.provider.destroy('worker-1'), /unavailable/);
    f.api.destroy = remove;
    await f.provider.destroy('worker-1');
    await f.provider.destroy('worker-1');
  } finally { await f.close(); }
});

test('templates fail closed on mutable images, unrendered values or omitted credentials', async () => {
  const f = await fixture();
  try {
    assert.throws(() => new PhalaWorkerProvider({ api: f.api, journal: f.journal, template: { ...template, dockerCompose: 'services:\n  worker:\n    image: example:latest\n' } }), /pinned by digest/);
    assert.throws(() => new PhalaWorkerProvider({ api: f.api, journal: f.journal, template: { ...template, dockerCompose: 'services:\n  worker:\n    image: ${WORKER_IMAGE}\n' } }), /Render/);
    assert.throws(() => createPhalaApi({ apiKey: '', workspace: '' }), /Explicit/);
  } finally { await f.close(); }
});
