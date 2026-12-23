# Confidential worker pool

`WarmPoolController` maintains a reserve of unused Phala workers for one reviewed runtime release. Provisioning is separate from readiness: a running CVM becomes eligible only after fresh attestation of its actual TLS peer and a matching health response over that verified connection. Allocation consumes the worker permanently; suspension resumes the thread on another CVM after checkpoint recovery.

This implementation has local integration tests, including actual HTTPS connections and a simulated verifier. It has not demonstrated hardware attestation, cold-start timing, under-five-second warm allocation, or 50 simultaneous active sessions on Phala. Those remain live release gates.

## Wiring

Construct one controller with:

- `provider`: `PhalaWorkerProvider` with the durable provision journal and exact reviewed compose/OS hashes. Its methods bound API timeouts, reconcile ambiguous commit outcomes, and confirm deletion.
- `inventory`: `ControlStore.pool`, the `SqlitePoolInventory` sharing the allocator's database and transaction owner.
- `discover(workerId, signal)`: a read-only management adapter returning the exact worker's app ID, instance ID, origin, and booting/running/failed status. A running app-level endpoint or load-balanced origin is insufficient. Discovery must use the configured account and honor cancellation; the controller also enforces a deadline.
- `release`: explicit compose hash, OS image hash, KMS identity, minimum app epoch, advisory allowlist, runtime version, immutable image digest, and state format.
- `readiness`: the fixed trusted verifier origin, ordinary TLS trust configuration, evidence/health deadlines, and proof lifetime. The runtime cannot supply this verifier URL.
- `config`: total live-CVM limit, desired unused reserve, bounded operation concurrency, attempt ceilings, backoff, and inventory freshness.

Run `await pool.tick()` from a bounded periodic supervisor. Tick calls that overlap share the same promise. Every started operation settles before a tick rejects, so an error cannot accidentally release the controller's concurrency guard while other cloud calls are still running. There is one control process owner; this is not an active-active leader-election implementation.

Call `pool.drain()` for durable maintenance mode. It stops fresh admission/provisioning and waits for started calls; existing leases remain usable. Explicit authorized deletions can continue during later drain-mode ticks. Call `pool.close()` to stop this controller and await all started work. Neither operation deletes resources implicitly. Restarting a controller reads the persisted mode; resuming admission requires an explicit operational `inventory.setMode('active')`.

For planned shutdown of the unused reserve, call `pool.drainAndRetireUnused()`. It persists drain mode, waits for started calls, and queues retirement only for this release's owned booting/ready workers that have never been assigned. The shared transaction checks allocator status and every tenant reference before removing eligibility. The returned `queued` IDs are deletion intents, not confirmed cloud deletions: continue bounded `tick()` calls and verify destruction. `unresolved` IDs, including quarantined workers and creations without a confirmed identity, remain retained for reconciliation. Assigned workers retain their checkpoint/deletion requirements. Retirement does not reactivate the pool or refill it.

## Capacity and inventory

The cap counts **every non-destroyed reservation and CVM**: unused workers, leased workers, provisioning/booting workers, quarantined workers, pending deletions, build machines, control machines, and unmanaged account CVMs. The ready target includes unused provisioning/booting workers so retries do not continuously create replacements. A build reservation also consumes the shared provisioning budget.

Before a new create, the inventory commits a unique request ID and capacity reservation. The provider journals its own prepare/commit intent before calling the cloud. After a restart, the controller retries that same request ID; ambiguous commits are reconciled by the provider instead of issuing a new create. A cancellation racing a successful create preserves the resulting worker ID without reversing quarantine/deletion state.

The account observer must enumerate **all pages** in the configured account/workspace and call `store.pool.observeAccount(ids, complete, observedAt)`. A partial/failed listing sets `complete=false`. Coverage starts unknown; stale, future-dated, or incomplete coverage prevents provisioning. Unknown CVMs are tracked conservatively as unmanaged quarantined inventory. A cloud listing that sees a new CVM before `provision()` returns is merged into its durable reservation when the provider identity arrives.

All platform build/control provisioning must reserve through this same authoritative budget before creating a CVM. Observing an independently created machine afterward cannot prevent the outside caller from exceeding the cap. A dedicated account/workspace and a single provisioning authority are required for an enforceable total cap. Lowering the configured cap below live usage prevents creates; it does not delete active sessions.

This is a CVM-count cap, not a dollar spending cap. Monetary admission still needs a durable cumulative ledger with approved rates, outstanding create/delete exposure, storage charges and cleanup reserves. Postpaid balance is not a spending limit. Failed deletion and preserved unsaved workers can continue accruing charges; keep accounting and cleanup supervision alive after a test run is cancelled. Do not report the pool or benchmark adapter alone as enforcing a monetary ceiling.

If capacity is exhausted or no verified worker is ready, return the existing queued/unavailable allocation outcome and retry within the caller's deadline. Do not bypass the inventory by calling the provider directly. Quarantine consumes capacity until an explicit reviewed recovery/deletion decision; an unavailable destroy API also retains capacity.

## Atomic inventory contract

`PoolInventory` is deliberately narrow; its mutations resolve only after durable commit:

