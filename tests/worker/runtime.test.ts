import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { OpenCodeRuntime } from '../../src/worker/opencode.ts';
import { trustedOpenCodeConfig, runtimeEnvironment } from '../../src/worker/config.ts';
import { DockerRuntimeBoundary } from '../../src/worker/processes.ts';
import type { RuntimeLaunch } from '../../src/worker/processes.ts';
import type { Lease, OperationGuard, RuntimeVersion } from '../../src/core/contracts.ts';

const policy = { gatewayURL: 'http://inference:19497/v1', approvedGatewayOrigin: 'http://inference:19497', gatewayCapability: 'scoped-test-capability-00000000', model: 'approved-model', contextTokens: 32768, outputTokens: 4096 };
const version: RuntimeVersion = { packageDigest: 'package', runtimeVersion: '2.6.7', stateFormat: 1, imageDigest: 'sha256:' + 'a'.repeat(64) };
const lease: Lease = { tenantId: 'tenant', threadId: 'thread', workerId: 'worker', generation: 1, epoch: 'epoch', expiresAt: Date.now() + 60_000 };
const guard: OperationGuard = { assertActive: async () => {}, signal: new AbortController().signal };

function fixture() {
  const calls: { method: string; route: string; body: unknown }[] = [];
  const events: string[] = [];
  let created = false; let sessionID = ''; let launch: RuntimeLaunch | undefined;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const route = url.pathname + url.search;
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, route, body });
    assert.match(new Headers(init?.headers).get('authorization')!, /^Basic /);
    if (url.pathname === '/api/info') return Response.json({ version: '2.6.7' });
    if (url.pathname === '/api/session' && method === 'POST') { created = true; sessionID = body.id; return Response.json({ data: { id: sessionID } }); }
    if (url.pathname.endsWith('/prompt')) return Response.json({ data: { id: body.id } });
    if (url.pathname.endsWith('/interrupt')) return Response.json({ interrupted: false });
    if (url.pathname.endsWith('/wait')) return new Response(null, { status: 204 });
    if (url.pathname.endsWith('/message')) return Response.json(url.searchParams.has('cursor') ? { data: [] } : { data: [{ content: 'mock result' }], cursor: { next: 'page2' } });
    if (url.pathname.startsWith('/api/session/')) return created ? Response.json({ data: { id: sessionID, outcome: 'succeeded', location: { directory: '/workspace' } } }) : new Response(null, { status: 404 });
    throw new Error('Unexpected request ' + route);
  };
  const boundary = { start: async (value: RuntimeLaunch) => { launch = value; events.push('start'); }, stopAndWait: async () => { events.push('all-processes-stopped'); } };
  const runtime = new OpenCodeRuntime({ boundary, baseURL: 'http://127.0.0.1:19496/', policy, fetch: fetcher, readinessTimeoutMs: 200 });
  return { runtime, boundary, calls, events, launch: () => launch, fetcher };
}

test('pinned V2 adapter creates stable session, queues prompt, waits, checks outcome and closes process boundary', async () => {
  const f = fixture(); await f.runtime.start(lease, version);
  await f.runtime.runTurn('msg_stable', 'synthetic input', guard);
  const prompt = f.calls.find(c => c.route.endsWith('/prompt'))?.body as { id: string; text: string };
  assert.match(prompt.id, /^msg_[0-9a-f]{64}$/); assert.equal(prompt.text, 'synthetic input');
  assert.ok(f.calls.some(c => c.route.startsWith('/api/experimental/session/') && c.route.endsWith('/wait')));
  assert.deepEqual(await f.runtime.history(guard), [{ content: 'mock result' }]);
  await f.runtime.quiesce();
  assert.deepEqual(f.events, ['start', 'all-processes-stopped']);
  assert.ok(f.calls.some(c => c.route.endsWith('/interrupt?resume=false')));
  assert.equal(f.launch()?.environment.OPENCODE_CONFIG_PROJECT_DISABLE, 'true');
  await f.runtime.start(lease, version);
  assert.equal(f.calls.filter(c => c.route === '/api/session' && c.method === 'POST').length, 1);
});

test('opaque control UUID maps to the same runtime message ID across retries', async () => {
  const f = fixture(); await f.runtime.start(lease, version);
  const id = '97bd1234-517e-4110-8111-5415edcad100';
  await f.runtime.runTurn(id, 'synthetic input', guard);
  await f.runtime.runTurn(id, 'synthetic input', guard);
  const prompts = f.calls.filter(c => c.route.endsWith('/prompt')).map(c => c.body as { id: string });
  assert.equal(prompts[0]!.id, prompts[1]!.id); assert.match(prompts[0]!.id, /^msg_[0-9a-f]{64}$/);
});

