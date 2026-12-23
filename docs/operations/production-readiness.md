# Production readiness gates

Latest result, 2026-12-23: the `4a852c1` cloud deployment admitted two overlapping
sessions on separate verified Phala workers. Both reached checkpointing without a
recorded turn or inference failure, then failed with `capture/TRANSFER_UNCERTAIN`.
Neither checkpoint committed, and the captured history contains no assistant
output or file evidence. Live continuation and 50-session readiness remain unproven.
All four dependencies from this test are confirmed stopped, with 80 GB of disks
retained; the unused spare is independently confirmed absent. Including earlier
failed tests, 18 stopped CVMs retain 360 GB of potentially billable disks.

This is a preproduction implementation, not a deployed confidential hosting service. `src/services/control-main.ts` and `src/services/worker-env.ts` assemble the trusted services with explicit release and storage configuration; the separate `src/control/server.ts` development entry point requires local mode. Local tests, real OpenCode/Chromium execution against synthetic services, simulated attestation, and unit benchmark fixtures establish functional behavior only. They do not establish confidential deployment, production durability, latency targets or 50-session acceptance.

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

The latest local cross-service integration passed two parallel OpenCode sessions,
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
All fourteen retained CVMs are stopped, with 280 GB of disks still retained and
potentially billable. No failed turn was replayed. This does not satisfy live
agent completion, recovery or 50-session acceptance.

Subsequent local changes retain finite SDK fetch failure codes, expose bounded
operator-only thread receipt totals, and refresh a checkpoint channel before a
POST when its remaining identity lifetime cannot cover the request window.
An optional trusted turn timeout preserves the existing default and requires
parent RPC headroom when explicitly configured. All 879 tests pass with zero
skips, together with type checking and build. The assembled local two-session
and fresh-worker continuation test also passes, using real OpenCode, TLS/mTLS
and restic with synthetic inference, attestation and cloud provisioning. These
changes were included in the later `4a852c1` cloud deployment. They do not
establish the cause of the earlier failed run or successful live recovery.

The subsequent Market report-receipt change passes all 906 local tests with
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
provenance also verified. These observations identify the current mismatch,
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

The transfer error currently omits which request failed and its transport cause.
The deployed storage connection uses a 30-second request limit, while controller
backup work has a 300-second deadline including its queue. This is a possible
failure mechanism, not a proven cause for either request. No uncertain transfer
or agent turn was retried. At 03:05 UTC all four dependencies were independently
confirmed stopped with their disks retained; the exact paired cleanup timers
were suspended under the preservation record.

New local diagnostics retain the exact transfer action and a finite native
failure cause without changing the public `TRANSFER_UNCERTAIN` error or retrying
the request. An actual TLS regression records `commit/timeout`, preserves the
dirty worker and local snapshot, and keeps the outcome uncertain even if the
server later completes its backup. Legacy records receive no inferred cause.
All 933 local tests pass with zero skips, together with type checking and build;
this does not retrospectively identify the failed cloud requests.

The separate operator inventory-refresh and shutdown-ownership changes pass
924 local tests with zero skips, type checking and build, including independent
review of actual HTTPS shutdown and delayed SQLite writes. Inventory refresh
shares the existing observer, cadence and backoff while draining; failed shutdown
retains database ownership. These changes were not in the live test images.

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

## Implemented code and remaining composition

