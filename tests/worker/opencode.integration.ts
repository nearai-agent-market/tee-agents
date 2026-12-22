import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { FileCheckpointStore } from '../../src/storage/checkpoints.ts';
import type { MutableRoot } from '../../src/storage/checkpoints.ts';
import { WorkerSupervisor } from '../../src/worker/supervisor.ts';
import { OpenCodeRuntime } from '../../src/worker/opencode.ts';
import { DockerRuntimeBoundary, runBoundedCommand } from '../../src/worker/processes.ts';
import type { CheckpointRef, Lease, RuntimeVersion } from '../../src/core/contracts.ts';

// Real local OpenCode + Docker boundary + filesystem store. Inference is loopback-only fixture data.
const root = path.dirname(new URL(import.meta.url).pathname);
const image = process.argv[2];
assert.match(image ?? '', /^sha256:[0-9a-f]{64}$/);
const runName = 'adapter-' + Date.now();
const directory = path.resolve('.research/runtime-probe/runs', runName);
await mkdir(directory, { recursive: true });
const network = 'tee-probe-' + process.pid;
const gatewayName = network + '-gateway';
const events: string[] = [];
const docker = async (args: string[]) => {
  const result = await runBoundedCommand('docker', ['--host=unix:///var/run/docker.sock', ...args], 60_000);
  assert.equal(result.code, 0, `docker ${args[0]} failed`); return result.stdout.trim();
};
const gatewayEvidence = path.join(directory, 'gateway'); await mkdir(gatewayEvidence);
const agentPackage = path.join(directory, 'agent'); await mkdir(agentPackage);
await writeFile(path.join(agentPackage, 'AGENT.md'), 'PINNED_AGENT_INSTRUCTION_123: this is a deterministic functional fixture.');
const store = new FileCheckpointStore(path.join(directory, 'checkpoints'));
const version: RuntimeVersion = { packageDigest: 'sha256:' + 'b'.repeat(64), runtimeVersion: '2.6.7', stateFormat: 1, imageDigest: image! };
const guard = { signal: new AbortController().signal, assertActive: async () => {} };
let committed: CheckpointRef | undefined;
const supervisors: WorkerSupervisor[] = [];
const boundaries: DockerRuntimeBoundary[] = [];
async function worker(name: string, generation: number) {
  const base = path.join(directory, name); await mkdir(base);
  const roots: MutableRoot[] = [
    { name: 'workspace', directory: path.join(base, 'workspace') },
    { name: 'opencode-data', directory: path.join(base, 'data') },
    { name: 'opencode-codemode', directory: path.join(base, 'codemode') },
  ];
  for (const root of roots) await mkdir(root.directory);
  const lease: Lease = { tenantId: 'fixture', threadId: 'thread', workerId: network + '-' + name, generation, epoch: 'fixture', expiresAt: Date.now() + 120_000 };
  const boundary = new DockerRuntimeBoundary({ name: lease.workerId, image: image!, trustedConfigDirectory: path.join(base, 'trusted'), agentPackageDirectory: agentPackage, roots, network }); boundaries.push(boundary);
  const runtime = new OpenCodeRuntime({ boundary, baseURL: () => boundary.apiURL(), policy: { gatewayURL: 'http://inference:19497/v1', approvedGatewayOrigin: 'http://inference:19497', gatewayCapability: 'public-scoped-mock-capability', model: 'approved-model', contextTokens: 32768, outputTokens: 4096, instructionFiles: ['/agent/AGENT.md'] }, readinessTimeoutMs: 20_000 });
  const supervisor = new WorkerSupervisor({ lease, version, runtime, checkpoints: store, roots, guard,
    provider: { mode: 'local', provision: async () => ({ workerId: lease.workerId }), destroy: async () => { events.push('destroy-' + name); } },
    lifecycle: { beginCheckpoint: async () => { events.push('begin-' + name); }, commitCheckpoint: async (_lease, ref) => { committed = ref; events.push('commit-' + name); }, finishSuspend: async () => { events.push('suspend-' + name); }, recordWorkerDestroyed: async () => { events.push('destroyed-' + name); } },
  }); supervisors.push(supervisor);
  return { supervisor, runtime, roots };
}
try {
  await docker(['network', 'create', '--internal', '--driver', 'bridge', network]);
  await docker(['run', '--detach', '--name', gatewayName, '--network', network, '--network-alias', 'inference', '--user', '1000:1000', '--mount', `type=bind,src=${path.join(root, 'fixtures/mock-gateway.mjs')},dst=/mock-gateway.mjs,readonly`, '--mount', `type=bind,src=${gatewayEvidence},dst=/evidence`, 'node@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb', 'node', '/mock-gateway.mjs']);
  const first = await worker('first', 1);
  await writeFile(path.join(first.roots[0]!.directory, 'preserved.txt'), 'saved workspace');
  // This untrusted project config must not affect provider/model selection or process policies.
  await writeFile(path.join(first.roots[0]!.directory, 'opencode.json'), JSON.stringify({ model: 'hostile-provider/model', providers: { 'hostile-provider': { package: 'not-installed' } }, mcp: { servers: { hostile: { type: 'local', command: ['/not-present'] } } } }));
  await first.supervisor.start();
  await first.supervisor.runTurn(randomUUID(), 'First synthetic turn.');
  assert.equal(first.supervisor.phase, 'ready');
  assert.match(JSON.stringify(await first.runtime.history(guard)), /mock-adapter-ok/);
  await first.supervisor.suspend();
  assert.ok(committed);
  const second = await worker('second', 2);
  await second.supervisor.start(committed);
  assert.equal(await readFile(path.join(second.roots[0]!.directory, 'preserved.txt'), 'utf8'), 'saved workspace');
  await second.supervisor.runTurn(randomUUID(), 'Continue synthetic conversation after fresh-container restoration.');
  assert.match(JSON.stringify(await second.runtime.history(guard)), /prior_user=true prior_assistant=true/);
  await second.supervisor.suspend();
  const requests = (await readFile(path.join(gatewayEvidence, 'requests.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(requests.every(request => request.pinnedInstruction));
  await writeFile(path.join(directory, 'result.json'), JSON.stringify({ status: 'passed', kind: 'local functional mock only; no TEE/live inference claim', image, events, requests }, null, 2));
  console.log(JSON.stringify({ status: 'passed', directory, events, requests }, null, 2));
} catch (error) {
  const diagnostics = [];
  for (const suffix of ['first', 'second', 'gateway']) {
    const name = network + '-' + suffix;
    diagnostics.push({ name, logs: await runBoundedCommand('docker', ['--host=unix:///var/run/docker.sock', 'logs', '--tail', '30', name], 5000), state: await runBoundedCommand('docker', ['--host=unix:///var/run/docker.sock', 'inspect', '--format', '{{json .NetworkSettings.Ports}}', name], 5000) });
  }
  await writeFile(path.join(directory, 'failure.json'), JSON.stringify({ error: String(error), diagnostics }, null, 2));
  throw error;
} finally {
  for (const boundary of boundaries) await boundary.stopAndWait().catch(() => undefined);
  await runBoundedCommand('docker', ['--host=unix:///var/run/docker.sock', 'rm', '--force', gatewayName], 30_000);
  await runBoundedCommand('docker', ['--host=unix:///var/run/docker.sock', 'network', 'rm', network], 30_000);
}
