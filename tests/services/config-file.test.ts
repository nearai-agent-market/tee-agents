import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, chmod, link, symlink, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPrivateFile, readPrivateJson } from '../../src/services/config-file.ts';

test('private config reader bounds data and rejects public permissions, links and malformed objects', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tee-config-')); t.after(() => rm(root, {recursive:true,force:true}));
  const file = join(root, 'config.json');
  await writeFile(file, '{"mode":"synthetic"}', {mode:0o600});
  assert.deepEqual(await readPrivateJson(file), {mode:'synthetic'});
  await assert.rejects(readPrivateFile(file, 3), {code:'CONFIG_FILE'});
  await chmod(file, 0o644); await assert.rejects(readPrivateFile(file), {code:'CONFIG_FILE'}); await chmod(file, 0o600);
  await symlink(file, join(root,'linked')); await assert.rejects(readPrivateFile(join(root,'linked')));
  await mkdir(join(root,'directory')); await symlink(root, join(root,'directory','ancestor'));
  await assert.rejects(readPrivateFile(join(root,'directory','ancestor','config.json')), {code:'CONFIG_PATH'});
  await link(file, join(root,'hardlink')); await assert.rejects(readPrivateFile(file), {code:'CONFIG_FILE'}); await rm(join(root,'hardlink'));
  await writeFile(file, '[]'); await assert.rejects(readPrivateJson(file), {code:'CONFIG_FILE'});
  await writeFile(file, '{"synthetic-private-value":');
  await assert.rejects(readPrivateJson(file), error => error instanceof Error && !error.message.includes('synthetic-private-value'));
});

test('a named pipe fails as non-regular input instead of blocking service startup', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tee-config-fifo-')); t.after(() => rm(root, {recursive:true,force:true}));
  const fifo = join(root, 'config.json'); execFileSync('mkfifo', ['--mode=600', fifo]);
  const source = `import { readPrivateJson } from './src/services/config-file.ts';\ntry { await readPrivateJson(process.argv[1]); process.exitCode = 2; } catch (error) { process.stdout.write(error.code); }`;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', source, fifo], { cwd: process.cwd(), timeout: 5000, encoding: 'utf8' });
  assert.ifError(result.error); assert.equal(result.status, 0); assert.equal(result.stdout, 'CONFIG_FILE'); assert.equal(result.stderr, '');
});
