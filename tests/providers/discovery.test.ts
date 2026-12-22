import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { canonicalManagementId, createPhalaDiscoveryApi, createPhalaWorkerDiscovery, PhalaAccountInventory, type AccountInventorySink, type PhalaDiscoveryApi, type RoutingDns } from '../../src/providers/discovery.ts';
import { PHALA_API_ORIGIN, PHALA_API_VERSION } from '../../src/providers/phala.ts';

const workerId = '550e8400e29b41d4a716446655440000';
const secondWorkerId = '550e8400e29b41d4a716446655440001';
const thirdWorkerId = '550e8400e29b41d4a716446655440002';
const opaqueId = 'cvmx7Qp2Yz9A';
const dashedWorkerId = '550e8400-e29b-41d4-a716-446655440000';
const appId = 'aa'.repeat(20); const instanceId = 'ee'.repeat(20);
const gateway = 'dstack-test.phala.network';
const routing = { kind: 'gateway-passthrough' as const, gatewayDomains: [gateway], guestPort: 443 };
function info(patch: Record<string, unknown> = {}) {
  return { id: opaqueId, vm_uuid: dashedWorkerId, app_id: appId, instance_id: instanceId, status: 'running', in_progress: false, gateway: { base_domain: gateway }, ...patch };
}
function network(patch: Record<string, unknown> = {}) {
  return { is_online: true, is_public: true, error: null, public_urls: [{ app: `https://${appId}-443.${gateway}`, instance: `https://${instanceId}-443.${gateway}` }], ...patch };
}
function api(patch: Partial<PhalaDiscoveryApi> = {}): PhalaDiscoveryApi {
  return { async info() { return info(); }, async network() { return network(); }, async listPage(page, pageSize) { return { items: [], total: 0, page, page_size: pageSize, pages: 0 }; }, ...patch };
}
function sink() {
  const observations: { ids: readonly string[]; complete: boolean; at: number }[] = [];
  const target: AccountInventorySink = { observeAccount(ids, complete, at) { observations.push({ ids: [...ids], complete, at }); } };
  return { observations, target };
}
const healthySignal = () => AbortSignal.timeout(10_000);

test('complete inventory reads every page twice with no resource-role filter', async () => {
  const observed = sink(); const calls: [number, number][] = []; let now = 100;
  const cloud = api({ async listPage(page, pageSize) { calls.push([page, pageSize]); now += 1; return { page, page_size: 2, total: 3, pages: 2, items: page === 1 ? [{ id: opaqueId, vm_uuid: workerId, role: 'control' }, { id: 'opaque-second', vm_uuid: secondWorkerId, role: 'build' }] : [{ id: 'opaque-third', vm_uuid: thirdWorkerId, role: 'unknown', status: 'stopped' }] }; } });
  const inventory = new PhalaAccountInventory({ api: cloud, sink: observed.target, inventory: { pageSize: 2 }, clock: { now: () => now } });
  const result = await inventory.observe();
  assert.equal(result.complete, true); assert.equal(result.pagesRead, 4); assert.equal(result.observedAt, 100);
  assert.deepEqual(result.workerIds, [workerId, secondWorkerId, thirdWorkerId]);
  assert.deepEqual(calls, [[1, 2], [2, 2], [1, 2], [2, 2]]);
  assert.equal(observed.observations[0]!.complete, false);
  assert.equal(observed.observations.at(-1)!.complete, true);
});

test('a later page failure preserves discovered CVMs and invalidates previous complete coverage', async () => {
  const observed = sink();
  const cloud = api({ async listPage(page) { if (page === 2) throw new Error('SDK error with sensitive request metadata'); return { page, page_size: 1, total: 2, pages: 2, items: [{ id: opaqueId, vm_uuid: workerId }] }; } });
  const result = await new PhalaAccountInventory({ api: cloud, sink: observed.target, inventory: { pageSize: 1 } }).observe();
  assert.equal(result.complete, false); assert.deepEqual(result.workerIds, [workerId]);
  assert.equal(observed.observations.every(observation => !observation.complete), true);
  assert.equal(result.errorCode, 'PHALA_DISCOVERY_UNAVAILABLE'); assert(!JSON.stringify(result).includes('sensitive'));
});

