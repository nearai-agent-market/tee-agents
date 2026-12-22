This is a deterministic functional fixture, not a live inference or TEE test. It exercises the real OpenCode executable through the implemented supervisor, Docker boundary, and filesystem checkpoint store.

Run with Node 24.22.1 and access to the local Docker daemon. The fixture containers use an internal Docker network; they do not have Internet egress. The image build/install commands fetch public dependencies.

```sh
npm install --prefix .research/opencode-fixture --save-exact @opencode/cli@2.6.7
cp .research/opencode-fixture/node_modules/@opencode/cli/bin/opencode.exe .research/opencode-fixture/opencode
docker --host=unix:///var/run/docker.sock build -f tests/worker/fixtures/Dockerfile -t tee-agents-opencode-probe:2.6.7 .research/opencode-fixture
docker --host=unix:///var/run/docker.sock image inspect tee-agents-opencode-probe:2.6.7 --format '{{.Id}}'
node tests/worker/opencode.integration.ts sha256:IMAGE_ID_FROM_PREVIOUS_COMMAND
```

The Dockerfile pins its Node base image; Node is used only by the mock gateway. The runtime adapter checks the executable reports OpenCode `2.6.7`. The tested Linux x64 executable SHA-256 is `e92f7128630d206bd32ae5a8e9adfed106b1c97082ffdc591e742ae6a396d34f`.

The test creates synthetic state under `.research/runtime-probe/runs`, checks per-turn full shutdown/save/restart, suspends, restores into another container, and confirms the previous model context and workspace. It supplies a hostile workspace configuration and verifies the approved model and read-only `/agent/AGENT.md` remain effective. Owned containers and the internal network are cleaned up afterward; evidence stays local.

The script uses UID/GID 1000 for the fixture image. Run it from a workspace writable by that user. It never uses real model or Market credentials. Browser and actual Market MCP execution are separate release tests.
# Full HTTP/coordinator fixture

After building the same pinned fixture image, run:

```sh
.tools/node_modules/node-linux-x64/bin/node tests/worker/coordinator.integration.ts sha256:IMAGE_ID
```

This additionally exercises authenticated deployment/thread/message APIs, durable SQLite acknowledgment, output retrieval, idempotency, coordinator serialization, local factory package checks, suspend/destroy, fresh-worker continuation and terminal deletion. It uses synthetic inference and local snapshots, not an independent backup service or attested cloud worker.