| Boundary | Implemented and locally testable | Required before a production claim |
| --- | --- | --- |
| Control and worker lifecycle | Tenant authentication, durable SQLite state, lease/generation fencing, scoped capabilities, message queue, outbox reconciliation, local and remote coordinators, trusted guest factory, checkpoint-before-release lifecycle, TLS service bootstraps, authenticated authority callbacks and source/checkpoint transfer. Two concurrent local Docker/OpenCode sessions and fresh-worker continuation pass with real TLS and restic; attestation/inference/cloud remain synthetic. | Deploy the assembled control/storage/worker services with approved images, sealed bootstrap, certificate issuance and independent durable storage. Prove real guest identity, restart and unknown-outcome recovery. Local integration is not a Phala deployment. See [service composition](../engineering/service-composition.md). |
| Phala provisioning and pool | Official client adapter, complete measured manifest validation, durable provision intent/reconciliation, sealed bootstrap with exact configuration binding, exact-instance discovery, complete account inventory observation, capacity reservations, single-use warm workers, revision-safe readiness and bounded retries. | Approved account/workspace, region/resources, quota and total cost ceiling; one provisioning authority; actual API/schema compatibility; complete fresh inventory; reviewed pool limits; real creation/readiness/deletion evidence. Include control/build/quarantined/unmanaged CVMs in the cap. See [pool operations](pool.md) and [worker deployment](worker-deployment.md). |
| Identity, TLS and DNS | Nonce plus actual TLS peer-SPKI binding, full-verifier appraisal requirements, exact instance/release/KMS/epoch checks, ordinary certificate validation, scoped verified connections, no redirects; instance passthrough/custom-domain discovery validation. | Immutable approved compose/OS/runtime releases and advisory policy; deployed trusted full verifier; guest TLS certificate/key lifecycle; exact-instance TLS passthrough or reviewed custom-domain DNS; certificate rotation and stale-evidence tests on the real deployment. DNS routing and app health alone are insufficient. Verify the destination before credentials, private source or checkpoint transfer. |
| Secrets and service separation | Agent packages omit credentials. Scope checks separate agent capabilities from provider, Market, repository and storage credentials. Inference and Market handlers support final cancellation/fence checks. | Provision secrets only into their approved trusted service boundaries after destination verification; rotation/revocation and recovery procedure; private logs; capability transport and worker RPC authority. Deny agent access to the dstack socket, Docker socket, host mounts and provider credentials. The untrusted runtime image is not the trusted service composition. |
| Source and package identity | Explicit `agent.yaml` collection, bounded files, path/link rejection, credential-pattern scan, immutable content identity and runtime pins, source-only package registry, private-repository snapshot broker interface. | Attested build/storage ingress before private upload, authorization for exact repository snapshot, complete source-to-image build/provenance record, signed/reviewed release policy and immutable registry controls. Pattern scanning is not a complete secret audit. Package digests alone do not prove an attested build. |
| Dependency builds | Lockfiles are required when manifests declare supported dependency files. | **An isolated dependency-build executor is not implemented.** The registry rejects packages needing it with `BUILD_EXECUTOR_REQUIRED`. Supply a separate attested build CVM, reviewed dependency/network policy, bounded resources, untrusted-build isolation, immutable output/provenance and safe cleanup before accepting these packages. Do not execute install scripts in the control service. |
| Storage and recovery | File checkpoint validation, quiesced runtime roots, restic encrypted backup/restore/check wrappers, backup receipts before checkpoint commit, dstack-derived backup-key adapter, terminal deletion ledger, and an S3 adapter with bounded version/delete-marker/multipart purge and absence confirmation. Actual local restic and pinned SeaweedFS integration passed encrypted backup, primary-loss restore and full version/multipart purge over native TLS; neither is live cloud recovery. See [temporary storage test](../../deploy/backup/README.md) and [backup module](../../src/backup/README.md). | Independent production primary/backup storage, actual S3 backup/restore and complete purge evidence, quotas, retention, mount/encryption and KMS epoch policy. Recover metadata **and queued messages, artifacts, packages, outputs, receipts and pending mutation payloads**, not only runtime checkpoints. Place the deletion/epoch authority outside rolled-back metadata snapshots and prove disaster recovery does not resurrect deleted threads or old capabilities. Local host files and a second local directory are not a production failure-domain guarantee. |
| Verified NEAR inference | Exact SDK 0.5.0 adapter; approved model/deployment policy, including latest authenticated Compose Manager commit/file/digest/service scope and commit-pinned image provenance; E2EE v4; Node TLS binding; strict TCB and `provider_tee`; one SDK instance per request; buffered Chat/SSE; receipt verification before text/tool output; bounded queue, deadlines and cancellation; no provider fallback. | Real account credentials in the trusted gateway; reviewed gateway/model measurements, TLS identity and policy; complete serving trust scope, including GPU engine/model weights beyond a proxy-only deployment action; funded quota and capacity; deployed service authentication/egress; live receipt and error-path interoperability. Missing approvals fail closed. No approved live model or successful paid call is inferred from local fixtures. See [inference module](../../src/inference/README.md). |
| Market MCP and artifacts | Authenticated schema discovery; assignment-scoped local tools; official MCP upstream lifecycle; no REST fallback; durable mutation intent with unknown-outcome and deletion barriers; bounded credential-owning artifact transfer and opaque handles; operator-only complete local effect-status observations. Pinned OpenCode can discover and call the local gateway in a network-isolated synthetic probe. | Authoritative reconciliation of unknown mutations; live Market parent/test-driver wiring and independent MCP outcome observation; owner-controlled lifecycle/submission/rework tests and approved file origins. The scoped effects endpoint reports local durable status, not independent upstream success. The separate two-session Market client has only synthetic contract coverage and no live execution entry point. Model-initiated gateway use in a local probe does not establish real Market success. See [Market module](../../src/market/README.md). |
| Shell/browser/network isolation | Unprivileged Docker runtime profile, explicit local tools, trusted OpenCode configuration, loopback-only browser policy, persistent browser profile handling, dedicated-CVM firewall initialization and mandatory runtime denial probes before readiness. | Verify deny-by-default outbound traffic for agent shell, browser and descendants on an actual CVM, including direct DNS, Docker DNS and IPv6; only reviewed local gateway paths; process/resource quotas and no credential-bearing service exposure. Browser URL checks and a local internal Docker network are not proof of production enforcement. |
| Migrated Red Timmy package | Infrastructure-free source package, reviewed read-only instructions, verdict schema and explicit files; no legacy controller, credentials, polling or deployment code. | Independent rubric acceptance on authorized representative repositories, production gateway policy and fresh-worker conversation/artifact continuity. The package intentionally omits target-controlled runtime builds and executable attack material; it is not full parity with every legacy workflow. See [package scope](../engineering/red-timmy-package.md). |
| Acceptance evaluator | Frozen manifest, required privileged observer, active-overlap/ramp/restore/latency/resource checks, guarded runner adapter and negative regressions. | Implement and deploy the independent live observer/driver; freeze authorization, fixtures, model, windows, resources and budget; then collect actual acceptance evidence. No default observer or local test is accepted as live authority. See [benchmark contract](../engineering/benchmark.md). |

