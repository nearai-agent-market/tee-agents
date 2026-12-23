import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { keccak_256 } from '@noble/hashes/sha3';
import { BOOTSTRAP_ID_ENV, createPhalaBootstrapApi, FileBootstrapJournal, PhalaWorkerBootstrap, verifiedBootstrapEncryptionKey, type BootstrapJournal, type BootstrapObservation, type BootstrapRecord, type PhalaBootstrapApi, type PhalaWorkerBootstrapOptions } from '../../src/providers/bootstrap.ts';
import { PHALA_API_ORIGIN, PHALA_API_VERSION } from '../../src/providers/phala-client.ts';
import { workerEnvironmentDigest } from '../../src/services/worker-config.ts';

const target = { workerId: '550e8400e29b41d4a716446655440000', appId: 'ab'.repeat(20), composeHash: 'cd'.repeat(32) };
// Use the pinned vendor SDK's established signing library for synthetic fixtures.
const { secp256k1 } = createRequire(import.meta.resolve('@phala/dstack-sdk'))('@noble/curves/secp256k1') as {
  secp256k1: { getPublicKey(key: Uint8Array, compressed: boolean): Uint8Array; sign(message: Uint8Array, key: Uint8Array): { toCompactRawBytes(): Uint8Array; recovery: number } };
};
const privateSigner = new Uint8Array(32).fill(1);
const pin = Buffer.from(secp256k1.getPublicKey(privateSigner, true)).toString('hex');
const keys = [BOOTSTRAP_ID_ENV, 'TEE_WORKER_BOOTSTRAP'];
function evidence(appId = target.appId, timestamp = Math.floor(Date.now() / 1000)) {
  const publicKey = '11'.repeat(32), ts = Buffer.alloc(8); ts.writeBigUInt64BE(BigInt(timestamp));
  const message = Buffer.concat([Buffer.from('dstack-env-encrypt-pubkey:'), Buffer.from(appId, 'hex'), ts, Buffer.from(publicKey, 'hex')]);
  const signed = secp256k1.sign(keccak_256(message), privateSigner);
  return { public_key: publicKey, timestamp, signature_v1: Buffer.concat([signed.toCompactRawBytes(), Buffer.from([signed.recovery])]).toString('hex') };
}
function legacyEvidence(appId = target.appId) {
  const publicKey = '11'.repeat(32);
  const message = Buffer.concat([Buffer.from('dstack-env-encrypt-pubkey:'), Buffer.from(appId, 'hex'), Buffer.from(publicKey, 'hex')]);
  const signed = secp256k1.sign(keccak_256(message), privateSigner);
  return { public_key: publicKey, signature: Buffer.concat([signed.toCompactRawBytes(), Buffer.from([signed.recovery])]).toString('hex') };
}
function memoryJournal(): BootstrapJournal & { records: Map<string, BootstrapRecord> } {
  const records = new Map<string, BootstrapRecord>();
  return { records, async get(id) { return structuredClone(records.get(id)); }, async put(value) { records.set(value.workerId, structuredClone(value)); } };
}
function fixture(patch: Partial<PhalaWorkerBootstrapOptions> = {}) {
  const journal = memoryJournal(); const sent: string[] = []; let health: BootstrapObservation | null = null;
  const api: PhalaBootstrapApi = {
    async inspect() { return { ...target, environmentKeys: keys, readyForEnvironmentUpdate: true }; }, async encryptionKey() { return evidence(); },
    async updateEnvironment(_id, encrypted) { assert.equal(journal.records.get(target.workerId)?.phase, 'submitting'); sent.push(encrypted); },
  };
  const options: PhalaWorkerBootstrapOptions = {
    api, journal, pinnedKmsSigningKey: pin, environmentKeys: keys,
    async environment(worker, bootstrapId) { return [{ key: 'TEE_WORKER_BOOTSTRAP', value: JSON.stringify({ workerId: worker.workerId, bootstrapId, fixture: 'synthetic-private-config' }) }]; },
    async observe() { return health; }, ...patch,
  };
  return { options, api, journal, sent, ready(id: string, environmentDigest = journal.records.get(target.workerId)!.environmentDigest) { health = { ...target, bootstrapId: id, environmentDigest, instanceId: 'ef'.repeat(20) }; } };
}