test('only declared pinned instructions and platform Market/browser MCP servers can be enabled', () => {
  const config = trustedOpenCodeConfig({ ...policy, instructionFiles: ['/agent/AGENT.md'], market: { url: 'http://market-gateway:4097/mcp', approvedOrigin: 'http://market-gateway:4097', capability: 'assignment-scoped-capability' }, browser: { command: ['/opt/tee-agents/bin/browser-mcp', '--headless'] } }) as { instructions: string[]; mcp: { servers: Record<string, { type: string; oauth?: boolean; command?: string[] }> }; policies: { action: string; resource: string; effect: string }[] };
  assert.deepEqual(config.instructions, ['/agent/AGENT.md']);
  assert.deepEqual(Object.keys(config.mcp.servers), ['market', 'browser']);
  assert.equal(config.mcp.servers.market!.oauth, false); assert.equal(config.mcp.servers.browser!.command![0], '/opt/tee-agents/bin/browser-mcp');
  for (const resource of ['market', 'browser']) assert.ok(config.policies.some(p => p.action === 'mcp.use' && p.resource === resource && p.effect === 'allow'));
  assert.throws(() => trustedOpenCodeConfig({ ...policy, instructionFiles: ['/agent/../workspace/AGENT.md'] }), { code: 'RUNTIME_INSTRUCTIONS' });
  assert.throws(() => trustedOpenCodeConfig({ ...policy, browser: { command: ['/workspace/mcp-server'] } }), { code: 'RUNTIME_MCP' });
});

test('guard blocks prompt submission and blocks output after revocation', async () => {
  const f = fixture(); await f.runtime.start(lease, version);
  await assert.rejects(f.runtime.runTurn('msg_stable', 'input', { ...guard, assertActive: async () => { throw new Error('fenced'); } }), { code: 'UNKNOWN', diagnostic: { stage: 'authorize', code: 'UNKNOWN' } });
  assert.equal(f.calls.filter(c => c.route.endsWith('/prompt')).length, 0);
  let count = 0;
  await assert.rejects(f.runtime.history({ ...guard, assertActive: async () => { if (++count > 1) throw new Error('fenced'); } }), /fenced/);
});

for (const stage of ['prompt', 'wait', 'outcome'] as const) test(`runtime preserves only finite ${stage} failure before checkpoint`, async () => {
  const f = fixture(); let turning = false;
  const runtime = new OpenCodeRuntime({ boundary: f.boundary, baseURL: 'http://127.0.0.1:19496/', policy, fetch: async (input, init) => {
    const url = new URL(String(input));
    if (turning && ((stage === 'prompt' && url.pathname.endsWith('/prompt')) || (stage === 'wait' && url.pathname.endsWith('/wait'))
      || (stage === 'outcome' && init?.method === 'GET' && url.pathname.startsWith('/api/session/')))) {
      if (stage === 'wait') throw new DOMException('private upstream timeout text', 'TimeoutError');
      return Response.json({ private: 'private upstream response' }, { status: 503 });
    }
    return f.fetcher(input, init);
  } });
  await runtime.start(lease, version); turning = true;
  const code = stage === 'wait' ? 'OPERATION_TIMEOUT' : 'RUNTIME_API_ERROR';
  await assert.rejects(runtime.runTurn('message', 'synthetic input', guard), error => {
    assert.deepEqual((error as { diagnostic: unknown }).diagnostic, { stage, code });
    assert.equal(JSON.stringify(error).includes('private upstream'), false); return true;
  });
  assert.equal(f.calls.filter(call => call.route.endsWith('/prompt')).length, stage === 'prompt' ? 0 : 1);
});

test('API failure does not substitute for the process barrier, and barrier failure prevents quiescence', async () => {
  const f = fixture(); await f.runtime.start(lease, version);
  f.boundary.stopAndWait = async () => { throw new Error('tool process remains'); };
  await assert.rejects(f.runtime.quiesce(), /tool process remains/);
  await assert.rejects(f.runtime.start(lease, version), { code: 'RUNTIME_RUNNING' });
});

test('runtime version mismatch stops launched boundary without creating a session', async () => {
  const f = fixture();
  const runtime = new OpenCodeRuntime({ boundary: f.boundary, baseURL: 'http://127.0.0.1:19496/', policy, fetch: async () => Response.json({ version: '2.6.8' }) });
  await assert.rejects(runtime.start(lease, version), { code: 'RUNTIME_VERSION' });
  assert.deepEqual(f.events, ['start', 'all-processes-stopped']);
});

