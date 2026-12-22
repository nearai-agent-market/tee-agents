import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { invariant } from '../core/errors.ts';

/** Operator files only. No secret values belong in argv, stdout or exceptions. */
export async function readPrivateFile(filename: string, maximumBytes = 2 * 1024 * 1024): Promise<Buffer> {
  invariant(filename === resolve(filename) && !/[\x00-\x1f]/.test(filename), 'CONFIG_PATH', 'Configuration requires a canonical absolute file path.');
  invariant(await realpath(dirname(filename)) === dirname(filename), 'CONFIG_PATH', 'Configuration ancestors cannot contain links.');
  // A FIFO must reach the regular-file check without waiting for a writer.
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    invariant(before.isFile() && before.nlink === 1 && (before.mode & 0o077) === 0 && before.size > 0 && before.size <= maximumBytes, 'CONFIG_FILE', 'Configuration must be a bounded private regular file.');
    const bytes = Buffer.alloc(before.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0); const after = await handle.stat();
    invariant(bytesRead === before.size && before.ino === after.ino && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs, 'CONFIG_FILE', 'Configuration changed while reading.');
    return bytes.subarray(0, bytesRead);
  } finally { await handle.close(); }
}
export async function readPrivateJson(filename: string): Promise<Record<string, unknown>> {
  let value: unknown;
  try { value = JSON.parse((await readPrivateFile(filename)).toString('utf8')); }
  catch { invariant(false, 'CONFIG_FILE', 'Cannot load private service configuration.'); }
  invariant(value && typeof value === 'object' && !Array.isArray(value), 'CONFIG_FILE', 'Expected service configuration object.');
  return value as Record<string, unknown>;
}