test('bootstrap verifies vendor key evidence, persists before the sole update, and reconciles exact attested health after restart', async () => {
  const f = fixture(); const bootstrap = new PhalaWorkerBootstrap(f.options);
  const first = await bootstrap.ensure(target);
  assert.equal(first.phase, 'submitted'); assert.equal(f.sent.length, 1);
  const actual = (await f.options.environment(target, first.bootstrapId))[0]!.value;
  assert.equal(first.environmentDigest, workerEnvironmentDigest(first.bootstrapId, actual));
  assert.equal(first.environmentDigest, f.journal.records.get(target.workerId)?.environmentDigest);
  assert.match(f.sent[0]!, /^[a-f0-9]+$/); assert.equal(f.sent[0]!.includes('synthetic-private-config'), false);
  assert.equal(JSON.stringify([...f.journal.records.values()]).includes('synthetic-private-config'), false);
  f.ready(first.bootstrapId);
  const result = await new PhalaWorkerBootstrap(f.options).ensure(target);
  assert.equal(result.phase, 'ready'); assert.equal(result.instanceId, 'ef'.repeat(20)); assert.equal(f.sent.length, 1);
  assert.equal(result.environmentDigest, first.environmentDigest);
  assert.equal((await bootstrap.ensure(target)).phase, 'ready'); assert.equal(f.sent.length, 1);
});

test('lost mutation response and controller restart never repeat the update', async () => {
  const f = fixture(); let updates = 0;
  f.api.updateEnvironment = async () => { updates++; throw new Error('SDK includes synthetic private data'); };
  const first = await new PhalaWorkerBootstrap(f.options).ensure(target);
  assert.equal(first.phase, 'uncertain'); assert.equal(f.journal.records.get(target.workerId)?.phase, 'submitting');
  assert.equal(first.environmentDigest, f.journal.records.get(target.workerId)?.environmentDigest);
  const restart = new PhalaWorkerBootstrap(f.options);
  assert.equal((await restart.ensure(target)).phase, 'uncertain'); assert.equal(updates, 1);
  f.ready(first.bootstrapId);
  assert.equal((await restart.ensure(target)).phase, 'ready'); assert.equal(updates, 1);
});

test('initial boot waits without submitting and resumes the same durable configuration', async () => {
  const f = fixture(); let keyReads = 0;
  f.api.inspect = async () => ({ ...target, environmentKeys: keys, readyForEnvironmentUpdate: false });
  f.api.encryptionKey = async () => { keyReads++; return evidence(); };
  await assert.rejects(new PhalaWorkerBootstrap(f.options).ensure(target), { code: 'BOOTSTRAP_NOT_READY' });
  assert.equal(f.sent.length, 0); assert.equal(keyReads, 0);
  const pending = structuredClone(f.journal.records.get(target.workerId)!);
  assert.equal(pending.phase, 'prepared');
  f.api.inspect = async () => ({ ...target, environmentKeys: keys, readyForEnvironmentUpdate: true });
  const submitted = await new PhalaWorkerBootstrap(f.options).ensure(target);
  assert.equal(submitted.phase, 'submitted'); assert.equal(submitted.bootstrapId, pending.bootstrapId);
  assert.equal(submitted.environmentDigest, pending.environmentDigest); assert.equal(f.sent.length, 1);
  // A subsequent management operation must not disable observation or cause a resend.
  f.api.inspect = async () => ({ ...target, environmentKeys: keys, readyForEnvironmentUpdate: false });
  f.ready(submitted.bootstrapId);
  assert.equal((await new PhalaWorkerBootstrap(f.options).ensure(target)).phase, 'ready');
  assert.equal(f.sent.length, 1);
});

test('management state is checked immediately before the sole environment update', async () => {
  const f = fixture(); let reads = 0;
  f.api.inspect = async () => ({ ...target, environmentKeys: keys, readyForEnvironmentUpdate: ++reads === 1 });
  await assert.rejects(new PhalaWorkerBootstrap(f.options).ensure(target), { code: 'BOOTSTRAP_NOT_READY' });
  assert.equal(reads, 2); assert.equal(f.sent.length, 0);
  assert.equal(f.journal.records.get(target.workerId)?.phase, 'prepared');
});

