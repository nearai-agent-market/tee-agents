import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collectSource, validateBundle, type SourceBundle } from '../../src/build/bundle.ts';
import { PackageRegistry } from '../../src/build/registry.ts';

const manifest = 'apiVersion: tee-agents/v1\nname: sample\nruntime: opencode@2.6.7\ninstructions: AGENT.md\nmodelProfile: code-review\ninclude: [AGENT.md]\ntools: [shell, files]\n';
const file = (path: string, text: string) => ({ path, content: Buffer.from(text).toString('base64'), executable: false });
const bundle = (): SourceBundle => ({ format: 1, files: [file('agent.yaml', manifest), file('AGENT.md', 'Review the authorized files and report findings.')] });

test('bundle identity is deterministic and includes file permissions/content', () => {
  const source = bundle(); const first = validateBundle(source);
  assert.equal(first.digest, validateBundle({ ...source, files: [...source.files].reverse() }).digest);
  source.files[1]!.executable = true;
  assert.notEqual(first.digest, validateBundle(source).digest);
});

test('traversal, duplicate paths, secret paths and undeclared files fail before build', () => {
  for (const path of ['../key', '/tmp/key', 'a//file', '.env', '.ssh/id_rsa', 'nested/.git/config']) {
    assert.throws(() => validateBundle({ format: 1, files: [...bundle().files, file(path, 'x')] }), /unsafe path/);
  }
  assert.throws(() => validateBundle({ format: 1, files: [...bundle().files, file('AGENT.md', 'x')] }), /Duplicate/);
  assert.throws(() => validateBundle({ format: 1, files: [...bundle().files, file('private.txt', 'x')] }), /outside/);
  assert.throws(() => validateBundle({ format: 1, files: [file('agent.yaml', manifest), file('AGENT.md', ['-----BEGIN', 'PRIVATE KEY-----'].join(' '))] }), /credential/);
});

test('agent source collection never follows source symlinks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tee-source-')); t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'agent.yaml'), manifest);
  await writeFile(join(root, 'outside.txt'), 'not source');
  await symlink(join(root, 'outside.txt'), join(root, 'AGENT.md'));
  await assert.rejects(collectSource(root), /symlink/);
});

test('explicit included files cannot escape through a symlink ancestor', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tee-source-')); t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, 'checkout'); const outside = join(root, 'outside');
  await mkdir(checkout); await mkdir(outside);
  await writeFile(join(checkout, 'agent.yaml'), manifest.replace('[AGENT.md]', '[AGENT.md, assets/notes.txt]'));
  await writeFile(join(checkout, 'AGENT.md'), 'Review source only.');
  await writeFile(join(outside, 'notes.txt'), 'private data outside the source checkout');
  await symlink(outside, join(checkout, 'assets'));
  await assert.rejects(collectSource(checkout), /symlink ancestors/);
});

test('runtime image is part of immutable package identity and existing packages are stable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tee-packages-')); t.after(() => rm(root, { recursive: true, force: true }));
  const first = new PackageRegistry(root, `sha256:${'a'.repeat(64)}`);
  const second = new PackageRegistry(root, `sha256:${'b'.repeat(64)}`);
  const a = await first.publish('tenant-a', bundle());
  const retry = await first.publish('tenant-a', bundle());
  assert.equal(a.version.packageDigest, retry.version.packageDigest);
  const b = await second.publish('tenant-a', bundle());
  assert.notEqual(a.version.packageDigest, b.version.packageDigest);
});

test('unlocked dependencies and unsupported build execution cannot silently deploy', async t => {
  const source = bundle(); source.files[0] = file('agent.yaml', manifest.replace('[AGENT.md]', '[AGENT.md, package.json, package-lock.json]'));
  source.files.push(file('package.json', '{}'));
  assert.throws(() => validateBundle(source), /package-lock/);
  source.files.push(file('package-lock.json', '{}'));
  const root = await mkdtemp(join(tmpdir(), 'tee-packages-')); t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(new PackageRegistry(root, `sha256:${'a'.repeat(64)}`).publish('tenant-a', source), /dependency-build executor/);
});
