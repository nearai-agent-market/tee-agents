import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { S3ClientConfig } from '@aws-sdk/client-s3';
import { createS3BackupClient, S3BackupRepository, type S3BackupClient, type S3BackupOptions } from '../../src/backup/s3.ts';
import { ResticBackups } from '../../src/backup/restic.ts';
import type { OperationGuard } from '../../src/core/contracts.ts';

const scope = { tenantId: 'tenant-a', threadId: 'thread-a' };
const prefix = 'backups/v1/tenant-a/thread-a/';
const bucket = 'synthetic-backups';
const options = (): S3BackupOptions => ({
  endpoint: 'https://storage.example.invalid:9443', bucket, prefix: 'backups/v1', region: 'us-east-1',
  environment: { AWS_ACCESS_KEY_ID: 'synthetic-access', AWS_SECRET_ACCESS_KEY: 'synthetic-secret', AWS_SESSION_TOKEN: 'synthetic-session' },
  pageSize: 2,
});
const guard = (): OperationGuard => ({ signal: new AbortController().signal, assertActive: async () => {} });
const metadata = (status = 200) => ({ $metadata: { httpStatusCode: status } });
const list = (kind: 'uploads' | 'objects' | 'versions', fields: Record<string, unknown> = {}) => ({
  ...metadata(), Prefix: prefix, ...(kind === 'uploads' ? { Bucket: bucket } : { Name: bucket }), IsTruncated: false, ...fields,
});
const gone = () => Object.assign(new Error('synthetic unavailable upload'), { name: 'NoSuchUpload', ...metadata(404) });
interface Step { command: string; output?: unknown; error?: unknown; check?: (input: Record<string, unknown>, signal: AbortSignal) => void; }
function fixture(steps: Step[], overrides: Partial<S3BackupOptions> = {}) {
  const calls: string[] = []; let config: S3ClientConfig | undefined; let destroyed = 0;
  const client: S3BackupClient = {
    send: async (command, request) => {
      calls.push(command.constructor.name);
      const step = steps.shift(); assert.ok(step, `Unexpected ${command.constructor.name}`);
      assert.equal(command.constructor.name, step.command);
      step.check?.(command.input as unknown as Record<string, unknown>, request.abortSignal);
      if (step.error) throw step.error;
      return step.output;
    },
    destroy: () => { destroyed++; },
  };
  const repository = new S3BackupRepository({ ...options(), ...overrides, createClient: value => { config = value; return client; } });
  return { repository, calls, client, config: () => config, destroyed: () => destroyed, done: () => assert.equal(steps.length, 0) };
}
const emptyScan = (): Step[] => [
  { command: 'ListMultipartUploadsCommand', output: list('uploads') },
  { command: 'ListObjectsV2Command', output: list('objects') },
  { command: 'ListObjectVersionsCommand', output: list('versions') },
];

test('S3 repository location isolates thread prefixes and snapshots trusted credential environment', async () => {
  const input = options(), repository = new S3BackupRepository(input);
  input.environment.AWS_SECRET_ACCESS_KEY = 'changed-after-construction';
  const first = await repository.location(scope);
  assert.equal(first.repository, `s3:https://storage.example.invalid:9443/${bucket}/${prefix}`);
  assert.deepEqual(first.environment, { ...options().environment, AWS_DEFAULT_REGION: 'us-east-1' });
  first.environment.AWS_SECRET_ACCESS_KEY = 'changed-after-location';
  assert.equal((await repository.location(scope)).environment.AWS_SECRET_ACCESS_KEY, 'synthetic-secret');
  assert.equal((await repository.location({ ...scope, threadId: 'thread-ab' })).repository.endsWith('/tenant-a/thread-ab/'), true);
  assert.equal((await repository.location({ ...scope, tenantId: 'tenant-b' })).repository.endsWith('/tenant-b/thread-a/'), true);
  await assert.rejects(repository.location({ ...scope, threadId: '../other' }), { code: 'INVALID_ID' });
});