test('legacy, stale, future, wrong-app and unapproved-signer key evidence fail before mutation', async () => {
  const valid = evidence();
  const invalid = [
    { public_key: valid.public_key, signature: valid.signature_v1 },
    evidence(target.appId, Math.floor(Date.now() / 1000) - 301),
    evidence(target.appId, Math.floor(Date.now() / 1000) + 61),
    evidence('22'.repeat(20)),
  ];
  for (const value of invalid) {
    const f = fixture(); f.api.encryptionKey = async () => value;
    await assert.rejects(new PhalaWorkerBootstrap(f.options).ensure(target)); assert.equal(f.sent.length, 0);
    assert.equal(f.journal.records.get(target.workerId)?.phase, 'prepared');
  }
  const otherPin = Buffer.from(secp256k1.getPublicKey(new Uint8Array(32).fill(2), true)).toString('hex');
  assert.throws(() => verifiedBootstrapEncryptionKey(valid, target.appId, otherPin), { code: 'BOOTSTRAP_KEY_UNTRUSTED' });
  assert.equal(verifiedBootstrapEncryptionKey(valid, target.appId, pin), valid.public_key);
});

test('cloud target identity, compose and immutable allowlist are checked again immediately before update', async () => {
  for (const change of [{ workerId: '650e8400e29b41d4a716446655440000' }, { appId: 'ff'.repeat(20) }, { composeHash: '00'.repeat(32) }, { environmentKeys: [...keys, 'EXTRA'] }]) {
    const f = fixture(); let reads = 0;
    f.api.inspect = async () => ({ ...target, environmentKeys: keys, readyForEnvironmentUpdate: true, ...(reads++ === 0 ? {} : change) });
    await assert.rejects(new PhalaWorkerBootstrap(f.options).ensure(target), { code: 'BOOTSTRAP_TARGET' }); assert.equal(f.sent.length, 0);
  }
});

test('explicit legacy mode authenticates app/key with the vendor verifier and pinned signer, without default fallback', async () => {
  const signed = legacyEvidence();
  assert.throws(() => verifiedBootstrapEncryptionKey(signed, target.appId, pin), { code: 'BOOTSTRAP_KEY_EVIDENCE_REQUIRED' });
  assert.equal(verifiedBootstrapEncryptionKey(signed, target.appId, pin, 'legacy-pinned-root'), signed.public_key);
  assert.throws(() => verifiedBootstrapEncryptionKey(signed, '22'.repeat(20), pin, 'legacy-pinned-root'), { code: 'BOOTSTRAP_KEY_UNTRUSTED' });
  const otherPin = Buffer.from(secp256k1.getPublicKey(new Uint8Array(32).fill(2), true)).toString('hex');
  assert.throws(() => verifiedBootstrapEncryptionKey(signed, target.appId, otherPin, 'legacy-pinned-root'), { code: 'BOOTSTRAP_KEY_UNTRUSTED' });
  const f = fixture({ keyEvidence: 'legacy-pinned-root' }); f.api.encryptionKey = async () => signed;
  assert.equal((await new PhalaWorkerBootstrap(f.options).ensure(target)).phase, 'submitted'); assert.equal(f.sent.length, 1);
  await assert.rejects(new PhalaWorkerBootstrap({ ...f.options, keyEvidence: 'timestamp-v1' }).ensure(target), { code: 'BOOTSTRAP_CONFLICT' });
});

test('bootstrap rejects configuration replacement, reserved env shadowing and incomplete full replacement', async () => {
  const f = fixture(); await new PhalaWorkerBootstrap(f.options).ensure(target);
  await assert.rejects(new PhalaWorkerBootstrap({ ...f.options, environment: async () => [{ key: 'TEE_WORKER_BOOTSTRAP', value: 'changed' }] }).ensure(target), { code: 'BOOTSTRAP_CONFLICT' });
  for (const env of [[], [{ key: BOOTSTRAP_ID_ENV, value: 'fake' }], [{ key: 'TEE_WORKER_BOOTSTRAP', value: 'x'.repeat(600 * 1024) }]]) {
    const broken = fixture({ environment: async () => env }); await assert.rejects(new PhalaWorkerBootstrap(broken.options).ensure(target), { code: 'BOOTSTRAP_ENVIRONMENT' }); assert.equal(broken.sent.length, 0);
  }
  assert.equal(f.sent.length, 1);
});

