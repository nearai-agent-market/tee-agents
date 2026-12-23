/** Opt-in real local SeaweedFS + restic check. No cloud account or inference calls. */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { resolve, join } from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { setTimeout as sleep } from 'node:timers/promises';
import { parse, stringify } from 'yaml';
import { S3Client, type GetObjectCommandOutput, HeadBucketCommand, CreateBucketCommand, GetBucketVersioningCommand, PutBucketVersioningCommand, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, CreateMultipartUploadCommand, UploadPartCommand, ListObjectsV2Command, ListObjectVersionsCommand, ListMultipartUploadsCommand } from '@aws-sdk/client-s3';
import { renderBackupStoreCompose, BACKUP_STORE_IMAGE } from '../../src/backup/deployment.ts';
import { S3BackupRepository, createS3BackupClient } from '../../src/backup/s3.ts';
import { ResticBackups, type BackupRepository } from '../../src/backup/restic.ts';
import type { OperationGuard } from '../../src/core/contracts.ts';

await mkdir(resolve('.research/backup-service'), { recursive: true, mode: 0o700 });
const root = await mkdtemp(resolve('.research/backup-service/local-'));
const project = 'tee-backup-' + randomBytes(8).toString('hex');
const credentials = { AWS_ACCESS_KEY_ID: randomBytes(20).toString('hex'), AWS_SECRET_ACCESS_KEY: randomBytes(32).toString('hex') };
const bucket = 'tee-agents-test-' + randomBytes(12).toString('hex');
const environment = { ...process.env, ...credentials, S3_BUCKET: bucket, TEE_BOOTSTRAP_ID: randomUUID() };
const compose = parse(renderBackupStoreCompose().dockerCompose);
compose.services.backup.ports = [{ target: 8333, published: '0', host_ip: '127.0.0.1', protocol: 'tcp' }];
compose.services.backup.volumes[0].source = join(root, 'data');
const composeFile = join(root, 'compose.yaml');
await mkdir(join(root, 'data'), { mode: 0o700 }); await writeFile(composeFile, stringify(compose), { mode: 0o600 });
async function docker(args: string[]) {
  return new Promise<string>((resolveResult, reject) => {
    const child = spawn('docker', ['compose', '-p', project, '-f', composeFile, ...args], { env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = '';
    child.stdout.on('data', chunk => { output += String(chunk); }); child.stderr.on('data', chunk => { errors += String(chunk); });
    child.once('error', reject); child.once('close', code => code === 0 ? resolveResult(output) : reject(new Error('Local Docker operation failed: ' + errors.slice(0, 1000))));
  });
}
let server: https.Server | undefined, client: S3Client | undefined;
const guard = (): OperationGuard => ({ signal: AbortSignal.timeout(180_000), assertActive: async () => {} });
try {
  await docker(['up', '-d', '--pull', 'never']);
  const address = (await docker(['port', 'backup', '8333'])).trim();
  assert.match(address, /^127\.0\.0\.1:[0-9]+$/);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(root, 'tls.key'), '-out', join(root, 'tls.pem')], { stdio: 'ignore' });
  const cert = await readFile(join(root, 'tls.pem'), 'utf8'); setDefaultCACertificates([...getCACertificates('default'), cert]);
  server = https.createServer({ cert, key: await readFile(join(root, 'tls.key')) }, (request, response) => {
    const upstream = http.request('http://' + address + request.url, { method: request.method, headers: request.headers }, incoming => {
      response.writeHead(incoming.statusCode!, incoming.headers); incoming.pipe(response);
    });
    upstream.on('error', () => response.destroy()); request.on('aborted', () => upstream.destroy()); request.pipe(upstream);
  });
  await new Promise<void>(resolveResult => server!.listen(0, '127.0.0.1', resolveResult));
  const bound = server.address(); assert(bound && typeof bound !== 'string');
  const endpoint = `https://127.0.0.1:${bound.port}`;
  client = new S3Client({ endpoint, region: 'us-east-1', credentials: { accessKeyId: credentials.AWS_ACCESS_KEY_ID, secretAccessKey: credentials.AWS_SECRET_ACCESS_KEY }, forcePathStyle: true, maxAttempts: 1 });
  let ready = false;
  for (let count = 0; count < 60; count++) {
    try { await client.send(new HeadBucketCommand({ Bucket: bucket }), { abortSignal: AbortSignal.timeout(1000) }); ready = true; break; }
    catch { await sleep(500); }
  }
  assert(ready, 'Owned bucket must become available using sealed credentials.');
  const anonymous = await new Promise<number>(resolveResult => https.get(endpoint + '/' + bucket, response => { response.resume(); resolveResult(response.statusCode!); }).on('error', () => resolveResult(0)));
  assert.equal(anonymous, 403, 'Anonymous bucket access must fail.');
  await assert.rejects(client.send(new CreateBucketCommand({ Bucket: 'tee-agents-test-foreign' })), error => !!error && typeof error === 'object' && '$metadata' in error && (error.$metadata as { httpStatusCode: number }).httpStatusCode === 403);
  await client.send(new PutBucketVersioningCommand({ Bucket: bucket, VersioningConfiguration: { Status: 'Enabled' } }));
  assert.equal((await client.send(new GetBucketVersioningCommand({ Bucket: bucket }))).Status, 'Enabled');
  const scope = { tenantId: 'local-tenant', threadId: 'local-thread' }, prefix = 'test/v1', threadPrefix = `${prefix}/${scope.tenantId}/${scope.threadId}/`;
  const repository = new S3BackupRepository({ endpoint, region: 'us-east-1', bucket, prefix, environment: credentials, pageSize: 2, maxPages: 100, timeoutMs: 180_000, createClient: options => { const native = createS3BackupClient(options); return { destroy: () => native.destroy(), send: async (command, options) => { try { const result = await native.send(command, options); await appendFile(join(root, 'purge-trace.jsonl'), JSON.stringify({ operation: command.constructor.name, input: command.input, result }) + '\n'); return result; } catch (error) { await appendFile(join(root, 'purge-trace.jsonl'), JSON.stringify({ operation: command.constructor.name, error: error instanceof Error ? error.name : 'unknown' }) + '\n'); throw error; } } }; } });
  // Trust only this generated fixture CA, also for the actual restic subprocess.
  const trustedFixture: BackupRepository = { location: async scope => { const target = await repository.location(scope); return { ...target, environment: { ...target.environment, RESTIC_CACERT: join(root, 'tls.pem') } }; }, purgeAndConfirm: (scope, guard) => repository.purgeAndConfirm(scope, guard) };
  const backups = new ResticBackups({ repository: trustedFixture, keys: { password: async () => password }, binary: resolve('.tools/bin/restic'), timeoutMs: 180_000 });
  const password = randomBytes(32).toString('hex'), phrase = 'private-local-checkpoint-' + randomBytes(24).toString('hex');
  const source = join(root, 'primary'); await mkdir(source); await writeFile(join(source, 'state.txt'), phrase);
  const receipt = await backups.save(scope, source, guard());
  const objects = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: threadPrefix, MaxKeys: 1000 }));
  assert.equal(objects.IsTruncated, false); assert((objects.Contents?.length ?? 0) > 0);
  for (const object of objects.Contents ?? []) {
    const item: GetObjectCommandOutput = await client.send(new GetObjectCommand({ Bucket: bucket, Key: object.Key! }));
    assert.equal(Buffer.from(await item.Body!.transformToByteArray()).includes(Buffer.from(phrase)), false, 'Object store must contain restic ciphertext.');
  }
  await rm(source, { recursive: true });
  const restored = join(root, 'fresh-control'); await backups.restore(scope, receipt, restored, guard());
  assert.equal(await readFile(join(restored, 'state.txt'), 'utf8'), phrase);
  const nonceKey = threadPrefix + 'probe-nonce', nonce = randomBytes(32).toString('hex');
  await client.send(new PutObjectCommand({ Bucket: bucket, Key: nonceKey, Body: nonce }));
  assert.equal(await (await client.send(new GetObjectCommand({ Bucket: bucket, Key: nonceKey }))).Body!.transformToString(), nonce);
  await client.send(new PutObjectCommand({ Bucket: bucket, Key: nonceKey, Body: 'new-version' }));
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: nonceKey }));
  const before = await client.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: nonceKey }));
  assert.equal(before.Versions?.length, 2); assert.equal(before.DeleteMarkers?.length, 1);
  const upload = await client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: threadPrefix + 'unfinished' })); assert(upload.UploadId);
  await client.send(new UploadPartCommand({ Bucket: bucket, Key: threadPrefix + 'unfinished', UploadId: upload.UploadId, PartNumber: 1, Body: Buffer.alloc(5 * 1024 * 1024, 17) }));
  await backups.removeThread(scope, guard());
  const [current, versions, uploads] = await Promise.all([
    client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: threadPrefix })),
    client.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: threadPrefix })),
    client.send(new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: threadPrefix })),
  ]);
  assert.equal(current.Contents?.length ?? 0, 0); assert.equal(versions.Versions?.length ?? 0, 0); assert.equal(versions.DeleteMarkers?.length ?? 0, 0); assert.equal(uploads.Uploads?.length ?? 0, 0);
  await writeFile(join(root, 'result.json'), JSON.stringify({ localOnly: true, image: BACKUP_STORE_IMAGE, authenticatedBucket: true, anonymousDenied: true, foreignBucketDenied: true, resticCiphertext: true, primaryLossRestore: true, versionsAndDeleteMarkersPurged: true, multipartPurged: true, cloudReadiness: false }, null, 2));
  console.log('PASS: actual local SeaweedFS/restic HTTPS backup, primary-loss restore, version/delete-marker and multipart purge.');
} finally {
  client?.destroy(); server?.closeAllConnections(); if (server) await new Promise<void>(resolveResult => server!.close(() => resolveResult()));
  await docker(['down', '--timeout', '10', '--volumes']);
  // Remove only this fixture's disposable data and generated TLS key; retain result/Compose metadata.
  await rm(join(root, 'data'), { recursive: true, force: true }); await rm(join(root, 'tls.key'), { force: true });
}