## Required live acceptance record

One authorized short functional run must demonstrate all of the following against the same approved migrated package and verified NEAR model. This checks parallelism and session recovery; it does not establish prolonged stability under load.

1. Ramp through 1, 5, 10, 25 and 50 distinct assignments/threads, with 50 distinct real Phala CVMs concurrently doing real work over the frozen common interval (one second by default). Independently observed successful work intervals and fresh activity samples must cover that interval. Ready/queued/idle/sleeping/backoff/provider-admission-blocked sessions do not count. Work may finish after the observation interval, within the run deadline and owning lease.
2. A valid independently reviewed report and committed independently backed checkpoint from every session.
3. At least one fresh-worker restore after confirmed old-worker destruction, preserving file and conversation state, completing independently validated continuation and committing a new checkpoint. Other sessions may finish before recovery starts.
4. At least 50 eligible warm requests including the concurrent cohort, with nearest-rank p95 from request to committed lease plus usable authenticated channel strictly below five seconds. Record cold provisioning, admission, restore and first-work timings separately.
5. Approved assignment ownership, real verification references, complete resource/cost accounting below frozen limits, and independent portable-package, network-isolation and no-artificial-wait gates. Deadline/budget/resource exhaustion is failure. Preserve unsaved state on failure.

The runner finishes as soon as the checks complete. Its frozen completion deadline (ten minutes in the template, at most fifteen minutes) is a failure ceiling, not a required test duration. There is no sustained-load or active-peer recovery requirement.

No such live record currently exists in this repository. Do not replace missing evidence with a synthetic run, estimated timings, idle worker count, agent-written boolean or successful unit-test total.

## Handling acceptance evidence

Keep raw confidential state, credentials, private source, prompts and reports out of public evidence. Publish only reviewed metadata and authenticated evidence references. Run the publication secret scan before each release. Source publication does not satisfy any deployment or live-readiness gate above.