test('one in-process owner coalesces identical bootstrap calls and rejects identity changes', async () => {
  const f = fixture(); const bootstrap = new PhalaWorkerBootstrap(f.options);
  const first = bootstrap.ensure(target), second = bootstrap.ensure(target);
  assert.equal(first, second);
  assert.throws(() => bootstrap.ensure({ ...target, appId: '12'.repeat(20) }), { code: 'BOOTSTRAP_CONFLICT' });
  assert.equal((await first).phase, 'submitted'); assert.equal(f.sent.length, 1);
});

test('failed durable submission record prevents update; failure after update never permits a retry', async () => {
  const f = fixture(); const put = f.journal.put;
  f.journal.put = async record => { if (record.phase === 'submitting') throw new Error('disk fsync failed'); await put(record); };
  await assert.rejects(new PhalaWorkerBootstrap(f.options).ensure(target)); assert.equal(f.sent.length, 0);
  f.journal.put = async record => { if (record.phase === 'submitted') throw new Error('disk fsync failed'); await put(record); };
  await assert.rejects(new PhalaWorkerBootstrap(f.options).ensure(target)); assert.equal(f.sent.length, 1);
  f.journal.put = put;
  assert.equal((await new PhalaWorkerBootstrap(f.options).ensure(target)).phase, 'uncertain'); assert.equal(f.sent.length, 1);
});

test('bounded cancellation never starts a mutation after an abandoned read', async () => {
  const f = fixture({ timeoutMs: 20 });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  f.api.inspect = async () => { await pending; return { ...target, environmentKeys: keys, readyForEnvironmentUpdate: true }; };
  const keepAlive = setTimeout(() => {}, 500);
  try { await assert.rejects(new PhalaWorkerBootstrap(f.options).ensure(target), { code: 'BOOTSTRAP_CANCELLED' }); }
  finally { clearTimeout(keepAlive); release(); }
  await new Promise(resolve => setImmediate(resolve)); assert.equal(f.sent.length, 0);
});

test('ready reconciliation rejects another bootstrap nonce or another attested instance', async () => {
  const f = fixture(); const runner = new PhalaWorkerBootstrap(f.options); const first = await runner.ensure(target);
  f.ready('unrelated-bootstrap'); await assert.rejects(runner.ensure(target), { code: 'BOOTSTRAP_OBSERVATION' });
  f.ready(first.bootstrapId); assert.equal((await runner.ensure(target)).phase, 'ready');
  const restarted = new PhalaWorkerBootstrap({ ...f.options, observe: async () => ({ ...target, instanceId: '12'.repeat(20), bootstrapId: first.bootstrapId, environmentDigest: first.environmentDigest }) });
  await assert.rejects(restarted.ensure(target), { code: 'BOOTSTRAP_OBSERVATION' }); assert.equal(f.sent.length, 1);
});

test('a matching public nonce cannot admit changed actual bootstrap bytes before or after readiness', async () => {
  const f = fixture(); const bootstrap = new PhalaWorkerBootstrap(f.options), first = await bootstrap.ensure(target);
  const encoded = (await f.options.environment(target, first.bootstrapId))[0]!.value;
  const differentBytes = workerEnvironmentDigest(first.bootstrapId, ' ' + encoded);
  assert.notEqual(differentBytes, first.environmentDigest);
  for (const phase of ['submitted', 'ready']) {
    f.ready(first.bootstrapId, differentBytes);
    await assert.rejects(new PhalaWorkerBootstrap(f.options).ensure(target), { code: 'BOOTSTRAP_OBSERVATION' });
    assert.equal(f.journal.records.get(target.workerId)?.phase, phase);
    assert.equal(f.journal.records.get(target.workerId)?.environmentDigest, first.environmentDigest);
    f.ready(first.bootstrapId, workerEnvironmentDigest(first.bootstrapId, encoded));
    const result = await bootstrap.ensure(target);
    assert.equal(result.phase, 'ready'); assert.equal(result.environmentDigest, first.environmentDigest);
  }
  const absent = new PhalaWorkerBootstrap({ ...f.options, observe: async () => ({ ...target, instanceId: 'ef'.repeat(20), bootstrapId: first.bootstrapId } as BootstrapObservation) });
  await assert.rejects(absent.ensure(target), { code: 'BOOTSTRAP_OBSERVATION' });
  assert.equal(f.sent.length, 1);
});

