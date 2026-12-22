import test from 'node:test';
import assert from 'node:assert/strict';
import { createMarketTransport } from '../../src/market/transport.ts';
import { createAuthorizedFileTransport } from '../../src/market/files.ts';

const token = 'aat_' + '1'.repeat(32);
const signal = () => new AbortController().signal;

test('production MCP transport pins authenticated endpoint, RPC id and redirect policy', async t => {
  const previous = globalThis.fetch; t.after(() => { globalThis.fetch = previous; });
  let calls = 0;
  globalThis.fetch = async (input, init) => {
    calls++; assert.equal(String(input), 'https://market.near.ai/mcp'); assert.equal(init?.method, 'POST'); assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${token}`);
    const body = JSON.parse(String(init?.body)); assert.equal(body.method, 'tools/list');
    return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [] } });
  };
  assert.deepEqual(await createMarketTransport(token).request('tools/list', {}, signal()), { tools: [] }); assert.equal(calls, 1);
});

test('MCP errors, mismatched IDs, large bodies and redirects produce sanitized errors without retry', async t => {
  const previous = globalThis.fetch; t.after(() => { globalThis.fetch = previous; });
  for (const response of [
    () => Response.json({ jsonrpc: '2.0', id: 'foreign', result: { secret: 'private' } }),
    () => Response.json({ error: `private ${token}` }, { status: 401 }),
    () => Response.json({ result: {} }, { headers: { 'content-length': String(2 * 1024 * 1024 + 1) } }),
    () => new Response(null, { status: 302, headers: { location: 'https://untrusted.example' } }),
  ]) {
    let calls = 0; globalThis.fetch = async () => { calls++; return response(); };
    await assert.rejects(createMarketTransport(token).request('tools/call', { name: 'synthetic' }, signal()), error => {
      assert.equal(String(error).includes(token), false); assert.equal(String(error).includes('private'), false); return true;
    }); assert.equal(calls, 1);
  }
});

test('signed upload gets no Market credential; approved Market downloads alone receive it', async t => {
  const previous = globalThis.fetch; t.after(() => { globalThis.fetch = previous; });
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return new Response('abc'); };
  const transport = createAuthorizedFileTransport({ marketToken: token, uploadOrigins: ['https://storage.example'], downloadOrigins: ['https://storage.example', 'https://market.near.ai'] });
  await transport.put('https://storage.example/upload?sig=synthetic', Buffer.from('abc'), signal());
  await transport.get('https://storage.example/download?sig=synthetic', 3, signal());
  await transport.get('https://market.near.ai/v1/files/file-a/download', 3, signal());
  assert.ok(calls.every(c => c.init?.redirect === 'error'));
  assert.equal(new Headers(calls[0]!.init?.headers).has('authorization'), false);
  assert.equal(new Headers(calls[1]!.init?.headers).has('authorization'), false);
  assert.equal(new Headers(calls[2]!.init?.headers).get('authorization'), `Bearer ${token}`);
});

test('file transport blocks foreign origins, alternate ports, userinfo, IPs, redirects and oversize bytes', async t => {
  const previous = globalThis.fetch; t.after(() => { globalThis.fetch = previous; }); let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('abcd'); };
  const options = { marketToken: token, uploadOrigins: ['https://storage.example'], downloadOrigins: ['https://storage.example', 'https://market.near.ai'] };
  const transport = createAuthorizedFileTransport(options);
  for (const url of ['https://foreign.example/x', 'http://storage.example/x', 'https://storage.example:8443/x', 'https://user@storage.example/x', 'https://market.near.ai/v1/agents/me', 'https://storage.example/x#fragment']) {
    await assert.rejects(transport.get(url, 3, signal()), { code: 'MARKET_ARTIFACT' });
  }
  assert.equal(calls, 0);
  for (const origin of ['https://127.0.0.1', 'https://[::1]', 'https://localhost', 'https://internal.localhost', 'not-an-origin']) {
    assert.throws(() => createAuthorizedFileTransport({ ...options, uploadOrigins: [origin] }), { code: 'MARKET_ARTIFACT' });
  }
  await assert.rejects(transport.get('https://storage.example/x', 3, signal()), { code: 'MARKET_LIMIT' });
  globalThis.fetch = async () => new Response(null, { status: 302, headers: { location: 'https://foreign.example' } });
  await assert.rejects(transport.put('https://storage.example/x', Buffer.from('abc'), signal()), { code: 'MARKET_ARTIFACT' });
});