test('opaque record IDs map to canonical VM UUIDs across equivalent UUID formatting', async () => {
  let calls = 0; const observed = sink();
  const cloud = api({ async listPage(page, pageSize) {
    calls++;
    return { page, page_size: pageSize, total: 1, pages: 1, items: [{ id: opaqueId, vm_uuid: calls === 1 ? dashedWorkerId.toUpperCase() : workerId }] };
  } });
  const result = await new PhalaAccountInventory({ api: cloud, sink: observed.target }).observe();
  assert.equal(result.complete, true); assert.deepEqual(result.workerIds, [workerId]);
  assert.deepEqual(observed.observations.at(-1)?.ids, [workerId]);
});

test('inventory rejects missing UUIDs, conflicting UUIDs and one opaque ID assigned to two UUIDs', async () => {
  for (const items of [
    [{ id: opaqueId }],
    [{ id: opaqueId, vm_uuid: null }],
    [{ id: workerId }], // The pinned API's id field is never a UUID fallback.
    [{ id: opaqueId, vm_uuid: 'app_' + appId }],
    [{ id: opaqueId, vm_uuid: '550e8400e29b11d4a716446655440000' }],
    [{ id: opaqueId, vm_uuid: '550e8400e29b41d47166446655440000' }],
    [{ id: secondWorkerId, vm_uuid: workerId }],
    [{ id: opaqueId, vm_uuid: workerId }, { id: opaqueId, vm_uuid: secondWorkerId }],
    [{ id: opaqueId, vm_uuid: workerId }, { id: 'opaque-second', vm_uuid: dashedWorkerId }],
  ]) {
    const observed = sink();
    const cloud = api({ async listPage(page, pageSize) { return { page, page_size: pageSize, total: items.length, pages: 1, items }; } });
    const result = await new PhalaAccountInventory({ api: cloud, sink: observed.target }).observe();
    assert.equal(result.complete, false); assert.equal(observed.observations.some(observation => observation.complete), false);
    assert(!result.workerIds.includes(opaqueId));
  }
});

test('a management record changing between scans invalidates UUID coverage', async () => {
  let calls = 0;
  const cloud = api({ async listPage(page, pageSize) { return { page, page_size: pageSize, total: 1, pages: 1, items: [{ id: ++calls === 1 ? opaqueId : 'opaque-second', vm_uuid: workerId }] }; } });
  const result = await new PhalaAccountInventory({ api: cloud, sink: sink().target }).observe();
  assert.equal(result.complete, false); assert.equal(result.errorCode, 'PHALA_INVENTORY_CHANGED');
});

for (const [name, response] of [
  ['wrong page', { page: 2, page_size: 1, total: 1, pages: 1, items: [{ id: opaqueId, vm_uuid: workerId }] }],
  ['missing item', { page: 1, page_size: 1, total: 1, pages: 1, items: [] }],
  ['fractional total', { page: 1, page_size: 1, total: 1.5, pages: 2, items: [{ id: opaqueId, vm_uuid: workerId }] }],
  ['unbounded pages', { page: 1, page_size: 1, total: 1001, pages: 1001, items: [{ id: opaqueId, vm_uuid: workerId }] }],
  ['app alias instead of a CVM', { page: 1, page_size: 1, total: 1, pages: 1, items: [{ id: 'app_' + appId }] }],
] as const) test(`inventory rejects ${name} without declaring coverage complete`, async () => {
  const observed = sink();
  const result = await new PhalaAccountInventory({ api: api({ async listPage() { return response; } }), sink: observed.target, inventory: { pageSize: 1 } }).observe();
  assert.equal(result.complete, false); assert.equal(observed.observations.some(observation => observation.complete), false);
});

