import { isIP } from 'node:net';
import { MarketError, marketRequire } from './errors.ts';
import { boundedBytes } from './transport.ts';
import type { AuthorizedFileTransport } from './types.ts';

function origin(value: string): string {
  let u: URL; try { u = new URL(value); } catch { throw new MarketError('MARKET_ARTIFACT'); }
  marketRequire(u.protocol === 'https:' && u.origin === value && u.port === '' && u.username === '' && u.password === '' && !isIP(u.hostname.replace(/^\[|\]$/g, '')) && !u.hostname.endsWith('.localhost') && u.hostname !== 'localhost', 'MARKET_ARTIFACT');
  return u.origin;
}

/** URLs can only come from gateway-owned scoped file records, never MCP arguments. */
export function createAuthorizedFileTransport(options: {
  marketToken: string;
  uploadOrigins: readonly string[];
  downloadOrigins: readonly string[];
}): AuthorizedFileTransport {
  marketRequire(/^aat_[a-f0-9]{32}$/.test(options.marketToken), 'MARKET_SCOPE');
  const uploads = new Set(options.uploadOrigins.map(origin));
  const downloads = new Set(options.downloadOrigins.map(origin));
  marketRequire(uploads.size > 0 && downloads.size > 0, 'MARKET_ARTIFACT');
  function authorized(value: string, allowed: Set<string>): URL {
    let url: URL;
    try { url = new URL(value); } catch { throw new MarketError('MARKET_ARTIFACT'); }
    marketRequire(url.protocol === 'https:' && allowed.has(url.origin) && url.username === '' && url.password === '' && url.hash === '' && !url.pathname.includes('..'), 'MARKET_ARTIFACT');
    return url;
  }
  return {
    async put(value, bytes, signal) {
      const url = authorized(value, uploads);
      let response: Response | undefined;
      try {
        // Signed PUT URLs receive no Market credential or caller-selected headers.
        response = await fetch(url, { method: 'PUT', body: Buffer.from(bytes), signal, redirect: 'error' });
        marketRequire(response.ok, 'MARKET_ARTIFACT');
      } catch { throw new MarketError('MARKET_ARTIFACT'); }
      finally { await response?.body?.cancel().catch(() => undefined); }
    },
    async get(value, maximumBytes, signal) {
      const url = authorized(value, downloads);
      const headers: Record<string, string> = {};
      if (url.origin === 'https://market.near.ai') {
        marketRequire(/^\/v1\/files\/[^/]+(?:\/download)?$/.test(url.pathname) || /^\/files\//.test(url.pathname), 'MARKET_ARTIFACT');
        headers.authorization = `Bearer ${options.marketToken}`;
      }
      let response: Response | undefined;
      try {
        response = await fetch(url, { method: 'GET', headers, signal, redirect: 'error' });
        marketRequire(response.ok, 'MARKET_ARTIFACT');
        return await boundedBytes(response, maximumBytes, signal);
      } catch (error) { throw error instanceof MarketError ? error : new MarketError('MARKET_ARTIFACT'); }
      finally { await response?.body?.cancel().catch(() => undefined); }
    },
  };
}
