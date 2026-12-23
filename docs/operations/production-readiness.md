# Production readiness gates

Current validation scope, approved 2026-12-23: **11 concurrent sessions and one
fresh-worker recovery**, with no endurance run. The original 50-session check is
deferred. The v3 benchmark profile identifies the reduced target explicitly;
existing v2 manifests and results remain fixed at 50. Neither live check has passed.
The user subsequently deferred Market integration testing: the current diagnostic
checks hosting with public fixtures. Market credentials or assignments are not a
dependency for that diagnostic.

Earlier eleven-session cloud result, 2026-12-23: attempt `4de9b3e9`, using the
`b54e5d8` service images and smaller `71a6b8e` runtime, reached twelve ready
workers at 12:52:13 UTC. Eleven distinct workers then admitted turns; two complete
observation sweeps found all eleven requests inflight. This establishes overlap
of admitted turns, not successful useful work or benchmark acceptance. The
original work cutoff arrived at 12:54:13 UTC before completion or recovery was
proven. A later cleanup observation recorded two attestation connection errors,
two upstream inference HTTP 502 errors, and ten checkpoint capture cancellations.
Those diagnostics do not identify all underlying causes.

The controller, eleven assigned workers and dependent backup are confirmed
stopped as of 13:07:39 UTC, preserving 260 GB of disks. The unused spare is absent
and the exact cleanup timers are inactive. Together with earlier retained
resources, 31 stopped CVMs retain 620 GB of potentially billable disks. Retention
does not establish recoverable checkpoints; uncertain turns are not replayed.
Earlier attempts `04d04230`, `0ffa8ffc` and `452dcb27` are fully cleaned.
Live continuation and 11-session readiness remain unproven.

Subsequent checks identified a missing system CA bundle in the control image,
which prevented restic from trusting HTTPS storage. Commit `6a5ff23` fixes it and
passes hosted CI and the actual image regression. A local fixed-image container
then completed backup, primary-loss restore, byte verification and purge against
a live cloud S3 backend in 33.7 seconds. This is storage interoperability, not TEE
agent-session recovery. Its eleven-session attempt `8d479679` was stopped before
admitting any threads because cold startup consumed the available work window.
All fourteen resources from that attempt are confirmed absent. The next explicit
diagnostic allows three more minutes for cold startup, preserving operation
limits and recovery checks; it does not alter production benchmark thresholds.
The current retained total from earlier failed assigned runs is 35 stopped CVMs
with 700 GB of potentially billable disks, not proven recoverable checkpoints.

A subsequent one-worker startup check (`689f98b4`) also failed to reach readiness
within its original limit. VM boot and sealed configuration delivery succeeded,
but the worker TLS endpoint remained unavailable. Container uptime observations
indicate a supervisor restart while the verifier stayed up; they do not establish
the underlying startup error. The unused worker is confirmed absent and its
cleanup timer is inactive. No agent job, inference call or Market effect ran.

With attested startup diagnostics added in `b54e5d8`, the next isolated worker
(`d56d4927`) passed live readiness at 12:02:54 UTC. Image loading occupied most
of startup; the pinned runtime, network denial, browser and tool checks then
completed. The worker was confirmed absent at 12:04:03 UTC and its cleanup timer
is inactive. This identifies a successful startup, not the cause of the earlier
failures, live session execution, parallelism or recovery.

This is a preproduction implementation, not a deployed confidential hosting service. `src/services/control-main.ts` and `src/services/worker-env.ts` assemble the trusted services with explicit release and storage configuration; the separate `src/control/server.ts` development entry point requires local mode. Local tests, real OpenCode/Chromium execution against synthetic services, simulated attestation, and unit benchmark fixtures establish functional behavior only. They do not establish confidential deployment, production durability, latency targets or live acceptance for either target.

## Current verification

