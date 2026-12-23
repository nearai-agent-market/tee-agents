import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, chmod, writeFile, readFile, symlink, link, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PackageRegistry } from '../../src/build/registry.ts';
import { GuestWorkerFactory, type GuestWorkerFactoryOptions } from '../../src/worker/guest.ts';
import type { WorkerContext } from '../../src/worker/coordinator.ts';
import type { CommandResult } from '../../src/worker/processes.ts';
import { PlatformError } from '../../src/core/errors.ts';
import { TurnFailureError } from '../../src/worker/turn-diagnostics.ts';

const imageDigest = `sha256:${'b'.repeat(64)}`;
async function fixture(t: TestContext, tools = '[files]') {
  const directory = await mkdtemp(join(tmpdir(), 'tee-guest-worker-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const registry = new PackageRegistry(join(directory, 'registry'), imageDigest);
  const built = await registry.publish('tenant', { format: 1, files: [
    { path: 'agent.yaml', content: Buffer.from(`apiVersion: tee-agents/v1\nname: fixture\nruntime: opencode@2.6.7\ninstructions: AGENT.md\nmodelProfile: mock\ninclude: [AGENT.md]\ntools: ${tools}\n`).toString('base64'), executable: false },
    { path: 'AGENT.md', content: Buffer.from('Synthetic guest instructions.').toString('base64'), executable: false },
  ] });
  const commands: string[][] = [];
  const state = { deleted: false, authorized: true, active: true, container: false, owner: true, stopped: true, enrollmentChecks: 0, respond: undefined as ((args: string[]) => CommandResult | undefined) | undefined };
  const context: WorkerContext = {
    lease: { tenantId: 'tenant', threadId: 'thread', workerId: 'worker-1', generation: 1, epoch: 'epoch-1', expiresAt: Date.now() + 60_000 },
    version: built.version, manifestRef: built.manifestRef,
    guard: { signal: new AbortController().signal, assertActive: async () => { if (!state.active) throw new PlatformError('STALE_LEASE', 'Synthetic revoked lease.'); } },
  };
  const options: GuestWorkerFactoryOptions = {
    workerId: context.lease.workerId, registryRoot: registry.root, stateRoot: join(directory, 'state'), journalDirectory: join(directory, 'journal'), imageDigest, network: 'test-internal',
    assertEnrollment: async candidate => { state.enrollmentChecks++; if (!state.authorized) throw new PlatformError('ENROLLMENT_DENIED', 'Synthetic denied enrollment.'); assert.equal(candidate.manifestRef, built.manifestRef); assert.deepEqual(candidate.version, built.version); },
    assertDeleted: async () => { if (!state.deleted) throw new PlatformError('DELETE_NOT_STARTED', 'Synthetic absent deletion fence.'); },
    policy: async (_context, manifest) => { assert.equal(manifest.modelProfile, 'mock'); return { gatewayURL: 'http://inference:19497/v1', approvedGatewayOrigin: 'http://inference:19497', gatewayCapability: 'synthetic-inference-capability', model: 'approved-model', contextTokens: 32768, outputTokens: 4096 }; },
    command: async (command, args) => {
      assert.equal(command, 'docker'); assert.equal(args[0], '--host=unix:///var/run/docker.sock'); commands.push(args);
      const response = state.respond?.(args); if (response) return response;
      if (args[1] === 'image') return { code: 0, stdout: imageDigest };
      if (args[1] === 'network') return { code: 0, stdout: 'true\n' };
      if (args[1] === 'container') return { code: 0, stdout: state.container ? 'synthetic-container\n' : '' };
      if (args[1] === 'inspect' && args[3] === '{{json .Config}}') return { code: 0, stdout: JSON.stringify({ Image: imageDigest, Labels: { 'io.tee-agents.worker': state.owner ? args[4] : 'another-worker' } }) };
      if (args[1] === 'inspect' && args[3] === '{{json .State}}') return { code: 0, stdout: JSON.stringify({ Running: !state.stopped, Pid: state.stopped ? 0 : 17, ExitCode: 0, OOMKilled: false }) };
      if (args[1] === 'rm') state.container = false;
      if (args[1] === 'run') throw new PlatformError('TEST_BOUNDARY', 'Synthetic command stops before real runtime I/O.');
      return { code: 0, stdout: '' };
    },
  };
  return { directory, registry, built, context, state, commands, options, factory: new GuestWorkerFactory(options) };
}

test('guest factory journals one exact assignment outside mutable roots, including across restart', async t => {
  const f = await fixture(t), resources = await f.factory.createWorker(f.context);
  assert.deepEqual(resources.roots.map(root => root.name), ['workspace', 'opencode-data', 'opencode-codemode']);
  for (const root of resources.roots) { assert.deepEqual(await readdir(root.directory), []); assert.ok(!f.options.journalDirectory.startsWith(root.directory + '/')); }
  const assigned = JSON.parse(await readFile(join(f.options.journalDirectory, 'assignment.json'), 'utf8'));
  assert.deepEqual(assigned.lease, f.context.lease); assert.deepEqual(assigned.version, f.built.version);
  assert.equal(f.state.enrollmentChecks, 2);
  await assert.rejects(f.factory.createWorker(f.context), { code: 'GUEST_WORKER_SPENT' });
  await assert.rejects(new GuestWorkerFactory(f.options).createWorker(f.context), { code: 'GUEST_WORKER_SPENT' });
  assert.equal(f.commands.some(args => args[1] === 'run'), false);
});

test('guest factory rejects worker, version and authoritative enrollment mismatches before Docker effects', async t => {
  const f = await fixture(t);
  await assert.rejects(f.factory.createWorker({ ...f.context, lease: { ...f.context.lease, workerId: 'another' } }), { code: 'WRONG_WORKER' });
  await assert.rejects(f.factory.createWorker({ ...f.context, version: { ...f.context.version, runtimeVersion: 'wrong' } }), { code: 'RUNTIME_VERSION' });
  f.state.authorized = false;
  await assert.rejects(f.factory.createWorker(f.context), { code: 'ENROLLMENT_DENIED' });
  assert.equal(f.commands.length, 0);
});

test('direct guest factory rejects invalid trusted whole-turn settings before Docker effects', async t => {
  const f = await fixture(t);
  for (const turnTimeoutMs of [null, '180000', 0, 999, 180001, 1500.5, NaN, Infinity]) {
    assert.throws(() => new GuestWorkerFactory({ ...f.options, turnTimeoutMs } as GuestWorkerFactoryOptions), { code: 'TURN_TIMEOUT_CONFIG' });
  }
  assert.equal(f.commands.length, 0);
});

test('guest factory propagates its trusted timeout into the actual OpenCode wait and cancellation', async t => {
  for (const configured of [undefined, 180000, 1000]) await t.test(String(configured ?? 'legacy-default'), async t => {
    const f = await fixture(t), observedTimeouts: number[] = [];
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, 'timeout', (milliseconds: number) => { observedTimeouts.push(milliseconds); return timeout(milliseconds); });
    f.state.respond = args => {
      if (args[1] === 'run') { f.state.container = true; return { code: 0, stdout: 'synthetic-container' }; }
      if (args[1] === 'inspect' && args[3] === '{{json .NetworkSettings.Networks}}') return { code: 0, stdout: JSON.stringify({ 'test-internal': { IPAddress: '172.30.0.2' } }) };
      return undefined;
    };
    let waitEntered = false;
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === '/api/info') return Response.json({ version: '2.6.7' });
      if (url.pathname.endsWith('/wait')) {
        waitEntered = true;
        assert.equal(observedTimeouts.at(-1), configured ?? 120000);
        if (configured !== 1000) throw new DOMException('Synthetic timeout', 'TimeoutError');
        const signal = init?.signal; assert(signal);
        // Keep the process referenced while the real AbortSignal timeout is exercised.
        return new Promise<Response>((_resolve, reject) => {
          const fallback = setTimeout(() => reject(new Error('Configured timeout did not cancel the wait.')), 5000);
          signal.addEventListener('abort', () => { clearTimeout(fallback); reject(signal.reason); }, { once: true });
        });
      }
      if (init?.method === 'GET') return new Response(null, { status: 404 });
      return Response.json({});
    });
    const options = { ...f.options, ...(configured === undefined ? {} : { turnTimeoutMs: configured }) };
    const factory = new GuestWorkerFactory(options);
    // The factory snapshots the trusted option; later object mutation cannot extend it.
    options.turnTimeoutMs = 180000;
    const resources = await factory.createWorker(f.context);
    await resources.runtime.start(f.context.lease, f.context.version);
    const started = Date.now();
    try {
      await assert.rejects(resources.runtime.runTurn('message', 'Synthetic public fixture.', f.context.guard), error => {
        assert(error instanceof TurnFailureError); assert.deepEqual(error.diagnostic, { stage: 'wait', code: 'OPERATION_TIMEOUT' }); return true;
      });
      assert.equal(waitEntered, true);
      if (configured === 1000) assert(Date.now() - started >= 900 && Date.now() - started < 5000);
      const runtimeConfig = JSON.parse(await readFile(join(f.options.stateRoot, 'trusted', 'opencode.json'), 'utf8'));
      assert.equal(Object.hasOwn(runtimeConfig, 'turnTimeoutMs'), false);
    } finally { await resources.runtime.stop(); }
  });
});

