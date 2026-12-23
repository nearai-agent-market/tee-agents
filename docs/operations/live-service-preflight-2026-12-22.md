# Service interoperability checks: 2026-12-22

These are separate, bounded interoperability checks. They do not establish an
end-to-end agent session, session recovery or 50-session readiness.

## Latest session test, 2026-12-23
The `4a852c1` deployment passed verified controller health at 02:51 UTC and
accepted two overlapping public-fixture turns on separate verified workers at
02:58:50 and 02:58:51 UTC. Both reached checkpointing, then failed with
`capture/TRANSFER_UNCERTAIN`. Neither recorded a turn or inference failure,
but no checkpoint committed and no assistant output or file observations were
captured. This is a failed session/recovery test, not successful live acceptance.

All four dependencies were confirmed stopped at 03:05 UTC with 80 GB of disks
retained. The unused spare was independently confirmed absent, and the exact
paired cleanup timers were suspended. No uncertain turn or transfer was retried.
Including previous failed runs, 18 stopped CVMs retain 360 GB of potentially
billable disks. See [production readiness](production-readiness.md) for the
remaining implementation and acceptance gates.

## Earlier follow-up: 2026-12-23

After the failed cloud test below, commits `cc7f3df` and `2e5f817` added a bounded
checkpoint queue and separate finite gateway/turn failure records. All 840 tests
passed with zero skips, along with type checking, build and publication scanning.
The assembled local TLS/OpenCode/restic test also passed two parallel threads
and fresh-worker continuation with one backup slot. Cloud provisioning,
attestation and inference in that integration remain synthetic. Exact-commit
images were subsequently deployed in the fresh test described next; the new
diagnostics cannot explain earlier failures retrospectively.

At 01:21 UTC, the `2e5f817` controller passed independent native TLS, full vendor
attestation and sealed-configuration checks. At 01:29 UTC, two distinct verified
workers accepted overlapping turns. Both recorded `upstream/INFERENCE_UPSTREAM`
with HTTP 502 approximately 6.5 seconds after admission. Both later recorded
`wait/OPERATION_TIMEOUT` after approximately 121 seconds. The generic upstream
code does not identify the underlying NEAR SDK failure.

Both checkpoint transfers subsequently recorded `capture/TRANSFER_UNCERTAIN`;
neither had an acknowledged committed checkpoint. No fresh-worker recovery or
turn replay was attempted. The four owned dependencies were confirmed stopped
at 01:35 UTC with their 80 GB of disks preserved, and the exact cleanup timers
were suspended. The unused spare was independently confirmed absent. Across
these failed tests, fourteen stopped CVMs retain 280 GB of disks. No owned test
compute remains running; retained storage can still incur charges. This is a
failed functional run, not successful concurrency, recovery or 50-session
acceptance. The earlier backup-capacity rejection was not recorded in this run.

The subsequent local diagnostic and checkpoint-channel changes passed 879 tests
with zero skips, type checking and build. The assembled local test again passed
two concurrent OpenCode threads and fresh-worker continuation with preserved
conversation and files. Its attestation, inference and provider remain
synthetic. Finite SDK failure codes and operator-only receipt counts are ready
for a future deployment; neither recovers diagnostics that the old images did
not record. The checkpoint refresh fix preserves existing deadlines and does
not prove why the live transfers timed out.

At 01:56 UTC, a separate local container test used the exact deployed `2e5f817`
controller image and its production inference adapter with the same configured
policy. Its single public, tool-free request failed after 7.432 seconds with
SDK code `provenance.verification_failed`; no response or receipt was obtained.
Only finite diagnostic metadata was retained, and the owned container was
confirmed absent. The SDK uses this code for a non-SDK error thrown by the
deployment callback; it does not by itself establish a GitHub access failure,
a missing image dependency or a changed deployment. This is a local diagnostic,
not an agent session or retrospective proof of the cloud failure's cause.

