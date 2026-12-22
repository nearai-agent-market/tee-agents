# Service interoperability checks: 2026-12-22

These are separate, bounded interoperability checks. They do not establish an
end-to-end agent session, session recovery or 50-session readiness.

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