test('guest paths must be canonical, disjoint and free of symlink ancestors', async t => {
  const f = await fixture(t);
  for (const stateRoot of [f.options.registryRoot, join(f.options.registryRoot, 'state'), '/', 'relative', f.options.journalDirectory + '/state']) {
    assert.throws(() => new GuestWorkerFactory({ ...f.options, stateRoot }), { code: 'GUEST_STATE' });
  }
  await mkdir(join(f.directory, 'other'));
  await symlink(join(f.directory, 'other'), f.options.stateRoot);
  await assert.rejects(f.factory.createWorker(f.context), { code: 'GUEST_STATE' });
});

test('guest source and bounded metadata reject tampering, links and undeclared mounted files', async t => {
  for (const kind of ['content', 'metadata', 'hardlink', 'extra'] as const) await t.test(kind, async t => {
    const f = await fixture(t);
    if (kind === 'content') { await chmod(join(f.built.directory, 'AGENT.md'), 0o600); await writeFile(join(f.built.directory, 'AGENT.md'), 'changed'); }
    if (kind === 'metadata') { await chmod(join(f.built.directory, '.package.json'), 0o600); await writeFile(join(f.built.directory, '.package.json'), 'x'.repeat(65537)); }
    if (kind === 'hardlink') await link(join(f.built.directory, '.package.json'), join(f.directory, 'linked-metadata'));
    if (kind === 'extra') await writeFile(join(f.built.directory, 'unexpected.txt'), 'not declared');
    await assert.rejects(f.factory.createWorker(f.context), { code: kind === 'metadata' || kind === 'hardlink' ? 'GUEST_STATE' : 'PACKAGE_CORRUPT' });
    assert.equal(f.commands.some(args => args[1] === 'run'), false);
  });
});

