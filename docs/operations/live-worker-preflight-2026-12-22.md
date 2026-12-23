# Live worker startup preflight: 2026-12-22

One fresh Phala worker passed the startup contract at 20:07 UTC. The observer
used native TLS verification and the pinned full dstack verifier, checked fresh
evidence against the approved instance, complete Compose, OS, KMS and epoch
policy, and confirmed the exact sealed bootstrap receipt. Verified health
reported an unassigned worker with OpenCode 2.6.7 and successful browser/tool
startup probes. The measured entrypoint requires its actual network denial
probes to pass before exposing that health response.

The worker was never assigned an agent or customer source. Its upstream URLs
were reserved test addresses. No inference or Market operation occurred.

| Observation | Result |
| --- | --- |
| Official prepare / commit / encrypted environment update | Passed with complete manifest and OS pins |
| Exact physical node and KMS-specific gateway | Matched approved placement |
| Native TLS and fresh full vendor attestation | Passed |
| Exact bootstrap nonce and received environment digest | Matched independently persisted expectation |
| Unassigned runtime, browser and tools | Passed measured startup gates |
| Destruction of the owned empty worker | Confirmed absent at 20:08 UTC |
| Agent work, inference, Market, recovery, 50 sessions | Not exercised |

The successful run used one `tdx.medium` CVM with a 20 GB disk. From commit
submission to verified health took approximately 7 minutes 45 seconds. This is
cold startup, not warm allocation latency. No under-five-second claim follows
from this test. The conservative compute estimate for that run was $0.027;
this is an estimate, not a provider-enforced billing cap or invoice.

Four empty test workers were created during compatibility debugging, and all
four were confirmed deleted. The fixes selected a gateway by both physical node
and KMS identity, reviewed the backend's complete measured manifest, and waited
for explicit `running` / `in_progress:false` before the sole sealed update.
Unknown update outcomes were never replayed. The private driver additionally
learned Phala's initial `processing` state. Production bootstrap now preserves
the raw management flag instead of treating the SDK's default false as an
observed completion.

The reviewed complete Compose digest was
`0666cc65e20ee68f127d0f85b45a79654faa7e79ddc6d3ec116d766703101b03`;
the OS digest was
`e6cd2f2dad00b90830f6e4b647d98056e580590adbf70b3449830c6e69de7ca5`.
The runtime image digest was
`sha256:e21236a210b875fbbd2d06bec1e5d3e6b5ccc5322dbdfb36fd22125aa63bb223`.
These identify this observation, not an automatically approved future release.
The temporary image registry has finite retention.

Private QA captures 012 and 013 retain the successful startup and independent
deletion confirmation. Capture 012 exited with a pending asynchronous deletion;
capture 013 confirmed absence and closed its ownership ledger. Credentials,
encrypted environment payloads, commit tokens, prompts and source are excluded
from public evidence. New control/S3 changes were not part of this deployed
worker image. Production readiness still requires the separate
[acceptance gates](production-readiness.md).
