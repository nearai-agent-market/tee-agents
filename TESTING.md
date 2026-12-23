# Verification

Use the Node version in `.node-version`. The test framework is Node's built-in `node:test` with strict assertions. Unit and contract fixtures generate synthetic credentials; they do not read cloud credentials.

```bash
npm ci --ignore-scripts
bash scripts/install-check-tools.sh
npm run typecheck
npm test
npm run build
python3 scripts/scan-publication.py
```

`install-check-tools.sh` downloads exact restic and gitleaks releases and verifies their archived checksums. Without restic, the real backup tests explicitly skip; a skipped backup test is missing coverage. CI installs it before testing.

| Check | What it establishes | What it does not establish |
| --- | --- | --- |
| Control/store/API tests | Tenant separation, admission, cursor paging, lease fencing, terminal deletion, pending effects | Multi-owner availability or cloud database durability |
| Worker/storage tests | Whole-process stop barriers, immutable versions, checkpoint consistency, no uncertain-turn replay, fresh restore | Hardware isolation |
| Real restic tests | Encrypted backup, primary snapshot loss recovery, deletion/error behavior | Production object-store purge or dstack key continuity |
| Phala/pool/TLS tests | SDK request contracts, bounded allocation, TLS identity checks with synthetic verifier fixtures | Real CVM measurements or attestation |
| NEAR gateway tests | Strict configuration, bounded verified-output release and failure handling | Live confidential model availability or provider quota |
| Market tests | Scoped MCP routing, artifact handles, mutation reconciliation | Real Market assignments or end-to-end live Market compatibility |
| Benchmark evaluator tests | Rejects insufficient, overlapping, forged or local-only readiness evidence for the frozen target | An 11- or 50-session deployment |

## Service image import regression

Build the control and supervisor Dockerfiles from an isolated, allowlisted export
of the intended commit. For the permission regression, set exported source and
package files to `0600` and their directories to `0700` before building. The
Dockerfiles normalize public application modes while preserving root ownership;
never add private configuration or credentials to this build context.

```sh
node tests/services/image-import.integration.ts CONTROL_IMAGE_ID SUPERVISOR_IMAGE_ID
```

Supply exact local `sha256:` image IDs. This checks actual Node 24.22.1, UID1000,
readable root-owned source and package files, and imports the sealed control module
and worker composition/configuration modules in containers with no network, no
mounts, a read-only filesystem and all capabilities dropped. It also checks the
executable worker entrypoints with `node --check`, without running their code.
For the control image it also checks a root-owned, readable system CA bundle,
parses its CA certificates and invokes the pinned restic binary. Node's bundled
trust store does not supply trust roots to restic; local host backup checks can
therefore pass while a container without `ca-certificates` rejects HTTPS storage.
It never invokes a service entrypoint or reads credentials.
Version/config inspection alone is insufficient: inaccessible source directories
can pass those checks but prevent the service from loading. This is a local image
check, not evidence of live TEE readiness.

## Actual OpenCode integration

On Linux x86-64 with Docker and UID1000:

```bash
bash scripts/prepare-runtime.sh
docker build -f deploy/runtime/Dockerfile -t tee-agents-runtime:local .
node tests/worker/coordinator.integration.ts \
  "$(docker image inspect --format '{{.Id}}' tee-agents-runtime:local)"
```

The script sends authenticated HTTP deployment and message requests, checks output and idempotent retry, suspends the worker, restores a new worker, verifies prior conversation and workspace, sends a follow-up, and deletes the thread. It uses OpenCode 2.6.7 and synthetic inference on an internal Docker network. Temporary evidence stays under the ignored `.research/` directory. The script cleans up its own containers and network.

`prepare-runtime.sh` checks both the npm archive integrity and extracted OpenCode binary SHA256. The runtime base image is digest-pinned; OS dependency downloads can change the resulting image digest. Production approval must pin the final built image and measured release, not rely on the tag.

## Actual cross-service integration

```bash
node tests/services/platform.integration.ts \
  "$(docker image inspect --format '{{.Id}}' tee-agents-runtime:local)"
```

This exercises the assembled control and guest services over real TLS/mTLS, source and checkpoint HTTP transfers, SQLite, Docker/OpenCode and actual restic. Two threads run concurrently and one continues on a fresh worker with prior conversation and files. Only attestation, inference and the cloud provider are synthetic. See [service composition](docs/engineering/service-composition.md) for boundaries and limits. It creates and cleans up only its own local fixtures; it makes no cloud call and cannot establish live TEE, network isolation or 50-session readiness.

For the current 11-session local simulation, append `--sessions=11` to the same
command. This prepares 12 disposable workers, requires all 11 admitted turns to
overlap and complete, then verifies one fresh-worker continuation with prior
conversation and files. It explicitly sets eleven checkpoint upload slots and three concurrent backup slots, retaining the
same operation deadlines. This simulation does not establish live TEE or
successful-work overlap under the benchmark contract.

## Actual browser MCP integration

```bash
PLAYWRIGHT_BROWSERS_PATH=.tools/browsers \
  node node_modules/playwright-core/cli.js install --with-deps chromium
node tests/browser/browser.integration.ts
```

This uses the official MCP client and actual Chromium to render, fill, click, inspect and screenshot local HTML, reject an external navigation, and close the persistent profile cleanly. It does not prove a production network firewall.

After building the runtime image, run the same check in the unprivileged, read-only, network-disabled container:

```bash
node tests/browser/browser.integration.ts \
  "$(docker image inspect --format '{{.Id}}' tee-agents-runtime:local)"
```

## Actual local S3 backup integration

With Docker available, pull the exact official SeaweedFS image referenced by `BACKUP_STORE_IMAGE` in `src/backup/deployment.ts`, then run:

```bash
node tests/backup/deployment.integration.ts
```

This exercises actual SeaweedFS and restic through a locally verified HTTPS fixture: encrypted capture, primary-loss restore, paginated version/delete-marker purge, and unfinished multipart cleanup. It generates isolated test credentials and removes its owned container/data. It makes no cloud call and cannot establish Phala storage or provider disaster recovery. See [temporary backup deployment](deploy/backup/README.md).

## Live acceptance

The current live acceptance target is a short functional check of 11 genuinely concurrent sessions and one fresh-worker recovery preserving conversation and files; it requires no endurance run. Use the explicit v3 benchmark profile for 11. The original v2 profile remains fixed at 50 and is deferred; neither profile may reinterpret the other's evidence. Live cloud execution is separate and must use the reviewed deployment, explicit budget/quota and trusted observer. Record genuine verified receipts; do not mark a synthetic run as production-ready. Follow [production readiness](docs/operations/production-readiness.md). Never publish prompts, source, reports, access tokens or raw confidential state in acceptance artifacts.
