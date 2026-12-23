# Encrypted checkpoint backup

`ResticBackups` owns per-thread serialization, resource admission, restic execution and backup receipts. Restic performs encryption; a receipt is committed only after backup and repository check succeed. `DirectoryBackupRepository` supports an independent durable mounted filesystem. `S3BackupRepository` supports an explicitly configured general-purpose S3 bucket using the pinned official AWS SDK for deletion and restic for encrypted backup/restore.

One operation deadline includes queueing, key lookup and every restic command.
Its fixed diagnostic code identifies the stage that was pending, for example
`BACKUP_QUEUE_TIMEOUT`, `BACKUP_KEY_TIMEOUT`, `BACKUP_INIT_TIMEOUT`,
`BACKUP_SAVE_TIMEOUT` or `BACKUP_CHECK_TIMEOUT`. External cancellation remains
`BACKUP_CANCELLED`. These codes contain no command output, repository path or
credential. A timeout does not release an executor slot until underlying work
settles, authorize a retry, or permit deleting a worker without a committed
checkpoint.

```ts
const repository = new S3BackupRepository({
  endpoint: 'https://reviewed-object-storage.example',
  region: 'us-east-1',
  bucket: 'reviewed-backup-bucket',
  prefix: 'tee-agents/v1',
  environment: trustedS3Environment,
  timeoutMs: 300_000,
  pageSize: 1000,
  maxPages: 100,
  maxEntries: 10_000,
});
```

These are configuration placeholders. `trustedS3Environment` contains exactly `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and, when needed, `AWS_SESSION_TOKEN`, supplied by the trusted control service. Construction validates and snapshots these values without making a network request. No ambient AWS profile, instance metadata or credential chain is used. Secrets stay out of URLs, process arguments and errors. The location is `s3:https://endpoint/bucket/prefix/tenant/thread/`; restic receives it and the credentials through environment variables. Both clients use the explicit endpoint, path-style bucket addressing and disabled dual-stack rewriting, with normal HTTPS verification. The AWS SDK uses one attempt and does not follow region redirects. [Restic S3 configuration](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html#s3-compatible-storage)

`purgeAndConfirm(scope, deletionGuard)` requires terminal deletion authorization, with all writers already fenced. The owning `ResticBackups` operation supplies its per-thread lock and bounded guard. Each backend call rechecks authorization before dispatch and after response. The repository applies its own deadline, caps each SDK XML response at 8 MiB before deserialization, and bounds page count and total collected entries per listing. It collects each complete listing before mutation, so deleting an entry cannot invalidate a pagination marker.

Purge aborts every listed multipart upload and checks that its parts are absent. It lists current objects, all versions and delete markers, then deletes only explicit version IDs, including the literal `"null"` version of unversioned objects. Key-only deletes are never used because they can create delete markers. Every verbose deletion result must match the requested key/version set without per-object errors. Finally, fresh listings from the beginning must show no current objects, versions, markers or multipart uploads. A successful abort alone is insufficient; AWS documents that in-flight parts may survive it. [AbortMultipartUpload](https://docs.aws.amazon.com/AmazonS3/latest/API/API_AbortMultipartUpload.html), [ListObjectVersions](https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListObjectVersions.html), [DeleteObjects](https://docs.aws.amazon.com/AmazonS3/latest/API/API_DeleteObjects.html)

Unsupported APIs, malformed/paginated partial results, retention failures, cancellation, deadline expiry and unknown mutation outcomes return `BACKUP_DELETE_PENDING`. There is no automatic mutation retry or weakened fallback. The control deletion ledger must remain pending; a later authorized reconciliation starts with fresh listings. Backend error details and credential values are not propagated. `createClient` is a trusted test/integration seam and must never be exposed to tenants.

Production prerequisites remain explicit:

- Provision the bucket and IAM policy separately. Limit access to the configured prefix and allow restic's get/put/list/delete operations plus version listing/deletion and multipart listing/abort/parts checks. The adapter does not create buckets, modify IAM, bypass retention or change lifecycle rules.
- Fence all writers, including external tools and replication into the prefix. This adapter cannot remove copies in other buckets, replicas or provider backups. Object Lock, legal holds or insufficient permissions must leave deletion pending.
- The backend must implement complete S3 listing, version/null-version and multipart semantics. An unsupported version API is not evidence that no retained versions exist. Validate actual backend consistency, durability and deletion behavior before a production claim.
- Keep the object store in an independent failure domain, preserve the dstack backup-key epochs and protect the deletion authority against rollback. S3 integration does not itself back up the control database, package registry, messages, artifacts or mutation journals.

Tests use local scripted responses and the actual SDK serializer/deserializer with an in-memory HTTP seam. They establish the request and failure contracts, not live S3 durability or a completed production purge. The existing real-restic tests continue to exercise encryption and restoration on the local repository adapter.