test('trusted config uses only approved gateway and denies project-added provider, MCP, plugins and skills', () => {
  const config = trustedOpenCodeConfig(policy) as { providers: Record<string, unknown>; plugins: unknown[]; mcp: { servers: object }; policies: { action: string; resource: string; effect: string }[] };
  assert.deepEqual(Object.keys(config.providers), ['verified-near']);
  assert.deepEqual(config.plugins, []); assert.deepEqual(config.mcp.servers, {});
  for (const action of ['provider.use', 'mcp.use', 'plugin.use', 'skill.use']) assert.ok(config.policies.some(p => p.action === action && p.resource === '*' && p.effect === 'deny'));
  const env = runtimeEnvironment('test-runtime-password-long-enough');
  assert.equal(env.OPENCODE_CONFIG_PROJECT_DISABLE, 'true'); assert.equal(env.OPENCODE_DISABLE_EXTERNAL_SKILLS, 'true');
  assert.equal('NEAR_API_KEY' in env, false);
  assert.throws(() => trustedOpenCodeConfig({ ...policy, gatewayURL: 'http://unapproved/v1' }), { code: 'RUNTIME_GATEWAY' });
});

test('Docker boundary pins image, validates internal network, mounts config read-only and verifies all processes exited', async t => {
  const base = await mkdtemp(path.resolve('.test-runtime-')); t.after(() => rm(base, { recursive: true, force: true }));
  const calls: string[][] = [];
  const roots = [{ name: 'workspace' as const, directory: path.join(base, 'workspace') }, { name: 'opencode-data' as const, directory: path.join(base, 'data') }];
  for (const root of roots) await mkdir(root.directory);
  const boundary = new DockerRuntimeBoundary({
    name: 'worker-test', image: 'example/opencode@' + version.imageDigest, trustedConfigDirectory: path.join(base, 'trusted'), roots, network: 'test-internal',
    command: async (_command, args) => {
      calls.push(args);
      if (args.includes('network') && args.includes('inspect')) return { code: 0, stdout: 'true' };
      if (args.includes('{{json .NetworkSettings.Networks}}')) return { code: 0, stdout: JSON.stringify({ 'test-internal': { IPAddress: '172.20.0.2' } }) };
      if (args.includes('inspect')) return { code: 0, stdout: JSON.stringify({ Running: false, Pid: 0, ExitCode: 143, OOMKilled: false }) };
      return { code: 0, stdout: '' };
    },
  });
  await boundary.start({ environment: runtimeEnvironment('test-runtime-password-long-enough'), config: trustedOpenCodeConfig(policy), version });
  const args = calls.find(args => args.includes('run'))!;
  assert.ok(args.includes('--read-only')); assert.ok(args.includes('--pids-limit')); assert.ok(args.includes('ALL'));
  assert.ok(args.some(value => value.endsWith('dst=/etc/opencode,readonly')));
  assert.equal(args.includes('--publish'), false); assert.equal(await boundary.apiURL(), 'http://172.20.0.2:4096/');
  assert.deepEqual(JSON.parse(await readFile(path.join(base, 'trusted/opencode.json'), 'utf8')), trustedOpenCodeConfig(policy));
  await Promise.all([boundary.stopAndWait(), boundary.stopAndWait(), boundary.stopAndWait()]);
  assert.equal(calls.filter(args => args.includes('stop')).length, 1);
  assert.ok(calls.findIndex(args => args.includes('inspect') && !args.includes('network')) < calls.findIndex(args => args.includes('rm')));
});

test('Docker boundary rejects host networking and forced stops', async t => {
  const base = await mkdtemp(path.resolve('.test-runtime-')); t.after(() => rm(base, { recursive: true, force: true }));
  const common = { name: 'worker-test', image: 'example/opencode@' + version.imageDigest, trustedConfigDirectory: path.join(base, 'trusted'), roots: [{ name: 'workspace' as const, directory: path.join(base, 'workspace') }, { name: 'opencode-data' as const, directory: path.join(base, 'data') }] };
  assert.throws(() => new DockerRuntimeBoundary({ ...common, network: 'host' }), { code: 'RUNTIME_NETWORK' });
  const calls: string[][] = [];
  const boundary = new DockerRuntimeBoundary({ ...common, network: 'internal', command: async (_command, args) => {
    calls.push(args);
    if (args.includes('network')) return { code: 0, stdout: 'true' };
    if (args.includes('inspect')) return { code: 0, stdout: JSON.stringify({ Running: false, Pid: 0, ExitCode: 137 }) };
    return { code: 0, stdout: '' };
  } });
  await boundary.start({ environment: runtimeEnvironment('test-runtime-password-long-enough'), config: trustedOpenCodeConfig(policy), version });
  await assert.rejects(boundary.stopAndWait(), { code: 'RUNTIME_STOP_FORCED' });
  assert.equal(calls.some(args => args.includes('rm')), false);
});
