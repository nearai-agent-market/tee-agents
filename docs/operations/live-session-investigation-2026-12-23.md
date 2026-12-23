# Session and recovery investigation — 2026-12-23

This record distinguishes individual startup, inference and storage checks from end-to-end session acceptance. For current gates, see [production readiness](production-readiness.md).

A [one-worker live startup preflight](live-worker-preflight-2026-12-22.md) passed on
2026-12-22 with native TLS, full vendor attestation, exact sealed configuration,
and measured runtime/browser/network startup gates. The empty worker was deleted.
That result does not cover assigned agent work, inference, Market, recovery or
50-session acceptance. A separate empty control CVM subsequently passed native
TLS, vendor attestation, exact sealed configuration and Market MCP discovery.

Separate [service interoperability checks](live-service-preflight-2026-12-22.md)
passed one public NEAR completion with its provider TEE receipt, control startup,
an operational cloud S3 probe and authenticated Market worker-tool discovery. These checks do
not establish an end-to-end session or approve the complete inference serving
trust scope for private customer data.

A subsequent public-fixture test admitted two simultaneous turns on distinct
verified Phala workers. Both turns were interrupted before a checkpoint was
committed; fresh-worker recovery was therefore not attempted. The failed
checkpoint guard retained the assigned workers and their control/storage
dependencies. This is a failed functional test, not successful concurrency or
recovery acceptance. The interruption timing matched a configured two-minute
boundary, but timing alone does not establish the failure's cause. Neither turn
was replayed. All four CVMs were subsequently confirmed stopped with their
80 GB of disks retained: two assigned workers, their control service and their
backup service. No recovery of the failed checkpoints is claimed. The original
control shutdown remained uncertain; a separately journaled graceful shutdown
was accepted after fresh ownership, idle-state and zero-active-work checks.
Neither request permits restarting or deleting the retained resources.

At that stage, local cross-service integration passed two parallel OpenCode sessions,
fresh-worker continuation and real restic backup/restore with a single backup
slot. Its cloud provider, attestation and inference remain synthetic. Commit
`2e5f817` passed 840 tests with zero skips, type checking, build and the publication
scan. The checkpoint queue and scoped gateway/turn diagnostics were subsequently
deployed in the fresh public-fixture test below. A failure during checkpointing cannot overwrite the separately
recorded original turn failure; all diagnostic fields exclude raw content.

A fresh cloud test using the earlier `f96bbd6` images failed at its 17-minute
startup cutoff. Phala reported a booted CVM, but exact-image container metadata
showed the control process restarting with exit code 1 while the verifier was
running. The test never reached verified service health or submitted an agent
turn. Cleanup retained the controller and its dependent backup because it
could not verify the control's child ledger. Both new CVMs were then confirmed
stopped with their 40 GB of disks retained; the exact paired cleanup timers
were suspended under a separate preservation plan. No child absence or checkpoint
recovery is claimed. Together, the two failed tests retain six stopped CVMs
and 120 GB of disks.

On 2026-12-23, local tests of that exact control image found that UID 1000
cannot traverse its root-owned source directories; the same module imports
successfully as root. This is a confirmed image defect, although the original
guest exception was not collected. Commit `7866f54` normalizes public source
and package permissions inside both trusted service images while preserving
root ownership. Its import regression rejects the broken images. Fresh exact-commit images
passed actual Node 24.22.1 and UID 1000 imports from a deliberately restrictive
build context, and an independent archive audit confirmed source bytes, final
permissions and absence of private application files or credential environment
values. The corrected images subsequently passed verified cloud controller
startup and worker readiness, as described below. These results do not replace
the failed cloud session test.

A fresh test on 2026-12-23 passed verified controller startup at 00:30 UTC and
admitted two overlapping turns on distinct verified workers at 00:38 UTC. Both
turns were interrupted after approximately 122 seconds; neither committed a
checkpoint, and recovery was not attempted. One checkpoint recorded
`capture/BACKUP_CAPACITY`: the configured single backup slot rejected a concurrent
checkpoint instead of queuing it. That explains this checkpoint error, not the
original turn interruptions, whose underlying errors were not retained by the
deployed code. The Node.js prompt hint and authenticated NEAR provenance
configuration were present. Neither turn was replayed.

