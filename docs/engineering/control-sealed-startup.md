# Sealed control CVM startup

`src/services/control-env.ts` is the dedicated control CVM entrypoint. Its two
allowed sealed environment fields are `TEE_BOOTSTRAP_ID` and
`TEE_CONTROL_BOOTSTRAP`. The latter contains the JSON envelope validated by
`validateSealedControlConfiguration` in `control-env-config.ts`. Never supply
these values in shell arguments, Docker Compose literals, public manifests or
test evidence.

The envelope contains version 1, an approved gateway domain and KMS root CA SPKI
SHA-256 pin, explicit service limits, the existing tenant/release/worker/inference/
Market policy documents, and the trusted Phala, NEAR AI and Market credentials.
S3 mode also requires its explicit trusted credential snapshot.
It accepts at most 480 KiB. It accepts no private path overrides, runtime process
arguments or caller-provided TLS private keys. Worker runtime images, model
limits, release measurements, KMS public key and sealed environment allowlist
must agree before any local dstack or account operation.

The executable fixes TLS to port 8443, the local dstack socket to
`/var/run/dstack.sock`, and verification to the measured local verifier at
`http://127.0.0.1:8080`. Every worker authority/package/storage/gateway destination
must name this actual control instance's `instance_id-8443s.gateway-domain`
hostname and exact instance policy. Initial configuration therefore requires the
control instance identity after provisioning, before its sealed update.

## Storage and restart behavior

All primary state, TLS generations, private configuration, ownership locks and
bootstrap receipts live under `/dstack/persistent/tee-agents-control`. This is the
explicit encrypted persistent dstack path. Configuration generations are outside
mutable agent/content/state directories and remain readable only by the trusted
supervisor. Agent workers receive lease-scoped authority and transfer interfaces;
they do not mount this directory or inherit account credentials.

The directory backup assembly (`settings.backup.kind: "directory"`, also the
legacy form without `kind`) additionally requires an already provisioned,
persistent filesystem bound at `/mnt/tee-agents-backup`. Startup checks actual
Linux mount information, rejects volatile filesystems, and requires a different
filesystem device from every primary data root. The backing mount must permit
UID 1000 to create private repository directories. The renderer does not create
this backing mount or substitute a directory on primary storage. A separate
mount is a necessary local check; it does not prove an independent operational
failure domain or successful recovery. Those require storage provisioning and
recovery evidence.

