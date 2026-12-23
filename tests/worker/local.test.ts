import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, chmod, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PackageRegistry } from '../../src/build/registry.ts';
import { ControlStore } from '../../src/control/store.ts';
import { LocalWorkerFactory } from '../../src/worker/local.ts';
import type { WorkerContext } from '../../src/worker/coordinator.ts';

const imageDigest = `sha256:${'b'.repeat(64)}`;
async function fixture(t: TestContext, tools = '[files]') {
  const directory = await mkdtemp(join(tmpdir(), 'tee-local-worker-'));
  const store = new ControlStore({ path: join(directory, 'db'), authorityDirectory: join(directory, 'authority'), mode: 'local' });
  const registry = new PackageRegistry(join(directory, 'registry'), imageDigest);
  const built = await registry.publish('tenant', { format: 1, files: [
    { path: 'agent.yaml', content: Buffer.from(`apiVersion: tee-agents/v1\nname: fixture\nruntime: opencode@2.6.7\ninstructions: AGENT.md\nmodelProfile: mock\ninclude: [AGENT.md]\ntools: ${tools}\n`).toString('base64'), executable: false },
    { path: 'AGENT.md', content: Buffer.from('Synthetic local instructions.').toString('base64'), executable: false },
  ] });
  const scope = store.createThread('tenant', store.createDeployment('tenant', built.version, built.manifestRef));
  const commands: string[][] = [];
  const factory = new LocalWorkerFactory({ store, registryRoot: registry.root, stateRoot: join(directory, 'workers'), imageDigest, network: 'test-internal',
    policy: async (_context, manifest) => { assert.equal(manifest.modelProfile, 'mock'); return { gatewayURL: 'http://inference:19497/v1', approvedGatewayOrigin: 'http://inference:19497', gatewayCapability: 'synthetic-capability-123', model: 'approved-model', contextTokens: 32768, outputTokens: 4096 }; },
    command: async (_command, args) => { commands.push(args); return { code: 0, stdout: args.includes('network') ? 'true\n' : args.includes('image') ? imageDigest : '' }; },
  });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const context = async (): Promise<WorkerContext> => { await factory.prepareCapacity(); const lease = store.allocate(scope); return { lease, version: built.version, manifestRef: built.manifestRef, guard: { signal: new AbortController().signal, assertActive: async () => { store.assertLease(lease); } } }; };
  return { directory, store, registry, built, scope, commands, factory, context };
}

test('local factory verifies package pins, creates isolated roots and refuses worker reuse', async t => {
  const f = await fixture(t); const context = await f.context();
  const worker = await f.factory.createWorker(context);
  assert.deepEqual(worker.roots.map(root => root.name), ['workspace', 'opencode-data', 'opencode-codemode']);
  for (const root of worker.roots) assert.deepEqual(await readdir(root.directory), []);
  assert.ok(worker.collectOutput);
  await assert.rejects(f.factory.createWorker(context), { code: 'LOCAL_WORKER_SPENT' });
  await assert.rejects(f.factory.provider.destroy(context.lease.workerId), { code: 'SAVE_REQUIRED' });
});

test('local factory rejects tampered package content before starting a runtime', async t => {
  const f = await fixture(t); const context = await f.context();
  await chmod(join(f.built.directory, 'AGENT.md'), 0o600); await writeFile(join(f.built.directory, 'AGENT.md'), 'changed');
  await assert.rejects(f.factory.createWorker(context), { code: 'PACKAGE_CORRUPT' });
  assert.equal(f.commands.some(args => args.includes('run')), false);
});

test('local factory does not silently omit a declared but unconfigured MCP service', async t => {
  const f = await fixture(t, '[files, market-mcp]');
  await assert.rejects(f.factory.createWorker(await f.context()), { code: 'RUNTIME_MCP' });
});

test('local deletion is terminal, scoped and idempotent across the destruction acknowledgment gap', async t => {
  const f = await fixture(t); const context = await f.context(); await f.factory.createWorker(context);
  await assert.rejects(f.factory.removeWorkerState(f.scope, context.lease.workerId), { code: 'DELETE_NOT_STARTED' });
  f.store.beginDeletion(f.scope);
  await f.factory.provider.destroy(context.lease.workerId);
  await f.factory.provider.destroy(context.lease.workerId); // Disk is gone; authoritative ack was not yet recorded.
  f.store.recordWorkerDestroyed(context.lease.workerId);
  await f.factory.removeWorkerState(f.scope, context.lease.workerId);
  assert.deepEqual(await readdir(join(f.directory, 'workers')), []);
  f.store.completeDeletion(f.scope); assert.equal(f.store.getThread(f.scope).status, 'deleted');
});
