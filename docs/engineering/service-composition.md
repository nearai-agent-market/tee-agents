# Trusted service composition

The control and worker bootstraps connect the existing lifecycle modules over TLS. The control process owns SQLite leases and admission, source packages, private content, checkpoint transfer, independently encrypted backups, and scoped inference/Market gateways. Each assigned worker owns exactly one thread generation and runs OpenCode in an unprivileged container.

| Boundary | Routes | Authority |
| --- | --- | --- |
| Customer → control | Deployment/thread/message API | Tenant credential; thread ownership |
| Control → worker | `/v1/worker/*` | Verified exact worker instance; fresh action-specific capability |
| Worker supervisor → control | `/v1/worker-authority/*`, `/v1/worker-package`, `/v1/checkpoints/*` | Worker TLS key previously recorded by verified readiness; exact current assignment and lease |
| Agent → guest relay | `/v1/chat/completions`, `/mcp` | Separate local scoped capabilities; fixed destinations |
| Relay → control gateways | Same fixed gateway routes | Verified control instance; fresh purpose-specific lease capability |

Public evidence preflight never receives client certificates, source, prompts or capabilities. Protected supervisor callbacks use mTLS; the control listener maps the actual peer SPKI to one uniquely assigned worker in its durable pool. It never trusts a worker-ID header. The public evidence route remains accessible without a client certificate. TLS certificates are still checked for hostname and chain validity in addition to the hardware evidence checks.

The guest relay cannot proxy arbitrary URLs or expose supervisor routes. Provider and Market account credentials remain in trusted control/gateway services. All agent-facing Market traffic uses MCP. A lost Market response is an unknown mutation outcome and is never automatically retried.

## Checkpoints and continuation

After the complete runtime process boundary stops, the supervisor captures conversation, workspace and browser state. It uploads a bounded manifest and ordered chunks over its verified mTLS connection. The control checks the exact lease, deployment pins and checkpoint barrier, validates the snapshot, completes restic backup and verification, and persists the resulting receipt before acknowledging capture. Authority callbacks then commit the checkpoint and turn or suspension. An acknowledgment loss never permits replaying a turn or destroying an uncommitted worker.

Trusted control configuration can set `limits.checkpointUploads` (under
`settings.limits` in sealed bootstrap) to an integer from 1 to 1,000. Omission
preserves the default of eight concurrent uploads. The 11-session test explicitly
sets 11; this does not increase the aggregate 4 GiB staging limit, upload lifetime,
per-checkpoint limits or backup concurrency. A rejected upload leaves the worker
and its uncommitted state intact; it does not trigger a replay.

Before each transfer POST, the worker refreshes attestation when the remaining identity lifetime is below the request window: the smaller of the configured request timeout and identity lifetime, minus 1,000 milliseconds, with a 1,000-millisecond minimum. It rechecks the lease after refresh and never repeats a POST after a lost acknowledgment or cancellation. This avoids starting a commit on an almost-expired identity; it does not extend the configured request or identity limits (30 and 60 seconds by default), or the backup deadline. A backup that exceeds the transfer request limit still leaves an uncertain capture requiring preservation and reconciliation.

A fresh worker downloads only the exact committed checkpoint assigned at enrollment. Source and checkpoint protocols transfer bytes and metadata, never local filesystem paths. If primary checkpoint storage is missing, the control rehydrates it from its trusted backup receipt before serving it. Terminal deletion aborts and settles the affected thread's transfers before purging its primary and backup copies; other threads need not finish first.

Shared content locks cover message admission, output persistence and final deletion. They are released while awaiting remote worker shutdown so callbacks cannot deadlock cleanup. Controller shutdown closes admission and transports without destroying unsaved workers.

## Executable guest

`src/services/worker-main.ts` accepts one protected configuration-file path, runs as UID1000, validates private file permissions and path separation, and starts the assembled guest. `src/services/worker-env.ts` is the sealed-environment path used by the measured dedicated-CVM entrypoint. Initial creation has no bootstrap configuration and cannot admit agents. The controller supplies the complete sealed configuration after receiving the management UUID; a public nonce in health distinguishes that exact bootstrap operation from another configuration.

`deploy/worker/init-network.sh` is intended only for a dedicated Phala worker CVM. It creates one empty owned internal bridge and scoped INPUT/FORWARD firewall rules. The only new host connection allowed from the bridge is its fixed relay port; forwarding is denied. Runtime flags direct DNS to container loopback and disable IPv6. These deployment rules require denial tests on the actual CVM before making a production isolation claim. They have not been applied to the shared development machine.

`deploy/services/Dockerfile` packages the trusted supervisor code, Docker CLI, network tools and pinned installed restic binary. The untrusted OpenCode image remains a separate artifact. Publish and approve the final registry image digests before deployment; tags and local image config IDs are not release approval.

## Verification evidence

The local cross-service integration uses actual TLS/mTLS, SQLite, package/checkpoint HTTP transfer, three disposable Docker guests, OpenCode 2.6.7 and restic. It proves two concurrent threads and continuation on a fresh worker with the prior conversation and workspace. Its dstack evidence, inference responses and cloud provider are synthetic. It does not prove live TEE operation, production network enforcement, NEAR model compatibility or 50-session readiness.

Run it with the local immutable runtime image ID:

```bash
node tests/services/platform.integration.ts sha256:YOUR_LOCAL_RUNTIME_IMAGE_ID
```

Appending `--sessions=11` runs the current simulation with 12 disposable workers, 11 upload slots and three backup slots. All 11 admitted turns must overlap and complete before one fresh-worker continuation. This mode has passed locally; the same synthetic-service limitations apply.

The script removes its own containers, networks and test certificates and saves sanitized evidence beneath the ignored `.research/` directory. Phala bootstrap, TLS issuance, encrypted environment updates and real inference remain separate live checks.

## Worker startup diagnostics

After sealed configuration and local TLS identity validation, the worker exposes
`tee-agents/worker-startup@1` on `GET /v1/health` with HTTP 503. It reports only
the bound worker/bootstrap/instance/image identity, sealed environment digest,
one fixed startup stage and an allowlisted error code. Runtime image loading,
network denial probes and service/browser initialization remain mandatory.
Observers must verify the TLS/TEE channel and exact bootstrap receipt before
using this status. It never constitutes readiness or evidence of an unassigned
worker; existing pool admission still requires verified `worker-health@1` and
HTTP 200 with all readiness and assignment checks.

The diagnostic listener has no RPC routes and closes before the normal worker
listener takes over. A startup failure keeps only the diagnostic listener,
without automatically retrying initialization. The deployment owner retains
responsibility for bounded cleanup. Failures before TLS identity issuance cannot
be observed through this endpoint. Raw command output and error messages are
never included.
