import { invariant } from '../core/errors.ts';

export const DEFAULT_TURN_TIMEOUT_MS = 120_000;
export const MAX_TURN_TIMEOUT_MS = 180_000;
export const TURN_RPC_HEADROOM_MS = 120_000;
export const MAX_WORKER_RPC_TIMEOUT_MS = 300_000;

/** Trusted supervisor setting; never derived from an agent package or model profile. */
export function workerTurnTimeout(value: unknown): number {
  if (value === undefined) return DEFAULT_TURN_TIMEOUT_MS;
  invariant(typeof value === 'number' && Number.isSafeInteger(value) && value >= 1000 && value <= MAX_TURN_TIMEOUT_MS,
    'TURN_TIMEOUT_CONFIG', 'Whole-turn timeout must be an integer from 1000 through 180000 milliseconds.');
  return value;
}

/** The parent RPC includes output settlement, checkpoint/backup and runtime restart. */
export function assertWorkerTurnRpcBudget(turnTimeoutMs: unknown, parentRpcTimeoutMs: number): void {
  // Keep legacy configurations byte-for-byte compatible and retain their old admission behavior.
  if (turnTimeoutMs === undefined) return;
  const turn = workerTurnTimeout(turnTimeoutMs);
  invariant(Number.isSafeInteger(parentRpcTimeoutMs) && parentRpcTimeoutMs <= MAX_WORKER_RPC_TIMEOUT_MS
    && parentRpcTimeoutMs >= turn + TURN_RPC_HEADROOM_MS,
    'TURN_RPC_BUDGET', 'Explicit whole-turn timeout requires 120000 milliseconds of settlement/checkpoint headroom within the parent RPC maximum of 300000.');
}