At 00:43 UTC, the controller, two assigned workers and dependent backup were
confirmed stopped with their 80 GB of disks preserved. The never-assigned spare
was independently confirmed absent. The exact cleanup timers and services were
suspended. Together with the earlier failed tests, ten stopped CVMs retain
200 GB of disks; retained bytes do not establish checkpoint recovery. No
50-session acceptance or successful live cloud agent completion is claimed.

At 01:29 UTC, a fresh `2e5f817` deployment again admitted two overlapping turns
on distinct verified workers. Both recorded an upstream inference failure
(`INFERENCE_UPSTREAM`, HTTP 502) about 6.5 seconds after admission, followed by
`wait/OPERATION_TIMEOUT` at approximately 121 seconds. Both checkpoint transfers
then recorded `capture/TRANSFER_UNCERTAIN`; no committed checkpoint or recovery
was observed. The underlying SDK failure remains unidentified. The four owned
dependencies were confirmed stopped at 01:35 UTC, retaining another 80 GB; the
unused spare was confirmed absent and exact cleanup watchdogs were suspended.
At that point all fourteen retained CVMs were stopped, with 280 GB of disks retained and
potentially billable. No failed turn was replayed. This does not satisfy live
agent completion, recovery or 50-session acceptance.

Subsequent local changes retain finite SDK fetch failure codes, expose bounded
operator-only thread receipt totals, and refresh a checkpoint channel before a
POST when its remaining identity lifetime cannot cover the request window.
An optional trusted turn timeout preserves the existing default and requires
parent RPC headroom when explicitly configured. At that revision, all 879 tests passed with zero
skips, together with type checking and build. The assembled local two-session
and fresh-worker continuation test also passed, using real OpenCode, TLS/mTLS
and restic with synthetic inference, attestation and cloud provisioning. These
changes were included in the later `4a852c1` cloud deployment. They do not
establish the cause of the earlier failed run or successful live recovery.

The subsequent Market report-receipt change passed all 906 local tests with
zero skips, type checking and build, including an independent 36-test review.
It retains the exact submitted Markdown digest and acknowledged timestamp,
and exposes them through a scoped operator route with a final active-lease
check. This receipt is not an upstream stored-content hash or buyer acceptance;
independent MCP outcome observation and the live Market driver remain required.

A separate local test of the exact deployed controller image made one public,
tool-free NEAR request with the same configured policy. It failed after 7.4
seconds with SDK code `provenance.verification_failed`, before any response or
receipt verification. Its container was confirmed removed. This identifies the
deployment-policy verification stage for that request, but the SDK's generic
callback wrapper does not identify the underlying cause or retroactively prove
the cloud failure. No verification requirement was relaxed.
A subsequent verification-only SDK call in that image exposed the nested
`INFERENCE_POLICY` error: the configured deployment approval rejected the
reported deployment. It made zero completion requests, and its container was
confirmed removed. A subsequent public metadata observation passed the official
hardware, TLS and GPU checks: the gateway and both model base configurations
still match their existing pins, but both models report a newer dynamic Compose
commit, file digest and selected service set, followed by an `nginx` restart.
Both differences reject the old policy. The newer proxy image's official build
provenance also verified. These observations identify the mismatch at that time,
not retrospective proof of the earlier cloud failure or production approval.

