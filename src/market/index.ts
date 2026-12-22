import { createAuthorizedFileTransport } from './files.ts';
import { MarketGateway } from './gateway.ts';
import { createMarketHandler } from './http.ts';
import type { MarketAuthorizer } from './http.ts';
import { createMarketTransport } from './transport.ts';
import type { MarketDependencies, MarketLimits } from './types.ts';

export * from './adapters.ts';
export * from './types.ts';
export { MarketError } from './errors.ts';
export { MarketGateway, createMarketHandler };

/** Caller must await gateway.initialize() with its private Market credential before serving. */
export function createMarketService(options: {
  marketToken: string;
  uploadOrigins: readonly string[];
  downloadOrigins: readonly string[];
  limits: MarketLimits;
  authorize: MarketAuthorizer;
  journal: MarketDependencies['journal'];
  artifacts: MarketDependencies['artifacts'];
  approveOutput: MarketDependencies['approveOutput'];
  log: MarketDependencies['log'];
}) {
  const gateway = new MarketGateway({ transport: createMarketTransport(options.marketToken),
    files: createAuthorizedFileTransport(options), journal: options.journal, artifacts: options.artifacts,
    approveOutput: options.approveOutput, log: options.log }, options.limits);
  return { gateway, handler: createMarketHandler(gateway, options.authorize, {
    maxRequestBytes: Math.min(options.limits.maxReportBytes + 16 * 1024, 300 * 1024), timeoutMs: options.limits.operationTimeoutMs,
  }) };
}