Alternatively, explicitly select `settings.backup.kind: "s3"` with `endpoint`,
`bucket`, `prefix`, `region`, `pageSize`, `maxPages`, and `maxEntries`, alongside
the existing `rootEpoch`, `appEpoch`, `timeoutMs`, and `maxParallel`. The sealed
`credentials.backupS3` must contain exactly `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, and optionally `AWS_SESSION_TOKEN`. There is no ambient
AWS credential/profile lookup. Missing credentials fail validation before any
identity or account operation. Directory mode rejects this extra credential
object; neither mode is inferred from which credentials happen to exist.

S3 credentials are written only to `backup-s3.json` in the same private immutable
configuration generation; the generated control configuration contains its path,
not its values. They are passed to the established S3/restic adapters as explicit
trusted environment values, never process arguments, repository URL credentials,
agent packages, or health responses. Manual file configuration uses the same
explicit `backup.kind: "s3"` variant with a private `credentialsPath`. Its
credentials file must live outside every mutable root.

S3 mode has no backup filesystem bind and skips only the directory backup mount
check. It still validates all primary directories and database files. It uses
the same encrypted restic backups and pinned dstack key epochs; it does not
replace them with unencrypted object uploads. The operator must provision the
explicit external bucket/prefix and scoped credentials with the adapter's
required object/version/multipart permissions. Merely choosing an S3 endpoint
does not establish the external store's failure domain, purge compatibility,
availability or recovery behavior. Those remain live acceptance checks.

Startup removes the two sealed environment fields immediately, validates the
complete envelope, acquires an OS `flock`, and checks storage before issuing TLS
or writing credentials. It durably binds the first bootstrap nonce and SHA-256
digest of the exact received environment bytes. An incomplete binding or a
different envelope on the same persistent root requires explicit operator
recovery; startup does not overwrite it. Even whitespace changes alter this
receipt. There is no automatic configuration or credential rotation path yet.

An identical envelope can restart after the previous supervisor has stopped.
Each restart obtains a fresh local dstack TLS key/certificate, verifies its exact
hostname and approved CA chain, and writes a new immutable private generation.
Files use exclusive creation, mode 0600, `fsync`, and directory rename before
`startControl` can read them. Incomplete generations cannot become the active
configuration. Previous generations are retained; disk retention and explicit
configuration migration remain operator work. Fresh TLS changes its SPKI and
requires peers to establish a newly verified connection.

## Observer contract

After startup, `GET /v1/health` returns exactly `schema:
"tee-agents/control-health@1"`, `instanceId`, `bootstrapId`, and
`environmentDigest`. These are a public acknowledgment of the exact received
sealed values; no configuration, credential, policy, filesystem path, tenant or
thread identifier is returned. The receipt is copied and frozen before service
creation. The route accepts no body and uses `Cache-Control: no-store`. A manually
configured control process without a sealed receipt returns 503 on this route;
`/healthz` remains basic liveness only.

An external observer must first discover the exact management resource and route,
then use `connectVerifiedDestination` with native TLS verification, an approved CA
root, the exact expected instance, approved app/complete-compose/OS/KMS release,
and fresh SPKI-bound vendor attestation. Only then may it read the bounded health
response (16 KiB is sufficient) and call `assertControlBootstrapHealth` against
its independently persisted bootstrap nonce, environment digest, and verified
instance identity. Compute the expected digest before sealing as SHA-256 of
`JSON.stringify([{key:'TEE_BOOTSTRAP_ID',value:nonce},
{key:'TEE_CONTROL_BOOTSTRAP',value:exactEncodedJSON}])`, sorting by key with
`localeCompare`. Recheck management identity before accepting the observation.
Do not learn expected values from the response, use a plain unverified fetch, or
accept a redirect. A valid receipt confirms the sealed control configuration and
listener; it does not prove model availability, backup recovery, worker network
isolation, or session capacity.

The lifetime lock is released only after successful service shutdown. A rejected
shutdown retains ownership until process exit. The executable terminates on
shutdown failure or deadline rather than clearing the fence while work remains
uncertain. Startup and shutdown logs contain sanitized error codes only.

## Deployment and verification

Build the control image with `deploy/control/Dockerfile` after installing the
pinned check tools. The shared `deploy/services/Dockerfile` also includes the
control entrypoint. Approve the resulting immutable image digest before use.
The control-specific image needs no Docker CLI or runtime network privileges.

`renderControlCompose` accepts `backup: {kind: "directory", source: absolutePath}`
or `backup: {kind: "s3"}`. It produces the fixed control/verifier topology with two
environment names, encrypted primary storage, the directory bind only when
explicitly selected, read-only containers, no Docker socket, and no agent containers. Root privileges
are used only to initialize the primary directory and drop to UID 1000 with the
local dstack socket group. The verifier is published on host loopback only.

`approveControlManifest` accepts a complete, separately reviewed backend app
manifest. It requires the exact rendered topology, private metadata, KMS identity,
the two-field allowlist and an 8443-only TLS passthrough policy. The official
Phala SDK normalizes and hashes the complete manifest, including supplied startup
scripts. A matching hash is not a review of those scripts.

The tests exercise strict validation, exact environment receipts, real private
file permissions and atomic generation visibility, real OS ownership locks,
restart conflicts, failed-shutdown fencing, rejection of an ordinary backup
directory, private S3 credential publication, and manifest policy drift. S3 startup
tests use actual primary directory checks. Directory startup tests inject
successful storage readiness; both inject synthetic dstack identity and service
adapters. The health path also has actual TLS/verified-channel tests with explicitly
synthetic attestation. These establish neither
live TEE readiness nor cloud backup durability, inference, session recovery or
50-session capacity.