A separate public-test policy now pins that exact new configuration/build and
one explicit `nginx` restart. Optional ordered restart approvals preserve strict
rejection when omitted; the change passes all 912 local tests with zero skips,
type checking and build, plus independent focused review. The official SDK's
verification-only call using that policy passed in 7.889 seconds with zero
completion requests. This establishes current attestation/provenance compatibility
for the public diagnostic, not an agent turn, private-data approval or live recovery. A subsequent
local OpenCode turn using this policy completed in 66.415 seconds with four
verified responses, 19,188 total tokens and 1,733 completion tokens. Independent offline checks confirmed all three
requested file writes and read-backs, the verdict and the final-answer markers. Quiescence,
gateway settlement and owned-resource cleanup were confirmed. That local agent
runtime was unattested, so the result does not establish cloud recovery or
50-session acceptance.

The subsequent `4a852c1` cloud controller passed verified health at 02:51 UTC.
Two distinct workers accepted overlapping turns at 02:58:50 and 02:58:51 UTC.
Both advanced to `awaiting_checkpoint`, then became interrupted. Their first
recorded failures are `capture/TRANSFER_UNCERTAIN`; neither has a recorded
turn or inference failure. This does not independently establish correct agent
output: the captured history exposes only message identifiers, timestamps and
status, and no checkpoint file observations were produced.

In that deployment, the transfer error omitted which request failed and its transport cause.
Its storage connection used a 30-second request limit, while controller
backup work had a 300-second deadline including its queue. This is a possible
failure mechanism, not a proven cause for either request. No uncertain transfer
or agent turn was retried. At 03:05 UTC all four dependencies were independently
confirmed stopped with their disks retained; the exact paired cleanup timers
were suspended under the preservation record.

New local diagnostics retain the exact transfer action and a finite native
failure cause without changing the public `TRANSFER_UNCERTAIN` error or retrying
the request. An actual TLS regression records `commit/timeout`, preserves the
dirty worker and local snapshot, and keeps the outcome uncertain even if the
server later completes its backup. Legacy records receive no inferred cause.
At that revision, all 933 local tests passed with zero skips, together with type checking and build;
this does not retrospectively identify the failed cloud requests.

The separate operator inventory-refresh and shutdown-ownership changes passed
924 local tests with zero skips, type checking and build, including independent
review of actual HTTPS shutdown and delayed SQLite writes. Inventory refresh
shares the existing observer, cadence and backoff while draining; failed shutdown
retains database ownership. These changes were not in that two-worker live test's images.

An independent local OpenCode/NEAR diagnostic received four HTTP 200 SSE
responses, all rejected before receipt verification. A separate public format
probe exposed cumulative usage updates that the parser did not support. The
parser now accepts bounded, monotonic cumulative usage with a required final
count; the captured stream passes offline without changing its bytes. Earlier
fresh probes failed before returning a response with the official
SDK code `provenance.image_request_failed`. A read of the required public GitHub
endpoint then confirmed HTTP 403 with exhausted unauthenticated quota. The
trusted gateway now supports the SDK's authenticated provenance reads without
changing verification policy. A new live public SSE request passed provenance,
parser and provider TEE receipt checks. A subsequent local OpenCode turn received
four verified responses but did not complete before its diagnostic request cap.
A later fresh diagnostic completed in about 59 seconds with four verified
responses. Independent offline checks confirmed the three requested workspace
files, successful read-backs and the expected final-answer markers; local
cleanup passed. This proves local OpenCode/live NEAR interoperability. Live
cloud agent completion, fresh-worker recovery and 50-session acceptance remain
unproven.



## Eleven-session local simulation

The requested short check was reduced to eleven sessions; the original fifty-session
benchmark remains deferred. Two fresh local integration attempts found an upload
admission limit: the control service admitted eight checkpoint uploads and rejected
three with `capture/TRANSFER_CAPACITY`. The instrumented attempt received eight
HTTP 200 and three HTTP 429 responses at upload creation. All eight admitted backups
completed within their existing deadlines; increasing those deadlines was unnecessary.
Both attempts' owned containers and networks were independently confirmed absent.

Trusted configuration now permits an explicit checkpoint-upload limit. Existing
deployments retain eight slots; the eleven-session preparation sets eleven. The
aggregate 4 GiB staging limit, upload expiry, authentication, lease checks and
uncertain-outcome preservation remain unchanged. Admission tests cover eleven
successful distinct leases, rejection of a twelfth, the default eight, and exhaustion
of the unchanged byte budget.

