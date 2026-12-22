import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMarketHandler } from '../../src/market/http.ts';
import { fixture } from './fixtures.ts';

async function local(t: TestContext, maxRequestBytes = 280 * 1024) {
  const f = fixture(); await f.initialize();
  const handler = createMarketHandler(f.gateway, async request => {
    if (request.headers.authorization !== 'Bearer synthetic-worker-capability') throw new Error('private credential detail');
    return f.context;
  }, { maxRequestBytes, timeoutMs: 2000 });
  const server = createServer((request, response) => { void handler(request, response); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  t.after(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }));
  return { ...f, endpoint,
    async rpc(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
      return fetch(endpoint, { method: 'POST', headers: { authorization: 'Bearer synthetic-worker-capability', 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    },
  };
}

test('HTTP MCP initializes, lists scoped tools, and returns validated tool content', async t => {
  const f = await local(t);
  const initialized = await f.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'synthetic', version: '1' } });
  assert.equal(initialized.status, 200); assert.equal((await initialized.json()).result.protocolVersion, '2025-06-18');
  const tools = await (await f.rpc('tools/list')).json();
  assert.ok(tools.result.tools.some((x: { name: string }) => x.name === 'market_get_assignment'));
  assert.equal(JSON.stringify(tools).includes('create_job'), false);
  const result = await (await f.rpc('tools/call', { name: 'market_read_messages', arguments: {} })).json();
  assert.equal(result.result.isError, false); assert.deepEqual(result.result.structuredContent.messages, []);
});

test('pinned OpenCode newer initialization negotiates supported protocol, with JSON-only HTTP transport', async t => {
  const f = await local(t);
  const response = await f.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'opencode', version: '2.6.7' } });
  assert.equal(response.status, 200); assert.equal((await response.json()).result.protocolVersion, '2025-06-18');
  const notification = await fetch(f.endpoint, { method: 'POST', headers: { authorization: 'Bearer synthetic-worker-capability', 'content-type': 'application/json', 'mcp-protocol-version': '2025-06-18' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
  assert.equal(notification.status, 202);
  const listen = await fetch(f.endpoint, { headers: { authorization: 'Bearer synthetic-worker-capability', accept: 'text/event-stream' } });
  assert.equal(listen.status, 405);
  const incompatible = await f.rpc('tools/list', {}, { 'mcp-protocol-version': '2026-07-28' });
  assert.equal(incompatible.status, 503);
  const tool = await (await f.rpc('tools/call', { name: 'market_read_messages', arguments: {}, _meta: { progressToken: 2, 'ai.opencode/sessionID': 'ses_synthetic' } })).json();
  assert.equal(tool.result.isError, false);
  assert.deepEqual(f.calls.at(-1)!.args, { assignment_id: 'assignment-a', limit: 100, offset: 0 });
  const foreign = await f.rpc('tools/call', { name: 'market_read_messages', arguments: {}, _meta: { assignment_id: 'foreign' } });
  assert.equal(foreign.status, 400);
});

test('HTTP authenticates before reading tools and never reflects sensitive failures', async t => {
  const f = await local(t);
  const response = await f.rpc('tools/list', {}, { authorization: 'Bearer wrong' });
  assert.equal(response.status, 403); assert.equal((await response.text()).includes('private credential detail'), false);
  assert.equal(f.calls.length, 0);
  f.state.respond = async () => { throw new Error('sensitive https://storage.example/file?sig=private'); };
  const result = await (await f.rpc('tools/call', { name: 'market_read_messages', arguments: {} })).json();
  assert.equal(result.result.isError, true); assert.equal(JSON.stringify(result).includes('https:'), false);
});

test('HTTP rejects extra routing arguments/headers, batches, unsupported methods and oversized bodies', async t => {
  const f = await local(t, 1024);
  const bad = await (await f.rpc('tools/call', { name: 'market_read_messages', arguments: { assignment_id: 'foreign' } })).json();
  assert.equal(bad.result.isError, true);
  assert.equal((await f.rpc('tools/list', {}, { 'x-assignment-id': 'foreign' })).status, 400);
  assert.equal((await f.rpc('tools/list', {}, { origin: 'https://untrusted.example' })).status, 400);
  assert.equal((await f.rpc('resources/read', { uri: 'secret' })).status, 400);
  assert.equal((await f.rpc('tools/call', { name: 'market_send_message', arguments: { body: 'x'.repeat(2048), request_key: 'one' } })).status, 400);
  const batch = await fetch(f.endpoint, { method: 'POST', headers: { authorization: 'Bearer synthetic-worker-capability', 'content-type': 'application/json' }, body: '[{"jsonrpc":"2.0","id":1,"method":"tools/list"}]' });
  assert.equal(batch.status, 400); assert.equal(f.calls.length, 0);
});

test('fencing after an upstream read prevents HTTP release of buffered private content', async t => {
  const f = await local(t);
  f.state.respond = async () => { f.fence(); return { messages: [{ body: 'PRIVATE-DO-NOT-RELEASE' }] }; };
  const response = await f.rpc('tools/call', { name: 'market_read_messages', arguments: {} });
  const text = await response.text();
  assert.notEqual(response.status, 200); assert.equal(text.includes('PRIVATE-DO-NOT-RELEASE'), false);
});