test('duplicate pages and mutations between complete scans fail closed', async () => {
  for (const duplicate of [true, false]) {
    let calls = 0; const observed = sink();
    const cloud = api({ async listPage(page) { calls++; return duplicate ? { page, page_size: 1, total: 2, pages: 2, items: [{ id: opaqueId, vm_uuid: workerId }] } : { page, page_size: 1, total: 1, pages: 1, items: [{ id: opaqueId, vm_uuid: calls === 1 ? workerId : secondWorkerId }] }; } });
    const result = await new PhalaAccountInventory({ api: cloud, sink: observed.target, inventory: { pageSize: 1 } }).observe();
    assert.equal(result.complete, false); assert.equal(result.errorCode, 'PHALA_INVENTORY_CHANGED');
  }
});

test('concurrent observations coalesce and cancelled hung reads never become complete', async () => {
  const observed = sink(); let reads = 0;
  const inventory = new PhalaAccountInventory({ api: api({ listPage() { reads++; return new Promise(() => {}); } }), sink: observed.target, inventory: { timeoutMs: 10 } });
  const first = inventory.observe(); assert.strictEqual(inventory.observe(), first);
  const keepAlive = sleep(30); const result = await first; await keepAlive;
  assert.equal(result.complete, false); assert.equal(reads, 1); assert.equal(result.errorCode, 'PHALA_DISCOVERY_TIMEOUT');
  assert.equal(observed.observations.some(observation => observation.complete), false);
});

test('published instance route is selected and switched to documented TLS passthrough', async () => {
  const calls: string[] = [];
  const cloud = api({ async info(id) { calls.push('info:' + id); return info(); }, async network(id) { calls.push('network:' + id); return network(); } });
  const discover = createPhalaWorkerDiscovery({ api: cloud, routing });
  assert.deepEqual(await discover(workerId, healthySignal()), { workerId, status: 'running', appId, instanceId, origin: `https://${instanceId}-443s.${gateway}` });
  assert.deepEqual(calls, ['info:' + workerId, 'network:' + workerId, 'info:' + workerId]);
});

test('host-network listener discovery does not require the port in Compose-derived public URLs', async () => {
  const hostRouting = { ...routing, guestPort: 8443 };
  for (const publicUrls of [undefined, null, [], network().public_urls]) {
    const cloud = api({ async network() { return network({ public_urls: publicUrls, ingress: { gateway_enabled: true, port_policy: { restrict_mode: true, ports: [{ port: 8443, pp: false }] } } }); } });
    const found = await createPhalaWorkerDiscovery({ api: cloud, routing: hostRouting })(workerId, healthySignal());
    assert.equal(found?.origin, `https://${instanceId}-8443s.${gateway}`);
    assert.equal(found?.instanceId, instanceId); assert.equal('ready' in found!, false);
  }
});

test('host-network discovery rejects contradictory same-port pairs and changes to management identity', async () => {
  const hostRouting = { ...routing, guestPort: 8443 };
  for (const pair of [
    { app: `https://${appId}-8443.${gateway}`, instance: `https://${appId}-8443.${gateway}` },
    { app: `https://${'bb'.repeat(20)}-8443.${gateway}`, instance: `https://${instanceId}-8443.${gateway}` },
    { app: `https://${appId}-8443.${gateway}`, instance: `https://${instanceId}-443.${gateway}` },
    { app: `https://${appId}-8443.other.phala.network`, instance: `https://${instanceId}-8443.other.phala.network` },
    { app: `https://${appId}-8443.${gateway}`, instance: `https://${instanceId}-8443s.${gateway}` },
    { app: `https://malformed-8443.${gateway}`, instance: `https://malformed-8443.${gateway}` },
  ]) await assert.rejects(createPhalaWorkerDiscovery({ api: api({ async network() { return network({ public_urls: [pair] }); } }), routing: hostRouting })(workerId, healthySignal()));
  let calls = 0;
  const changed = api({ async info() { return info({ instance_id: ++calls === 1 ? instanceId : 'ff'.repeat(20) }); }, async network() { return network({ public_urls: [] }); } });
  await assert.rejects(createPhalaWorkerDiscovery({ api: changed, routing: hostRouting })(workerId, healthySignal()), { code: 'PHALA_WORKER_CHANGED' });
});