test('S3 configuration rejects plaintext, credential URLs, ambiguous prefixes and ambient credentials', () => {
  for (const change of [
    { endpoint: 'http://storage.example.invalid' }, { endpoint: 'https://secret@storage.example.invalid' },
    { endpoint: 'https://storage.example.invalid/bucket' }, { endpoint: 'https://storage.example.invalid?credential=secret' },
    { endpoint: 'https://storage.example.invalid/#secret' }, { bucket: 'other/bucket' }, { bucket: 'alias--zone--x-s3' },
    { bucket: '192.168.1.1' }, { bucket: 'ab' }, { bucket: 'invalid..bucket' },
    { prefix: '' }, { prefix: '/backups' }, { prefix: 'backups/' }, { prefix: 'backups/../shared' },
    { prefix: 'backups//v1' }, { prefix: 'backups/%2f' }, { region: '' }, { region: 'us-east-1\nsecret' },
    { environment: {} }, { environment: { ...options().environment, AWS_PROFILE: 'ambient' } },
    { environment: { ...options().environment, AWS_SESSION_TOKEN: 123 } },
    { environment: { ...options().environment, AWS_SECRET_ACCESS_KEY: 'secret\nline' } },
    { pageSize: 1001 }, { maxPages: 0 }, { maxEntries: Infinity }, { timeoutMs: 0 },
  ]) assert.throws(() => new S3BackupRepository({ ...options(), ...change } as S3BackupOptions));
});

test('complete paginated purge aborts uploads and deletes exact versions plus null versions and markers', async () => {
  const a = `${prefix}data/a`, b = `${prefix}data/b`, c = `${prefix}config`;
  const entries = [{ Key: a, VersionId: 'v1' }, { Key: a, VersionId: 'v2' }, { Key: b, VersionId: 'null' }, { Key: c, VersionId: 'marker' }];
  const f = fixture([
    { command: 'ListMultipartUploadsCommand', output: list('uploads', { Uploads: [{ Key: a, UploadId: 'u1' }, { Key: a, UploadId: 'u2' }], IsTruncated: true, NextKeyMarker: a, NextUploadIdMarker: 'u2' }) },
    { command: 'ListMultipartUploadsCommand', check: input => { assert.equal(input.KeyMarker, a); assert.equal(input.UploadIdMarker, 'u2'); }, output: list('uploads', { Uploads: [{ Key: b, UploadId: 'u3' }] }) },
    { command: 'AbortMultipartUploadCommand', check: input => assert.equal(input.UploadId, 'u1'), output: metadata(204) },
    { command: 'ListPartsCommand', error: gone() },
    { command: 'AbortMultipartUploadCommand', output: metadata(204) },
    { command: 'ListPartsCommand', output: { ...metadata(), Bucket: bucket, Key: a, UploadId: 'u2', IsTruncated: false, Parts: [] } },
    { command: 'AbortMultipartUploadCommand', output: metadata(204) },
    { command: 'ListPartsCommand', error: gone() },
    { command: 'ListObjectsV2Command', output: list('objects', { Contents: [{ Key: a }, { Key: b }], IsTruncated: true, NextContinuationToken: 'next-page' }) },
    { command: 'ListObjectsV2Command', check: input => assert.equal(input.ContinuationToken, 'next-page'), output: list('objects') },
    { command: 'ListObjectVersionsCommand', output: list('versions', { Versions: entries.slice(0, 2), IsTruncated: true, NextKeyMarker: a, NextVersionIdMarker: 'v2' }) },
    { command: 'ListObjectVersionsCommand', check: input => { assert.equal(input.KeyMarker, a); assert.equal(input.VersionIdMarker, 'v2'); }, output: list('versions', { Versions: [entries[2]], DeleteMarkers: [entries[3]] }) },
    { command: 'DeleteObjectsCommand', check: input => assert.deepEqual(input.Delete, { Objects: entries.slice(0, 2), Quiet: false }), output: { ...metadata(), Deleted: entries.slice(0, 2) } },
    { command: 'DeleteObjectsCommand', check: input => assert.deepEqual(input.Delete, { Objects: entries.slice(2), Quiet: false }), output: { ...metadata(), Deleted: [entries[3], entries[2]] } },
    ...emptyScan(),
  ]);
  await f.repository.purgeAndConfirm(scope, guard()); f.done();
  assert.equal(f.destroyed(), 1);
  const config = f.config()!;
  assert.equal(config.endpoint, options().endpoint); assert.equal(config.region, 'us-east-1');
  assert.equal(config.forcePathStyle, true); assert.equal(config.followRegionRedirects, false); assert.equal(config.useDualstackEndpoint, false);
  assert.equal(config.maxAttempts, 1);
  assert.deepEqual(config.credentials, { accessKeyId: 'synthetic-access', secretAccessKey: 'synthetic-secret', sessionToken: 'synthetic-session' });
});