test('guest startup verifies the available image and internal network before permanent assignment', async t => {
  const f = await fixture(t);
  f.state.respond = args => args[1] === 'image' ? { code: 0, stdout: `sha256:${'c'.repeat(64)}` } : undefined;
  await assert.rejects(f.factory.createWorker(f.context), { code: 'RUNTIME_IMAGE' });
  f.state.respond = args => args[1] === 'network' ? { code: 0, stdout: 'false' } : undefined;
  await assert.rejects(f.factory.createWorker(f.context), { code: 'RUNTIME_NETWORK' });
  assert.deepEqual(await readdir(f.options.journalDirectory), []);
});

test('guest assignment rechecks its lease after asynchronous policy work and rejects concurrent creation', async t => {
  const f = await fixture(t);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
  const factory = new GuestWorkerFactory({ ...f.options, policy: async (context, manifest) => { entered(); await gate; return f.options.policy(context, manifest); } });
  const pending = factory.createWorker(f.context); await ready;
  await assert.rejects(factory.createWorker(f.context), { code: 'GUEST_WORKER_BUSY' });
  f.state.active = false; release();
  await assert.rejects(pending, { code: 'STALE_LEASE' });
  assert.deepEqual(await readdir(f.options.journalDirectory), []);
});

test('guest generated configuration enables only declared tools and mounts no control credentials', async t => {
  const f = await fixture(t);
  const factory = new GuestWorkerFactory({ ...f.options, policy: async (context, manifest) => ({ ...await f.options.policy(context, manifest), instructionFiles: ['/agent/ignored.md'], localTools: ['shell', 'files'], market: { url: 'http://market:19498/mcp', approvedOrigin: 'http://market:19498', capability: 'synthetic-market-capability' }, browser: { command: ['/opt/tee-agents/bin/browser-mcp'] } }) });
  const resources = await factory.createWorker(f.context);
  await assert.rejects(resources.runtime.start({ ...f.context.lease, threadId: 'other' }, f.context.version), { code: 'GUEST_OWNERSHIP' });
  await assert.rejects(resources.runtime.start(f.context.lease, f.context.version), { code: 'TEST_BOUNDARY' });
  const config = JSON.parse(await readFile(join(f.options.stateRoot, 'trusted', 'opencode.json'), 'utf8'));
  assert.deepEqual(config.instructions, ['/agent/AGENT.md']); assert.deepEqual(config.mcp.servers, {});
  assert.equal(config.permissions.some((rule: { action: string; effect: string }) => rule.action === 'shell' && rule.effect === 'allow'), false);
  const args = f.commands.find(args => args[1] === 'run')!;
  assert.equal(args[args.indexOf('--log-driver') + 1], 'none');
  assert.ok(args.includes('--read-only')); assert.ok(args.includes('1000:1000')); assert.ok(args.includes('no-new-privileges'));
  const mounts = args.flatMap((arg, index) => arg === '--mount' ? [args[index + 1]!] : []);
  assert.equal(mounts.length, 5);
  assert.ok(mounts.some(mount => mount.includes('dst=/agent,readonly')));
  assert.ok(mounts.every(mount => !mount.includes('docker.sock') && !mount.includes('dstack') && !mount.includes(f.options.journalDirectory)));
});

