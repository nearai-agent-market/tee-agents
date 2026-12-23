import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { getComposeHash, type AppCompose } from '@phala/cloud';
import { createPhalaApi, FileProvisionJournal, PhalaWorkerProvider, type PhalaApi, type PhalaTemplate, type CloudWorker, type ProvisionJournal } from '../../src/providers/phala.ts';
import { createWorkerManifest, renderWorkerCompose, WORKER_ENVIRONMENT_KEYS } from '../../src/services/deployment.ts';
import { renderBackupStoreCompose } from '../../src/backup/deployment.ts';

const workerId = '550e8400e29b41d4a716446655440000';
const dashedWorkerId = '550E8400-E29B-41D4-A716-446655440000';
const opaqueId = 'cvmx7Qp2Yz9A';
const template: PhalaTemplate = { namePrefix: 'test-worker', dockerCompose: 'services:\n  supervisor:\n    image: registry.example/supervisor@sha256:' + '11'.repeat(32) + '\n', instanceType: 'tdx.medium', osImage: 'dstack-0.6.7', approvedOsImageHash: 'cc'.repeat(32), approvedComposeHash: 'bb'.repeat(32), diskSizeGb: 20, kms: 'phala' };
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
async function fixture(environmentKeys: readonly string[] = []) {
  const directory = await mkdtemp(join(tmpdir(), 'tee-provision-test-'));
  const journal = new FileProvisionJournal(directory);
  const calls = { prepared: 0, committed: 0, deleted: 0, names: [] as string[] };
  let created: CloudWorker | null = null;
  const approvedKeys = [...environmentKeys].sort();
  const api: PhalaApi = {
    async findByName(name) { calls.names.push(name); return created?.name === name ? created : null; },
    async findById(id) { return created?.id === id ? created : null; },
    async prepare(input) {
      calls.prepared++;
      assert.equal(input.compose_file?.public_logs, false);
      assert.deepEqual(input.env_keys, approvedKeys);
      assert.deepEqual(input.compose_file?.allowed_envs, approvedKeys);
      assert.deepEqual(input.ssh_key_ids, []);
      assert.equal(input.guest_agent_gateway_access, 'closed');
      return { appId: 'aa'.repeat(20), composeHash: template.approvedComposeHash, token: 'test-only-one-time-token', osImageHash: template.approvedOsImageHash };
    },
    async commit(input) {
      calls.committed++;
      assert.equal(input.app_id, 'aa'.repeat(20));
      assert.equal(input.compose_hash, template.approvedComposeHash);
      assert.equal(input.token, 'test-only-one-time-token');
      assert.deepEqual(input.env_keys, approvedKeys);
      created = { id: workerId, name: calls.names.at(-1)!, appId: 'aa'.repeat(20), status: 'starting' };
      return created;
    },
    async destroy() { calls.deleted++; created = null; },
  };
  return { api, calls, journal, directory, provider: new PhalaWorkerProvider({ api, journal, template: { ...template, environmentKeys } }), async close() { await rm(directory, { recursive: true, force: true }); } };
}

test('measured supervisor environment allowlist is identical at prepare and commit and immutable across retries', async () => {
  const keys = ['TEE_WORKER_BOOTSTRAP', 'TEE_BOOTSTRAP_ID']; const f = await fixture(keys);
  try {
    keys.push('MUTATED_AFTER_CONSTRUCTION');
    await f.provider.provision('sealed-bootstrap');
    const restarted = new PhalaWorkerProvider({ api: f.api, journal: f.journal, template: { ...template, environmentKeys: ['TEE_BOOTSTRAP_ID', 'TEE_WORKER_BOOTSTRAP'] } });
    await restarted.provision('sealed-bootstrap'); assert.equal(f.calls.committed, 1);
    const changed = new PhalaWorkerProvider({ api: f.api, journal: f.journal, template: { ...template, environmentKeys: ['TEE_BOOTSTRAP_ID'] } });
    await assert.rejects(changed.provision('sealed-bootstrap'), { code: 'PROVISION_CONFLICT' }); assert.equal(f.calls.committed, 1);
  } finally { await f.close(); }
});