- **Local:** 1,018 tests pass with zero skips, plus type checking and build. The assembled integration now completes 11 concurrent OpenCode sessions and restores conversation and files on a fresh worker using real TLS and restic. The previous default remains two sessions. Cloud provisioning, attestation and inference in that integration are synthetic.
- **Hosted CI:** checks passed for commit `6a5ff237fc9a64e2c39caa2a425dd925fee49a2d` in [GitHub Actions run 51348012043](https://github.com/nearai-agent-market/tee-agents/actions/runs/51348012043). The checks cover the tested code and local runtime fixtures; they do not establish live TEE or session acceptance.
- **Operational drivers:** 215 offline tests pass with zero skips across the two-session Market parent, immutable launch assembly, backup dependency, native lifecycle and read-only outcome components. Independent review and strict type checking pass. These checks make no real Market mutation or cloud provisioning call.
- **Live components:** verified Phala worker/control startup, public NEAR confidential inference, an operational cloud S3 backup/restore check, and authenticated Market MCP discovery have passed separately.
- **Live sessions:** hosting-only run `196818c0` reached twelve ready workers after 754 seconds of cold startup. Eleven distinct workers overlapped, and all eleven initial turns completed with committed checkpoints. Fresh-worker continuation failed before allocation: suspension returned `PHALA_DELETE_UNCONFIRMED` after Phala accepted deletion but still reported the old worker. The provider now polls for confirmed absence within its existing timeout; focused and full local checks pass, but the fix still needs a new live check. This fixture is not Red Timmy or Market acceptance; 50 remains deferred.
- **Resources:** 35 owned CVMs from earlier failed assigned runs are stopped with 700 GB of potentially billable disks. Their unused spares are absent and cleanup timers inactive. All fourteen resources from unassigned attempt `8d479679` are absent. Retained disks do not establish recoverable checkpoints. Failed or uncertain work is not replayed.

The [session investigation](live-session-investigation-2026-12-23.md) records the failed tests, fixes and evidence limits. See also the [component checks](live-service-preflight-2026-12-22.md) and [worker startup check](live-worker-preflight-2026-12-22.md).

## Immediate release dependencies

| Dependency | Current state | Required next result |
| --- | --- | --- |
| Current service images | The `6a5ff23` trusted service images include bounded attestation queueing, fixed backup deadline diagnostics and the system CA bundle. Exact committed inputs and image archives were audited before immutable publication; control and workers reached verified readiness. | Complete live session and recovery checks. Temporary registry publication does not establish a production registry or deployment readiness. |
| Eleven-session parallelism and recovery | `196818c0` completed eleven overlapping initial turns and committed checkpoints. Its recovery phase failed while awaiting old-worker deletion. | Deploy the tested asynchronous deletion fix and verify continuation on a different worker. Public-fixture lifecycle evidence alone does not establish Red Timmy report quality or the full live benchmark. |
| Market pilot, deferred by user | The local two-session driver connects immutable launch inputs, the native lifecycle, read-only MCP outcome checks and cleanup retention. It has offline coverage only. | Outside the current hosting test. A later Market acceptance run needs authorized assignments and real report/message outcomes through MCP. |
| Current test capacity | The pre-run account observation had 15 remaining running-CVM slots, 28 vCPUs and 56 GiB of RAM. Eleven workers, one recovery spare, control and backup require 14 medium CVMs, 28 vCPUs and 56 GiB. | Recheck capacity before provisioning and enforce the total budget. The topology fit that observation with no spare CPU/RAM capacity. It is not a current availability claim or reservation; the original 50-session capacity gate is deferred. |
| Public source release | Source is published on `codex/confidential-agent-platform` in [draft PR #1](https://github.com/nearai-agent-market/tee-agents/pull/1), with hosted checks passing at `6a5ff237fc9a64e2c39caa2a425dd925fee49a2d`. Default `main` remains an empty signed baseline; the implementation is not merged. | Complete PR review before merging. Source publication and CI do not establish deployment or live readiness; preserve existing audit references and signed-commit rules. |
| Private customer data | The current NEAR deployment policy is approved only for public diagnostics. | Approve the complete inference serving trust scope and the remaining production boundaries below. |

## Implemented code and remaining composition

| Boundary | Implemented and locally testable | Required before a production claim |
| --- | --- | --- |
| Control and worker lifecycle | Tenant authentication, durable SQLite state, lease/generation fencing, scoped capabilities, message queue, outbox reconciliation, local and remote coordinators, trusted guest factory, checkpoint-before-release lifecycle, TLS service bootstraps, authenticated authority callbacks and source/checkpoint transfer. Eleven concurrent local Docker/OpenCode sessions and fresh-worker continuation pass with real TLS and restic; attestation/inference/cloud remain synthetic. | Deploy the assembled control/storage/worker services with approved images, sealed bootstrap, certificate issuance and independent durable storage. Prove real guest identity, restart and unknown-outcome recovery. Local integration is not a Phala deployment. See [service composition](../engineering/service-composition.md). |
| Phala provisioning and pool | Official client adapter, complete measured manifest validation, durable provision intent/reconciliation, sealed bootstrap with exact configuration binding, exact-instance discovery, complete account inventory observation, capacity reservations, single-use warm workers, revision-safe readiness and bounded retries. | Approved account/workspace, region/resources, quota and total cost ceiling; one provisioning authority; actual API/schema compatibility; complete fresh inventory; reviewed pool limits; real creation/readiness/deletion evidence. Include control/build/quarantined/unmanaged CVMs in the cap. See [pool operations](pool.md) and [worker deployment](worker-deployment.md). |
| Identity, TLS and DNS | Nonce plus actual TLS peer-SPKI binding, full-verifier appraisal requirements, exact instance/release/KMS/epoch checks, ordinary certificate validation, scoped verified connections, no redirects; instance passthrough/custom-domain discovery validation. | Immutable approved compose/OS/runtime releases and advisory policy; deployed trusted full verifier; guest TLS certificate/key lifecycle; exact-instance TLS passthrough or reviewed custom-domain DNS; certificate rotation and stale-evidence tests on the real deployment. DNS routing and app health alone are insufficient. Verify the destination before credentials, private source or checkpoint transfer. |
| Secrets and service separation | Agent packages omit credentials. Scope checks separate agent capabilities from provider, Market, repository and storage credentials. Inference and Market handlers support final cancellation/fence checks. | Provision secrets only into their approved trusted service boundaries after destination verification; rotation/revocation and recovery procedure; private logs; capability transport and worker RPC authority. Deny agent access to the dstack socket, Docker socket, host mounts and provider credentials. The untrusted runtime image is not the trusted service composition. |
| Source and package identity | Explicit `agent.yaml` collection, bounded files, path/link rejection, credential-pattern scan, immutable content identity and runtime pins, source-only package registry, private-repository snapshot broker interface. | Attested build/storage ingress before private upload, authorization for exact repository snapshot, complete source-to-image build/provenance record, signed/reviewed release policy and immutable registry controls. Pattern scanning is not a complete secret audit. Package digests alone do not prove an attested build. |
| Dependency builds | Lockfiles are required when manifests declare supported dependency files. | **An isolated dependency-build executor is not implemented.** The registry rejects packages needing it with `BUILD_EXECUTOR_REQUIRED`. Supply a separate attested build CVM, reviewed dependency/network policy, bounded resources, untrusted-build isolation, immutable output/provenance and safe cleanup before accepting these packages. Do not execute install scripts in the control service. |
| Storage and recovery | File checkpoint validation, quiesced runtime roots, restic encrypted backup/restore/check wrappers, backup receipts before checkpoint commit, dstack-derived backup-key adapter, terminal deletion ledger, and an S3 adapter with bounded version/delete-marker/multipart purge and absence confirmation. Actual local restic and pinned SeaweedFS integration passed encrypted backup, primary-loss restore and full version/multipart purge over native TLS; neither is live cloud recovery. See [temporary storage test](../../deploy/backup/README.md) and [backup module](../../src/backup/README.md). | Independent production primary/backup storage, actual S3 backup/restore and complete purge evidence, quotas, retention, mount/encryption and KMS epoch policy. Recover metadata **and queued messages, artifacts, packages, outputs, receipts and pending mutation payloads**, not only runtime checkpoints. Place the deletion/epoch authority outside rolled-back metadata snapshots and prove disaster recovery does not resurrect deleted threads or old capabilities. Local host files and a second local directory are not a production failure-domain guarantee. |
| Verified NEAR inference | Exact SDK 0.5.0 adapter; approved model/deployment policy, including latest authenticated Compose Manager commit/file/digest/service scope and commit-pinned image provenance; E2EE v4; Node TLS binding; strict TCB and `provider_tee`; one SDK instance per request; buffered Chat/SSE; receipt verification before text/tool output; bounded queue, deadlines and cancellation; no provider fallback. | Real account credentials in the trusted gateway; reviewed gateway/model measurements, TLS identity and policy; complete serving trust scope, including GPU engine/model weights beyond a proxy-only deployment action; funded quota and capacity; deployed service authentication/egress; live receipt and error-path interoperability. Missing approvals fail closed. No approved live model or successful paid call is inferred from local fixtures. See [inference module](../../src/inference/README.md). |
| Market MCP and artifacts | Authenticated schema discovery; assignment-scoped local tools; official MCP upstream lifecycle; no REST fallback; durable mutation intent with unknown-outcome and deletion barriers; bounded credential-owning artifact transfer and opaque handles; operator-only complete local effect-status observations. Pinned OpenCode can discover and call the local gateway in a network-isolated synthetic probe. A private operational driver connects two approved assignments, fresh-worker continuation, native read-only upstream observation before cleanup, and retained storage after uncertain outcomes. | Execute the assembled driver on authorized real assignments; establish authoritative reconciliation of unknown mutations, owner-controlled submission/rework tests and approved file origins. Local completed effects alone do not establish upstream success; the driver requires positive scoped report/message receipts and authenticated MCP comparisons. Its current tests remain offline, and a matching upstream report does not establish report correctness or buyer acceptance. See [Market module](../../src/market/README.md). |
| Shell/browser/network isolation | Unprivileged Docker runtime profile, explicit local tools, trusted OpenCode configuration, loopback-only browser policy, persistent browser profile handling, dedicated-CVM firewall initialization and mandatory runtime denial probes before readiness. | Verify deny-by-default outbound traffic for agent shell, browser and descendants on an actual CVM, including direct DNS, Docker DNS and IPv6; only reviewed local gateway paths; process/resource quotas and no credential-bearing service exposure. Browser URL checks and a local internal Docker network are not proof of production enforcement. |
| Migrated Red Timmy package | Infrastructure-free source package, reviewed read-only instructions, verdict schema and explicit files; no legacy controller, credentials, polling or deployment code. | Independent rubric acceptance on authorized representative repositories, production gateway policy and fresh-worker conversation/artifact continuity. The package intentionally omits target-controlled runtime builds and executable attack material; it is not full parity with every legacy workflow. See [package scope](../engineering/red-timmy-package.md). |
| Acceptance evaluator | Frozen manifest, required privileged observer, active-overlap/ramp/restore/latency/resource checks, guarded runner adapter and negative regressions. | Implement and deploy the independent live observer/driver; freeze authorization, fixtures, model, windows, resources and budget; then collect actual acceptance evidence. No default observer or local test is accepted as live authority. See [benchmark contract](../engineering/benchmark.md). |

## Required live acceptance record

One authorized short functional run must demonstrate all of the following against the same approved migrated package and verified NEAR model. This checks parallelism and session recovery; it does not establish prolonged stability under load.

1. For the current v3 profile, ramp through 1, 5, 10 and 11 distinct assignments/threads, with 11 distinct real Phala CVMs concurrently doing real work over the frozen common interval (one second by default). Independently observed successful work intervals and fresh activity samples must cover that interval. Ready/queued/idle/sleeping/backoff/provider-admission-blocked sessions do not count. Work may finish after the observation interval, within the run deadline and owning lease. The deferred v2 profile retains its original 1, 5, 10, 25, 50 ramp.
2. A valid independently reviewed report and committed independently backed checkpoint from every session.
3. At least one fresh-worker restore after confirmed old-worker destruction, preserving file and conversation state, completing independently validated continuation and committing a new checkpoint. Other sessions may finish before recovery starts.
4. Exactly 11 eligible warm requests for the v3 concurrent cohort, with nearest-rank p95 from request to committed lease plus usable authenticated channel strictly below five seconds. Additional warm allocations are measured separately. The deferred v2 cohort remains exactly 50. Record cold provisioning, admission, restore and first-work timings separately.
5. Approved assignment ownership, real verification references, complete resource/cost accounting below frozen limits, and independent portable-package, network-isolation and no-artificial-wait gates. Deadline/budget/resource exhaustion is failure. Preserve unsaved state on failure.

The runner finishes as soon as the checks complete. Its frozen completion deadline (ten minutes in the template, at most fifteen minutes) is a failure ceiling, not a required test duration. There is no sustained-load or active-peer recovery requirement.

No such live record currently exists in this repository. Do not replace missing evidence with a synthetic run, estimated timings, idle worker count, agent-written boolean or successful unit-test total.

## Handling acceptance evidence

Keep raw confidential state, credentials, private source, prompts and reports out of public evidence. Publish only reviewed metadata and authenticated evidence references. Run the publication secret scan before each release. Source publication does not satisfy any deployment or live-readiness gate above.