test('declared Market and browser tools require trusted configured services', async t => {
  for (const tool of ['market-mcp', 'browser-local']) await t.test(tool, async t => {
    const f = await fixture(t, `[files, ${tool}]`);
    await assert.rejects(f.factory.createWorker(f.context), { code: 'RUNTIME_MCP' });
  });
});

test('guest cleanup after restart validates ownership and keeps unsaved state until terminal deletion', async t => {
  const f = await fixture(t); await f.factory.createWorker(f.context);
  await writeFile(join(f.options.stateRoot, 'workspace', 'private.txt'), 'preserve until deleted');
  f.state.container = true; f.state.owner = false;
  const restarted = new GuestWorkerFactory(f.options);
  await assert.rejects(restarted.stopAssignedRuntime({ ...f.context.lease, threadId: 'other' }), { code: 'GUEST_OWNERSHIP' });
  await assert.rejects(restarted.stopAssignedRuntime(f.context.lease), { code: 'GUEST_OWNERSHIP' });
  assert.equal(f.commands.some(args => args[1] === 'stop'), false);
  f.state.owner = true; f.state.stopped = false;
  await assert.rejects(restarted.stopAssignedRuntime(f.context.lease), { code: 'RUNTIME_STOP' });
  assert.equal(f.state.container, true);
  f.state.stopped = true;
  await restarted.stopAssignedRuntime(f.context.lease);
  assert.equal(f.state.container, false);
  assert.equal(await readFile(join(f.options.stateRoot, 'workspace', 'private.txt'), 'utf8'), 'preserve until deleted');
  await assert.rejects(restarted.deleteSession(f.context.lease), { code: 'DELETE_NOT_STARTED' });
  f.state.deleted = true;
  await restarted.deleteSession(f.context.lease); await restarted.deleteSession(f.context.lease);
  await assert.rejects(readdir(f.options.stateRoot), { code: 'ENOENT' });
  assert.deepEqual((await readdir(f.options.journalDirectory)).sort(), ['assignment.json', 'terminal.json']);
  await assert.rejects(new GuestWorkerFactory(f.options).createWorker(f.context), { code: 'GUEST_WORKER_SPENT' });
});