test('provisioning rejects duplicate, interpolated, malformed and unbounded environment allowlists before I/O', async () => {
  const f = await fixture();
  try {
    for (const environmentKeys of [['KEY', 'KEY'], ['${KEY}'], ['KEY=value'], ['lowercase'], ['A'.repeat(129)], Array.from({ length: 65 }, (_, i) => `KEY_${i}`)]) {
      assert.throws(() => new PhalaWorkerProvider({ api: f.api, journal: f.journal, template: { ...template, environmentKeys } }), { code: 'PHALA_TEMPLATE_INVALID' });
    }
    assert.equal(f.calls.prepared, 0); assert.equal(f.calls.committed, 0);
  } finally { await f.close(); }
});

test('optional physical placement is forwarded exactly and omitted when unspecified', async () => {
  const f = await fixture();
  try {
    const observed: { present: boolean; node: string | undefined }[] = [];
    const prepare = f.api.prepare;
    f.api.prepare = async (input, signal) => {
      observed.push({ present: Object.hasOwn(input, 'node'), node: input.node });
      return prepare(input, signal);
    };
    await f.provider.provision('without-node');
    const configured = { ...template, node: 'prod9' };
    const pinned = new PhalaWorkerProvider({ api: f.api, journal: f.journal, template: configured });
    configured.node = 'caller-mutated-node';
    await pinned.provision('with-node');
    const restarted = new PhalaWorkerProvider({ api: f.api, journal: f.journal, template: { ...template, node: 'prod9' } });
    await restarted.provision('with-node');
    assert.deepEqual(observed, [{ present: false, node: undefined }, { present: true, node: 'prod9' }]);
    assert.equal(f.calls.committed, 2);
  } finally { await f.close(); }
});

test('changing, adding or removing placement cannot reuse a durable provisioning request', async () => {
  const f = await fixture();
  try {
    await f.provider.provision('unplaced');
    const pinned = new PhalaWorkerProvider({ api: f.api, journal: f.journal, template: { ...template, node: 'prod9' } });
    await pinned.provision('pinned');
    const changed = new PhalaWorkerProvider({ api: f.api, journal: f.journal, template: { ...template, node: 'prod10' } });
    await assert.rejects(pinned.provision('unplaced'), { code: 'PROVISION_CONFLICT' });
    await assert.rejects(f.provider.provision('pinned'), { code: 'PROVISION_CONFLICT' });
    await assert.rejects(changed.provision('pinned'), { code: 'PROVISION_CONFLICT' });
    assert.equal(f.calls.prepared, 2); assert.equal(f.calls.committed, 2);
  } finally { await f.close(); }
});

test('invalid optional node names are rejected before any provider I/O', async () => {
  const f = await fixture();
  try {
    for (const node of ['', ' prod9', 'prod9 ', 'prod9\n', 'prod/9', '${NODE}', 'a'.repeat(129), null, 9]) {
      assert.throws(() => new PhalaWorkerProvider({ api: f.api, journal: f.journal, template: { ...template, node } as PhalaTemplate }), { code: 'PHALA_TEMPLATE_INVALID' });
    }
    assert.equal(f.calls.names.length, 0); assert.equal(f.calls.prepared, 0); assert.equal(f.calls.committed, 0);
  } finally { await f.close(); }
});

test('literal Compose dollar escapes pass while unescaped or odd-dollar interpolation fails before I/O', async () => {
  const f = await fixture();
  try {
    for (const command of ['$${#value}', '$$$${VALUE}', '$$literal']) {
      assert.doesNotThrow(() => new PhalaWorkerProvider({ api: f.api, journal: f.journal, template: { ...template, dockerCompose: template.dockerCompose + `    command: '${command}'\n` } }));
    }
    for (const command of ['${VALUE}', '$$${VALUE}', '$$$$${VALUE}', '$${ESCAPED} ${UNESCAPED}']) {
      assert.throws(() => new PhalaWorkerProvider({ api: f.api, journal: f.journal, template: { ...template, dockerCompose: template.dockerCompose + `    command: '${command}'\n` } }), { code: 'PHALA_TEMPLATE_INVALID' });
    }
    assert.doesNotThrow(() => new PhalaWorkerProvider({ api: f.api, journal: f.journal, template: { ...template, dockerCompose: renderBackupStoreCompose().dockerCompose } }));
    assert.equal(f.calls.names.length, 0); assert.equal(f.calls.prepared, 0); assert.equal(f.calls.committed, 0);
  } finally { await f.close(); }
});