test('pagination, scope and response failures reject before issuing any destructive command', async () => {
  const key = `${prefix}config`;
  for (const output of [
    {}, list('uploads', { IsTruncated: 'false' }), list('uploads', { Bucket: 'other-bucket' }), list('uploads', { Prefix: 'other/' }),
    list('uploads', { CommonPrefixes: [{ Prefix: prefix }] }), list('uploads', { EncodingType: 'url' }),
    list('uploads', { Uploads: [{ Key: `${prefix}../other`, UploadId: 'x' }] }),
    list('uploads', { Uploads: [{ Key: `${prefix.slice(0, -1)}-other/config`, UploadId: 'x' }] }),
    list('uploads', { Uploads: [{ Key: key }] }),
    list('uploads', { Uploads: Array.from({ length: 3 }, (_, i) => ({ Key: key, UploadId: `u${i}` })) }),
    list('uploads', { Uploads: [{ Key: key, UploadId: 'x' }, { Key: key, UploadId: 'x' }] }),
    list('uploads', { IsTruncated: true, NextKeyMarker: key, NextUploadIdMarker: 'next' }),
    list('uploads', { IsTruncated: true, Uploads: [{ Key: key, UploadId: 'x' }] }),
  ]) {
    const f = fixture([{ command: 'ListMultipartUploadsCommand', output }]);
    await assert.rejects(f.repository.purgeAndConfirm(scope, guard()), { code: 'BACKUP_DELETE_PENDING' });
    assert.deepEqual(f.calls, ['ListMultipartUploadsCommand']); assert.equal(f.destroyed(), 1);
  }
  for (const limits of [{ maxPages: 1 }, { maxEntries: 1 }]) {
    const f = fixture([{ command: 'ListMultipartUploadsCommand', output: list('uploads', { Uploads: [{ Key: key, UploadId: 'x' }, { Key: key, UploadId: 'y' }], IsTruncated: true, NextKeyMarker: key, NextUploadIdMarker: 'y' }) }], limits);
    await assert.rejects(f.repository.purgeAndConfirm(scope, guard()), { code: 'BACKUP_DELETE_PENDING' }); assert.equal(f.calls.length, 1);
  }
  const f = fixture(['x', 'y'].map(id => ({ command: 'ListMultipartUploadsCommand', output: list('uploads', { Uploads: [{ Key: key, UploadId: id }], IsTruncated: true, NextKeyMarker: key, NextUploadIdMarker: 'repeated' }) })));
  await assert.rejects(f.repository.purgeAndConfirm(scope, guard()), { code: 'BACKUP_DELETE_PENDING' }); assert.equal(f.calls.length, 2);
});

test('partial, inconsistent and unknown delete outcomes stay pending without retry and redact errors', async () => {
  const entry = { Key: `${prefix}config`, VersionId: 'null' };
  for (const result of [
    { ...metadata(), Deleted: [], Errors: [{ Key: entry.Key, Message: 'synthetic-secret' }] },
    { ...metadata(), Deleted: [] }, { ...metadata(), Deleted: [{ ...entry, VersionId: 'wrong' }] },
    { ...metadata(), Deleted: [{ Key: entry.Key }] },
    new Error('synthetic-secret access token and confidential backend error'),
  ]) {
    const f = fixture([
      { command: 'ListMultipartUploadsCommand', output: list('uploads') },
      { command: 'ListObjectsV2Command', output: list('objects', { Contents: [{ Key: entry.Key }] }) },
      { command: 'ListObjectVersionsCommand', output: list('versions', { Versions: [entry] }) },
      { command: 'DeleteObjectsCommand', ...(result instanceof Error ? { error: result } : { output: result }) },
    ]);
    await assert.rejects(f.repository.purgeAndConfirm(scope, guard()), error => {
      assert.equal((error as { code: string }).code, 'BACKUP_DELETE_PENDING');
      assert.equal(String(error).includes('synthetic-secret'), false); assert.equal((error as Error).cause, undefined); return true;
    });
    assert.equal(f.calls.filter(call => call === 'DeleteObjectsCommand').length, 1); f.done();
  }
});