A fresh local rerun completed all eleven concurrent sessions, committed their
checkpoints, and continued one session on a different worker with its prior
conversation and workspace file. It used real OpenCode, TLS/mTLS, SQLite and restic,
with simulated cloud provisioning, attestation and inference. This is functional
simulation evidence, not live Phala, confidential inference, Market report quality
or benchmark acceptance. Completion and backup deadlines were unchanged.

The successful run exited zero; separate post-run checks confirmed all twelve owned
containers and networks absent and all eleven threads deleted. The complete local
suite passes 1,002 tests with zero skips, with type checking and build also passing.

## Eleven-session live attempt: failed before admission

The subsequent public-fixture attempt `452dcb27` used the audited and published
`9c99a2d` service images, including the eleven-upload capacity setting and finite
checkpoint-transfer diagnostics. It failed before admitting any session: the
driver treated transient `coverage.complete: false` during an inventory refresh
as terminal `FUNCTIONAL_POOL`, rather than waiting within the original deadline
for complete coverage. This identifies a driver readiness-handling defect; it
does not establish an agent, inference or checkpoint-transfer failure in this run.

Zero sessions, messages or checkpoints were created. All fourteen resources from
this attempt are confirmed absent. Control cleanup completed after a refreshed
exact absence check for the twelve unused children; the paired backup was then
cancelled and its cleanup completed. Both cleanup ledgers are terminal. The earlier
18 stopped CVMs still retain 360 GB of potentially billable disks.

The local eleven-session simulation remains a pass with the evidence limits above.
This live attempt provides no concurrency, agent-output, checkpoint or recovery
acceptance. The original fifty-session check remains deferred.