test('complete reviewed manifest is copied exactly into prepare with one stable name across management workers', async () => {
  const f = await fixture(WORKER_ENVIRONMENT_KEYS);
  try {
    const supervisorImage = 'registry.example/supervisor@sha256:' + '11'.repeat(32);
    const approved = createWorkerManifest({ supervisorImage, osImage: template.osImage });
    const expected = structuredClone(approved.manifest);
    const requests: { name: string; manifest: unknown }[] = [];
    f.api.prepare = async input => {
      f.calls.prepared++; requests.push({ name: input.name, manifest: structuredClone(input.compose_file) });
      assert.deepEqual(input.compose_file, expected);
      assert.equal(input.compose_file?.name, 'tee-agents-worker-v1');
      assert.deepEqual(input.compose_file?.port_policy, { restrict_mode: true, ports: [{ port: 8443, pp: false }] });
      assert.equal(input.guest_agent_gateway_access, 'closed');
      assert.notEqual(input.name, input.compose_file?.name); assert.equal(input.compose_file_raw, undefined);
      input.compose_file!.name = 'adapter-mutation';
      return { appId: 'aa'.repeat(20), composeHash: approved.composeHash, osImageHash: template.approvedOsImageHash, token: 'test-only-token' };
    };
    f.api.commit = async input => {
      f.calls.committed++; assert.equal(input.compose_hash, approved.composeHash);
      return { id: workerId, name: requests.at(-1)!.name, appId: 'aa'.repeat(20), status: 'starting' };
    };
    const provider = new PhalaWorkerProvider({ api: f.api, journal: f.journal, template: {
      ...template, dockerCompose: renderWorkerCompose({ supervisorImage }).dockerCompose,
      environmentKeys: WORKER_ENVIRONMENT_KEYS, appCompose: approved.manifest, approvedComposeHash: approved.composeHash,
    } });
    approved.manifest.name = 'caller-mutation'; approved.manifest.allowed_envs!.push('CALLER_MUTATION');
    await provider.provision('complete-a'); await provider.provision('complete-b');
    assert.equal(requests.length, 2); assert.notEqual(requests[0]!.name, requests[1]!.name);
    assert.deepEqual(requests[0]!.manifest, requests[1]!.manifest); assert.equal(f.calls.committed, 2);
  } finally { await f.close(); }
});

test('complete manifest rejects unapproved hash and topology, environment or private-flag drift before I/O', async () => {
  const f = await fixture(WORKER_ENVIRONMENT_KEYS);
  try {
    const supervisorImage = 'registry.example/supervisor@sha256:' + '11'.repeat(32);
    const approved = createWorkerManifest({ supervisorImage, osImage: template.osImage });
    const full = { ...template, dockerCompose: renderWorkerCompose({ supervisorImage }).dockerCompose, environmentKeys: WORKER_ENVIRONMENT_KEYS, appCompose: approved.manifest, approvedComposeHash: approved.composeHash };
    assert.throws(() => new PhalaWorkerProvider({ api: f.api, journal: f.journal, template: { ...full, approvedComposeHash: 'bb'.repeat(32) } }), { code: 'UNAPPROVED_RELEASE' });
    for (const drift of [
      { name: '' }, { runner: 'bash' }, { docker_compose_file: template.dockerCompose }, { public_logs: true }, { public_sysinfo: true },
      { public_tcbinfo: true }, { no_instance_id: true }, { kms_enabled: false }, { gateway_enabled: false },
      { local_key_provider_enabled: true }, { key_provider: 'local' }, { allowed_envs: ['TEE_BOOTSTRAP_ID'] },
    ] satisfies Partial<AppCompose>[]) {
      const appCompose = { ...approved.manifest, ...drift };
      assert.throws(() => new PhalaWorkerProvider({ api: f.api, journal: f.journal, template: { ...full, appCompose, approvedComposeHash: getComposeHash(appCompose, '0.6.7') } }), { code: 'PHALA_TEMPLATE_INVALID' });
    }
    assert.equal(f.calls.prepared, 0); assert.equal(f.calls.committed, 0);
    f.api.prepare = async () => ({ appId: 'aa'.repeat(20), composeHash: 'ff'.repeat(32), osImageHash: template.approvedOsImageHash, token: 'test-only-token' });
    await assert.rejects(new PhalaWorkerProvider({ api: f.api, journal: f.journal, template: full }).provision('server-manifest-drift'), { code: 'UNAPPROVED_RELEASE' });
    assert.equal(f.calls.committed, 0);
  } finally { await f.close(); }
});

