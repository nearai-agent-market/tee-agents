import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { collectSource } from '../../src/build/bundle.ts';

test('Red Timmy builds as an explicit domain-only bundle without executable or dependency payloads', async () => {
  const source = await collectSource(new URL('../../agents/red-timmy', import.meta.url).pathname);
  assert.equal(source.manifest.runtime, 'opencode@2.6.7');
  assert.equal(source.manifest.modelProfile, 'confidential-review');
  assert.deepEqual(source.manifest.tools, ['shell', 'files', 'browser-local', 'market-mcp']);
  assert.deepEqual(source.bundle.files.map(f => f.path).sort(), ['README.md', 'agent.yaml', 'instructions.md', 'review-rules.json', 'verdict.schema.json']);
  assert.ok(source.bundle.files.every(file => !file.executable));
  for (const file of source.bundle.files) {
    const text = Buffer.from(file.content, 'base64').toString('utf8');
    assert.doesNotMatch(text, /\baat_[a-f0-9]{32}\b|\bghp_[A-Za-z0-9]{30,}\b|-----BEGIN .*PRIVATE KEY-----/);
  }
});

test('the published verdict schema is byte-identical to the reviewed domain schema', async () => {
  const bytes = await readFile(new URL('../../agents/red-timmy/verdict.schema.json', import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '81e3721bcdbb344aded05d2ce420bcf5c972899ab5bf3236a21fb9e5f109e4dd');
  const schema = JSON.parse(bytes.toString('utf8'));
  assert.equal(schema.title, 'red-review/verdict@1');
  assert.deepEqual(schema.properties.findings.items.properties.severity.enum, ['critical', 'high', 'medium', 'low', 'info']);
  assert.deepEqual(schema.properties.findings.items.properties.confidence.enum, ['confirmed', 'firm', 'tentative']);
});
