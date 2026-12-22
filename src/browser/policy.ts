import { realpath, lstat } from 'node:fs/promises';
import { isAbsolute, resolve, sep } from 'node:path';
import { invariant } from '../core/errors.ts';

/** Local browser previews only. Remote websites need a separate explicit connector policy. */
export function allowedPreviewURL(value: string, ports: readonly number[]): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname) && !url.username && !url.password && ports.includes(Number(url.port || '80'));
  } catch { return false; }
}
export function previewPorts(value: string | undefined): number[] {
  if (!value) return [];
  const ports = value.split(',').map(Number);
  invariant(ports.length <= 8 && ports.every(p => Number.isSafeInteger(p) && p >= 1024 && p <= 65535 && ![4096, 443, 80].includes(p)), 'BROWSER_POLICY', 'Only explicit unprivileged application preview ports are allowed.');
  return [...new Set(ports)];
}
export async function workspaceHTML(workspace: string, name: string): Promise<string> {
  invariant(typeof name === 'string' && name.length <= 512 && !isAbsolute(name) && !/[\x00-\x1f\\]/.test(name) && name.split('/').every(p => p && p !== '.' && p !== '..') && /\.html?$/.test(name), 'BROWSER_PATH', 'Use a relative workspace HTML file.');
  const base = await realpath(workspace); const candidate = resolve(base, name);
  invariant(candidate.startsWith(base + sep) && await realpath(candidate) === candidate, 'BROWSER_PATH', 'HTML must stay within the workspace without links.');
  const stat = await lstat(candidate);
  invariant(stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024, 'BROWSER_LIMIT', 'HTML exceeds the preview limit.');
  return candidate;
}