test('pinned SDK normal compose_file preserves the reviewed manifest hash without the advanced raw feature', async t => {
  const supervisorImage = 'registry.example/supervisor@sha256:' + '11'.repeat(32);
  const approved = createWorkerManifest({ supervisorImage, osImage: template.osImage });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
    calls++;
    const body = JSON.parse(String(init?.body)) as { compose_file: AppCompose; compose_file_raw?: string; node?: string };
    assert.equal(body.node, 'prod9');
    assert.equal(body.compose_file_raw, undefined); assert.equal(body.compose_file.name, 'tee-agents-worker-v1');
    assert.deepEqual(body.compose_file.port_policy, { restrict_mode: true, ports: [{ port: 8443, pp: false }] });
    assert.equal(body.compose_file.tproxy_enabled, undefined); // SDK's documented gateway alias normalization.
    assert.equal(getComposeHash(body.compose_file, '0.6.7'), approved.composeHash);
    return Response.json({ app_id: 'aa'.repeat(20), compose_hash: approved.composeHash, os_image_hash: template.approvedOsImageHash, token: 'test-only-token' });
  });
  const sdk = createPhalaApi({ apiKey: 'test-only-key', workspace: 'test-workspace' });
  const response = await sdk.prepare({ name: 'management-worker-name', node: 'prod9', image: template.osImage, compose_file: approved.manifest as never, env_keys: [...WORKER_ENVIRONMENT_KEYS] }, AbortSignal.timeout(1000));
  assert.equal(response.composeHash, approved.composeHash); assert.equal(calls, 1);
});

