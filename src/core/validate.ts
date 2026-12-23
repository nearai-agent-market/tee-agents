import { invariant } from './errors.ts';

export function identifier(value: string): string {
  invariant(typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value), 'INVALID_ID', 'Invalid identifier.', 400);
  return value;
}
export function digest(value: string): string {
  invariant(/^sha256:[a-f0-9]{64}$/.test(value), 'INVALID_DIGEST', 'Expected a SHA-256 digest.', 400);
  return value;
}
export function positiveInteger(value: number, maximum = Number.MAX_SAFE_INTEGER): number {
  invariant(Number.isSafeInteger(value) && value > 0 && value <= maximum, 'INVALID_LIMIT', 'Invalid numeric limit.', 400);
  return value;
}
