# Trusted control startup

`node src/services/control-main.ts /run/tee-config/control.json` starts the real control service as UID 1000. Starting its scheduler can provision and charge for Phala CVMs. The local unit and integration tests never invoke this executable or spend cloud funds.

All configuration and credential files must be canonical absolute paths to private regular files (mode 0600, no links). They must be outside every mutable data root. The executable accepts only a configuration **path** in argv. Do not pass account credentials in command arguments, agent bundles, Compose, evidence, or logs. The deployment must mount `/var/run/dstack.sock`, the pinned restic binary, these private files, primary storage and the independent backup filesystem into the trusted control service. Agents receive none of those mounts.

This structural example deliberately contains invalid approval placeholders. It is not a reviewed release or a usable deployment configuration:

```json
{
  "version": 1,
  "port": 4400,
  "certificatePath": "/run/tee-config/control-chain.pem",
  "privateKeyPath": "/run/tee-config/control-key.pem",
  "tenantCredentialsPath": "/run/tee-config/tenants.json",
  "dstackEndpoint": "/var/run/dstack.sock",
  "paths": {
    "state": "/var/lib/tee-control/metadata",
    "authority": "/var/lib/tee-control/authority",
    "packages": "/var/lib/tee-control/packages",
    "content": "/var/lib/tee-control/content",
    "checkpoints": "/var/lib/tee-control/checkpoints",
    "transferStaging": "/var/lib/tee-control/transfers",
    "gateway": "/var/lib/tee-control/gateway",
    "provisionJournal": "/var/lib/tee-control/provision",
    "bootstrapJournal": "/var/lib/tee-control/bootstrap"
  },
  "releasePath": "/run/tee-config/worker-release.json",
  "readiness": {
    "verifierOrigin": "http://verifier:8080",
    "caPath": "/run/tee-config/worker-root.pem",
    "evidenceTimeoutMs": 30000,
    "healthTimeoutMs": 5000,
    "readyLifetimeMs": 120000
  },
  "phala": {
    "apiKeyPath": "/run/tee-config/phala-token",
    "workspace": "REPLACE_WITH_EXPLICIT_WORKSPACE",
    "templatePath": "/run/tee-config/phala-template.json",
    "routing": {
      "kind": "gateway-passthrough",
      "gatewayDomains": ["REPLACE_WITH_APPROVED_GATEWAY_DOMAIN"],
      "guestPort": 4300
    },
    "apiTimeoutMs": 30000,
    "provisionTimeoutMs": 60000,
    "inventory": {"pageSize": 100, "maxPages": 100, "maxItems": 10000, "timeoutMs": 30000}
  },
  "bootstrap": {
    "templatePath": "/run/tee-config/worker-template.json",
    "pinnedKmsSigningKey": "REPLACE_WITH_APPROVED_COMPRESSED_KMS_SIGNER",
    "keyEvidence": "legacy-pinned-root",
    "timeoutMs": 60000
  },
  "pool": {"maxLive": 5, "desiredReady": 1},
  "backup": {
    "root": "/mnt/thread-backup/threads",
    "mountPoint": "/mnt/thread-backup",
    "rootEpoch": 0,
    "appEpoch": 0,
    "binary": "/usr/local/bin/restic",
    "timeoutMs": 300000,
    "maxParallel": 4
  },
  "inference": {
    "apiKeyPath": "/run/tee-config/near-token",
    "policyPath": "/run/tee-config/inference-policy.json"
  },
  "market": {
    "tokenPath": "/run/tee-config/market-token",
    "policyPath": "/run/tee-config/assignments.json",
    "uploadOrigins": ["https://REPLACE_WITH_APPROVED_UPLOAD_ORIGIN"],
    "downloadOrigins": ["https://market.near.ai"],
    "limits": {"maxArtifactBytes": 131072, "maxReportBytes": 131072, "operationTimeoutMs": 60000, "maxConcurrentOperations": 8, "maxDiscoveryPages": 5}
  },
  "limits": {
    "contentBytes": 4194304,
    "gatewayRecordBytes": 1048576,
    "gatewayThreadBytes": 16777216,
    "checkpoint": {"maxFiles": 20000, "maxBytes": 1073741824, "maxFileBytes": 268435456, "maxDepth": 32, "maxManifestBytes": 8388608}
  },
  "schedulerIntervalMs": 1000,
  "idleTimeoutMs": 600000,
  "requestTimeoutMs": 300000,
  "shutdownTimeoutMs": 30000
}
```

The backup mount must exist as a persistent filesystem in `/proc/self/mountinfo`, and its device must differ from every primary data root. A second directory, Docker overlay or tmpfs is rejected. This check establishes a separate mount; it does **not** prove independent hardware, durable replication, deletion of remote retained versions, or disaster recovery. Those properties require evidence from the deployed storage operator and a restore test. Pin both dstack key epochs according to the recovery plan; the example zeros are not an epoch recommendation. DirectoryBackupRepository is appropriate here only when its explicit mount has those reviewed properties.