test('one committed worker for concurrent retries and after provider restart; not marked ready', async () => {
  const f = await fixture();
  try {
    const results = await Promise.all(Array.from({ length: 10 }, () => f.provider.provision('request-1')));
    assert.deepEqual(results, Array.from({ length: 10 }, () => ({ workerId: workerId })));
    assert.equal(f.calls.prepared, 1);
    assert.equal(f.calls.committed, 1);
    const restarted = new PhalaWorkerProvider({ api: f.api, journal: f.journal, template });
    assert.deepEqual(await restarted.provision('request-1'), { workerId: workerId });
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
    assert.deepEqual(await restarted.provision('request-2'), { workerId: workerId });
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

test('delete acceptance is not deletion confirmation; still-present workers stay unavailable at the original deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture();
  try {
    await f.provider.provision('request-8');
    const remove = f.api.destroy;
    f.api.destroy = async () => { f.calls.deleted++; };
    const provider = new PhalaWorkerProvider({ api: f.api, journal: f.journal, template, timeoutMs: 20 });
    const observed = deferred(), read = f.api.findById;
    f.api.findById = async (...args) => { const result = await read(...args); observed.resolve(); return result; };
    const rejection = assert.rejects(provider.destroy(workerId), { code: 'PHALA_DELETE_UNCONFIRMED' });
    await observed.promise; t.mock.timers.tick(20); await rejection;
    assert.equal(f.calls.deleted, 1);
    f.api.destroy = remove;
    await f.provider.destroy(workerId);
    await f.provider.destroy(workerId);
  } finally { await f.close(); }
});

test('asynchronous deletion polls for absence and concurrent callers submit one canonical delete', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture();
  try {
    await f.provider.provision('async-delete');
    const read = f.api.findById, first = deferred(); let reads = 0;
    f.api.destroy = async id => { assert.equal(id, workerId); f.calls.deleted++; };
    f.api.findById = async (...args) => { reads++; if (reads === 1) { first.resolve(); return read(...args); } return null; };
    let completed = 0;
    const pending = [f.provider.destroy(workerId), f.provider.destroy(dashedWorkerId)].map(p => p.then(() => { completed++; }));
    await first.promise; await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(completed, 0); assert.equal(f.calls.deleted, 1);
    t.mock.timers.tick(1000); await Promise.all(pending);
    assert.equal(reads, 2); assert.equal(completed, 2); assert.equal(f.calls.deleted, 1);
  } finally { await f.close(); }
});

test('deletion confirmation cannot outlive its deadline even when a read ignores abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture();
  try {
    const entered = deferred();
    f.api.destroy = async () => { f.calls.deleted++; };
    f.api.findById = async () => { entered.resolve(); return new Promise(() => {}); };
    const provider = new PhalaWorkerProvider({ api: f.api, journal: f.journal, template, timeoutMs: 20 });
    const rejected = assert.rejects(provider.destroy(workerId), { code: 'PHALA_DELETE_UNCONFIRMED' });
    await entered.promise; t.mock.timers.tick(20); await rejected;
    assert.equal(f.calls.deleted, 1);
  } finally { await f.close(); }
});

test('unknown deletion outcomes and mismatched observations never become success or trigger another delete', async () => {
  const f = await fixture();
  try {
    let reads = 0;
    f.api.destroy = async () => { f.calls.deleted++; throw new Error('SDK request failed'); };
    f.api.findById = async () => { reads++; return null; };
    await assert.rejects(f.provider.destroy(workerId), { code: 'PHALA_DELETE_UNCONFIRMED' });
    assert.equal(reads, 0); assert.equal(f.calls.deleted, 1);
    f.api.destroy = async () => { f.calls.deleted++; };
    f.api.findById = async () => ({ id: '550e8400e29b41d4a716446655440001', name: 'other', appId: 'aa'.repeat(20), status: 'running' });
    await assert.rejects(f.provider.destroy(workerId), { code: 'PHALA_DELETE_UNCONFIRMED' });
    assert.equal(f.calls.deleted, 2);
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

function detail(patch: Record<string, unknown> = {}) {
  return { id: opaqueId, vm_uuid: dashedWorkerId, name: 'test-worker-name', status: 'running', app_id: 'aa'.repeat(20), instance_id: 'ee'.repeat(20), gateway: {}, resource: { memory_in_mb: 4096 }, ...patch };
}
function committed(patch: Record<string, unknown> = {}) {
  return { ...detail(), status: 'starting', teepod_id: 1, teepod: null, user_id: null, base_image: template.osImage, vcpu: 2, memory: 4096, disk_size: 20, docker_compose_file: null, created_at: '2026-12-22T00:00:00Z', ...patch };
}

test('pinned SDK lifecycle maps opaque record IDs to one canonical UUID for commit, lookup and delete', async t => {
  const calls: { path: string; method: string | undefined }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input)); calls.push({ path: url.pathname, method: init?.method });
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json(init?.method === 'POST' ? committed() : detail());
  });
  const sdk = createPhalaApi({ apiKey: 'test-only-key', workspace: 'test-workspace' });
  const signal = AbortSignal.timeout(10_000);
  assert.equal((await sdk.commit({ token: 'test-only-token' }, signal)).id, workerId);
  assert.equal((await sdk.findByName('test-worker-name', signal))?.id, workerId);
  assert.equal((await sdk.findById(dashedWorkerId, signal))?.id, workerId);
  await sdk.destroy(dashedWorkerId, signal);
  assert.deepEqual(calls, [
    { path: '/api/v1/cvms', method: 'POST' },
    { path: '/api/v1/cvms/test-worker-name', method: 'GET' },
    { path: '/api/v1/cvms/' + workerId, method: 'GET' },
    { path: '/api/v1/cvms/' + workerId, method: 'DELETE' },
  ]);
});