Source is now published on `codex/confidential-agent-platform` in
[draft PR #1](https://github.com/nearai-agent-market/tee-agents/pull/1). GitHub
verified the signature of the initial published head `d09a89cc549ad167bc10698c9f970b46e8cfdb09`.
Default `main` remains an empty signed baseline; the implementation is not merged.
This publication does not establish deployment, successful live sessions or recovery.

## Fresh eleven-session attempt: bootstrap deadline and complete cleanup

The fresh public-fixture attempt `0ffa8ffc` used the same `9c99a2d` service images.
The corrected functional driver waited through transient incomplete inventory
coverage instead of repeating the earlier immediate `FUNCTIONAL_POOL` failure.
It reached `FUNCTIONAL_DEADLINE` at 10:41:46 UTC with zero admissions and all
twelve children still `booting`. The last observed bootstrap diagnostics were
eleven `PHALA_BOOTSTRAP_UNAVAILABLE` and one `BOOTSTRAP_NOT_READY`. These finite
codes do not identify the underlying cause; no agent, inference or checkpoint
operation ran, and no fresh-worker recovery was attempted.

All twelve unused children were independently confirmed absent, followed by
the controller at 10:43:17 UTC and paired backup at 10:44:29 UTC. All fourteen
resources from this attempt are absent and both cleanup timers are inactive.
The original failed result retains its pending-cleanup snapshot; subsequent
terminal cleanup ledgers establish the final absence. The completed cleanup of
`452dcb27` and the earlier 18 stopped CVMs with 360 GB of retained disks remain
separate historical records. No live session or readiness gate passed.

Hosted CI independently passed for commit
`12f2d30ea07f9db83c3505a7c385fcf1be9bbcd9`: both `verify` and `runtime` succeeded
in [GitHub Actions run 51311181079](https://github.com/nearai-agent-market/tee-agents/actions/runs/51311181079).
The CI fixes give the required UID 1000 a disposable checkout while preserving
all Git history for publication scanning, and supply the coordinator fixture's
required thread-creation idempotency key. Production identity and API guards were
unchanged. These hosted code and local runtime checks do not establish successful
cloud bootstrap, live concurrency, checkpoint persistence or recovery.

## Single-worker startup isolation

The subsequent health-only run `689f98b4` used the same approved supervisor and
runtime images, one CVM and a ten-minute total limit. Its driver passed 24 focused
offline checks with zero skips before launch. Initial VM boot completed at
10:51:02 UTC; Phala accepted the sealed environment at 10:51:06 UTC without an
allowlist change. The worker TLS endpoint remained unavailable through the
original nine-minute work cutoff at 10:58:11 UTC.

Read-only container metadata showed both supervisor and verifier running. Later
uptime observations indicate that the supervisor restarted while the verifier
continued running. They do not identify the failing startup step. Container logs
were disabled and were not enabled; no raw log content was collected. The pinned
runtime manifest was available from the test host, which does not establish
successful download inside the CVM.

The run admitted no job and made no inference or Market call. The unused worker
was independently confirmed absent and its ledger marked cleaned at 10:58:49 UTC;
its timer and cleanup service are inactive. Earlier retained disks were untouched.
The next diagnostic requirement is a bounded, attested worker startup status
that distinguishes image loading, network probes and service initialization
without publishing raw logs. No live session or recovery success is claimed.

## Attested startup diagnostics and successful isolated worker

Commit `b54e5d8` adds a separate startup listener after validated sealed input and
TLS identity issuance. Its receipt-bound, finite status always returns HTTP 503;
the normal readiness listener takes over only after runtime image, network and
browser/tool checks pass. No raw command output is exposed, and failures do not
automatically retry initialization. Local verification passed 1,009 tests with
zero skips, type checking and build; hosted checks passed on the same commit.

The fresh health-only run `d56d4927` used the new immutable supervisor image and
the unchanged pinned agent runtime. It began at 11:55:45 UTC with a ten-minute
total limit. VM boot completed at 11:57:28 UTC and sealed configuration delivery
was accepted at 11:57:32 UTC. The observer verified the TLS/TEE channel and exact
bootstrap receipt before recording image-loading status from 11:58:32 through
12:02:41 UTC. Full readiness passed at 12:02:54 UTC, including the measured
network denial probes and runtime/browser/tool checks.

The driver immediately requested deletion. Its historical result reports
`healthy` with cleanup pending because deletion was asynchronous; the subsequent
read-only ownership check confirmed the exact worker absent and the cleanup
ledger completed at 12:04:03 UTC. Both cleanup units are inactive. No assignment,
inference call, checkpoint or Market mutation ran, and earlier retained disks
were untouched. This successful run does not establish the cause of earlier
startup failures or successful parallel sessions and recovery.

## Follow-up eleven-worker startup attempt

The next short live attempt used the same `b54e5d8` service images and existing
runtime. Its controller passed verified bootstrap, but the original work cutoff
arrived with twelve workers still booting and no admitted threads. Two successful
vendor-attested diagnostic reads from one owned worker reported
`runtime_image` / `starting`. These reads did not independently bind the sealed
bootstrap receipt and are diagnostic evidence only. No terminal image-load error
was captured, so this does not establish a root cause or a successful eleven-session run.

All twelve unused workers, the controller and its temporary backup were confirmed
absent through guarded cleanup. Cleanup timers were then stopped and verified
inactive. The earlier eighteen retained stopped CVMs were unchanged.

The runtime image measures 1.85 GB locally. It includes both the headless Chromium
shell used by browser MCP and an unused full Chromium installation of about
426 MiB. Commit `71a6b8e` installs only the headless shell. The final image is 1.42 GB,
about 24% smaller. Actual isolated browser MCP and coordinator suspend/restore
checks pass against that exact image; conversation and files survive a fresh
worker. The source/archive audit matches committed public files and excludes
private state and credential environment values. This is local functional
evidence; it does not establish faster cloud startup or live recovery.


## Eleven admitted sessions and retained checkpoint failures

Run `4de9b3e9` used the smaller runtime with the unchanged `b54e5d8` trusted
service images. It started at 12:40:12 UTC; control bootstrap passed at 12:43:00.
All twelve workers became ready at 12:52:13. Eleven distinct workers then leased
threads, and two full read sweeps observed all eleven message requests inflight.
These observations establish overlapping admitted turns, not completed useful
work, warm-allocation latency or successful benchmark acceptance.

The original work cutoff at 12:54:13 produced `FUNCTIONAL_DEADLINE`. The driver
reported failure with cleanup pending. No successful completion, committed
checkpoint or fresh-worker recovery was established. A verified cleanup pool
observation at 12:57:13 recorded ten quarantined workers, one leased worker and
one destroyed spare; all eleven assigned workers still needed checkpoints.
Ten recorded checkpoint failures were `capture/BACKUP_CANCELLED`. Four gateway
failures were retained: two `connect/ATTESTATION_UNAVAILABLE` and two
`upstream/INFERENCE_SDK_API_HTTP_STATUS` with HTTP 502. These finite codes do not
identify the exact backup phase or prove the cause of the attestation failures.

Guarded retention completed at 13:07:39: control, eleven assigned workers and
backup were confirmed stopped, with 260 GB retained. The unused spare was
independently confirmed absent. Both exact cleanup timers and services are
inactive. Earlier eighteen stopped resources were untouched, bringing the owned
retained total to 31 stopped CVMs and 620 GB of potentially billable disks.
No uncertain turn was replayed; retained disks are not proven recoverable.

Local follow-up reproduces an attestation burst failure: the control service
previously rejected challenges beyond four simultaneous quote operations. It now
keeps four active quote slots and at most sixteen waiters, each bounded to five
seconds. Eleven actual TLS clients pass with distinct synthetic verified evidence;
queue overflow, disconnect and expiry still fail closed. The live errors did not
retain their HTTP status, so this is not proof that the same limit caused them.

Backup deadlines now preserve a fixed stage code for queueing, authority, key
lookup, repository resolution and each trusted restic operation. External
cancellation still reports `BACKUP_CANCELLED`; deadlines, slot ownership,
checkpoint guards and preservation behavior are unchanged. Tests distinguish
queue, key, initialization, upload and verification deadlines and reject late
effects. All 1,015 tests pass without skips, along with type checking and build.
Those checks preceded deployment; the next focused run below identifies a backup
failure phase without resolving the earlier upstream HTTP 502s.


## Focused follow-up checks on the burst and deadline fixes

Commit `81a25be` passed hosted verification and runtime integration. The assembled
local eleven-session check also passed with all eleven turns completed,
independent restic checkpoints and one fresh-worker continuation. It used the
smaller actual runtime image; Phala, inference and attestation were synthetic.

A separate public-fixture OpenCode diagnostic made five real NEAR inference
requests and verified five receipts. The turn completed in 77.7 seconds, and all
its local resources were removed. This establishes current local runtime/provider
interoperability, not the cause of the cloud HTTP 502s or confidential runtime
and recovery readiness. It used the existing public-diagnostic policy; private
customer data approval remains absent.

Both `81a25be` trusted service images were built from committed public files,
checked as UID 1000, audited separately against source and archive layer digests,
and published with immutable references. No private application files or
credential environment values were present in those audited images.

Run `0a9694b4` deployed these images for two sessions. All three workers became
ready at 13:34 UTC. The two assigned threads each accumulated five verified NEAR
inference receipts, but the work deadline expired without a confirmed completed
result or committed checkpoint. Both workers recorded
`capture/BACKUP_SNAPSHOTS_TIMEOUT`. This isolates the timeout to restic snapshot
listing; inference receipts alone do not prove completion or output correctness.

The exact deployed control image lacks `/etc/ssl/certs` and its system CA bundle.
An actual restic subprocess in that image rejected a public HTTPS certificate
with `x509: certificate signed by unknown authority`, without using credentials.
Node's separate bundled roots explain why the Node storage probe did not detect
this image defect. The control Dockerfile now installs `ca-certificates`, and the
image regression checks a readable, root-owned bundle of valid CA certificates
plus the pinned restic executable. The new regression rejects the old image.
The rebuilt candidate passes that check as UID 1000 with 148 system CA
certificates, along with service imports and executable checks. All 1,015 tests,
type checking and build pass. This finding does not retroactively identify every
earlier timeout or establish live recovery.

The latest controller, two assigned workers and backup were confirmed stopped,
preserving 80 GB of disks. The unused spare was confirmed absent, and both exact
cleanup timers and services are inactive. Earlier retained resources are
unchanged: 35 owned CVMs are stopped with 700 GB of potentially billable disks.
No failed turn was replayed, and retained disks do not establish session recovery.

A focused public-fixture storage check then passed using the fixed controller
candidate as a local container against a fresh Phala-hosted S3 backend. Actual
restic capture/check, restoration after deleting the fixture's primary copy,
byte comparison and complete test-prefix purge finished in 33.7 seconds. Its
container was confirmed absent. An earlier disposable probe failed without a
detailed result; its prefix was not reused. This establishes container-to-cloud
storage interoperability, not execution inside a TEE or agent-session recovery.

Commit `6a5ff23` passed hosted verification and runtime integration. Both exact
service images passed the extended import check and separate source/archive
audits before publication. A fresh eleven-session run, `8d479679`, uses these
images and the existing public inference policy, with unchanged operation and
acceptance deadlines. Eleven workers were ready by 14:06:41 UTC, but the full
twelve-worker pool was not ready with enough time left to begin the workload.
The operator stopped the attempt before any thread was created or message sent.
This is an incomplete startup attempt, not an eleven-session success. All twelve
unused workers, control and backup were confirmed absent, and their exact cleanup
timers and services are inactive. Earlier retained disks were untouched.

The next hosting-only diagnostic uses an explicit `cold-start-23m-v1` timing
profile: a 23-minute parent limit, a 20-minute functional limit and a 17-minute
ordinary-work cutoff. Both existing three-minute cleanup reserves remain. The
previous 20/17-minute profile and all recorded results are unchanged. This allows
three more minutes for cold provisioning without changing individual turn,
storage, inference or attestation limits, concurrency, checkpoint requirements or
the frozen functional engine. All 169 affected offline operational tests pass
without skips, along with strict type checking. This diagnostic is separate from
the frozen production acceptance benchmark and does not change its thresholds.

The user deferred Market integration testing on 2026-12-23. The active validation
scope is hosting: eleven concurrent public-fixture sessions and one continuation
on a fresh worker, preserving conversation and files. No Market session or
assignment is needed for this check.

Run `dad78403` used the explicit 23-minute profile. Eleven workers became ready,
but Phala still reported the twelfth as processing with no instance identity at
14:31:15 UTC. The operator stopped the attempt before any thread or message was
created. All twelve unused workers, controller and storage were confirmed absent;
their exact cleanup timers and services are inactive. No agent-session result was
produced, and the earlier 35 stopped resources remain unchanged.

The next explicit diagnostic, `warm-start-30m-v1`, separates the clocks: at most
17 minutes for cold provisioning, then a 10-minute functional phase after the
pool is ready. That phase includes the functional driver's unchanged three-minute
cleanup reserve; the parent keeps another three minutes, for a 30-minute maximum.
The run ends on completion. Startup performs read-only pool observations and
records an immutable clock; cancelled or previously started phases cannot be
replayed. The frozen engine still independently checks all twelve workers before
admitting eleven sessions and requires completion, checkpoints and fresh-worker
continuation. Earlier profiles and results are unchanged.


Run `196818c0` reached all twelve ready workers at 14:57:18 UTC, after 754 seconds
of cold startup. Eleven distinct workers overlapped in two observation sweeps;
all eleven initial turns then completed and committed clean checkpoints. The
system CA fix therefore also worked in the live controller's backup path.

Recovery failed before fresh allocation. The first thread committed suspension,
but the API returned `503 PHALA_DELETE_UNCONFIRMED`: Phala had accepted deletion
and still reported the old worker on the immediate lookup. The unchanged
functional driver correctly refused to resume while destruction was unconfirmed.
This run proves eleven initial completions and checkpoints, not session recovery.

The provider fix submits one deletion and polls the exact worker for confirmed
absence within the existing operation deadline. Concurrent cleanup callers share
that operation. Timeout, unknown errors and mismatched identities remain failures;
checkpoint and lease checks are unchanged. All 28 provider tests and the full
1,018-test suite pass without skips, along with type checking and build. A fresh
live recovery check is still required. The failed run is undergoing guarded
cleanup; no agent message is replayed.


Cleanup reconciled eight already committed suspensions through the existing API,
only after two exact provider observations confirmed each worker absent. No turn
was replayed. All twelve children were subsequently confirmed absent. The old
pool had exhausted its retries and still retained a pending record for the unused
spare; bounded cleanup purged nine threads and left two pending. The controller
and backup were therefore stopped with their 40 GB of disks retained. All four
exact cleanup units are inactive. Including earlier retained resources, 37 owned
CVMs are stopped with 740 GB of potentially billable disks. This settlement is
compute shutdown, not completed data purge or recovery proof.

The deletion fix is published as `0222b3a`; hosted verification and runtime checks
pass. Both exact images passed real import/CA checks and separate source/archive
audits. The next live check focuses on two sessions and fresh-worker continuation,
since the eleven initial completions are already established. Market remains
outside the current hosting scope.


Focused run `4ab32359` used the fixed `0222b3a` images. Both initial sessions
completed with checkpoints. Suspension returned HTTP 200 after 28.1 seconds,
with the old worker confirmed destroyed; a different worker restored the exact
checkpoint and returned HTTP 200 after 6.0 seconds. A follow-up turn was admitted.
The original work deadline then expired before that turn's completion was
observed, so the recorded result remains `FUNCTIONAL_DEADLINE`, not a pass.
The turn settled with a clean generation-two checkpoint during cleanup. No turn
was replayed or test deadline changed.

All four worker VMs, including a replacement, plus the controller and backup were
confirmed absent. Thread purge completed, and all four cleanup units are inactive.
The earlier 37 stopped CVMs and 740 GB remain untouched. The subsequent eleven-
session run `77535503` uses the already tested `warm-start-30m-v1` schedule and the
same fixed images: its functional clock starts only after all twelve workers are
ready. The fixed engine and its recovery assertions are unchanged.


Run `77535503` reached twelve ready workers after 764.8 seconds of cold startup.
Its immutable functional clock then started, retaining the original work and
cleanup checks. All eleven initial turns overlapped on distinct workers and
completed with clean committed checkpoints. Suspension confirmed old-worker
deletion; a different worker enrolled the exact checkpoint, completed a new reply
with the prior conversation, and retained matching digests for all three saved
workspace files.

The recorded functional result has no failure and explicitly confirms eleven
initial completions, fresh-worker continuation and preserved file digests. These
checks completed before the work deadline. Its overall status remains
`incomplete`: the serial cleanup exceeded its initial three-minute window.
The parent recorded a healthy functional outcome with cleanup pending, and
separate guarded reconciliation was required. The original result is preserved;
this is public-fixture lifecycle evidence, not the full production benchmark,
Red Timmy report-quality acceptance, or a fifty-session claim.

Follow-up reconciliation completed the purge of all eleven threads. All thirteen
worker VMs, including the recovery worker and an unassigned replacement, were
confirmed absent before deleting the controller. Controller absence was confirmed
at 16:06:54 UTC; its dependent backup was then deleted and confirmed absent at
16:07:42 UTC. All four exact cleanup timers and services are inactive. The separate
cleanup settlement preserves the original `incomplete` result and its null
functional failure. No paid compute remains active from this run. The earlier
37 stopped CVMs and their 740 GB of potentially billable disks remain retained.