test('reported ingress rejects denied TLS ports, PROXY headers and malformed policy metadata', async () => {
  const hostRouting = { ...routing, guestPort: 8443 };
  for (const ingress of [
    { gateway_enabled: false, port_policy: null },
    { gateway_enabled: true, port_policy: { restrict_mode: true, ports: [] } },
    { gateway_enabled: true, port_policy: { restrict_mode: true, ports: [{ port: 8090 }] } },
    { gateway_enabled: true, port_policy: { restrict_mode: false, ports: [{ port: 8443, pp: true }] } },
    { gateway_enabled: true, port_policy: { restrict_mode: 'false', ports: [] } },
    { gateway_enabled: true, port_policy: { restrict_mode: true, ports: [{ port: 8443, pp: 'false' }] } },
    { gateway_enabled: true, port_policy: { restrict_mode: true, ports: [{ port: 8443 }, { port: 8443 }] } },
    { gateway_enabled: true, port_policy: { restrict_mode: false, ports: [{ port: 65536 }] } },
  ]) await assert.rejects(createPhalaWorkerDiscovery({ api: api({ async network() { return network({ ingress, public_urls: [] }); } }), routing: hostRouting })(workerId, healthySignal()));
  for (const ingress of [undefined, null, { gateway_enabled: true, port_policy: null }, { gateway_enabled: true, port_policy: { restrict_mode: false, ports: [] } }]) {
    assert.equal((await createPhalaWorkerDiscovery({ api: api({ async network() { return network({ ingress, public_urls: [] }); } }), routing: hostRouting })(workerId, healthySignal()))?.origin, `https://${instanceId}-8443s.${gateway}`);
  }
});

test('management UUID normalization does not accept a name, app ID, or instance alias', async () => {
  assert.equal(canonicalManagementId('550e8400-e29b-41d4-a716-446655440000'), workerId);
  let calls = 0; const discover = createPhalaWorkerDiscovery({ api: api({ async info() { calls++; return info(); } }), routing });
  for (const id of ['worker-name', opaqueId, appId, 'app_' + appId, 'instance_' + instanceId]) await assert.rejects(discover(id, healthySignal()), /exact management VM UUID/);
  assert.equal(calls, 0);
});

test('non-v4 or wrong-variant UUID-shaped aliases never reach discovery SDK I/O', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('unexpected network call'); });
  const sdk = createPhalaDiscoveryApi({ apiKey: 'test-only-key', workspace: 'test-workspace' });
  for (const id of ['a'.repeat(32), '550e8400e29b11d4a716446655440000', '550e8400-e29b-51d4-a716-446655440000', '550e8400e29b41d47166446655440000', '550e8400-e29b-41d4-c716-446655440000']) {
    assert.throws(() => canonicalManagementId(id), /exact management VM UUID/);
    await assert.rejects(sdk.info(id, healthySignal()), /exact management VM UUID/);
    assert.throws(() => sdk.network(id, healthySignal()), /exact management VM UUID/);
  }
  assert.equal(calls, 0);
});

test('unknown instance, pending operation, cloud offline, and absent CVM cannot be ready', async () => {
  for (const cloud of [api({ async info() { return null; } }), api({ async info() { return info({ instance_id: null }); } }), api({ async info() { return info({ in_progress: true }); } }), api({ async info() { return info({ status: 'starting' }); } }), api({ async network() { return network({ is_online: false }); } })]) {
    assert.equal(await createPhalaWorkerDiscovery({ api: cloud, routing })(workerId, healthySignal()), undefined);
  }
});