test('unfinished parts, unsupported version APIs and uncovered current keys never confirm deletion', async () => {
  const key = `${prefix}config`;
  const parts = fixture([
    { command: 'ListMultipartUploadsCommand', output: list('uploads', { Uploads: [{ Key: key, UploadId: 'u1' }] }) },
    { command: 'AbortMultipartUploadCommand', output: metadata(204) },
    { command: 'ListPartsCommand', output: { ...metadata(), Bucket: bucket, Key: key, UploadId: 'u1', IsTruncated: false, Parts: [{ PartNumber: 1 }] } },
  ]);
  await assert.rejects(parts.repository.purgeAndConfirm(scope, guard()), { code: 'BACKUP_DELETE_PENDING' }); parts.done();
  for (const last of [{ output: list('versions') }, { error: Object.assign(new Error('NotImplemented'), metadata(501)) }]) {
    const f = fixture([
      { command: 'ListMultipartUploadsCommand', output: list('uploads') },
      { command: 'ListObjectsV2Command', output: list('objects', { Contents: [{ Key: key }] }) },
      { command: 'ListObjectVersionsCommand', ...last },
    ]);
    await assert.rejects(f.repository.purgeAndConfirm(scope, guard()), { code: 'BACKUP_DELETE_PENDING' }); f.done();
  }
});

test('confirmation starts at the beginning and detects any retained category', async () => {
  for (const [index, response] of [
    [0, list('uploads', { Uploads: [{ Key: `${prefix}data`, UploadId: 'late' }] })],
    [1, list('objects', { Contents: [{ Key: `${prefix}config` }] })],
    [2, list('versions', { DeleteMarkers: [{ Key: `${prefix}config`, VersionId: 'retained' }] })],
  ] as const) {
    const final = emptyScan().slice(0, index + 1); final[index]!.output = response;
    final[index]!.check = input => { assert.equal(input.ContinuationToken, undefined); assert.equal(input.KeyMarker, undefined); assert.equal(input.VersionIdMarker, undefined); };
    const f = fixture([...emptyScan(), ...final]);
    await assert.rejects(f.repository.purgeAndConfirm(scope, guard()), { code: 'BACKUP_DELETE_PENDING' }); f.done();
  }
});

test('revocation after a listing and after final confirmation prevents mutation or completion', async () => {
  let active = true;
  const protectedGuard = { ...guard(), assertActive: async () => { assert.ok(active); } };
  const f = fixture([{ command: 'ListMultipartUploadsCommand', check: () => { active = false; }, output: list('uploads') }]);
  await assert.rejects(f.repository.purgeAndConfirm(scope, protectedGuard), { code: 'BACKUP_DELETE_PENDING' }); assert.equal(f.calls.length, 1);
  active = true;
  const steps = [...emptyScan(), ...emptyScan()]; steps.at(-1)!.check = () => { active = false; };
  const final = fixture(steps);
  await assert.rejects(final.repository.purgeAndConfirm(scope, protectedGuard), { code: 'BACKUP_DELETE_PENDING' }); final.done();
});