A subsequent call to the official SDK's read-only `verify(model)` in the same
image failed after 7.444 seconds with the nested cause `INFERENCE_POLICY`.
It used unchanged production options and verifier callbacks, made zero
completion calls, and confirmed its container absent afterward. This establishes
an exact deployment-approval rejection in that diagnostic; it does not identify
which measured field differs or approve replacement policy values.

A later public metadata observation completed in 5.489 seconds with zero
credentials or completion requests. Official hardware, native TLS/SPKI and GPU
verification passed. The gateway matched the existing approval; both model
base configurations matched their respective pins. Their latest authenticated
dynamic deployment instead referenced Compose commit `e7470ad52dec670c89df19ee4f1ec1b80682d6ab`,
file digest `50855f42f61ec2dc1e2ee31d4164bcee80b0e8f0bb2651e237cd208a3ddfd734`
and only `proxy-dsv41-abliterated`, followed by `docker_restart` of `nginx`.
The changed configuration and the unapproved later action each reject the old
policy independently. The new Compose bytes differ only in the proxy image
from the previously reviewed file. The official image verifier authenticated
that image to source commit `90369069c17ed643dabe7091c280746721551343` and passed
a second check pinned to that commit. These are current configuration and build
observations; they do not establish agent completion or full serving approval.

A new public-test policy pins the changed configuration and build, and explicitly
approves the one recorded `nginx` restart. The default still rejects restarts;
no verifier was replaced or disabled. An official SDK verification-only call
using unchanged production options passed in 7.889 seconds. It made zero
completion requests and released no output. All 912 local tests, type checking
and build pass for the optional approval implementation. Cloud execution and
recovery remain unproven for this change.

A subsequent local OpenCode run using that public-test policy completed in
66.415 seconds with four verified provider responses, 19,188 total tokens and
1,733 completion tokens. Independent offline checks confirmed all three
requested file writes and read-backs, the verdict and the final-answer markers. Quiescence, gateway settlement and owned-resource
cleanup were confirmed. The agent runtime was local and unattested; this is
provider interoperability evidence, not cloud recovery or 50-session acceptance.

### Earlier 00:38 UTC test

Fresh control and worker images built from `7866f54` passed verified controller
startup at 00:30 UTC. Two workers subsequently passed attestation, exact sealed
configuration and runtime readiness. At 00:38 UTC the driver admitted two turns
on distinct workers and observed overlapping inflight requests. Transient worker
bootstrap errors preceded readiness; running container metadata alone was not
used to admit work.

Both turns were interrupted after approximately 122 seconds. No completed output
or committed checkpoint was observed, so fresh-worker recovery was not attempted.
The recorded checkpoint error for one thread was `capture/BACKUP_CAPACITY`.
The backup implementation rejected a different thread immediately when its
single configured slot was occupied. This explains that finite checkpoint error,
not the original turn interruption: the deployed history retained only message
identity, status and creation time, and checkpoint failure masked the underlying
turn exception. The approved prompts included the Node.js/no-Python hint.

The failed checkpoint guard retained both assigned workers and their control
and storage dependencies. Both local drivers ended. At 00:43 UTC, a separate
guarded operation confirmed all four CVMs stopped with unchanged 20 GB disks,
and the exact full-UUID cleanup timers and services were confirmed inactive.
The unused spare had been independently confirmed absent before retention.
No failed turn was replayed and no assigned worker was deleted or restarted.
Combined with earlier tests, ten stopped CVMs retain 200 GB of disks. Disk
retention is not recovery proof, and the parent cleanup remains incomplete.

Separately, commit `d5d4342` adds an operator-only reader for a completed scoped
Market message acknowledgment. Its active lease, assignment, generation and
final output fences passed 809 tests with zero skips, type checking, build and
publication scanning. It is included in the later `2e5f817` images but the
standalone test did not exercise Market assignments or establish an independent
Market outcome. A separate read-only MCP observer and outcome-assembly bridge
have 32 passing synthetic tests; the live Market parent remains unwired.

## Earlier functional result and retained resources

