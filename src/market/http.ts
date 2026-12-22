import type { IncomingMessage, ServerResponse } from 'node:http';
import { MarketError, marketRequire, marketSignal, record, safeMarketError } from './errors.ts';
import type { MarketGateway } from './gateway.ts';
import type { MarketContext } from './types.ts';

export type MarketAuthorizer = (request: IncomingMessage) => Promise<MarketContext>;

/** Stateless Streamable HTTP MCP. Authorization derives all routing from the capability. */
export function createMarketHandler(gateway: MarketGateway, authorize: MarketAuthorizer, options: { maxRequestBytes: number; timeoutMs: number }) {
  marketRequire(Number.isSafeInteger(options.maxRequestBytes) && options.maxRequestBytes > 0 && options.maxRequestBytes <= 300 * 1024, 'MARKET_LIMIT');
  marketRequire(Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0 && options.timeoutMs <= 300_000, 'MARKET_LIMIT');
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    let id: string | number | null = null;
    const disconnected = new AbortController();
    const abort = () => disconnected.abort();
    const close = () => { if (!response.writableEnded) abort(); };
    request.once('aborted', abort); response.once('close', close);
    const timer = setTimeout(() => { abort(); request.destroy(); }, options.timeoutMs);
    try {
      marketRequire(request.url === '/mcp', 'MARKET_REQUEST');
      marketRequire(request.headers.origin === undefined, 'MARKET_REQUEST');
      marketRequire(Object.keys(request.headers).every(key => !/^(?:x-(?:assignment|tenant|job|market|api-key)(?:-|$)|api-key$)/.test(key)), 'MARKET_REQUEST');
      let context: MarketContext;
      try { context = await authorize(request); } catch { throw new MarketError('MARKET_SCOPE'); }
      const signal = AbortSignal.any([context.guard.signal, disconnected.signal]);
      context = { ...context, guard: { signal, assertActive: context.guard.assertActive.bind(context.guard) } };
      marketSignal(signal); await context.guard.assertActive(); marketSignal(signal);
      if (request.method !== 'POST') { response.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' }); response.end(); return; }
      marketRequire(request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() === 'application/json' && request.headers['content-encoding'] === undefined, 'MARKET_REQUEST');
      const declared = request.headers['content-length'];
      marketRequire(declared === undefined || (/^\d+$/.test(declared) && Number(declared) <= options.maxRequestBytes), 'MARKET_LIMIT');
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of request) {
        marketSignal(signal); const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += bytes.length; marketRequire(size <= options.maxRequestBytes, 'MARKET_LIMIT'); chunks.push(bytes);
      }
      let body: unknown;
      try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); } catch { throw new MarketError('MARKET_REQUEST'); }
      marketRequire(record(body) && body.jsonrpc === '2.0' && typeof body.method === 'string' && Object.keys(body).every(k => ['jsonrpc', 'id', 'method', 'params'].includes(k)), 'MARKET_REQUEST');
      marketRequire(body.method === 'initialize' || request.headers['mcp-protocol-version'] === undefined || request.headers['mcp-protocol-version'] === '2025-06-18', 'MARKET_COMPATIBILITY');
      const params = body.params ?? {}; marketRequire(record(params), 'MARKET_REQUEST');
      if (body.id === undefined) {
        marketRequire(body.method === 'notifications/initialized' && Object.keys(params).length === 0, 'MARKET_REQUEST');
        await context.guard.assertActive(); marketSignal(signal); response.writeHead(202); response.end(); return;
      }
      marketRequire((typeof body.id === 'string' && body.id.length <= 128) || (typeof body.id === 'number' && Number.isSafeInteger(body.id)), 'MARKET_REQUEST');
      id = body.id;
      let result: unknown;
      if (body.method === 'initialize') {
        marketRequire(typeof params.protocolVersion === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(params.protocolVersion) && record(params.capabilities) && record(params.clientInfo) && Object.keys(params).every(k => ['protocolVersion', 'capabilities', 'clientInfo'].includes(k)), 'MARKET_COMPATIBILITY');
        gateway.tools(context); // Initialization also fails if authenticated upstream discovery is incomplete.
        result = { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'tee-agents-market-gateway', version: '0.1.0' } };
      } else if (body.method === 'ping') {
        marketRequire(Object.keys(params).length === 0, 'MARKET_REQUEST'); result = {};
      } else if (body.method === 'tools/list') {
        marketRequire(Object.keys(params).length === 0, 'MARKET_REQUEST'); result = { tools: gateway.tools(context) };
      } else {
        marketRequire(body.method === 'tools/call' && typeof params.name === 'string' && Object.keys(params).every(k => ['name', 'arguments', '_meta'].includes(k)), 'MARKET_REQUEST');
        if (params._meta !== undefined) {
          marketRequire(record(params._meta) && Object.keys(params._meta).every(k => ['progressToken', 'ai.opencode/sessionID'].includes(k)), 'MARKET_REQUEST');
          const progress = params._meta.progressToken;
          marketRequire(progress === undefined || (typeof progress === 'string' && progress.length <= 128) || (typeof progress === 'number' && Number.isSafeInteger(progress)), 'MARKET_REQUEST');
          const session = params._meta['ai.opencode/sessionID'];
          marketRequire(session === undefined || (typeof session === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(session)), 'MARKET_REQUEST');
        }
        // Client progress/session metadata is never forwarded or used for authorization/routing.
        try {
          const value = await gateway.call(context, params.name, params.arguments ?? {});
          result = { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false };
        } catch (error) {
          const safe = safeMarketError(error);
          result = { content: [{ type: 'text', text: JSON.stringify({ code: safe.code, message: safe.message }) }], isError: true };
        }
      }
      const output = JSON.stringify({ jsonrpc: '2.0', id, result });
      await context.guard.assertActive(); marketSignal(signal);
      marketRequire(!response.destroyed && !response.headersSent, 'MARKET_CANCELLED');
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); response.end(output);
    } catch (error) {
      const safe = safeMarketError(error);
      if (!response.destroyed && !response.headersSent) {
        response.writeHead(safe.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        response.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: safe.message, data: { code: safe.code } } }));
      } else if (!response.writableEnded) response.destroy();
    } finally { clearTimeout(timer); request.removeListener('aborted', abort); response.removeListener('close', close); }
  };
}
