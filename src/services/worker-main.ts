import { resolve, sep } from 'node:path';
import { invariant, publicError } from '../core/errors.ts';
import { positiveInteger } from '../core/validate.ts';
import { createWorkerBootstrap, type WorkerBootstrapOptions } from './worker-bootstrap.ts';
import { readPrivateFile, readPrivateJson } from './config-file.ts';

// The measured entrypoint initializes the dedicated network before invoking this process.
// This process and runtime use UID1000; Docker socket access is supervisor-only.
try {
  invariant(process.argv.length === 3 && process.getuid?.() === 1000, 'WORKER_CONFIG', 'Run the trusted worker as UID1000 with one private configuration-file path.');
  const raw = await readPrivateJson(process.argv[2]!);
  invariant(Object.keys(raw).every(key => ['workerId', 'bootstrapId', 'environmentDigest', 'expectedInstanceId', 'imageDigest', 'image', 'network', 'certificatePath', 'privateKeyPath', 'dstackEndpoint', 'paths', 'connections', 'relay', 'modelProfiles', 'checkpointLimits', 'requestTimeoutMs', 'turnTimeoutMs', 'port'].includes(key)), 'WORKER_CONFIG', 'Unknown worker configuration field.');
  invariant(typeof raw.privateKeyPath === 'string' && typeof raw.certificatePath === 'string', 'WORKER_CONFIG', 'Private TLS configuration files are required.');
  invariant(raw.network === 'tee-runtime' && (raw.relay as { host?: unknown; port?: unknown })?.host === '172.30.0.1' && (raw.relay as { port?: unknown })?.port === 4301, 'WORKER_CONFIG', 'Worker settings differ from the measured exclusive-network policy.');
  invariant(raw.paths && typeof raw.paths === 'object', 'WORKER_CONFIG', 'Trusted worker roots are required.');
  const roots = Object.values(raw.paths as Record<string, unknown>);
  invariant(roots.every(root => typeof root === 'string'), 'WORKER_CONFIG', 'Trusted worker roots must be paths.');
  for (const secretPath of [process.argv[2]!, raw.privateKeyPath, raw.certificatePath]) {
    invariant(roots.every(root => resolve(secretPath) !== resolve(root as string) && !resolve(secretPath).startsWith(resolve(root as string) + sep)), 'WORKER_CONFIG', 'Configuration and TLS files must be outside worker data and package roots.');
  }
  const port = positiveInteger(raw.port as number, 65535); invariant(port > 1024 && port !== 4301, 'WORKER_CONFIG', 'Use an unprivileged worker listener outside the dedicated relay port.');
  const identity = { cert: await readPrivateFile(raw.certificatePath, 128 * 1024), key: await readPrivateFile(raw.privateKeyPath, 64 * 1024) };
  const { privateKeyPath: _key, port: _port, ...config } = raw;
  const worker = await createWorkerBootstrap({ ...config, identity } as unknown as WorkerBootstrapOptions);
  await new Promise<void>((resolve, reject) => {
    worker.server.once('error', reject); worker.server.listen(port, '0.0.0.0', () => { worker.server.removeListener('error', reject); resolve(); });
  });
  process.stdout.write('Trusted worker listener ready.\n');
  let closing = false;
  const stop = () => {
    if (closing) return; closing = true;
    void worker.close().catch(error => { process.stderr.write(`Worker shutdown: ${publicError(error).code}\n`); process.exitCode = 1; });
  };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
} catch (error) { process.stderr.write(`Worker startup: ${publicError(error).code}\n`); process.exitCode = 1; }