test('cancellation and deadlines bound both transport and stalled authorization without retry', async () => {
  for (const stalled of ['guard', 'transport']) {
    let calls = 0, destroyed = 0;
    const controller = new AbortController();
    const repository = new S3BackupRepository({ ...options(), timeoutMs: 20, createClient: () => ({
      send: async () => { calls++; return new Promise(() => {}); }, destroy: () => { destroyed++; },
    }) });
    const operation = repository.purgeAndConfirm(scope, { signal: controller.signal, assertActive: async () => { if (stalled === 'guard') await new Promise(() => {}); } });
    await Promise.all([assert.rejects(operation, { code: 'BACKUP_DELETE_PENDING' }), delay(35)]);
    assert.equal(calls, stalled === 'guard' ? 0 : 1); assert.equal(destroyed, calls);
  }
  const controller = new AbortController(); controller.abort(new Error('private cancellation reason'));
  const f = fixture([]);
  await assert.rejects(f.repository.purgeAndConfirm(scope, { ...guard(), signal: controller.signal }), { code: 'BACKUP_DELETE_PENDING' });
  assert.equal(f.calls.length, 0); assert.equal(f.config(), undefined);
});

test('official SDK serializes fixed path-style HTTPS with explicit credentials and never retries a 503', async () => {
  let requests = 0;
  const repository = new S3BackupRepository({ ...options(), createClient: config => createS3BackupClient({ ...config, requestHandler: {
    handle: async (request: { protocol: string; hostname: string; port?: number; path: string; query?: Record<string, unknown>; headers: Record<string, string> }) => {
      requests++;
      assert.equal(request.protocol, 'https:'); assert.equal(request.hostname, 'storage.example.invalid'); assert.equal(request.port, 9443);
      assert.equal(request.path, `/${bucket}/`); assert.equal(request.query?.prefix, prefix);
      assert.ok(request.headers.authorization?.includes('Credential=synthetic-access/'));
      assert.equal(request.headers['x-amz-security-token'], 'synthetic-session');
      return { response: { statusCode: 503, headers: {}, body: Readable.from([Buffer.from('<Error><Code>ServiceUnavailable</Code><Message>synthetic-secret</Message></Error>')]) } };
    }, destroy: () => {},
  } }) });
  await assert.rejects(repository.purgeAndConfirm(scope, guard()), { code: 'BACKUP_DELETE_PENDING' }); assert.equal(requests, 1);
});

test('official SDK response input is capped before XML deserialization', async () => {
  let requests = 0, bytes = 0, closed = false;
  const repository = new S3BackupRepository({ ...options(), createClient: config => createS3BackupClient({ ...config, requestHandler: {
    handle: async () => {
      requests++;
      const body = Readable.from((async function* () {
        try { for (let i = 0; i < 20; i++) { bytes += 1024 * 1024; yield Buffer.alloc(1024 * 1024, 'x'); } }
        finally { closed = true; }
      })());
      return { response: { statusCode: 200, headers: {}, body } };
    }, destroy: () => {},
  } }) });
  await assert.rejects(repository.purgeAndConfirm(scope, guard()), { code: 'BACKUP_DELETE_PENDING' });
  assert.equal(requests, 1); assert.equal(closed, true); assert.ok(bytes < 20 * 1024 * 1024);
});

test('official SDK completes a local XML contract round trip with an explicit null version and no marker creation', async () => {
  let removed = false, requests = 0;
  const key = `${prefix}config`;
  const repository = new S3BackupRepository({ ...options(), createClient: config => createS3BackupClient({ ...config, requestHandler: {
    handle: async (request: { method: string; query?: Record<string, unknown>; body?: unknown }) => {
      requests++;
      const query = request.query ?? {}; let xml: string;
      if ('uploads' in query) xml = `<ListMultipartUploadsResult><Bucket>${bucket}</Bucket><Prefix>${prefix}</Prefix><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>`;
      else if ('list-type' in query) xml = `<ListBucketResult><Name>${bucket}</Name><Prefix>${prefix}</Prefix><IsTruncated>false</IsTruncated>${removed ? '' : `<Contents><Key>${key}</Key></Contents>`}</ListBucketResult>`;
      else if ('versions' in query) xml = `<ListVersionsResult><Name>${bucket}</Name><Prefix>${prefix}</Prefix><IsTruncated>false</IsTruncated>${removed ? '' : `<Version><Key>${key}</Key><VersionId>null</VersionId></Version>`}</ListVersionsResult>`;
      else {
        assert.ok('delete' in query); assert.equal(request.method, 'POST'); assert.equal(removed, false);
        assert.match(String(request.body), /<VersionId>null<\/VersionId>/);
        assert.match(String(request.body), /<Quiet>false<\/Quiet>/);
        removed = true; xml = `<DeleteResult><Deleted><Key>${key}</Key><VersionId>null</VersionId></Deleted></DeleteResult>`;
      }
      return { response: { statusCode: 200, headers: {}, body: Readable.from([Buffer.from(xml)]) } };
    }, destroy: () => {},
  } }) });
  await repository.purgeAndConfirm(scope, guard()); assert.equal(removed, true); assert.equal(requests, 7);
});