The referenced private files have these contracts:

| File | Required contents |
| --- | --- |
| `tenants.json` | `{"tenants":[{"tenantId":"...","token":"..."}]}`; strong private tenant tokens, never source-controlled. |
| `worker-release.json` | The exact `PoolRelease` fields: release ID, approved compose and OS hashes, KMS provider ID, minimum app epoch, explicit advisory list, runtime version, image digest and state format. |
| `phala-template.json` | `PhalaTemplate` with pinned service images, the same approved measurements, fixed instance/OS/disk/KMS, and exactly `"environmentKeys":["TEE_BOOTSTRAP_ID","TEE_WORKER_BOOTSTRAP"]`. Compose must already forward these literal keys to the measured worker entrypoint. |
| `worker-template.json` | The validated worker template: image digest and published image reference, gateway domain, port, TLS root SPKI pin, local dstack socket, approved model profiles, and all four attested control destinations. No worker ID, nonce, account credential or client private key. The controller adds the exact worker ID; the sealed environment provides the nonce. |
| `inference-policy.json` | Full `InferencePolicy`, including exact model, independently reviewed NEAR gateway/model deployment measurements and build provenance, and explicit resource limits. See `src/inference/README.md`. No verifier override or permissive policy is available. |
| `assignments.json` | `{"assignments": [...]}` containing the explicit existing thread/assignment grants described below. An empty list authorizes no Market work. |

`legacy-pinned-root` selects the vendor-supported app-bound signature with an independently approved KMS signer. It makes no timestamp freshness claim. `timestamp-v1` requires fresh timestamp-protected evidence and fails closed if the provider returns only legacy evidence. Neither mode accepts an unsigned key or derives its trust pin from the same untrusted response.

The worker's `connections` object must contain `authority`, `packages`, `storage` and `gateway`. Each is a `ConnectionOptionsVerified` configuration without `clientIdentity` or `signal`: a fixed HTTPS control origin, the measured verifier origin, and an explicit attestation policy with the exact control instance ID. The guest supplies its private mTLS identity. Public CA PEM may be explicitly supplied; otherwise the guest uses its independently pinned dstack root. The control image must use a pinned measured verifier; the local HTTP exception is limited to the supported local verifier hosts.

Each assignment grant requires `tenantId`, `threadId`, `assignmentId`, `packageDigest`, `expiresAt` (Unix milliseconds), an explicit `tools` list and an explicit `outputKinds` list drawn from `message`, `progress`, `report`, `artifact`, `cancel`. Grants are operator authorization for these output classes to that assignment, **not content inspection or DLP**. The executable verifies the existing thread/package and binds the assignment at startup. Create a thread first with an empty grant list, then install its exact private grant and restart. This release intentionally has no agent-accessible grant or reconciliation endpoint. Unknown Market mutations remain blocked until an independently implemented trusted reconciliation path exists.

Gateway payloads, results, artifacts and verified inference metadata use private, synchronous FULL-durability SQLite records scoped by tenant/thread/assignment. Results are immutable; handles survive worker replacement. Authoritative deletion and a durable local tombstone prevent late callbacks from recreating records. Private source and prompts are not written to gateway logs. The control and gateway databases still need an operator-reviewed control-plane disaster recovery procedure; worker checkpoint recovery alone does not provide that procedure.

Startup authenticates and discovers the actual Market MCP catalog before listening. The scheduler records complete Phala account inventory before capacity work. Newly committed workers retain their cloud UUID even if encrypted bootstrap fails. An uncertain environment mutation is not repeated; readiness requires fresh attested health with the exact bootstrap nonce, the digest of the actual received sealed environment, and an unused healthy worker. The expected nonce and digest come from the trusted durable bootstrap record, and readiness refresh cannot replace that binding. The listener and services close without destroying an uncheckpointed worker. Shutdown imposes a process deadline for upstream SDK calls that do not settle after cancellation.

`maxLive` counts total accounted cloud capacity, including unrelated CVMs; it is not a dollar budget. Set capacity, instance type, retirement controls and test duration against the authorized compute spend before starting the scheduler. The short 50-session validation remains a live acceptance test, not a result of these local startup tests.

The inference policy must explicitly include `limits.maxConcurrentRequests` between 1 and 50. Use 50 only after approving the inference account quota and sizing the trusted control process and queue limits for that load. Concurrency multiplied by `responseBytes` must not exceed 256 MiB; this is a decrypted-payload admission bound, not an RSS estimate. Every admitted request owns a separate SDK client and evidence context. Cancelled requests retain their slot until their underlying SDK calls settle, preventing an unresponsive provider from creating unbounded background work.
