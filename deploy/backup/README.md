# Temporary recovery-test object store

`renderBackupStoreCompose()` in `src/backup/deployment.ts` renders a separate, owned Phala CVM for a short functional test. It uses the official SeaweedFS 4.59 **linux/amd64 image digest**, not a mutable tag. It is temporary ciphertext storage, not a production backup service or an independent provider failure domain.

The native `weed mini` command runs the storage components and creates the requested bucket. Its default environment credentials are global administrators, so the measured startup instead creates an explicit private configuration on tmpfs with permissions scoped to one bucket, then unsets the AWS variables before starting the vendor entrypoint. Startup fails before any listener when required fields are missing or malformed. [Vendor quick start](https://github.com/seaweedfs/seaweedfs/wiki/Quick-Start-with-weed-mini), [bucket-scoped credentials](https://github.com/seaweedfs/seaweedfs/wiki/S3-Credentials)

The deployment exposes only TCP8333, with no proxy protocol prefix, through a restrictive measured ingress policy. It publishes no master, filer, volume, admin, metrics, or WebDAV port. The admin interface and worker control plane bind loopback inside the bridge container; WebDAV, vector services and the admin UI are disabled. The container has no dstack or Docker socket, no agent or control credentials, a read-only root filesystem, private Docker logging, and `/dstack/persistent/tee-agents-backup` mounted at `/data` on the encrypted dstack disk. The official entrypoint initializes data ownership and drops privileges to its `seaweed` user. [Pinned vendor startup source](https://github.com/seaweedfs/seaweedfs/blob/60e76eee9075655a9020b59f1251431b2241f40a/weed/command/mini.go), [container entrypoint](https://github.com/seaweedfs/seaweedfs/blob/60e76eee9075655a9020b59f1251431b2241f40a/docker/entrypoint.sh)

The root deployment owner must generate new test credentials and retain a private durable ownership journal before provisioning. The initial measured environment allowlist is exactly:

- `AWS_ACCESS_KEY_ID`: at least 20 alphanumeric/underscore/hyphen characters, at most128.
- `AWS_SECRET_ACCESS_KEY`: at least32 characters using the same alphabet, at most128; generate cryptographically random bytes and encode as hex.
- `S3_BUCKET`: one unique lowercase `tee-agents-test-*` bucket, at most63 characters.
- `TEE_BOOTSTRAP_ID`: the owned deployment's fresh nonsecret receipt nonce.

Deliver the complete environment once through the existing pinned vendor KMS verification and encrypted-environment API. Persist the exact management UUID, app ID, reviewed complete compose hash, node/gateway selection, nonce, environment digest, and update phase. Never put credential values into Compose, process arguments, logs, or published evidence. A lost update response requires reconciliation; do not blindly repeat an unknown mutation. Do not treat the unchanged app manifest as measurement of delivered secret configuration.

`approveBackupStoreManifest({osImage, manifest})` requires the caller-reviewed **complete** backend manifest, including all injected startup scripts. It checks the fixed topology, exact allowlist, private metadata and TCP8333-only policy, then uses the official Phala SDK normalization and hash. A returned candidate hash is not approval. Keep the management guest-agent gateway closed; TCP8090 is not part of the measured ingress policy.

Use the exact management instance's standard **gateway-terminated HTTPS** hostname for port8333, without the `.s` passthrough suffix. The guest S3 service speaks HTTP. Both production clients still verify normal HTTPS certificates, use path-style requests with `us-east-1`, disable endpoint rewriting, and do not follow redirects. This gateway carries restic-encrypted object contents and S3 signed request metadata; it is not an end-to-end attested storage channel. Restic encryption and key derivation remain inside trusted control. Do not send plaintext checkpoints or the restic password to this service.

Before the control service uses the backend, the trusted test owner must check exact owned management/compose identity, authenticate the expected bucket, enable versioning once, and confirm the resulting status. Record an authenticated nonce object PUT/GET/DELETE and complete-prefix purge. These are operational receipts, not an attested `environmentDigest` health response. Native SeaweedFS exposes no equivalent of the platform's attested bootstrap health, so do not fabricate one. Versioning and multipart support are described by the [official S3 API matrix](https://github.com/seaweedfs/seaweedfs/wiki/Amazon-S3-API) and [versioning documentation](https://github.com/seaweedfs/seaweedfs/wiki/S3-Object-Versioning).

The short acceptance sequence is: real restic capture; remove the primary snapshot; restore using the independent CVM's objects; continue on a fresh worker; fence writers; purge the thread's current objects, historical versions, delete markers and unfinished multipart uploads; confirm absence. Then delete only the owned temporary storage CVM and confirm its management absence. Unknown purge or deletion outcomes remain pending in the journal. Keep credentials private until cleanup is confirmed.

Logical S3 absence is not evidence that underlying disks have physically erased every prior byte. This single SeaweedFS CVM has no replication, shares the Phala provider failure domain, and cannot establish regional disaster recovery or long-term durability. Destroying the test CVM must not occur while a checkpoint is still required for recovery.

For an actual **local** compatibility check, with the pinned image already pulled and the check tools installed:

```bash
node tests/backup/deployment.integration.ts
```

This creates only an owned local container and generated fixture credentials/CA. It exercises normal HTTPS verification, real restic encryption, primary-loss restore, version/delete-marker purge and multipart abort using the actual SDK and backend. It removes its container and private data. A local pass does not establish a Phala storage deployment, live control recovery, or 50-session readiness.
