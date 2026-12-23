import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

// Local import/mode regression only: no mounts, credentials, service startup,
// provider requests or attestation. Build with restrictive context modes first.
const images = process.argv.slice(2);
assert.equal(images.length, 2, 'Supply exact control and supervisor image IDs.');
for (const image of images) assert.match(image, /^sha256:[a-f0-9]{64}$/);
const runId = randomUUID();
const directory = path.resolve('.research/image-import', runId);
await mkdir(directory, { recursive: true, mode: 0o700 });
const dockerConfig = path.join(directory, 'docker-config');
await mkdir(dockerConfig, { mode: 0o700 });
await writeFile(path.join(dockerConfig, 'config.json'), '{}\n', { mode: 0o600, flag: 'wx' });
const execute = promisify(execFile);
const docker = async (args: string[], timeout = 60_000): Promise<string> => {
  const result = await execute('docker', ['--host', 'unix:///var/run/docker.sock', '--config', dockerConfig, ...args], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8' },
    timeout, maxBuffer: 128 * 1024, encoding: 'utf8',
  });
  return result.stdout;
};
const probe = `
import assert from 'node:assert/strict';
import { access, lstat, readdir, readFile } from 'node:fs/promises';
import { X509Certificate } from 'node:crypto';
import { constants } from 'node:fs';
import { execFileSync } from 'node:child_process';
assert.equal(process.version, 'v24.22.1');
assert.equal(process.getuid(), 1000);
let files = 0;
async function check(p) {
  const s = await lstat(p);
  assert.equal(s.uid, 0); assert.equal(s.gid, 0);
  assert.equal(s.mode & 0o022, 0);
  assert.equal(s.isSymbolicLink(), false);
  if (s.isDirectory()) {
    await access(p, constants.R_OK | constants.X_OK);
    for (const name of await readdir(p)) await check(p + '/' + name);
  } else {
    assert.equal(s.isFile(), true); await access(p, constants.R_OK); files++;
  }
}
await check('src'); await check('package.json'); await check('package-lock.json');
// Restic is a Go binary: Node's bundled roots do not supply its OS trust store.
// The control image must ship a readable, immutable, nonempty system bundle.
let systemCertificateAuthorities;
if (process.argv[1] === 'control') {
  const bundle = '/etc/ssl/certs/ca-certificates.crt';
  await check(bundle);
  const pem = await readFile(bundle, 'utf8');
  const certificates = pem.match(/-----BEGIN CERTIFICATE-----[\\s\\S]*?-----END CERTIFICATE-----/g) ?? [];
  assert(certificates.length > 0);
  for (const certificate of certificates) assert.equal(new X509Certificate(certificate).ca, true);
  systemCertificateAuthorities = certificates.length;
  assert.match(execFileSync('/usr/local/bin/restic', ['version'], { timeout: 10000, maxBuffer: 65536, encoding: 'utf8' }), /^restic 0\\.20\\.0 /);
}
for (const entrypoint of ['src/services/worker-env.ts', 'src/services/worker-main.ts']) {
  execFileSync(process.execPath, ['--check', entrypoint], { timeout: 10000, maxBuffer: 65536, stdio: 'pipe' });
}
// worker-env.ts/worker-main.ts are executable entrypoints. Import only the
// worker composition/configuration modules, which have no startup side effects.
await Promise.all([import('./src/services/control-env.ts'), import('./src/services/worker-bootstrap.ts'), import('./src/services/worker-config.ts')]);
console.log(JSON.stringify({ node: process.version, uid: process.getuid(), files, imports: true, entrypointsSyntaxChecked: true, rootOwned: true, agentWritable: false, systemCertificateAuthorities }));
`;
const results: unknown[] = [];
let stage = 'inspect';
try {
  for (const [index, image] of images.entries()) {
    stage = 'inspect';
    const config = JSON.parse(await docker(['image', 'inspect', '--format', '{{json .Config}}', image])) as {
      User: string; WorkingDir: string; Entrypoint: string[]; Env: string[];
    };
    assert.equal(config.User, '1000:1000'); assert.equal(config.WorkingDir, '/opt/tee-agents');
    assert.deepEqual(config.Entrypoint, ['node', index === 0 ? 'src/services/control-env.ts' : 'src/services/worker-main.ts']);
    assert(config.Env.every(value => ['PATH', 'NODE_VERSION', 'YARN_VERSION'].includes(value.split('=', 1)[0]!)));
    const name = `tee-image-import-${runId}-${index}`;
    try {
      stage = 'import';
      const observed = JSON.parse(await docker([
        'run', '--rm', '--pull', 'never', '--name', name, '--label', `tee-agents.image-import-test=${runId}`,
        '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
        '--pids-limit', '64', '--memory', '256m', '--cpus', '1', '--entrypoint', 'node', image,
        '--input-type=module', '-e', probe, index === 0 ? 'control' : 'supervisor',
      ])) as Record<string, unknown>;
      assert.equal(observed.node, 'v24.22.1'); assert.equal(observed.uid, 1000);
      assert.equal(observed.imports, true); assert.equal(observed.rootOwned, true); assert.equal(observed.agentWritable, false);
      assert.equal(observed.entrypointsSyntaxChecked, true);
      if (index === 0) assert(Number.isSafeInteger(observed.systemCertificateAuthorities) && (observed.systemCertificateAuthorities as number) > 0);
      assert(Number.isSafeInteger(observed.files) && (observed.files as number) > 0);
      results.push({ role: index === 0 ? 'control' : 'supervisor', imageId: image, ...observed });
    } finally {
      // A timeout may leave only this test's container. Never touch a name whose
      // ownership label differs, even in the improbable event of a collision.
      const owner = await docker(['inspect', '--format', '{{index .Config.Labels "tee-agents.image-import-test"}}', name], 10_000).catch(() => null);
      if (owner?.trim() === runId) await docker(['rm', '--force', name], 10_000);
    }
  }
  const result = { runId, passed: true, images: results, serviceStarted: false, cloudCalls: false, attestationTested: false };
  await writeFile(path.join(directory, 'result.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  process.stdout.write(JSON.stringify(result) + '\n');
} catch {
  await writeFile(path.join(directory, 'result.json'), JSON.stringify({ runId, passed: false, stage, code: 'IMAGE_IMPORT_FAILED' }) + '\n', { mode: 0o600, flag: 'wx' });
  process.stderr.write(`IMAGE_IMPORT_FAILED stage=${stage} evidence=${directory}\n`);
  process.exitCode = 1;
}
