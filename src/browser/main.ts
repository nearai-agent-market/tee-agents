#!/usr/bin/env node
import { open, mkdir, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { invariant, publicError } from '../core/errors.ts';
import { allowedPreviewURL, previewPorts, workspaceHTML } from './policy.ts';

const workspace = resolve(process.env.TEE_BROWSER_WORKSPACE ?? '/workspace');
const profile = resolve(process.env.TEE_BROWSER_PROFILE ?? '/browser-profile');
const ports = previewPorts(process.env.TEE_BROWSER_PREVIEW_PORTS);
let context: BrowserContext | undefined; let page: Page | undefined; let busy = false;
async function browserPage(): Promise<Page> {
  if (page) return page;
  await mkdir(profile, { recursive: true, mode: 0o700 });
  invariant(await realpath(profile) === profile && profile !== workspace && !profile.startsWith(workspace + '/'), 'BROWSER_PROFILE', 'Browser profile must be an owned directory outside the workspace.');
  context = await chromium.launchPersistentContext(profile, {
    // The browser shares the unprivileged, network-isolated agent process boundary.
    // It is not a trusted service and must never hold platform/provider credentials.
    headless: true, chromiumSandbox: false, serviceWorkers: 'block', acceptDownloads: false,
    ...(process.env.TEE_BROWSER_EXECUTABLE ? { executablePath: process.env.TEE_BROWSER_EXECUTABLE } : {}),
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps', '--no-first-run'],
  });
  await context.route('**/*', route => allowedPreviewURL(route.request().url(), ports) ? route.continue() : route.abort('blockedbyclient'));
  await context.routeWebSocket('**/*', socket => socket.close());
  context.on('page', popup => { if (page && popup !== page) void popup.close(); });
  page = context.pages()[0] ?? await context.newPage();
  page.setDefaultTimeout(5000); page.setDefaultNavigationTimeout(10_000);
  page.on('dialog', dialog => { void dialog.dismiss(); });
  return page;
}
const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
const stringField = (args: Record<string, unknown>, key: string, max = 2048) => {
  const value = args[key]; invariant(typeof value === 'string' && value.length > 0 && value.length <= max, 'BROWSER_ARGUMENT', `Invalid ${key}.`); return value;
};
const tool = (name: string, description: string, properties: Record<string, object> = {}, required: string[] = []) => ({ name, description, inputSchema: { type: 'object' as const, properties, required, additionalProperties: false } });
const tools = [
  tool('browser_open_html', 'Render a local workspace HTML file; outbound network requests are blocked.', { path: { type: 'string' } }, ['path']),
  tool('browser_navigate', 'Open an operator-approved loopback application preview.', { url: { type: 'string' } }, ['url']),
  tool('browser_snapshot', 'Read visible page text, bounded to 64 KiB.'),
  tool('browser_click', 'Click a local preview element.', { selector: { type: 'string' } }, ['selector']),
  tool('browser_fill', 'Fill a local preview input.', { selector: { type: 'string' }, value: { type: 'string' } }, ['selector', 'value']),
  tool('browser_screenshot', 'Capture the current local viewport.'),
];
const server = new Server({ name: 'tee-agents-browser', version: '0.1.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async request => {
  if (busy) return { ...text('BROWSER_BUSY'), isError: true };
  busy = true;
  try {
    const selected = tools.find(t => t.name === request.params.name);
    invariant(selected, 'BROWSER_TOOL', 'Unknown browser tool.');
    const args = request.params.arguments ?? {};
    invariant(Object.keys(args).every(k => Object.hasOwn(selected.inputSchema.properties, k)), 'BROWSER_ARGUMENT', 'Unexpected argument.');
    const active = await browserPage();
    switch (request.params.name) {
      case 'browser_open_html': {
        const file = await workspaceHTML(workspace, stringField(args, 'path'));
        const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const stat = await handle.stat(); invariant(stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024, 'BROWSER_LIMIT', 'HTML exceeds the preview limit.');
          const data = Buffer.alloc(stat.size + 1); const result = await handle.read(data, 0, data.length, 0);
          invariant(result.bytesRead === stat.size, 'BROWSER_CHANGED', 'HTML changed during read.');
          await active.goto('about:blank'); await active.setContent(data.subarray(0, stat.size).toString(), { waitUntil: 'domcontentloaded' });
        } finally { await handle.close(); }
        return text('Local HTML loaded.');
      }
      case 'browser_navigate': {
        const url = stringField(args, 'url'); invariant(allowedPreviewURL(url, ports), 'BROWSER_POLICY', 'URL is outside the preview policy.');
        await active.goto(url, { waitUntil: 'domcontentloaded' }); return text('Local preview loaded.');
      }
      case 'browser_snapshot': return text((await active.locator('body').innerText()).slice(0, 65_536));
      case 'browser_click': await active.locator(stringField(args, 'selector')).click(); return text('Clicked.');
      case 'browser_fill': {
        invariant(typeof args.value === 'string' && args.value.length <= 8192, 'BROWSER_ARGUMENT', 'Invalid value.');
        await active.locator(stringField(args, 'selector')).fill(args.value); return text('Filled.');
      }
      case 'browser_screenshot': {
        const bytes = await active.screenshot({ type: 'png', fullPage: false }); invariant(bytes.length <= 3 * 1024 * 1024, 'BROWSER_LIMIT', 'Screenshot exceeds its limit.');
        return { content: [{ type: 'image' as const, data: bytes.toString('base64'), mimeType: 'image/png' }] };
      }
      default: return { ...text('BROWSER_TOOL'), isError: true };
    }
  } catch (error) { return { ...text(publicError(error).code), isError: true }; }
  finally { busy = false; }
});
async function stop() { await context?.close(); await server.close(); }
process.once('SIGTERM', () => { void stop().then(() => process.exit(0), () => process.exit(1)); });
process.once('SIGINT', () => { void stop().then(() => process.exit(0), () => process.exit(1)); });
await server.connect(new StdioServerTransport());