test('private file journal survives reopen and rejects symlinks, oversized files and permissive modes', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tee-bootstrap-')); t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'journal'), journal = new FileBootstrapJournal(directory);
  const record: BootstrapRecord = { format: 1, ...target, bootstrapId: 'receipt', environmentDigest: '11'.repeat(32), policyDigest: '22'.repeat(32), phase: 'submitting' };
  await journal.put(record); assert.deepEqual(await new FileBootstrapJournal(directory).get(target.workerId), record);
  assert.equal((await stat(path.join(directory, target.workerId + '.json'))).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(directory), [target.workerId + '.json']);
  const encoded = await readFile(path.join(directory, target.workerId + '.json'), 'utf8'); assert.equal(JSON.parse(encoded).phase, 'submitting');
  await chmod(path.join(directory, target.workerId + '.json'), 0o644); await assert.rejects(journal.get(target.workerId), { code: 'BOOTSTRAP_JOURNAL' });
  await chmod(path.join(directory, target.workerId + '.json'), 0o600);
  await symlink(directory, path.join(root, 'link')); await assert.rejects(new FileBootstrapJournal(path.join(root, 'link')).get(target.workerId));
  await writeFile(path.join(directory, target.workerId + '.json'), 'x'.repeat(9000)); await assert.rejects(journal.get(target.workerId), { code: 'BOOTSTRAP_JOURNAL' });
});

test('official SDK adapter preserves signed key evidence and sends encrypted-env-only updates with retries disabled', async t => {
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  const calls: { url: string; body: Record<string, unknown> | undefined }[] = [];
  const signed = evidence();
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input)), headers = new Headers(init?.headers);
    assert.equal(url.origin, new URL(PHALA_API_ORIGIN).origin); assert.equal(headers.get('X-Phala-Version'), PHALA_API_VERSION);
    assert.equal(headers.get('X-API-Key'), 'synthetic-test-key'); assert.equal(headers.get('X-Phala-Workspace'), 'synthetic-workspace');
    assert.equal(init?.redirect, 'manual');
    calls.push({ url: url.pathname, body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined });
    if (init?.method === 'PATCH') return Response.json({ status: 'in_progress', allowed_envs_changed: false, message: 'accepted', correlation_id: 'test' }, { status: 202 });
    return Response.json(signed);
  };
  const api = createPhalaBootstrapApi({ apiKey: 'synthetic-test-key', workspace: 'synthetic-workspace' });
  assert.deepEqual(await api.encryptionKey(target.appId, AbortSignal.timeout(1000)), signed);
  await api.updateEnvironment(target.workerId, 'abcdef', AbortSignal.timeout(1000));
  assert.equal(calls.length, 2); assert.deepEqual(calls[1]!.body, { encrypted_env: 'abcdef' });
  let failures = 0; globalThis.fetch = async () => { failures++; return Response.json({ private: 'synthetic-secret-error' }, { status: 503 }); };
  await assert.rejects(api.updateEnvironment(target.workerId, 'abcdef', AbortSignal.timeout(1000)), error => error instanceof Error && !error.message.includes('synthetic-secret-error'));
  assert.equal(failures, 1);
});

test('official management adapter permits sealed update only after completed running state', async t => {
  let state: { status: string; in_progress?: boolean } = { status: 'processing', in_progress: true };
  t.mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    assert.equal(init?.method, 'GET');
    return Response.json({ id: 'opaque-worker', vm_uuid: target.workerId, app_id: target.appId,
      compose_hash: target.composeHash, compose_file: JSON.stringify({ allowed_envs: keys }),
      name: 'synthetic-worker', resource: { memory_in_mb: 4096 }, gateway: {}, ...state });
  });
  const api = createPhalaBootstrapApi({ apiKey: 'synthetic-test-key', workspace: 'synthetic-workspace' });
  for (const candidate of [{ status: 'processing', in_progress: true }, { status: 'running', in_progress: true }, { status: 'stopped', in_progress: false }, { status: 'running' }, { status: 'running', in_progress: false }]) {
    state = candidate;
    const observed = await api.inspect(target.workerId, AbortSignal.timeout(1000));
    assert.equal(observed.readyForEnvironmentUpdate, candidate.status === 'running' && candidate.in_progress === false);
    assert.equal(observed.workerId, target.workerId);
  }
});
