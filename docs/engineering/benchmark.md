# Short live acceptance contract

The evaluator and guarded runner are implemented in [`src/benchmark`](../../src/benchmark). No live benchmark has been run, and this repository contains no passing live acceptance artifact. Unit fixtures are fabricated data for validating the evaluator; they are never release evidence.

This contract checks functional parallelism and session recovery without an endurance run. On 2026-12-23 the user reduced the current target to **11 sessions** and deferred the original 50-session check. Each profile is explicit and immutable:

| Profile | Manifest and result schema | Target | Ordered ramp | Status |
| --- | --- | --- | --- | --- |
| Current pilot | v3, with `targetSessions: 11` | Exactly 11 | 1, 5, 10, 11 | Required; no passing live record |
| Original scale check | v2, without a target field | Exactly 50 | 1, 5, 10, 25, 50 | Deferred; no passing live record |

V3 does not reinterpret existing v2 manifests, digests or results. Passing 11 cannot establish 50-session capacity. Both profiles require a short common work interval and at least one fresh-worker restore; neither establishes prolonged stability under load. V1 manifests and their removed endurance fields remain rejected.

## Freeze before admission

Copy the current [`benchmark-manifest.example.json`](benchmark-manifest.example.json) into private operational storage and replace every `REQUIRED_` value and zero limit. The unchanged original [`benchmark-manifest-50.example.json`](benchmark-manifest-50.example.json) preserves the deferred v2 profile. Both examples deliberately fail validation. Obtain the workload owner's authorization, approved model and release policies, representative repository fixtures, independent report rubric, capacity reservation and explicit cost ceiling first. The runner does not obtain authorization, provision funding or choose a model.

`freezeManifest(value, authority)` validates an exact manifest, calculates a canonical SHA-256 content identity using Node's established library, and calls the required durable `ManifestAuthority.freeze`. The authority must be create-only per run ID, validate `authorizationRef`, and record an immutable manifest before any run side effect. A digest is content identity, not attestation. Changing fixtures, policy, model, observation windows, resources or budget requires a newly authorized run and freeze.

The freeze pins the same migrated package, runtime image and OpenCode 2.6.7; exact approved NEAR model and verification-policy digest; Phala release and network policy; fixture set and report rubric; assignment environment; ramp; timing; and cost/resource limits. Assignments must be owner-controlled and non-paying, or belong to an explicitly agreed test environment. All budget fields are integer USD micro-units. Template values do not prescribe a spending amount.

## Observer trust boundary

`evaluateBenchmark(observer, runId)` reads a frozen manifest and bounded metadata through a privileged, read-only `BenchmarkObserver`. There is deliberately **no default production observer**, agent-uploaded evidence route, or JSON-file-to-live-result command. Both the adapter's `mode: 'live'` and each record's `origin: 'live'` are necessary checks; strings alone establish nothing.

The required `verifyAuthority(freeze, run)` implementation must resolve every evidence reference against independent durable records, match every field in the supplied snapshot, establish run membership and complete coverage, and reject inaccessible, missing or contradictory records. In particular it must authenticate:

| Record | Independent source and required binding |
| --- | --- |
| Worker and lease | Exact Phala management CVM and attested instance, reviewed policy, control-plane lease/generation, runtime/package pins, admission and destruction acknowledgements. |
| Activity and tools | Trusted supervisor execution and phase records, excluding queued, idle, sleeping, retry-backoff and provider-admission-blocked time. Agent prose or tool-request intent is insufficient. |
| Inference | Gateway's actual approved NEAR model, policy and successful `provider_tee` receipt; verification completion before release; complete usage including failed requests. |
| Work coverage | Actual execution intervals of successful tools or verified inference, bound to this session, covering the observed stage without gaps. Completion may follow the stage within the run and lease fences. |
| Report | Independent frozen-rubric validation of the real report and fixture scope, with content digest and byte count. |
| Checkpoint and restore | Durable commit including required independent backup; source checkpoint, old destruction, fresh worker, restored file/conversation digests, and independently validated continuation. |
| Allocation | Durable request/lease times, usable authenticated command channel, and the complete eligible-pool snapshot at the request instant. |
| Resources | All incurred and outstanding cost exposure, complete account CVM count, per-session CPU/memory/storage and gateway token/request accounting. |
| Release gates | Portable package behavior, deployment-enforced MCP-only isolation, and representative fixtures without artificial waiting, all bound to the frozen package/network/fixture digests. |

The observer must obtain clocks and coverage from a trusted common timing authority or validate their synchronization. It must not infer missing activity from an open HTTP connection, a running process, a worker's health boolean, or an agent's success claim. Semantic fixture/rubric validation and authenticity of upstream records remain adapter responsibilities. Returning from a no-op `verifyAuthority` cannot support a real acceptance claim.

## Numerical acceptance

All criteria are mandatory. Missing or malformed evidence produces `status: 'failed'` and bounded reason codes.