| Operation | Required transaction behavior |
| --- | --- |
| `reserveWorker` | Check active mode, fresh complete account coverage, all live roles, all provisioning reservations, ready pipeline target, and unique request identity; insert before any provider I/O. |
| `update(id, revision, patch)` | Compare-and-swap revision; preserve request/worker identity and monotonic `everAssigned`; remove allocator eligibility when a ready worker enters refresh/quarantine. |
| `markReady(id, revision, proof)` | Require the opaque verified `ReadinessProof`, current revision, active mode, matching worker/release, unspent state, and unexpired proof; atomically update pool and allocator rows; reset the successful readiness cycle's attempt count. |
| `retireUnused(id, revision, releaseId)` | Require draining mode or verified certificate expiry within six hours, matching revision/release, owned booting/ready state, a confirmed worker ID, no previous assignment and no tenant references; remove eligibility and record a request-bound unused-worker deletion authorization atomically. |
| Allocator lease transition | Set `everAssigned=true`, consume allocator eligibility, and advance the same pool revision in the lease transaction. |
| Suspend/delete transition | Record an explicit destroy authorization in the transaction that commits current checkpoint suspension or terminal deletion. |
| `setMode` | Persist mode; fresh allocation must consult it in the same transaction. |

Storing an evidence reference or caller-supplied boolean does not provide production admission. `ControlStore.registerReadyWorker` is restricted to local mode; Phala requires `markReady`.

## Health contract and evidence

The trusted supervisor owns `GET /v1/health`. Before answering, it verifies the runtime process, browser/tool readiness, zero active operations, and that the CVM has never accepted a thread. Agent code cannot write this state. Respond with:

```json
{
  "schema": "tee-agents/worker-health@1",
  "workerId": "exact-management-worker-id",
  "instanceId": "40-hex-character-attested-instance-id",
  "runtimeVersion": "reviewed-runtime-version",
  "imageDigest": "sha256:reviewed-image-digest",
  "stateFormat": 1,
  "everAssigned": false,
  "threadId": null,
  "phase": "unassigned",
  "activeOperations": 0,
  "browserReady": true,
  "toolsReady": true
}
```

`ReadinessProof.verify` first calls `connectVerifiedDestination`. The evidence binds a fresh nonce and the actual peer's SPKI, requires full DCAP/event-log/OS verification, approved release/KMS/instance/epoch, `UpToDate` TCB, and the explicit advisory policy. The subsequent health request uses that same origin-scoped SPKI binding and normal certificate validation. Redirects fail closed. No tenant source, credentials, or checkpoints are sent during pool readiness.

The stored ready record is short-lived metadata, **not an authorization token for sending secrets**. Assignment, source upload, and checkpoint transfer must establish a new verified destination and check the assigned identity before sending their payloads. Pool readiness closes its connection after the check. Renewal removes allocator eligibility before rechecking; an allocation racing renewal wins only through the shared revision transaction.

## Failure handling

Transient failures use exponential backoff with half-to-full jitter and explicit ceilings. Operation intent and the next retry deadline are durable before the call. The recovery delay must exceed normal provider operation timeouts; the single process owner must be fenced before a replacement starts. Hardware/policy/identity/used-worker failures quarantine immediately. Provision/readiness exhaustion quarantines; delete exhaustion leaves `destroy_pending` with retries stopped for operator reconciliation.

The pool deletes only `destroy_pending` workers with a current committed-checkpoint suspension authorization, terminal-deletion tombstone, or explicit unused-worker retirement authorization. The latter is bound to the exact creation request and release, and is invalid for any previously assigned worker. Quarantine, an expired lease, idle time, or a stale checkpoint alone does not authorize destruction. The production checkpoint transaction also requires its independent backup receipt. A successful provider delete must confirm the CVM no longer exists before the inventory releases capacity.

Lease expiry also does not authorize continuing from an absent or older checkpoint when the thread has unsaved state. Fresh allocation fails with `CHECKPOINT_RECOVERY_REQUIRED` while `needsCheckpoint` is set; the quarantined worker and interrupted message remain preserved for a separately implemented recovery path. Clean expired sessions may allocate a fresh worker using their committed checkpoint, without replaying completed messages.

The service refreshes account inventory at most once every 15 seconds after a successful scan, independently of its one-second session scheduler. Failed scans invalidate coverage and wait 60, 120, 240, then at most 300 seconds before retrying. Draining stops account-wide scans while allowing exact, already-authorized cleanup to progress. Lease fencing runs before management I/O. These intervals do not extend `inventoryMaxAgeMs`: stale or incomplete coverage still blocks all new reservations and provisioning, and a slow scan retains its original start timestamp.

Alert on unknown coverage, stuck provisioning, quarantine growth, exhausted retries, pending deletion, ready reserve depletion, and unexpected provider identity reuse. Tick results expose live/ready/pending/quarantined counts, capacity status, and bounded non-sensitive operation codes. Keep per-session source, prompts, credentials, and verifier evidence blobs out of these operational events.

## Verification

```sh
npm run typecheck
node --test --test-timeout=30000 tests/pool/*.test.ts
```

Tests exercise durable restart reconciliation without duplicate create, all-role capacity, provisioning limits, retry ceilings, failed intent writes, overlap/close/drain races, deletion authorization, TLS peer evidence plus health, spent-worker rejection, and the shared SQLite allocator's revision races and refresh behavior. The simulated verifier in these tests checks integration behavior; it does not constitute a hardware attestation result.
