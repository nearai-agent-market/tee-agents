import {
  S3Client, AbortMultipartUploadCommand, DeleteObjectsCommand, ListMultipartUploadsCommand,
  ListObjectsV2Command, ListObjectVersionsCommand, ListPartsCommand,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import type { OperationGuard, ThreadScope } from '../core/contracts.ts';
import { invariant, PlatformError } from '../core/errors.ts';
import { identifier } from '../core/validate.ts';
import type { BackupRepository } from './restic.ts';

export interface S3BackupEnvironment {
  AWS_ACCESS_KEY_ID: string;
  AWS_SECRET_ACCESS_KEY: string;
  AWS_SESSION_TOKEN?: string;
}
type Command = AbortMultipartUploadCommand | DeleteObjectsCommand | ListMultipartUploadsCommand
  | ListObjectsV2Command | ListObjectVersionsCommand | ListPartsCommand;
/** Trusted integration seam. Production uses the official SDK, never a tenant-supplied transport. */
export interface S3BackupClient {
  send(command: Command, options: { abortSignal: AbortSignal }): Promise<unknown>;
  destroy(): void;
}
export interface S3BackupOptions {
  endpoint: string;
  bucket: string;
  prefix: string;
  region: string;
  /** Explicit trusted environment snapshot; no ambient profile/metadata credential lookup. */
  environment: S3BackupEnvironment;
  timeoutMs?: number;
  pageSize?: number;
  /** Per listing, including all pages before mutations begin. */
  maxPages?: number;
  maxEntries?: number;
  createClient?: (options: S3ClientConfig) => S3BackupClient;
}
type Row = Record<string, unknown>;
type Entry = { Key: string; VersionId?: string; UploadId?: string };
type Listing = 'objects' | 'versions' | 'uploads';

function object(value: unknown): value is Row { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function pending(): PlatformError { return new PlatformError('BACKUP_DELETE_PENDING', 'Complete backup removal is not confirmed.', 503); }
function check(condition: unknown): asserts condition { if (!condition) throw pending(); }
function bounded(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= maximum && !/[\x00-\x1f\x7f]/.test(value);
}
function identity(entry: Entry): string { return JSON.stringify([entry.Key, entry.VersionId ?? null, entry.UploadId ?? null]); }

/** Official transport/signing, with bounded XML input before SDK deserialization. */
export function createS3BackupClient(options: S3ClientConfig): S3BackupClient {
  const client = new S3Client(options);
  client.middlewareStack.add(next => async args => {
    const result = await next(args);
    check(object(result.response) && result.response.body instanceof Readable);
    const source = result.response.body;
    result.response.body = Readable.from((async function* () {
      let bytes = 0;
      try {
        for await (const chunk of source) {
          check(chunk instanceof Uint8Array);
          bytes += chunk.byteLength; check(bytes <= 8 * 1024 * 1024);
          yield chunk;
        }
      } finally { source.destroy(); }
    })());
    return result;
  }, { name: 'boundedBackupResponse', step: 'deserialize', priority: 'low' });
  return client;
}

function within<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(pending());
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

/**
 * One encrypted restic repository per thread on a general-purpose S3 bucket.
 * The terminal guard and owning ResticBackups lock must fence all writers first.
 * There are no mutation retries: interrupted/partial outcomes remain pending.
 */
export class S3BackupRepository implements BackupRepository {
  private readonly endpoint: string;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly region: string;
  private readonly environment: S3BackupEnvironment;
  private readonly timeoutMs: number;
  private readonly pageSize: number;
  private readonly maxPages: number;
  private readonly maxEntries: number;
  private readonly createClient: (options: S3ClientConfig) => S3BackupClient;

  constructor(options: S3BackupOptions) {
    let url: URL;
    try { url = new URL(options.endpoint); } catch { throw new PlatformError('BACKUP_REPOSITORY', 'Invalid S3 repository configuration.'); }
    invariant(url.protocol === 'https:' && url.username === '' && url.password === '' && url.search === '' && url.hash === ''
      && url.pathname === '/' && (options.endpoint === url.origin || options.endpoint === `${url.origin}/`), 'BACKUP_REPOSITORY', 'Use an explicit HTTPS S3 origin without credentials or paths.');
    invariant(typeof options.bucket === 'string' && /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(options.bucket)
      && !options.bucket.includes('..') && !options.bucket.includes('.-') && !options.bucket.includes('-.')
      && !/^\d+\.\d+\.\d+\.\d+$/.test(options.bucket) && !/(?:--x-s3|--ol-s3|-s3alias)$/.test(options.bucket), 'BACKUP_REPOSITORY', 'A general-purpose S3 bucket is required.');
    invariant(typeof options.prefix === 'string' && options.prefix.length <= 512
      && options.prefix.split('/').every(part => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(part)), 'BACKUP_REPOSITORY', 'An explicit isolated backup prefix is required.');
    invariant(typeof options.region === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(options.region), 'BACKUP_REPOSITORY', 'An explicit S3 region is required.');
    const env = options.environment;
    invariant(object(env) && Object.keys(env).every(key => ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'].includes(key))
      && [env.AWS_ACCESS_KEY_ID, env.AWS_SECRET_ACCESS_KEY].every(value => typeof value === 'string' && /^[\x21-\x7e]{1,4096}$/.test(value))
      && (env.AWS_SESSION_TOKEN === undefined || (typeof env.AWS_SESSION_TOKEN === 'string' && /^[\x21-\x7e]{1,16384}$/.test(env.AWS_SESSION_TOKEN))), 'BACKUP_ENVIRONMENT', 'Explicit trusted S3 credentials are required.');
    this.endpoint = url.origin; this.bucket = options.bucket; this.prefix = options.prefix; this.region = options.region;
    this.environment = Object.freeze({ ...env });
    this.timeoutMs = options.timeoutMs ?? 300_000; this.pageSize = options.pageSize ?? 1000;
    this.maxPages = options.maxPages ?? 100; this.maxEntries = options.maxEntries ?? 10_000;
    invariant([[this.timeoutMs, 3_600_000], [this.pageSize, 1000], [this.maxPages, 10_000], [this.maxEntries, 100_000]]
      .every(([value, maximum]) => Number.isSafeInteger(value) && value! > 0 && value! <= maximum!), 'BACKUP_LIMIT', 'Invalid S3 backup limits.');
    this.createClient = options.createClient ?? createS3BackupClient;
  }

  private threadPrefix(scope: ThreadScope): string { return `${this.prefix}/${identifier(scope.tenantId)}/${identifier(scope.threadId)}/`; }
  async location(scope: ThreadScope): Promise<{ repository: string; environment: Record<string, string> }> {
    return {
      repository: `s3:${this.endpoint}/${this.bucket}/${this.threadPrefix(scope)}`,
      environment: { ...this.environment, AWS_DEFAULT_REGION: this.region },
    };
  }

  async purgeAndConfirm(scope: ThreadScope, deletionGuard: OperationGuard): Promise<void> {
    const prefix = this.threadPrefix(scope);
    const signal = AbortSignal.any([deletionGuard.signal, AbortSignal.timeout(this.timeoutMs)]);
    const fence = async () => { signal.throwIfAborted(); await within(deletionGuard.assertActive(), signal); signal.throwIfAborted(); };
    let client: S3BackupClient | undefined;
    try {
      await fence();
      client = this.createClient({
        endpoint: this.endpoint, region: this.region, forcePathStyle: true, followRegionRedirects: false,
        useAccelerateEndpoint: false, useDualstackEndpoint: false, useFipsEndpoint: false, maxAttempts: 1,
        credentials: { accessKeyId: this.environment.AWS_ACCESS_KEY_ID, secretAccessKey: this.environment.AWS_SECRET_ACCESS_KEY,
          ...(this.environment.AWS_SESSION_TOKEN === undefined ? {} : { sessionToken: this.environment.AWS_SESSION_TOKEN }) },
        requestHandler: { connectionTimeout: Math.min(this.timeoutMs, 10_000), requestTimeout: this.timeoutMs, throwOnRequestTimeout: true },
      });
      const request = async (command: Command, missingUpload = false): Promise<Row | undefined> => {
        await fence();
        let output: unknown;
        try { output = await within(client!.send(command, { abortSignal: signal }), signal); }
        catch (error) {
          await fence();
          if (missingUpload && object(error) && error.name === 'NoSuchUpload' && object(error.$metadata) && error.$metadata.httpStatusCode === 404) return undefined;
          throw pending();
        }
        await fence();
        check(object(output) && object(output.$metadata) && output.$metadata.httpStatusCode === (command instanceof AbortMultipartUploadCommand ? 204 : 200));
        return output;
      };
      const validKey = (key: unknown): key is string => bounded(key, 1024) && key.startsWith(prefix)
        && !key.includes('\\') && key.split('/').every(part => part !== '.' && part !== '..');
      const rows = (value: unknown): Row[] => {
        if (value === undefined) return [];
        check(Array.isArray(value) && value.length <= this.pageSize && value.every(object)); return value;
      };

      const deleteMarkers = new Set<string>();
      const list = async (kind: Listing, confirmEmpty = false): Promise<Entry[]> => {
        const entries: Entry[] = [], identities = new Set<string>(), cursors = new Set<string>();
        let cursor: Row = {};
        for (let page = 0; page < this.maxPages; page++) {
          const common = { Bucket: this.bucket, Prefix: prefix };
          const command = kind === 'objects' ? new ListObjectsV2Command({ ...common, MaxKeys: this.pageSize, ...cursor })
            : kind === 'versions' ? new ListObjectVersionsCommand({ ...common, MaxKeys: this.pageSize, ...cursor })
              : new ListMultipartUploadsCommand({ ...common, MaxUploads: this.pageSize, ...cursor });
          const output = (await request(command))!;
          check(output.Prefix === prefix && (kind === 'uploads' ? output.Bucket : output.Name) === this.bucket
            && typeof output.IsTruncated === 'boolean' && rows(output.CommonPrefixes).length === 0
            && (output.Delimiter === undefined || output.Delimiter === '') && output.EncodingType === undefined);
          const pageRows = kind === 'objects' ? rows(output.Contents) : kind === 'versions' ? [...rows(output.Versions), ...rows(output.DeleteMarkers)] : rows(output.Uploads);
          check(pageRows.length <= this.pageSize);
          for (const row of pageRows) {
            check(validKey(row.Key));
            const entry: Entry = { Key: row.Key };
            if (kind === 'versions') { check(bounded(row.VersionId, 4096)); entry.VersionId = row.VersionId; }
            if (kind === 'uploads') { check(bounded(row.UploadId, 4096)); entry.UploadId = row.UploadId; }
            const id = identity(entry); check(!identities.has(id) && entries.length < this.maxEntries);
            if (kind === 'versions' && (output.DeleteMarkers as Row[] | undefined)?.includes(row)) deleteMarkers.add(id);
            identities.add(id); entries.push(entry);
          }
          if (confirmEmpty) check(entries.length === 0 && output.IsTruncated === false);
          if (!output.IsTruncated) return entries;
          check(pageRows.length > 0);
          if (kind === 'objects') {
            check(bounded(output.NextContinuationToken, 16_384)); cursor = { ContinuationToken: output.NextContinuationToken };
          } else {
            check(validKey(output.NextKeyMarker));
            const marker = kind === 'versions' ? 'NextVersionIdMarker' : 'NextUploadIdMarker';
            check(bounded(output[marker], 4096));
            cursor = { KeyMarker: output.NextKeyMarker, [kind === 'versions' ? 'VersionIdMarker' : 'UploadIdMarker']: output[marker] };
          }
          const next = JSON.stringify(cursor); check(!cursors.has(next)); cursors.add(next);
        }
        throw pending();
      };

      // List before mutating so removing a key/version cannot invalidate its page marker.
      for (const upload of await list('uploads')) {
        const input = { Bucket: this.bucket, Key: upload.Key, UploadId: upload.UploadId! };
        await request(new AbortMultipartUploadCommand(input), true);
        const parts = await request(new ListPartsCommand({ ...input, MaxParts: 1 }), true);
        if (parts) check(parts.Bucket === this.bucket && parts.Key === upload.Key && parts.UploadId === upload.UploadId
          && parts.IsTruncated === false && rows(parts.Parts).length === 0);
      }
      const remove = async (entries: Entry[]) => {
        for (let offset = 0; offset < entries.length; offset += this.pageSize) {
          const batch = entries.slice(offset, offset + this.pageSize);
          const response = (await request(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: batch, Quiet: false } })))!;
          check(rows(response.Errors).length === 0);
          const deleted = rows(response.Deleted), expected = new Set(batch.map(identity));
          check(deleted.length === batch.length);
          for (const row of deleted) {
            check(validKey(row.Key) && (row.VersionId === undefined || bounded(row.VersionId, 4096)));
            check(row.DeleteMarker === undefined || typeof row.DeleteMarker === 'boolean');
            // AWS permits DeleteMarkerVersionId to identify an explicitly deleted
            // marker; VersionId itself is optional. Only accept that spelling for
            // a marker already observed in our complete immutable listing.
            let versionId = row.VersionId;
            if (row.DeleteMarkerVersionId !== undefined) {
              check(row.DeleteMarker === true && bounded(row.DeleteMarkerVersionId, 4096)
                && (versionId === undefined || versionId === row.DeleteMarkerVersionId));
              versionId = row.DeleteMarkerVersionId;
            }
            check(bounded(versionId, 4096));
            const id = identity({ Key: row.Key, VersionId: versionId });
            if (row.DeleteMarker === true) check(deleteMarkers.has(id));
            check(expected.delete(id));
          }
          check(expected.size === 0);
        }
      };
      const current = await list('objects'), versions = await list('versions');
      const versionKeys = new Set(versions.map(entry => entry.Key));
      check(current.every(entry => versionKeys.has(entry.Key)));
      // Even unversioned objects have literal VersionId "null". Never perform a
      // key-only delete: it can create a marker after an uncertain request ends.
      await remove(versions);
      await list('uploads', true); await list('objects', true); await list('versions', true);
      await fence();
    } catch { throw pending(); }
    finally { try { client?.destroy(); } catch { throw pending(); } }
  }
}