test('cancellation before assignment is permanent and cannot adopt an unowned container', async t => {
  const f = await fixture(t); f.state.container = true;
  await assert.rejects(f.factory.stopAssignedRuntime(f.context.lease), { code: 'GUEST_OWNERSHIP' });
  assert.equal(f.commands.some(args => args[1] === 'stop' || args[1] === 'rm'), false);
  f.state.container = false;
  await f.factory.stopAssignedRuntime(f.context.lease);
  await assert.rejects(new GuestWorkerFactory(f.options).createWorker(f.context), { code: 'GUEST_WORKER_SPENT' });
});

test('guest cancellation waits for an in-flight container start before declaring it stopped', async t => {
  const f = await fixture(t);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
  const factory = new GuestWorkerFactory({ ...f.options, command: async (command, args, timeout) => {
    if (args[1] === 'run') { entered(); await gate; throw new PlatformError('TEST_BOUNDARY', 'Synthetic failed startup.'); }
    return f.options.command!(command, args, timeout);
  } });
  const resources = await factory.createWorker(f.context);
  const failedStart = assert.rejects(resources.runtime.start(f.context.lease, f.context.version), { code: 'TEST_BOUNDARY' });
  await ready;
  let finished = false;
  const stopped = factory.stopAssignedRuntime(f.context.lease).then(() => { finished = true; });
  let terminal = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { await readFile(join(f.options.journalDirectory, 'terminal.json')); terminal = true; break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; await new Promise(resolve => setTimeout(resolve, 1)); }
  }
  assert.equal(terminal, true); assert.equal(finished, false);
  release(); await failedStart; await stopped;
  await assert.rejects(resources.runtime.start(f.context.lease, f.context.version), { code: 'GUEST_WORKER_SPENT' });
});

test('guest preflight consumes actual probe evidence and uses a disposable mount-free isolated container', async t => {
  const f = await fixture(t);
  f.state.respond = args => args[1] === 'run' ? { code: 0, stdout: JSON.stringify({ browserReady: true, toolsReady: true, runtimeVersion: '2.6.7' }) } : undefined;
  assert.deepEqual(await f.factory.preflight(), { browserReady: true, toolsReady: true });
  const args = f.commands.find(args => args[1] === 'run')!;
  assert.ok(args.includes('--rm')); assert.equal(args[args.indexOf('--network') + 1], 'none');
  assert.ok(!args.includes('--mount'));
  assert.deepEqual(args.flatMap((arg, index) => arg === '--env' ? [args[index + 1]] : []), ['HOME=/tmp/guest-home', 'XDG_DATA_HOME=/tmp/guest-data', 'XDG_CACHE_HOME=/tmp/guest-cache', 'XDG_CONFIG_HOME=/tmp/guest-config']);
  assert.match(args.at(-1)!, /chromium\.launch/); assert.match(args.at(-1)!, /opencode.*--version/);
  f.state.respond = args => args[1] === 'run' ? { code: 0, stdout: JSON.stringify({ browserReady: false, toolsReady: true, runtimeVersion: '2.6.7' }) } : undefined;
  await assert.rejects(f.factory.preflight(), { code: 'GUEST_PREFLIGHT' });
  f.state.respond = args => args[1] === 'run' ? { code: 1, stdout: '' } : undefined;
  await assert.rejects(f.factory.preflight(), { code: 'GUEST_PREFLIGHT' });
});