A later public-fixture test admitted two simultaneous turns on distinct verified
Phala workers. Both were interrupted before a checkpoint was committed. Neither
turn was replayed, and fresh-worker continuation was not attempted. The failed
checkpoint guard retained both assigned workers, their control CVM and their
backup CVM: four retained resources in total. This is a failed functional test,
not successful concurrency or recovery acceptance.

The first graceful shutdown of the retained control CVM had an uncertain
outcome during management API throttling. Later exact reads showed it running
and idle. A separately journaled graceful shutdown, guarded by fresh verified
draining, zero-active-work and exact identity/operation checks, was accepted.
The original uncertainty record was retained. At 23:25 UTC, all four CVMs were
independently confirmed stopped with no operation in progress and unchanged
disk identities. Their 80 GB of disks remain retained; the cleanup timers were
stopped only after final confirmation. No CVM was deleted or restarted, and
retained bytes do not establish checkpoint recovery.

The local cross-service integration subsequently passed two parallel OpenCode
sessions and continuation on a fresh worker, including real TLS transfers and
restic backup/restore. Its cloud provider, attestation and inference were
synthetic. Commit `f96bbd6` passed 745 tests with zero skips, type checking, build
and publication scanning. Updated control and worker supervisor images have
been built, audited against that commit and published to a temporary registry
with anonymously verified immutable digests. A subsequent deployment of those
images failed before service readiness, as described below.
The untrusted runtime image was not rebuilt.

At 23:46 UTC, the subsequent fresh controller test ended at its 17-minute
startup cutoff. The CVM had booted successfully, but a bounded authenticated
container-status read identified the exact approved control image restarting
with exit code 1; the verifier container was running. No raw container logs,
commands or environment were retrieved. The test did not reach verified health,
publish a source package, create a thread or submit an agent turn. Its startup
exception was not collected. A separate local authenticated MCP discovery using the
same configured Market credential passed all nine required worker schemas;
this does not establish connectivity from the cloud guest.

The dependent fresh backup had passed its S3 probe. After the controller failed,
its local driver was stopped cooperatively; the dependency guard prevented
backup deletion. At 23:57 UTC, a separate guarded retention operation confirmed
both new CVMs stopped with unchanged 20 GB disks. It submitted one graceful
shutdown per target, confirmed the controller stopped before stopping its backup,
and retained both disks. The exact paired cleanup timers and services were
suspended after both local drivers ended and an immutable preservation plan
was recorded. The four previously stopped resources were untouched. At that
point, six CVMs were stopped with 120 GB retained. Child absence is not inferred from
missing local test artifacts, and the parent has not been marked cleaned.

Later local changes in `5e2b6c2` and `9c6a4bd` preserve unresolved Market effects
before deletion and expose bounded, assignment-scoped effect status to the
trusted operator. All 768 tests passed with zero skips, along with type checking,
build and publication scanning. These local checks do not establish live Market
execution.

## Subsequent local image diagnosis: 2026-12-23

Import-only probes of the exact `f96bbd6` control image fail as UID 1000 and
succeed as root: the packaged source directories are root-owned with mode
`0700`. A later candidate image has the same defect and was rejected before
publication. These local probes used no network, credentials or service startup;
they establish an image permissions defect, not the original guest exception.

Commit `7866f54` normalizes public application file and directory permissions
inside both service Dockerfiles, retaining root ownership and preventing agent
writes. A new image regression checks actual Node 24.22.1, UID 1000, source modes
and imports of both service configuration modules in isolated containers. It
correctly rejects the broken candidates. Both fresh images passed the corrected check in `c639ffb`, including syntax-only
checks of executable entrypoints, when built from deliberately restrictive
`0600`/`0700` source exports. An independent archive audit verified all image
layer digests, selected source/package/tool bytes and final public application
permissions. The subsequent cloud test above reached verified controller and
worker readiness but failed before agent completion and recovery.

## Control service on Phala

At 20:46 UTC, a fresh control CVM passed native TLS, fresh full vendor
attestation, approved instance/Compose/OS/KMS checks and an exact sealed
configuration receipt. Startup also completed authenticated read-only Market
MCP schema discovery. The warm-pool target was zero and no threads, packages or
assignments were submitted. No inference or object-store operation ran through
this control service.