test('restic passes its bounded terminal guard to S3 and keeps credentials out of command arguments', async () => {
  let commands = 0, purge = 0; const f = fixture([...emptyScan(), ...emptyScan()]);
  const repository = {
    location: f.repository.location.bind(f.repository),
    purgeAndConfirm: async (value: typeof scope, operationGuard: OperationGuard) => {
      purge++; assert.notEqual(operationGuard.signal, outer.signal); await operationGuard.assertActive();
      await f.repository.purgeAndConfirm(value, operationGuard);
    },
  };
  const outer = guard();
  const backups = new ResticBackups({ repository, keys: { password: async () => 'synthetic-backup-password-long-enough-for-fixture' }, runner: async (args, environment) => {
    commands++; assert.ok(args.includes('s3.bucket-lookup=path')); assert.ok(args.includes('s3.disable-dualstack=true'));
    for (const secret of ['synthetic-access', 'synthetic-secret', 'synthetic-session']) assert.equal(args.join(' ').includes(secret), false);
    assert.equal(environment.AWS_SECRET_ACCESS_KEY, 'synthetic-secret'); assert.ok(environment.RESTIC_REPOSITORY?.startsWith('s3:https://'));
    return { code: 10, output: '' };
  } });
  await backups.removeThread(scope, outer); assert.equal(commands, 1); assert.equal(purge, 1); f.done();
});


test('documented delete-marker acknowledgments require the exact previously listed marker version', async () => {
  const entry = { Key: `${prefix}config`, VersionId: 'marker-version' };
  for (const response of [
    { Key: entry.Key, DeleteMarker: true, DeleteMarkerVersionId: entry.VersionId },
    { ...entry, DeleteMarker: true, DeleteMarkerVersionId: entry.VersionId },
  ]) {
    const f = fixture([
      { command: 'ListMultipartUploadsCommand', output: list('uploads') },
      { command: 'ListObjectsV2Command', output: list('objects') },
      { command: 'ListObjectVersionsCommand', output: list('versions', { DeleteMarkers: [entry] }) },
      { command: 'DeleteObjectsCommand', output: { ...metadata(), Deleted: [response] } }, ...emptyScan(),
    ]);
    await f.repository.purgeAndConfirm(scope, guard()); f.done();
  }
  for (const [marker, response] of [
    [true, { ...entry, DeleteMarker: true, DeleteMarkerVersionId: 'another-version' }],
    [true, { Key: entry.Key, DeleteMarkerVersionId: entry.VersionId }],
    [true, { Key: entry.Key, DeleteMarker: false, DeleteMarkerVersionId: entry.VersionId }],
    [true, { Key: entry.Key, DeleteMarker: true, DeleteMarkerVersionId: '' }],
    [false, { Key: entry.Key, DeleteMarker: true, DeleteMarkerVersionId: entry.VersionId }],
  ] as const) {
    const f = fixture([
      { command: 'ListMultipartUploadsCommand', output: list('uploads') },
      { command: 'ListObjectsV2Command', output: list('objects') },
      { command: 'ListObjectVersionsCommand', output: list('versions', { [marker ? 'DeleteMarkers' : 'Versions']: [entry] }) },
      { command: 'DeleteObjectsCommand', output: { ...metadata(), Deleted: [response] } },
    ]);
    await assert.rejects(f.repository.purgeAndConfirm(scope, guard()), { code: 'BACKUP_DELETE_PENDING' }); f.done();
  }
});
