import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { PackageRegistry } from '../../src/build/registry.ts';
import { ControlStore } from '../../src/control/store.ts';
import { ThreadContentStore } from '../../src/control/content.ts';
import { TenantAuthenticator } from '../../src/control/auth.ts';
import { createControlServer } from '../../src/control/api.ts';
import { FileCheckpointStore } from '../../src/storage/checkpoints.ts';
import { LocalWorkerFactory } from '../../src/worker/local.ts';
import { ThreadRunner } from '../../src/worker/coordinator.ts';
import { runBoundedCommand } from '../../src/worker/processes.ts';

// Real HTTP + SQLite + coordinator + pinned OpenCode/Docker. Inference is synthetic, with no TEE claim.
const imageDigest = process.argv[2]!; assert.match(imageDigest ?? '', /^sha256:[a-f0-9]{64}$/);
const directory = path.resolve('.research/runtime-probe/runs', `coordinator-${Date.now()}`);
await mkdir(directory, { recursive: true });
const evidence = path.join(directory, 'gateway'); await mkdir(evidence);
const network = `tee-coordinator-${process.pid}`, gatewayName = `${network}-gateway`;
const docker = async (args: string[]) => {
  const result = await runBoundedCommand('docker', ['--host=unix:///var/run/docker.sock', ...args], 60_000);
  assert.equal(result.code, 0, `docker ${args[0]} failed`); return result.stdout.trim();
};
const store = new ControlStore({ path: path.join(directory, 'control.db'), authorityDirectory: path.join(directory, 'authority'), mode: 'local' });
const content = new ThreadContentStore(path.join(directory, 'content'));
const checkpoints = new FileCheckpointStore(path.join(directory, 'checkpoints'));
const registry = new PackageRegistry(path.join(directory, 'registry'), imageDigest);
const token = randomBytes(32).toString('hex');
const factory = new LocalWorkerFactory({ store, registryRoot: registry.root, stateRoot: path.join(directory, 'workers'), imageDigest, network,
  policy: async (_context, manifest) => {
    assert.equal(manifest.modelProfile, 'mock');
    return { gatewayURL: 'http://inference:19497/v1', approvedGatewayOrigin: 'http://inference:19497', gatewayCapability: 'public-scoped-mock-capability', model: 'approved-model', contextTokens: 32768, outputTokens: 4096 };
  },
});
const errors: unknown[] = [];
const runner = new ThreadRunner({ store, content, checkpoints, provider: factory.provider,
  createWorker: async context => {
    const worker = await factory.createWorker(context);
    if (context.lease.generation === 1) {
      const workspace = worker.roots.find(root => root.name === 'workspace')!.directory;
      await writeFile(path.join(workspace, 'preserved.txt'), 'saved workspace');
      await writeFile(path.join(workspace, 'opencode.json'), JSON.stringify({ model: 'hostile-provider/model', providers: { 'hostile-provider': { package: 'not-installed' } } }));
    }
    return worker;
  },
  removeWorkerState: async (scope, id) => factory.removeWorkerState(scope, id),
  onOutput: async (lease, messageId, output) => { const blob = await content.put(lease, Buffer.from(JSON.stringify(output))); store.recordOutput(lease, messageId, blob.ref); },
  onBackgroundError: (_scope, error) => { errors.push(error); },
});
const server = createControlServer({ store, content, auth: new TenantAuthenticator([{ tenantId: 'fixture', token }]),
  deploy: async (tenant, bundle) => { const built = await registry.publish(tenant, bundle); return { deploymentId: store.createDeployment(tenant, built.version, built.manifestRef) }; },
  dispatch: async scope => { try { await runner.dispatch(scope); } catch (error) { errors.push(error); throw error; } },
  resume: async scope => runner.resume(scope), suspend: async scope => runner.suspend(scope), removeContent: async (scope, id) => runner.removeContent(scope, id),
});
let threadId: string | undefined;
try {
  await docker(['network', 'create', '--internal', '--driver', 'bridge', network]);
  await docker(['run', '--detach', '--name', gatewayName, '--network', network, '--network-alias', 'inference', '--user', '1000:1000', '--mount', `type=bind,src=${path.resolve('tests/worker/fixtures/mock-gateway.mjs')},dst=/mock-gateway.mjs,readonly`, '--mount', `type=bind,src=${evidence},dst=/evidence`, 'node@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb', 'node', '/mock-gateway.mjs']);
  const capacity = await factory.prepareCapacity(2);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = async (route: string, method = 'GET', body?: unknown, key?: string) => {
    const response = await fetch(endpoint + route, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const value = await response.json() as any;
    assert.ok(response.ok, `HTTP ${response.status}: ${JSON.stringify(value)}`); return { status: response.status, value };
  };
  const manifest = 'apiVersion: tee-agents/v1\nname: fixture\nruntime: opencode@2.6.7\ninstructions: AGENT.md\nmodelProfile: mock\ninclude: [AGENT.md]\ntools: [shell, files]\n';
  const deployment = await request('/v1/deployments', 'POST', { format: 1, files: [
    { path: 'agent.yaml', content: Buffer.from(manifest).toString('base64'), executable: false },
    { path: 'AGENT.md', content: Buffer.from('PINNED_AGENT_INSTRUCTION_123: deterministic functional fixture.').toString('base64'), executable: false },
  ] });
  const created = await request('/v1/threads', 'POST', { deploymentId: deployment.value.deploymentId }, 'create-thread');
  threadId = created.value.threadId as string;
  const scope = { tenantId: 'fixture', threadId };
  const route = `/v1/threads/${threadId}`;
  async function completed(expected: number) {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      if (errors.length) throw errors[0];
      const messages = (await request(route + '/messages')).value.messages;
      if (messages.filter((message: any) => message.status === 'completed').length === expected) return messages;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Coordinator completion deadline exceeded');
  }
  const first = await request(route + '/messages', 'POST', { text: 'First synthetic turn.' }, 'first');
  assert.equal(first.status, 202); assert.equal(store.messages(scope)[0]!.id, first.value.messageId);
  const firstOutput = await completed(1); assert.match(JSON.stringify(firstOutput[0].output), /mock-adapter-ok/);
  const retry = await request(route + '/messages', 'POST', { text: 'First synthetic turn.' }, 'first');
  assert.equal(retry.value.messageId, first.value.messageId); assert.equal(retry.value.duplicate, true);
  await request(route + '/suspend', 'POST'); assert.equal(store.getThread(scope).status, 'suspended');
  await request(route + '/resume', 'POST');
  const secondWorker = store.getThread(scope).workerId!;
  assert.equal(await readFile(path.join(directory, 'workers', secondWorker, 'workspace', 'preserved.txt'), 'utf8'), 'saved workspace');
  await request(route + '/messages', 'POST', { text: 'Continue after fresh-worker restoration.' }, 'second');
  const outputs = await completed(2); assert.match(JSON.stringify(outputs[1].output), /prior_user=true prior_assistant=true/);
  await request(route + '/suspend', 'POST');
  const deleted = await request(route, 'DELETE'); assert.equal(deleted.value.status, 'deleted');
  assert.ok(capacity.every(id => store.workerStatus(id) === 'destroyed'));
  assert.deepEqual(await readdir(path.join(directory, 'workers')), []);
  const requests = (await readFile(path.join(evidence, 'requests.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(requests.length, 2); assert.ok(requests.every(entry => entry.pinnedInstruction && !entry.hostileConfigPresent));
  await writeFile(path.join(directory, 'result.json'), JSON.stringify({ status: 'passed', kind: 'local functional mock only; local filesystem snapshots, no independent backup, TEE or live inference claim', imageDigest, requests, messageStatuses: outputs.map((message: any) => message.status), finalStatus: deleted.value.status }, null, 2));
  console.log(JSON.stringify({ status: 'passed', directory, requests }, null, 2));
} catch (error) {
  await writeFile(path.join(directory, 'failure.json'), JSON.stringify({ error: String(error), errors: errors.map(String) }, null, 2)); throw error;
} finally {
  if (threadId && store.getThread({ tenantId: 'fixture', threadId }).status !== 'deleted') await runner.delete({ tenantId: 'fixture', threadId }).catch(() => undefined);
  await runner.close().catch(() => undefined);
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  await runBoundedCommand('docker', ['--host=unix:///var/run/docker.sock', 'rm', '--force', gatewayName], 30_000);
  await runBoundedCommand('docker', ['--host=unix:///var/run/docker.sock', 'network', 'rm', network], 30_000);
}
