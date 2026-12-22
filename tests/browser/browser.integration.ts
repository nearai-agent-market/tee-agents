import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = await mkdtemp(join(tmpdir(), 'tee-browser-integration-'));
const workspace = join(root, 'workspace'); const profile = join(root, 'profile');
await mkdir(workspace); await mkdir(profile);
await writeFile(join(workspace, 'report.html'), '<h1>Private preview</h1><input id="value"><button onclick="document.querySelector(\'h1\').textContent=document.querySelector(\'input\').value">Apply</button>');
const runtimeImage = process.argv[2];
if (runtimeImage) { assert.match(runtimeImage, /^sha256:[a-f0-9]{64}$/); assert.equal(process.getuid?.(), 1000); }
const transport = new StdioClientTransport(runtimeImage ? {
  command: 'docker', args: ['--host=unix:///var/run/docker.sock', 'run', '--rm', '--pull=never', '-i', '--init', '--read-only', '--user', '1000:1000', '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '256', '--memory', '2g', '--tmpfs', '/tmp:rw,nosuid,nodev,size=268435456,uid=1000,gid=1000', '--mount', `type=bind,src=${workspace},dst=/workspace`, '--mount', `type=bind,src=${profile},dst=/browser-profile`, '--entrypoint', '/opt/tee-agents/bin/browser-mcp', runtimeImage], stderr: 'pipe',
} : { command: process.execPath, args: ['src/browser/main.ts'], stderr: 'pipe', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TEE_BROWSER_WORKSPACE: workspace, TEE_BROWSER_PROFILE: profile, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? resolve('.tools/browsers') } });
const client = new Client({ name: 'browser-functional-fixture', version: '1' });
try {
  await client.connect(transport);
  const tools = await client.listTools(); assert.equal(tools.tools.length, 6);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args }); assert.notEqual(result.isError, true, JSON.stringify(result)); return result;
  };
  await call('browser_open_html', { path: 'report.html' });
  assert.match(JSON.stringify(await call('browser_snapshot')), /Private preview/);
  await call('browser_fill', { selector: '#value', value: 'Restorable local browser' });
  await call('browser_click', { selector: 'button' });
  assert.match(JSON.stringify(await call('browser_snapshot')), /Restorable local browser/);
  const shot = await call('browser_screenshot'); assert.match(JSON.stringify(shot), /image\/png/);
  const blocked = await client.callTool({ name: 'browser_navigate', arguments: { url: 'https://example.com' } }); assert.equal(blocked.isError, true);
  await client.close();
  // Closing the managed browser must remove profile process/socket locks before checkpointing.
  assert.equal((await readdir(profile)).some(name => name.startsWith('Singleton')), false);
  process.stdout.write(`PASS: real Chromium MCP open/fill/click/text/screenshot, denied remote URL, clean profile shutdown (${runtimeImage ? 'isolated runtime image' : 'host'})\n`);
} finally { await client.close().catch(() => undefined); await rm(root, { recursive: true, force: true }); }
