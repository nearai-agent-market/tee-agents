import { randomUUID } from 'node:crypto';
import { MarketError, marketRequire, record } from './errors.ts';
import type { McpTransport } from './types.ts';

export const MARKET_MCP_ENDPOINT = 'https://market.near.ai/mcp';

export async function boundedBytes(response: Response, limit: number, signal: AbortSignal): Promise<Uint8Array> {
  marketRequire(response.body, 'MARKET_UNAVAILABLE');
  const declared = response.headers.get('content-length');
  marketRequire(declared === null || (/^\d+$/.test(declared) && Number(declared) <= limit), 'MARKET_LIMIT');
  const reader = response.body.getReader(); let total = 0; const chunks: Uint8Array[] = [];
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      marketRequire(!signal.aborted, 'MARKET_CANCELLED');
      const { done, value } = await reader.read();
      marketRequire(!signal.aborted, 'MARKET_CANCELLED');
      if (done) break;
      total += value.byteLength; marketRequire(total <= limit, 'MARKET_LIMIT'); chunks.push(value);
    }
    const bytes = new Uint8Array(total); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  } catch (error) { await reader.cancel().catch(() => undefined); throw error; }
  finally { signal.removeEventListener('abort', cancel); reader.releaseLock(); }
}

/** Fixed-origin authenticated MCP only. It never follows redirects or retries mutations. */
export function createMarketTransport(token: string): McpTransport {
  marketRequire(/^aat_[a-f0-9]{32}$/.test(token), 'MARKET_SCOPE');
  return {
    async request(method, params, signal) {
      const id = randomUUID();
      let response: Response | undefined;
      try {
        response = await fetch(MARKET_MCP_ENDPOINT, {
          method: 'POST', redirect: 'error', signal,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json', 'mcp-protocol-version': '2025-06-18' },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        });
        marketRequire(response.ok && response.headers.get('content-type')?.split(';')[0]?.trim() === 'application/json', 'MARKET_UNAVAILABLE');
        const bytes = await boundedBytes(response, 2 * 1024 * 1024, signal);
        const message: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        marketRequire(record(message) && message.jsonrpc === '2.0' && message.id === id && message.error === undefined && message.result !== undefined, 'MARKET_UNAVAILABLE');
        return message.result;
      } catch (error) { throw error instanceof MarketError ? error : new MarketError('MARKET_UNAVAILABLE'); }
      finally { await response?.body?.cancel().catch(() => undefined); }
    },
  };
}

export function toolPayload(result: unknown): unknown {
  marketRequire(record(result) && result.isError !== true, 'MARKET_UNAVAILABLE');
  if (result.structuredContent !== undefined) return result.structuredContent;
  marketRequire(Array.isArray(result.content) && result.content.length === 1 && record(result.content[0]) && result.content[0].type === 'text' && typeof result.content[0].text === 'string', 'MARKET_COMPATIBILITY');
  try { return JSON.parse(result.content[0].text); } catch { throw new MarketError('MARKET_COMPATIBILITY'); }
}