test('lifecycle rejects opaque aliases before I/O and mismatched returned UUIDs or names', async t => {
  let calls = 0; let response = detail();
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json(response); });
  const sdk = createPhalaApi({ apiKey: 'test-only-key', workspace: 'test-workspace' });
  const signal = AbortSignal.timeout(10_000);
  for (const id of [opaqueId, 'worker-name', 'aa'.repeat(20), 'app_' + 'aa'.repeat(20)]) {
    await assert.rejects(sdk.findById(id, signal), /exact management VM UUID/);
    await assert.rejects(sdk.destroy(id, signal), /exact management VM UUID/);
  }
  assert.equal(calls, 0);
  for (const patch of [{ vm_uuid: null }, { vm_uuid: undefined }, { vm_uuid: '550e8400e29b41d4a716446655440001' }, { id: '550e8400e29b41d4a716446655440001' }]) {
    response = detail(patch); await assert.rejects(sdk.findById(workerId, signal));
  }
  response = detail(); await assert.rejects(sdk.findByName('different-name', signal), /another worker name/);
});

test('non-v4 or wrong-variant UUID-shaped aliases never reach lifecycle lookup or deletion', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('unexpected network call'); });
  const sdk = createPhalaApi({ apiKey: 'test-only-key', workspace: 'test-workspace' });
  const signal = AbortSignal.timeout(10_000);
  for (const id of ['a'.repeat(32), '550e8400e29b11d4a716446655440000', '550e8400-e29b-51d4-a716-446655440000', '550e8400e29b41d47166446655440000', '550e8400-e29b-41d4-c716-446655440000']) {
    await assert.rejects(sdk.findById(id, signal), /exact management VM UUID/);
    await assert.rejects(sdk.destroy(id, signal), /exact management VM UUID/);
  }
  assert.equal(calls, 0);
});

test('commit with no authoritative VM UUID stays uncertain and does not issue another create', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tee-provision-sdk-test-'));
  const journal = new FileProvisionJournal(directory); let name = ''; let commits = 0; let gets = 0;
  t.mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'GET') {
      if (++gets === 1) return Response.json({}, { status: 404 });
      return Response.json(detail({ name }));
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if ('name' in body) {
      name = String(body.name);
      return Response.json({ app_id: 'aa'.repeat(20), compose_hash: template.approvedComposeHash, token: 'test-only-token', os_image_hash: template.approvedOsImageHash });
    }
    commits++; return Response.json(committed({ name, vm_uuid: null }));
  });
  try {
    const sdk = createPhalaApi({ apiKey: 'test-only-key', workspace: 'test-workspace' });
    await assert.rejects(new PhalaWorkerProvider({ api: sdk, journal, template }).provision('sdk-uncertain'), /exact management VM UUID/);
    assert.equal((await journal.get('sdk-uncertain'))?.phase, 'committing');
    const result = await new PhalaWorkerProvider({ api: sdk, journal, template }).provision('sdk-uncertain');
    assert.deepEqual(result, { workerId }); assert.equal(commits, 1);
    assert.equal((await journal.get('sdk-uncertain'))?.worker?.id, workerId);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('opaque-only committed journals are not adopted or used for deletion', async () => {
  const f = await fixture();
  try {
    await f.provider.provision('invalid-journal');
    const record = (await f.journal.get('invalid-journal'))!;
    await f.journal.put({ ...record, worker: { ...record.worker!, id: opaqueId } });
    await assert.rejects(new PhalaWorkerProvider({ api: f.api, journal: f.journal, template }).provision('invalid-journal'), /exact management VM UUID/);
    await assert.rejects(f.provider.destroy(opaqueId), /exact management VM UUID/);
    assert.equal(f.calls.committed, 1); assert.equal(f.calls.deleted, 0);
  } finally { await f.close(); }
});