The complete measured Compose digest was
`81a009e511378897726ec6630b67cd7620620d7c7c014af85d9262890a58200b`.
The control image digest was
`sha256:e697b7136995137722bd31783ad16f14a0601ef9cf00cbb2ec492f6cc0e58cb0`.
Cold commit-to-health took approximately 2 minutes 35 seconds. These identify
this test, not a future release or warm-allocation latency guarantee.

An earlier control preflight stopped during the sealed-update restart because
its driver tried to rediscover the temporarily unavailable instance while
reconstructing the same environment. The driver now retains the original exact
environment for repeated digest checks and still requires the final attested
instance to match the instance sealed into its worker connection policy. The
earlier test CVM was confirmed absent before the fresh run.
The successful control CVM was independently confirmed absent at 20:47 UTC.

## NEAR confidential inference

At 20:40 UTC, the production inference gateway completed one public synthetic
request using `@nearai/inference-sdk/node` 0.5.0 and
`deepseek-ai/DeepSeek-V4.1-Flash-1017-abliterated`. The official verification path
accepted the configured hardware, deployment, provenance, TLS and E2EE policy.
The gateway verified a `provider_tee` completion receipt before releasing the
original response bytes. The expected declared no-op function and its argument
matched; no tool executed. Verified usage was 72 completion tokens and 430 total
tokens, with 831 response bytes. The call completed in approximately 11 seconds.

The versioned test policy explicitly accepted `finish_reason: "stop"` only for
one complete call matching a forced named function. Default policies retain
strict finish-reason validation. Two earlier independent probes failed closed
on that format difference; their uncertain records were retained and their
requests were not replayed. See the [compatibility contract](../../src/inference/README.md).

At 21:24 UTC, a separate public synthetic request also passed with automatic
tool selection and strict default finish-reason validation. Its verified
response contained the expected no-op call and exact argument, with 51
completion tokens, 418 total tokens and 724 response bytes. No tool executed.
This establishes automatic-tool response compatibility for this request;
it does not establish a complete OpenCode session. This distinct test policy
had digest
`987f1faa711411113399f06907294ee59fe8db53e0eefef776c78c965f55d17d`.

The earlier forced-tool policy digest was
`b079ecbe591537da6236ee4b35bb57cf33b06d3eef1cc0f2e7237d866f983985`.
It was a public-fixture test policy, not production approval for private source.
The authenticated Compose Manager action does not independently enumerate the
complete running GPU engine or establish model-weight provenance. Those trust
scope limitations remain explicit. This check also does not establish model
capacity, concurrent inference, OpenCode integration or inference inside the
deployed control service.

### Streaming interoperability

An independent local OpenCode run using the real NEAR adapter received four
HTTP 200 SSE responses. Each failed production response parsing before any
receipt was verified or model output was released. The local turn did not
complete. This diagnostic is separate from the retained cloud sessions and
does not establish the cause of their checkpoint failures.

A fresh, one-request public format probe then captured a bounded decrypted
stream privately before the unchanged parser. It contained cumulative usage
updates across content/tool chunks, followed by terminal and final usage. The
previous parser accepted only one non-null usage record and rejected this
format. The fix in `cbce400` requires fixed prompt counts, nondecreasing
completion counts, valid totals and token bounds on every update, and final
usage on the terminal chunk or a subsequent empty-choice chunk. Repeated final
counts must agree. Original bytes and provider receipt gates are unchanged.

The captured stream now passes the parser offline with byte-identical output;
this is not a new inference call or a verified completion receipt. All 110
inference tests pass, including 21 cumulative-usage regressions and receipt
failure checks. Subsequent independent live probes fail before the SDK returns
a response, with the finite official error code
`provenance.image_request_failed`. No verified receipt or model output was
obtained from those probes. At 22:57 UTC, a separate read of the required public GitHub image-attestation
endpoint returned HTTP 403 with zero remaining unauthenticated requests. The
outer SDK error alone did not expose that HTTP status. The production gateway
now supports a separate private GitHub credential through both official SDK
provenance helpers, with unchanged deployment, TCB, GPU, TLS, E2EE and receipt
requirements. It is not exposed to agents, model requests or evidence.

