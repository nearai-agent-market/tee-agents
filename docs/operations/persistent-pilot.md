# Persistent pilot operations

A persistent deployment needs a durable registry, a control CVM with persistent
state, a separate ciphertext storage CVM, and a bounded pool of disposable workers.
Publishing images does not deploy the platform or establish live readiness.

Use the immutable GHCR digests produced by `publish-images`. Confirm all three
images can be pulled anonymously before sealing a deployment; newly created GitHub
packages may require an organization administrator to make them public. Tags name
source commits for discovery, but release policies must approve exact image and
complete Compose measurements. Never include operator files in the build context.
The workflow preserves the previously exercised OpenCode runtime digest; changing
that runtime is a separate release requiring its integration checks.

For a small pilot, configure `pool.desiredReady: 1` and `pool.maxWorkers: 2`.
`maxWorkers` counts every owned worker that has not been confirmed destroyed,
including pending, quarantined and older-release workers. `pool.maxLive` remains
the independent account-wide cap and must include retained or unrelated CVMs.
Neither cap is a provider billing limit. The pilot budget ceiling is $450/month,
including the retained 740 GB of disks and excluding NEAR inference. This is a
budget constraint, not a quoted actual cost. Budget for retained disks, controller,
storage and the number of hours in the month. When the pool reaches its
cap, investigate retained or uncertain resources; do not raise the cap automatically.

The controller renews its 24-hour TLS certificate within six hours of expiry.
Attestation binds the certificate used by each TLS connection, including existing
connections during a listener rotation. Set `renewControlIdentity: true` on the
worker's four control connections. A changed control key permits fresh attestation
only after native TLS rejected the connection before sending any HTTP request.
The exact instance and release policy still apply. Unknown HTTP mutations are
never replayed. A failed renewal keeps the old listener and reports the finite
`IDENTITY_RENEWAL_FAILED` diagnostic; operator intervention is required
if issuance cannot recover before expiry.

Workers retain their lease-bound keys. Within six hours of certificate expiry,
unused workers are retired. Assigned sessions finish the current turn, stop claiming
queued messages, and checkpoint before suspension. Accepted messages remain durable
for a fresh worker. Failed checkpoint persistence preserves the worker. A ten-minute idle
timeout uses the same path. A user can resume a suspended thread on a new worker
with its saved conversation and files; this is persisted session state, not a
still-running process. Do not delete the controller or storage while threads remain.

The pilot storage deployment is a single-node SeaweedFS service containing encrypted
checkpoints. It has no independent disaster-recovery replica. Monitor disk usage,
pool quarantine, certificate-renewal errors and checkpoint failures. Preserve the
private deployment journals and tenant credentials outside Git. Shutdown requires
draining admission and confirming saved state before deleting owned resources;
expiration of a testing deadline must never delete a persistent platform.

Before handing over an endpoint, verify its actual attestation and sealed bootstrap
receipt, deploy a public fixture, complete a turn, suspend it, and confirm continuation
on a fresh worker. Record the observed endpoint and immutable release separately from
this runbook. Local tests, successful image builds and management status do not prove
that the endpoint is live. Private customer data and production readiness require the
remaining approvals and checks in [production readiness](production-readiness.md).
