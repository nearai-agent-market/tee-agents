# Persistent pilot: 2026-12-23

A persistent Phala pilot is deployed at:

<https://74c02f74aea2515f66a4619958e1977e64ae7b16-8443s.dstack-pha1-prod9.phala.network>

This is an authenticated API. A responding URL alone is not sufficient: clients must verify the exact instance and release attestation before sending credentials or source. Tenant credentials and the prepared client profile remain private, outside Git.

## Observed checks

- GitHub publication and checks passed for source commit `52ace6a18210ee3195ca747f44c31a51c33d7d9f`. All three images were pulled anonymously by immutable digest.
- The controller passed real TLS/attestation and sealed-bootstrap verification.
- Authenticated storage read/write, versioning and probe cleanup passed. Storage holds encrypted checkpoints; this does not establish an attested storage endpoint or independent disaster recovery.
- One public-fixture task completed through NEAR AI inference, saved three files, and suspended with a persisted checkpoint.
- The original worker was confirmed destroyed. The same thread resumed at generation 2 on a different worker using its suspension checkpoint.
- A follow-up completed with the saved conversation marker and finding ID. All three file digests matched before and after recovery. The thread was suspended again with its state preserved.
- The prepared CLI independently read the saved thread through verified transport.

The first private test harness incorrectly compared the restored checkpoint ID with the earlier post-turn checkpoint, although suspension creates a newer checkpoint. That assertion stopped the harness after successful restoration. A continuation verified the actual suspension checkpoint and continued the same owned thread without replaying the initial task. The original failed assertion and subsequent evidence are retained privately.

## Capacity and limits

Configuration targets one ready worker and caps all owned, non-destroyed workers at two. Idle threads checkpoint and suspend after ten minutes. Cold provisioning is separate from warm allocation; a capacity-limited request can wait for a fresh worker.

The approved budget is $450/month including previously retained disks, excluding NEAR inference. The worker cap is not a provider billing cap. The controller and single-node storage are persistent; do not delete them while saved threads remain.

This check used public source and public prompts. Private customer data, live Market assignments, Red Timmy review quality, 50-session capacity, long-term certificate rollover and full production acceptance were not established by this run. The earlier 11-session check remains separate historical evidence.

See [pilot operations](persistent-pilot.md) and [production readiness](production-readiness.md).