At 23:07 UTC, a fresh public SSE request passed the complete production
verification path using authenticated provenance: one fetch, one provider TEE
receipt, 83 completion tokens, 461 total tokens and 8,404 original response bytes
in approximately 15 seconds. The stream had cumulative usage updates; no tool
executed in this isolated format probe. The output was discarded after
verification. This establishes live streaming interoperability for that request,
not a confidential agent-runtime deployment.

A subsequent actual local OpenCode turn received four independently verified
responses (17,473 total tokens and 1,122 completion tokens). It did not complete,
reached the diagnostic's four-request ceiling and then timed out. The runtime
was quiesced and its owned containers/network were confirmed removed. This is
a failed local agent-turn test, separate from the retained cloud test; no fresh
worker recovery or 50-session success is inferred. A distinct five-request probe
also reached its cap after the agent tried unavailable Python and successfully
fell back to Node.js; its failed result and cleanup evidence remain recorded.

At 23:24 UTC, a fresh diagnostic explicitly identified Node.js as the available
shell runtime. It completed in 59.122 seconds with four verified responses,
18,560 total tokens and 1,108 completion tokens. Independent offline checks
confirmed all three regular workspace files, successful write/read-back order,
the ownership finding in the report and JSON verdict, the continuity file, and
both required markers in the final assistant text. Both shell actions exited
successfully. Runtime quiescence, gateway settlement and owned container/network
cleanup were confirmed. This is actual local OpenCode/live verified NEAR/tools
interoperability; it does not prove a TEE-hosted agent turn, durable checkpoint,
cloud recovery, Market workflow or concurrent-session acceptance. Verification
has not been weakened, and no provider fallback has been enabled.

## Temporary cloud storage

At 20:32 UTC, a temporary Phala storage CVM running the pinned SeaweedFS image
passed authenticated HTTPS upload/download, bucket versioning, exact retained
version and delete-marker purge, and multipart-abort checks. Fresh listings
confirmed the isolated probe prefix was empty afterward.

At 20:47 UTC, the production restic/S3 adapters also passed a separate public
fixture check against this backend: backup plus repository check, removal of
the disposable local primary, restore into a fresh directory, exact restored
byte comparison, and complete prefix purge. Restic ran on the development VM
with an ephemeral test password. This establishes cloud-backend interoperability;
it does not establish dstack key continuity, confidential execution of that
restic process or agent session recovery.
The temporary storage CVM was independently confirmed absent at 20:49 UTC.

Two later storage preflights did not reach readiness: the guest reported a
completed boot while the management API remained `processing` with
`in_progress: true`. On the second attempt, Phala's supported instance metadata
refresh filled a missing instance ID using its gateway-verified result, but
did not clear the pending operation. Neither attempt received sealed storage
credentials. Both CVMs were deleted and independently confirmed absent; these
attempts provide no warm-pool or session-recovery evidence.

The storage endpoint uses gateway-terminated HTTPS. Its operational receipt
does **not** claim attested TLS to the storage process. Runtime state must be
encrypted by restic before reaching this endpoint; the provider still observes
storage traffic and metadata. One temporary backend in the same cloud account
does not establish an independent production disaster-recovery domain.

## Market MCP discovery

At 20:41 UTC, authenticated `tools/list` against `https://market.near.ai/mcp`
succeeded with the existing worker credential and advertised 20 worker tools.
No Market mutation was submitted. That credential did not expose buyer tools
for creating self-hire tests. Discovery alone does not establish assignment
ownership, submission, artifact transfer or lifecycle compatibility.

Raw prompts, completion content, credentials and confidential configuration
remain outside public evidence. See [production readiness](production-readiness.md)
for the remaining integration and acceptance gates.
