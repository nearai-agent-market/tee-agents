import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, symlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { allowedPreviewURL, previewPorts, workspaceHTML } from '../../src/browser/policy.ts';

test('browser local policy rejects Internet, privileged APIs, redirects and alternate loopback spelling', () => {
  const ports = previewPorts('3000,3500');
  assert.equal(allowedPreviewURL('http://127.0.0.1:3000/page', ports), true);
  for (const url of ['https://example.com', 'http://localhost:3000', 'http://127.0.0.1:4096/api/info', 'file:///etc/passwd', 'http://user:pass@127.0.0.1:3000', 'http://127.0.0.1:3001', 'http://inference:3000']) assert.equal(allowedPreviewURL(url, ports), false);
  assert.throws(() => previewPorts('4096'), /preview ports/);
});
test('HTML preview permits bounded regular workspace files and refuses symlink escapes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tee-browser-')); t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'report.html'), '<h1>Review</h1>');
  assert.equal(await workspaceHTML(root, 'report.html'), join(root, 'report.html'));
  await symlink(join(root, 'report.html'), join(root, 'link.html'));
  for (const file of ['../report.html', '/report.html', 'link.html', 'report.txt']) await assert.rejects(workspaceHTML(root, file));
});
