import type { Clock } from '../core/contracts.ts';
import { systemClock } from '../core/contracts.ts';

/** Polling policy is separate from the pool's authoritative coverage-age limit. */
export const INVENTORY_REFRESH_INTERVAL_MS = 15_000;
export const INVENTORY_FAILURE_BASE_MS = 60_000;
export const INVENTORY_FAILURE_MAX_MS = 300_000;

/** One control owner; failures never retain permission to provision from old coverage. */
export class ControlInventoryRefresh {
  readonly #refresh: () => Promise<void>;
  readonly #invalidate: () => Promise<void>;
  readonly #onError: (error: unknown) => void;
  readonly #clock: Clock;
  #running: Promise<void> | undefined;
  #nextAt = 0;
  #failures = 0;
  #closed = false;
  #pendingFailure: { error: unknown } | undefined;
  constructor(options: { refresh(): Promise<void>; invalidate(): Promise<void>; onError(error: unknown): void; clock?: Clock }) {
    this.#refresh = options.refresh; this.#invalidate = options.invalidate; this.#onError = options.onError; this.#clock = options.clock ?? systemClock;
  }
  tick(mode: 'active' | 'draining'): Promise<void> {
    return this.#schedule(mode === 'active');
  }
  /** Explicit operator read; shares scheduler work, cadence and failure backoff. */
  requestRefresh(): Promise<void> { return this.#schedule(true); }
  /** Store ownership cannot end while a shared observation can still write coverage. */
  close(): Promise<void> { this.#closed = true; return this.#running ?? Promise.resolve(); }
  #schedule(allowScan: boolean): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (this.#running) return this.#running;
    if (this.#pendingFailure) {
      this.#running = this.#invalidateCoverage().finally(() => { this.#running = undefined; }); return this.#running;
    }
    // Draining cannot reserve new capacity. Exact authorized cleanup needs no account-wide scan.
    if (!allowScan || this.#clock.now() < this.#nextAt) return Promise.resolve();
    this.#running = this.#observe().finally(() => { this.#running = undefined; }); return this.#running;
  }
  async #observe(): Promise<void> {
    try {
      await this.#refresh();
      this.#failures = 0;
      this.#nextAt = this.#clock.now() + INVENTORY_REFRESH_INTERVAL_MS;
    } catch (error) {
      this.#failures = Math.min(this.#failures + 1, 4);
      this.#nextAt = this.#clock.now() + Math.min(INVENTORY_FAILURE_MAX_MS, INVENTORY_FAILURE_BASE_MS * 2 ** (this.#failures - 1));
      // Do not continue to a pool tick if invalidating coverage itself fails.
      this.#pendingFailure = { error };
      await this.#invalidateCoverage();
    }
  }
  async #invalidateCoverage(): Promise<void> {
    const failure = this.#pendingFailure!;
    await this.#invalidate();
    this.#pendingFailure = undefined;
    this.#onError(failure.error);
  }
}