- Exactly the frozen target of 11 (v3) or 50 (v2) distinct threads and Market assignments on distinct Phala CVMs use the pinned package, runtime and model. A worker cannot be reused, and a thread's leases cannot overlap.
- Follow the exact ordered ramp for that profile. Each early stage lasts at least 1,000 ms. No nonparticipant may have actual work overlapping a ramp stage, even if its activity samples are absent.
- All target sessions share the frozen common interval of active work: 1,000 ms in the template, configurable from 1,000 to 60,000 ms. Actual execution intervals from eventually successful operations must cover that interval without gaps. Intervals are half-open, so zero-length work or an operation ending exactly at the start cannot count. Each session also needs authenticated fresh activity samples covering the common interval. The observation gap is 250 ms in the template, configurable from 100 ms to the smaller of 1,000 ms or half the common interval. This establishes overlap at the trusted supervisor's observation resolution; it is not continuous physical GPU-utilization proof. Unobserved gaps are not credited, and a point sample cannot fill a gap between operations.
- Every session has successful verified NEAR inference, an independently validated report after the common interval, and a later committed checkpoint. Generated output released before verification fails. Successful inference verification and release must both occur inside the owning worker's lease, strictly before its end fence.
- After the common interval, at least one thread restores on a fresh CVM with a greater generation. The old CVM must have confirmed destruction. File and conversation digests must match the source checkpoint; continued work and an independent continuation validation must exist. Inference continuation must be verified and released by restore completion, followed by a committed final checkpoint on the replacement worker. Every supplied restore must pass these checks. Other sessions may finish before recovery starts; active peers are not required.
- Exactly 11 (v3) or 50 (v2) eligible warm allocations cover the concurrent cohort before its active interval. Their requests must fall inside the frozen concurrent-request window of at most 1,000 ms. Every worker has one allocation record, preventing duplicated fast samples from diluting latency. Cohort warm p95 uses the nearest-rank method and measures request to committed lease plus usable authenticated command channel; it must be **strictly below 5,000 ms**. With 11 samples, nearest-rank p95 is the slowest sample. Worker admission must precede or equal eligibility, which must precede or equal the request. Later warm allocations have separate `additionalWarmAllocations` and `additionalWarmP95Ms` metrics and cannot dilute the cohort threshold. Cold allocations, admission delay, restore-to-ready and first useful work are also reported separately.
- All per-session resource caps, total live-CVM cap and cost ceiling hold. Gateway usage must reconcile to all observed inference requests. Final exposure must be recorded no earlier than run completion and no later than one observation window afterward. Cost includes outstanding liabilities and preserved/quarantined compute, not just settled invoices. Reaching the ceiling, a deadline, resource stop or failed termination is failure.

Successful operations need not finish inside the brief observation interval: inference verification and release may follow it, provided they satisfy the owning lease and run fences. The frozen completion deadline is ten minutes in the template and at most fifteen minutes. It is an upper bound on the whole run, not a required duration; the runner returns as soon as the checks finish. No artificial waiting is permitted to manufacture overlap.

The evaluator accepts at most 100,000 records in each general collection, 1,000 workers/restores, five stages, 50 sessions and 500,000 activity samples total. Operational freezes must fit these bounds. Error responses never include upstream exception text, prompts, reports, source or credential material.

## Runner adapter

`runBenchmark(manifest, { authority, observer, driver, signal, ... })` freezes first, checks prerequisites, calls `runStage` for each ramp value, calls `runRecovery(..., 1, ...)`, records completion, then evaluates authoritative evidence. The returned evidence must match the runner's exact frozen manifest and profile. A valid result for another target cannot satisfy the run. No cloud client or automatic entry point is bundled. Invoking a live driver is a separate authorized operational action.

The driver must enforce the supplied `BenchmarkRunGuard` immediately before every side effect and release; honor cancellation; observe its own work deadlines; and enforce resource limits in the underlying scheduler, gateways and cgroups. A 10–5,000 ms budget poll, default 1,000 ms, watches incurred plus outstanding exposure. Stale, unavailable or timed-out budget observations stop admission. Polling alone cannot make an unbounded operation fit a monetary ceiling: the production driver must reserve worst-case exposure before admitting it.

On cancellation, budget/deadline failure, driver error or failed evidence evaluation, `stopWork({ preserveUnsaved: true })` must fence admission, quiesce managed work and retain uncommitted state. It must never destroy unsaved/quarantined compute merely to meet the cap. Required cleanup or recording failures appear in the result and need operator reconciliation; evaluator failure codes are preserved. Every return, including success, permanently aborts the driver guard before monitoring stops. Drivers must bound cleanup operations; preserving state may leave ongoing storage/compute charges that the operator must account for. An evaluator failure after a completed run remains failure and requires investigation, not relabeling or automatic rerun.

## Local verification and outstanding work

```sh
npm run typecheck
node --test --test-timeout=30000 tests/benchmark/*.test.ts
```

Tests cover valid arithmetic using explicitly fabricated authority-shaped fixtures, synthetic adapter rejection, independent-authority failure, wrong models/receipts, inactive samples and gaps between work intervals, hidden nonparticipant work, CVM/assignment reuse, ramp and completion failures, one-restore continuity and completion ordering, warm eligibility and p95 dilution, budget/resource accounting, cancellation, bounded budget observation and preservation on failure. They do not execute cloud work or establish live readiness.

Remaining work is the production observer and driver composition, independent report/continuation validators, frozen authorized fixtures and resource budget, real Phala capacity, approved NEAR policy/credentials, owner-controlled Market assignments, and collection of an actual passing run. Publish only bounded operational metadata and evidence references; retain confidential reports, source, prompts, receipts and state in authorized private storage.
