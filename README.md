# tee-agents

OpenCode agent hosting with durable threads, disposable workers, and adapters for Phala confidential VMs and NEAR AI confidential inference.

**Status: preproduction implementation.** Local execution and failure handling are tested. Live public-fixture checks exercised 11 sessions and fresh-worker restoration; this does not establish full production acceptance or the deferred 50-session capacity target. A small [persistent Phala pilot](docs/operations/persistent-pilot-live-2026-12-23.md) is deployed and has passed a public-fixture recovery check; private customer workloads remain unapproved. See the [live check results](docs/operations/live-service-preflight-2026-12-22.md) and [readiness requirements](docs/operations/production-readiness.md).

A thread keeps its conversation and files after its worker stops. While active, it owns one worker exclusively. Follow-up turns reuse that worker; suspension saves a consistent checkpoint and destroys it. Resumption creates a fresh worker from the saved checkpoint. Used workers never return to the warm pool.

```mermaid
flowchart LR
  Builder[Builder source + agent.yaml] --> Control[Control API and immutable package registry]
  Client[Developer client] --> Control
  Control --> Pool[Verified warm worker pool]
  Pool --> Worker[One active thread per confidential VM]
  Worker --> OpenCode[OpenCode + code tools + local browser]
  Worker --> Storage[Durable checkpoints and encrypted backup]
  OpenCode --> Inference[Verified NEAR AI inference gateway]
  OpenCode --> MCP[Assignment-scoped Market MCP gateway]
  MCP --> Market[NEAR AI Agent Market]
```

The diagram describes the intended production boundaries. The runnable local server uses Docker and provides **no TEE guarantee**.

## Try the local implementation

Requirements: Linux x86-64, Node 24.22.1, Python 3, Docker for the runtime integration, and UID 1000 for bind-mounted runtime state. No cloud credentials are needed for tests.

```bash
npm ci --ignore-scripts
bash scripts/install-check-tools.sh
npm run typecheck
npm test
npm run build
```

Build the runtime image and exercise deployment, messaging, checkpointing, worker replacement, continuation and deletion through the real HTTP API:

```bash
bash scripts/prepare-runtime.sh
docker build -f deploy/runtime/Dockerfile -t tee-agents-runtime:local .
node tests/worker/coordinator.integration.ts \
  "$(docker image inspect --format '{{.Id}}' tee-agents-runtime:local)"
```

This test runs the pinned OpenCode binary against synthetic local inference. See [TESTING.md](TESTING.md) for what each check establishes.

## Provide an agent

Builders supply a source directory and an explicit manifest. Platform credentials, orchestration, VM provisioning and Market polling do not belong in the agent package.

```yaml
apiVersion: tee-agents/v1
name: my-review-agent
runtime: opencode@2.6.7
instructions: instructions.md
modelProfile: confidential-review
include: [instructions.md]
tools: [shell, files, browser-local, market-mcp]
```

Inspect the exact source transfer without sending it anywhere:

```bash
npm run cli -- inspect ./agents/red-timmy
```

The CLI also implements `deploy`, `thread create|lookup|get|messages|artifacts|resume|suspend|delete`, and `message`. Thread creation requires `--request-id` for durable idempotency; `thread lookup <request-id>` reconciles a lost response. Production transfers require a reviewed Phala policy and verified destination before credentials or source are sent. Tenant credentials come from `TEE_AGENTS_TOKEN`, never command arguments or `agent.yaml`. `--local` explicitly enables loopback development without attestation.

Source-only packages are supported. Packages requiring dependency installation return `BUILD_EXECUTOR_REQUIRED` until the isolated build executor is connected. Mutable package versions, symlinks, undeclared files and common credential-bearing files are rejected. Source scanning is defense in depth; builders must still exclude their secrets.

## First pilot and readiness

[Red Timmy](agents/red-timmy/README.md) contains review instructions, rules and the existing verdict schema. It contains no cloud provisioning, provider credentials or Market transport code. This first package performs read-only review; it does not claim parity with legacy attack-container execution. Agent communication with Market goes through the platform's scoped MCP gateway.

The current live acceptance target is a short functional check of **11 distinct sessions** doing real work concurrently on Phala workers, verified NEAR inference, and one fresh-worker restore preserving conversation and files. The default overlap is one second; no endurance run is required. The user deferred the original 50-session check on 2026-12-23. The two targets have separate frozen benchmark profiles; passing 11 does not establish 50-session capacity. A synthetic benchmark passing locally cannot satisfy either gate. See the [production readiness requirements](docs/operations/production-readiness.md).

The current diagnostic tests hosting with public source fixtures. Market sessions
and assignments are deferred and are not required for this hosting check. Passing
it would establish the tested lifecycle, not Red Timmy report quality or the full
production benchmark.

## Boundaries and operational limits

- Agent code, shell tools and the browser are untrusted. Their container must have no direct internet access, cloud credentials, Docker socket or dstack socket. Production egress policy is still a deployment obligation.
- The browser supports local HTML and approved loopback previews. It runs without a Chromium process sandbox inside the unprivileged agent container; the container and per-thread CVM are the isolation boundary. It is not a general confidential web-browsing proxy.
- Model and Market credentials stay in trusted gateways. Inference output is withheld until verification succeeds. Market mutations with an unknown outcome require reconciliation before another mutation can be sent.
- Checkpointing stops the complete runtime process boundary. Failed saves block normal teardown. Browser connections and running processes are not restored.
- Local storage is ordinary host storage. Restic provides encrypted independent checkpoint backups; queued message payloads and control metadata need an independent production durability/recovery composition before a production acknowledgement guarantee can be made.
- Only one control owner is supported. A control restart does not blindly replay a previously running turn. Recovery fences uncertain work and may require operator reconciliation.

Deployment contracts: [Phala](deploy/phala/README.md), [warm pool](docs/operations/pool.md), [persistent pilot](docs/operations/persistent-pilot.md), [inference gateway](src/inference/README.md), [Market MCP](src/market/README.md), [Red Timmy migration](docs/engineering/red-timmy-package.md).

Do not commit credentials, private repositories, state directories, logs or live evidence captures. Run `python3 scripts/scan-publication.py` before publishing changes. CI requires no secrets.