for (const [name, cloud] of [
  ['wrong management worker', api({ async info() { return info({ id: secondWorkerId }); } })],
  ['wrong VM UUID', api({ async info() { return info({ vm_uuid: secondWorkerId }); } })],
  ['missing VM UUID', api({ async info() { return info({ vm_uuid: undefined }); } })],
  ['null VM UUID', api({ async info() { return info({ vm_uuid: null }); } })],
  ['unreviewed gateway', api({ async info() { return info({ gateway: { base_domain: 'other.phala.network' } }); } })],
  ['app URL in instance slot', api({ async network() { return network({ public_urls: [{ app: `https://${appId}-443.${gateway}`, instance: `https://${appId}-443.${gateway}` }] }); } })],
  ['wrong app paired with instance', api({ async network() { return network({ public_urls: [{ app: `https://${'bb'.repeat(20)}-443.${gateway}`, instance: `https://${instanceId}-443.${gateway}` }] }); } })],
  ['endpoint credentials', api({ async network() { return network({ public_urls: [{ app: `https://${appId}-443.${gateway}`, instance: `https://user:pass@${instanceId}-443.${gateway}` }] }); } })],
  ['endpoint redirect path', api({ async network() { return network({ public_urls: [{ app: `https://${appId}-443.${gateway}`, instance: `https://${instanceId}-443.${gateway}/redirect` }] }); } })],
] as const) test(`discovery rejects ${name}`, async () => {
  await assert.rejects(createPhalaWorkerDiscovery({ api: cloud, routing })(workerId, healthySignal()));
});

test('a restart changing the attested instance during network lookup aborts discovery', async () => {
  let calls = 0;
  const discover = createPhalaWorkerDiscovery({ api: api({ async info() { calls++; return info({ instance_id: calls === 1 ? instanceId : 'ff'.repeat(20) }); } }), routing });
  await assert.rejects(discover(workerId, healthySignal()), /identity changed/);
});

test('discovery canonicalizes the requested UUID and rechecks the opaque management record', async () => {
  const requests: string[] = []; let calls = 0;
  const discover = createPhalaWorkerDiscovery({ api: api({ async info(id) { requests.push(id); return info({ id: ++calls === 1 ? opaqueId : 'opaque-second' }); } }), routing });
  await assert.rejects(discover(dashedWorkerId.toUpperCase(), healthySignal()), /identity changed/);
  assert.deepEqual(requests, [workerId, workerId]);
});

test('custom-domain routing requires exact instance TXT and reviewed gateway CNAME', async () => {
  const names: string[] = []; const custom = { kind: 'custom-domain' as const, gatewayDomains: [gateway], guestPort: 443, domainSuffix: 'workers.example.com' };
  const dns: RoutingDns = { async txt(name) { names.push(name); return [[instanceId, ':443']]; }, async cname(name) { names.push(name); return ['gateway.' + gateway + '.']; } };
  const discover = createPhalaWorkerDiscovery({ api: api(), routing: custom, dns });
  assert.equal((await discover(workerId, healthySignal()))?.origin, `https://${instanceId}.workers.example.com`);
  assert.deepEqual(names.sort(), [`${instanceId}.workers.example.com`, `_dstack-app-address.${instanceId}.workers.example.com`].sort());
  for (const records of [[[appId + ':443']], [[instanceId + ':80']], [[instanceId + ':443'], [secondWorkerId + ':443']]]) {
    const bad = createPhalaWorkerDiscovery({ api: api(), routing: custom, dns: { ...dns, async txt() { return records; } } });
    await assert.rejects(bad(workerId, healthySignal()), /exactly this instance/);
  }
  const wrongGateway = createPhalaWorkerDiscovery({ api: api(), routing: custom, dns: { ...dns, async cname() { return ['gateway.other.example']; } } });
  await assert.rejects(wrongGateway(workerId, healthySignal()), /reviewed gateway/);
});

test('discovery cancellation is bounded even when a management callback ignores its signal', async () => {
  const discover = createPhalaWorkerDiscovery({ api: api({ info() { return new Promise(() => {}); } }), routing, timeoutMs: 10 });
  const keepAlive = sleep(30); await assert.rejects(discover(workerId, healthySignal()), /timed out|cancelled/); await keepAlive;
});

