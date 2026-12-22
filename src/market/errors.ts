import { PlatformError } from '../core/errors.ts';

export type MarketErrorCode = 'MARKET_REQUEST' | 'MARKET_SCOPE' | 'MARKET_COMPATIBILITY' | 'MARKET_UNAVAILABLE' | 'MARKET_UNKNOWN' | 'MARKET_LIMIT' | 'MARKET_OUTPUT_DENIED' | 'MARKET_ARTIFACT' | 'MARKET_CANCELLED';
const messages: Record<MarketErrorCode, string> = {
  MARKET_REQUEST: 'Unsupported Market request.', MARKET_SCOPE: 'The Market capability does not authorize this operation.',
  MARKET_COMPATIBILITY: 'The authenticated Market MCP contract is incompatible.', MARKET_UNAVAILABLE: 'Market MCP is unavailable or refused the operation.',
  MARKET_UNKNOWN: 'The previous Market mutation requires reconciliation before another attempt.',
  MARKET_LIMIT: 'The Market operation exceeds its resource limit.', MARKET_OUTPUT_DENIED: 'This output is not authorized for the assignment.',
  MARKET_ARTIFACT: 'The artifact is unavailable or does not match the authorized file.', MARKET_CANCELLED: 'The Market operation was cancelled.',
};
export class MarketError extends PlatformError {
  constructor(code: MarketErrorCode) {
    super(code, messages[code], code === 'MARKET_SCOPE' ? 403 : code === 'MARKET_UNKNOWN' ? 409 : code === 'MARKET_COMPATIBILITY' || code === 'MARKET_UNAVAILABLE' ? 503 : 400);
  }
}
export function marketRequire(condition: unknown, code: MarketErrorCode): asserts condition { if (!condition) throw new MarketError(code); }
export function safeMarketError(error: unknown): MarketError { return error instanceof MarketError ? error : new MarketError('MARKET_UNAVAILABLE'); }
export function record(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
export function marketSignal(signal: AbortSignal): void { if (signal.aborted) throw new MarketError('MARKET_CANCELLED'); }
