# Trusted operator observation and pool drain

The control service optionally mounts operator routes on its trusted TLS listener. Configure a separate `operatorTokenPath`, or sealed `credentials.operatorToken`; the sealed entrypoint publishes it as a private mode-0600 `operator-token` file. Omission preserves existing startup behavior and leaves these routes unavailable. The literal token must contain 43–256 base64url characters and differ from every tenant, Phala, inference, Market and backup credential. Generate it with a cryptographic random source and deliver it only through the approved sealed bootstrap. Neither tenant tokens nor worker certificates/capabilities grant operator access.

Clients must verify the exact control instance, native TLS chain and fresh channel-bound attestation before sending the bearer token. These routes are absent from the agent's scoped relay. They do not expose cloud account keys, commit tokens, lease epochs, capabilities, snapshot locations, prompts, source files or report contents.

`GET /v1/operator/pool` returns `tee-agents/operator-pool@1`: durable pool mode, inventory coverage, account counts and a bounded page of release-owned worker entries. Optional `limit` is 1–100 and `cursor` is the preceding `nextCursor`. Each entry includes its reservation/request identity, exact journaled management UUID/app identity, sanitized readiness measurements, assignment state and checkpoint/deletion provenance. The provisioning record must agree with the deterministic request name, full configured template hash and approved release. An unknown create remains an unresolved reservation; it is never reported as a confirmed worker UUID. Assigned entries include the immutable `enrollmentCheckpoint` and latest committed checkpoint separately.

Pagination is an observation of changing state, not an atomic account snapshot. Persist every page outside the controller before relying on it for test cleanup, and repeat enumeration after draining. Counts include all known account CVMs, including the controller, backup service and unrelated resources: `maxLive` is an account capacity bound, not a budget or a count of usable agent workers. These response records are observations, not independent permission to delete a CVM. A cleanup tool must recheck the owned resource and exact configured identity immediately before each effect.

`POST /v1/operator/pool/drain` accepts no body. It durably enters draining mode, stops new pool reservations, settles in-progress pool work, authorizes retirement only for never-assigned unused workers, and advances already-authorized cleanup through the existing pool controller. It returns HTTP 202 with `accepted:true` and `operationSettled`. If its bounded response deadline expires, `operationSettled:false` means the same fenced operation continues; callers may safely observe/repeat the drain. A settled call does not mean every owned CVM was deleted. Quarantined workers, uncertain creates, active assignments and failed checkpoints remain preserved. Previously authorized terminal or committed-checkpoint destruction may complete. Draining persists across ordinary controller restarts; service shutdown itself never calls drain or destroys all children.

Assigned threads retain the tenant lifecycle: complete and persist a checkpoint before suspension, confirm the former worker is destroyed, then allocate a fresh worker to resume. A failed checkpoint forbids that destruction. Terminal tenant deletion must complete its existing state and backup cleanup barriers. Keep the controller available until all assigned and unknown child resources are resolved; an external watchdog must retain ownership evidence to recover from an unreachable controller. This API alone does not provide external durable provisioning-journal replication or control-plane disaster recovery.

`POST /v1/operator/checkpoints/observe` accepts exactly:

```json
{
  "tenantId": "test-tenant",
  "threadId": "exact-thread-id",
  "generation": 2,
  "checkpointId": "exact-current-checkpoint-id",
  "paths": ["workspace/findings.md", "workspace/verdict.json"]
}
```

This is a read-only observation. `generation` is the current thread generation. Select at most 16 exact relative workspace file paths; an empty list returns only manifest metadata. Wildcards, traversal, other state roots, duplicate paths and default file enumeration are rejected. The response schema is `tee-agents/operator-checkpoint@1`, with `tenantId`, `threadId`, `threadGeneration`, `checkpoint:{id,digest,generation,packageDigest,imageDigest,bytes}` and `requestedFiles:[{path,digest,bytes}]`. Digests use `sha256:` prefixes. Missing selected files fail the whole observation without listing alternatives.

The handler reads the immutable supervisor-owned manifest through the normal checkpoint validator, verifies its digest and runtime/scope metadata, requires a backup receipt, and rechecks the exact settled active/suspended assignment, current epoch, generation, checkpoint and deletion fence immediately before output. It does not read live workspace contents or restore missing snapshots as a side effect. A newly resumed generation can still refer to the prior generation's latest checkpoint; that observation and its enrollment reference show the selected restore input, not completion of guest restoration. To demonstrate preserved files independently of model text, compare selected digests from the committed suspension checkpoint against a newly committed checkpoint captured by the fresh worker after continuation, and verify the worker UUID and generation changed. Local file/SQLite tests exercise this contract; live agent-session recovery and 50 concurrent sessions remain separate acceptance checks.