test('production factory uses actual pinned SDK pagination, workspace and exact management endpoints', async t => {
  const requests: { url: URL; headers: Headers; method: string | undefined; redirect: RequestRedirect | undefined }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push({ url, headers: new Headers(init?.headers), method: init?.method, redirect: init?.redirect });
    const value = url.pathname.endsWith('/paginated') ? { page: 1, page_size: 5, pages: 1, total: 1, items: [{ ...info(), name: 'worker-name', resource: {} }] } : url.pathname.endsWith('/network') ? { ...network(), internal_ip: null, latest_handshake: null, ingress: { gateway_enabled: true, port_policy: { restrict_mode: true, ports: [{ port: 8443, pp: false }] } } } : { ...info(), name: 'worker-name', resource: { memory_in_mb: 4096 } };
    return Response.json(value);
  });
  const sdk = createPhalaDiscoveryApi({ apiKey: 'test-only-key', workspace: 'test-workspace' });
  await sdk.listPage(1, 5, healthySignal()); await sdk.info(workerId, healthySignal());
  const rawNetwork = await sdk.network(workerId, healthySignal()) as Record<string, unknown>;
  assert.deepEqual(rawNetwork.ingress, { gateway_enabled: true, port_policy: { restrict_mode: true, ports: [{ port: 8443, pp: false }] } });
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.equal(request.url.origin, new URL(PHALA_API_ORIGIN).origin);
    assert.equal(request.headers.get('X-Phala-Version'), PHALA_API_VERSION);
    assert.equal(request.headers.get('X-Phala-Workspace'), 'test-workspace');
    assert.equal(request.headers.get('X-API-Key'), 'test-only-key');
    assert.equal(request.redirect, 'manual'); // Official SDK enforces no redirect following at fetch boundary.
    assert.equal(request.method, 'GET');
  }
  assert.deepEqual([...requests[0]!.url.searchParams.entries()].sort(), [['family', 'all'], ['page', '1'], ['page_size', '5']]);
  assert.equal(requests[1]!.url.pathname, '/api/v1/cvms/' + workerId);
  assert.equal(requests[1]!.url.searchParams.get('include_compose'), 'false');
  assert.equal(requests[2]!.url.pathname, '/api/v1/cvms/' + workerId + '/network');
});

test('pinned SDK opaque list/detail responses support complete inventory and exact-instance discovery', async t => {
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input)); paths.push(url.pathname);
    const row = { ...info(), name: 'worker-name', resource: { memory_in_mb: 4096 } };
    return Response.json(url.pathname.endsWith('/paginated')
      ? { page: 1, page_size: 100, pages: 1, total: 1, items: [row] }
      : url.pathname.endsWith('/network') ? { ...network(), internal_ip: null, latest_handshake: null } : row);
  });
  const sdk = createPhalaDiscoveryApi({ apiKey: 'test-only-key', workspace: 'test-workspace' });
  const observed = await new PhalaAccountInventory({ api: sdk, sink: sink().target }).observe();
  assert.equal(observed.complete, true); assert.deepEqual(observed.workerIds, [workerId]);
  assert.equal((await createPhalaWorkerDiscovery({ api: sdk, routing })(dashedWorkerId, healthySignal()))?.workerId, workerId);
  assert.deepEqual(paths.slice(2), ['/api/v1/cvms/' + workerId, '/api/v1/cvms/' + workerId + '/network', '/api/v1/cvms/' + workerId]);
});

test('factory redacts SDK errors and never follows management redirects', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response('private-request-details', { status: 302, headers: { location: 'https://other.invalid' } }); });
  const sdk = createPhalaDiscoveryApi({ apiKey: 'test-only-key', workspace: 'test-workspace' });
  await assert.rejects(sdk.listPage(1, 5, healthySignal()), error => error instanceof Error && error.message === 'Phala management discovery is unavailable.');
  assert.equal(calls, 1);
});
