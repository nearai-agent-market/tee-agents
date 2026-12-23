import { invariant, PlatformError } from '../core/errors.ts';
import { positiveInteger } from '../core/validate.ts';
import type { PoolConfig } from '../pool/controller.ts';
import type { DiscoverWorker } from '../pool/contracts.ts';
import type { PhalaBootstrapApi, PhalaWorkerBootstrap } from '../providers/bootstrap.ts';

/** Control discovery includes a sealed bootstrap, unlike ordinary cloud discovery. */
export function resolveControlPoolConfig(pool: PoolConfig, timeouts: { bootstrapTimeoutMs: number; apiTimeoutMs: number }): PoolConfig {
  const bootstrap = positiveInteger(timeouts.bootstrapTimeoutMs, 300_000);
  const api = positiveInteger(timeouts.apiTimeoutMs, 120_000);
  // Initial target inspection, the complete bootstrap allowance, then final
  // exact-instance discovery. Preserve a small margin between nested deadlines.
  const minimum = bootstrap + 2 * api + 1000;
  const discoveryTimeoutMs = positiveInteger(pool.discoveryTimeoutMs ?? minimum, 3_600_000);
  invariant(discoveryTimeoutMs >= minimum, 'CONTROL_DISCOVERY_BUDGET', 'Control discovery must allow its configured bootstrap and surrounding management checks.');
  return { ...pool, discoveryTimeoutMs };
}

async function cancellable<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new PlatformError('CONTROL_DISCOVERY_CANCELLED', 'Control worker discovery was cancelled.', 503));
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    const result = await Promise.race([Promise.resolve().then(() => { signal.throwIfAborted(); return operation(); }), cancelled]);
    signal.throwIfAborted(); return result;
  } finally { signal.removeEventListener('abort', abort); }
}

/** Shares the pool deadline and controller shutdown signal through every stage. */
export function createControlWorkerDiscovery(options: {
  composeHash: string;
  api: Pick<PhalaBootstrapApi, 'inspect'>;
  bootstrap: Pick<PhalaWorkerBootstrap, 'ensure'>;
  discover: DiscoverWorker;
  signal: AbortSignal;
}): DiscoverWorker {
  return async (workerId, parent) => {
    const signal = AbortSignal.any([parent, options.signal]);
    const target = await cancellable(signal, () => options.api.inspect(workerId, signal));
    invariant(target.workerId === workerId && target.composeHash === options.composeHash, 'BOOTSTRAP_TARGET', 'Discovered bootstrap target differs from the approved release.');
    const result = await cancellable(signal, () => options.bootstrap.ensure(target, signal));
    if (result.phase !== 'ready') return undefined;
    const found = await cancellable(signal, () => options.discover(workerId, signal));
    invariant(!found || found.appId === target.appId && found.instanceId === result.instanceId, 'BOOTSTRAP_TARGET', 'Worker identity changed after bootstrap.');
    return found === undefined ? undefined : { ...found, bootstrapId: result.bootstrapId, environmentDigest: result.environmentDigest };
  };
}
