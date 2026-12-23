import { constants } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { DstackClient } from '@phala/dstack-sdk';
import { invariant } from '../core/errors.ts';
import { hex } from '../providers/attestation.ts';
import { readPrivateJson } from './config-file.ts';
import { prepareControlDirectories } from './control-config.ts';
import { startControl } from './control-startup.ts';
import { issueLocalServiceIdentity, type LocalServiceIdentity } from './identity.ts';
import { renewControlIdentity } from './identity-renewal.ts';
import { CONTROL_PUBLIC_PORT, CONTROL_STATE_PATH, controlConfiguration, decodeControlEnvironment } from './control-env-config.ts';
import { validateControlBootstrapReceipt, type ControlBootstrapReceipt } from './control-health.ts';
import { createControlDiagnosticService } from './control-diagnostic.ts';
import { ControlStartupProgress, controlStartupCode, controlStartupFailure, validateControlStartupFailure, type ControlStartupFailure } from './control-startup-state.ts';

export interface SealedControlDependencies {
  /** Trusted test injection only; the executable always uses the fixed encrypted path. */
  root?: string;
  prepareDirectories: typeof prepareControlDirectories;
  info(): Promise<{ instance_id: Uint8Array }>;
  issueIdentity: typeof issueLocalServiceIdentity;
  start: typeof startControl;
  diagnostic: typeof createControlDiagnosticService;
  renewIdentity?: typeof renewControlIdentity;
}
const actual: SealedControlDependencies = {
  prepareDirectories: prepareControlDirectories,
  info: () => new DstackClient('/var/run/dstack.sock', { timeoutMs: 10_000 }).info(),
  issueIdentity: issueLocalServiceIdentity, start: startControl, diagnostic: createControlDiagnosticService, renewIdentity: renewControlIdentity,
};
// A rejected shutdown leaves ownership uncertain. Retain the descriptor until
// process exit rather than allowing GC or a new supervisor to release the fence.
const uncertainOwners = new Set<FileHandle>();
async function privateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  invariant(await realpath(directory) === directory, 'CONTROL_PATH', 'Control directories cannot contain links.');
  const metadata = await lstat(directory);
  invariant(metadata.isDirectory() && metadata.uid === process.getuid?.() && (metadata.mode & 0o077) === 0, 'CONTROL_PATH', 'Control directories must be private and owned by the supervisor.');
}
async function syncDirectory(directory: string): Promise<void> {
  const file = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await file.sync(); } finally { await file.close(); }
}
async function writeNew(path: string, value: string): Promise<void> {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(value); await file.sync(); } finally { await file.close(); }
}
/** Hold the OS lock for the entire trusted process lifetime, not just initial setup. */
async function lockControl(root: string) {
  const file = await open(join(root, 'supervisor.lock'), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const metadata = await file.stat();
    invariant(metadata.isFile() && metadata.nlink === 1 && metadata.uid === process.getuid?.() && (metadata.mode & 0o077) === 0, 'CONTROL_LOCK', 'Control ownership lock must be a private regular file.');
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn('/usr/bin/flock', ['--exclusive', '--nonblock', '3'], { stdio: ['ignore', 'ignore', 'ignore', file.fd], env: {}, timeout: 5000, killSignal: 'SIGKILL' });
      child.once('error', reject); child.once('close', resolve);
    });
    invariant(code === 0, 'CONTROL_OWNER_ACTIVE', 'Another control supervisor owns this persistent root.');
    return file;
  } catch (error) { await file.close(); throw error; }
}
/** Persist the first exact sealed environment. Different or partial state needs operator recovery. */
export async function bindControlEnvironment(root: string, receipt: { bootstrapId: string; environmentDigest: string }): Promise<void> {
  const directory = join(root, 'bootstrap-binding');
  try {
    await mkdir(directory, { mode: 0o700 }); await syncDirectory(root);
    await writeNew(join(directory, 'binding.json'), JSON.stringify({ version: 1, ...receipt }));
    await syncDirectory(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    await privateDirectory(directory);
    const previous = await readPrivateJson(join(directory, 'binding.json'));
    invariant(Object.keys(previous).length === 3 && previous.version === 1 && previous.bootstrapId === receipt.bootstrapId && previous.environmentDigest === receipt.environmentDigest, 'CONTROL_BOOTSTRAP_CONFLICT', 'Persistent control state belongs to another or incomplete sealed configuration.');
  }
}
async function priorFailure(root: string, receipt: ControlBootstrapReceipt): Promise<Readonly<ControlStartupFailure> | undefined> {
  const path = join(root, 'startup-failure.json');
  try { await lstat(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  return validateControlStartupFailure(await readPrivateJson(path), receipt);
}
async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
async function admittedBefore(root: string, receipt: ControlBootstrapReceipt): Promise<boolean> {
  const path = join(root, 'startup-admitted.json');
  if (!await exists(path)) return false;
  const row = await readPrivateJson(path);
  invariant(Object.keys(row).length === 4 && row.schema === 'tee-agents/control-startup-admitted@1' && row.bootstrapId === receipt.bootstrapId && row.environmentDigest === receipt.environmentDigest && row.instanceId === receipt.instanceId, 'CONTROL_STARTUP_RECORD', 'The admission record does not match the exact sealed receipt.');
  return true;
}
async function publishPrivateRecord(root: string, name: string, value: unknown): Promise<void> {
  const temporary = join(root, `.startup-${randomUUID()}.tmp`), path = join(root, name);
  await writeNew(temporary, JSON.stringify(value));
  try { await link(temporary, path); await syncDirectory(root); }
  finally { await unlink(temporary); await syncDirectory(root); }
}
/** Durable first failure only. Partial/corrupt state never authorizes another startup attempt. */
async function publishFailure(root: string, failure: ControlStartupFailure): Promise<void> {
  await publishPrivateRecord(root, 'startup-failure.json', failure);
}
/** Actual defaults can contact cloud services only after complete validation, storage and identity setup. */
export async function startSealedControl(environment: NodeJS.ProcessEnv, trusted: SealedControlDependencies = actual, progress = new ControlStartupProgress()) {
  process.umask(0o077);
  const received = decodeControlEnvironment(environment), value = received.configuration;
  const root = trusted.root ?? CONTROL_STATE_PATH;
  progress.advance('primary_storage');
  await privateDirectory(root);
  const lock = await lockControl(root);
  let running: Awaited<ReturnType<typeof startControl>> | undefined;
  let identity: LocalServiceIdentity | undefined, bootstrapReceipt: Readonly<ControlBootstrapReceipt> | undefined;
  let previousFailure: Readonly<ControlStartupFailure> | undefined;
  let failureReadCompleted = false;
  const own = (service: Awaited<ReturnType<typeof startControl>>, mode: 'serving' | 'diagnostic') => {
    const renewal = trusted.renewIdentity?.({ server: service.server, initial: identity!,
      issue: () => trusted.issueIdentity({ directory: join(root, 'tls'), dstackEndpoint: '/var/run/dstack.sock', hostname: identity!.hostname, rootSpkiSha256: value.tlsRootSpkiSha256 }),
      onError: () => { process.stderr.write('Control service: IDENTITY_RENEWAL_FAILED\n'); },
    });
    let closing: Promise<void> | undefined;
    return { server: service.server, shutdownTimeoutMs: service.shutdownTimeoutMs, bootstrapId: received.bootstrapId, environmentDigest: received.environmentDigest, instanceId: bootstrapReceipt!.instanceId, mode,
      close(): Promise<void> {
        closing ??= (async () => { await renewal?.close(); await service.close(); })().then(() => lock.close(), error => { uncertainOwners.add(lock); throw error; });
        return closing;
      },
    };
  };
  const diagnose = async (failure: Readonly<ControlStartupFailure>) => {
    invariant(identity && bootstrapReceipt && failure.diagnosticEligible, 'CONTROL_STARTUP_RECORD', 'Uncertain startup requires operator recovery.');
    const service = trusted.diagnostic({ identity: identity.identity, certificatePath: identity.certificatePath, dstackEndpoint: '/var/run/dstack.sock', failure });
    running = service;
    await new Promise<void>((resolve, reject) => {
      service.server.once('error', reject); service.server.listen(CONTROL_PUBLIC_PORT, '0.0.0.0', () => { service.server.removeListener('error', reject); resolve(); });
    });
    return own(service, 'diagnostic');
  };
  try {
    invariant(!(await readdir(root)).some(name => /^\.startup-.*\.tmp$/.test(name)), 'CONTROL_STARTUP_RECORD', 'Incomplete startup publication requires operator recovery.');
    const privateRoot = join(root, 'private'); await privateDirectory(privateRoot);
    const placeholder = join(privateRoot, 'validation');
    const pending = controlConfiguration(value, placeholder, { certificatePath: join(placeholder, 'certificate.pem'), keyPath: join(placeholder, 'key.pem') }, root);
    // Must fail before issuing identity, writing credentials or contacting any account service.
    await trusted.prepareDirectories(pending);
    progress.advance('environment_binding');
    await bindControlEnvironment(root, { bootstrapId: received.bootstrapId, environmentDigest: received.environmentDigest });
    progress.advance('instance_identity');
    const instanceId = hex(Buffer.from((await trusted.info()).instance_id).toString('hex'), 20);
    const hostname = `${instanceId}-${CONTROL_PUBLIC_PORT}s.${value.gatewayDomain}`;
    for (const connection of Object.values(value.documents.workerTemplate.connections)) invariant(connection.origin === `https://${hostname}` && connection.policy.expectedInstanceId === instanceId, 'CONTROL_BOOTSTRAP_IDENTITY', 'Every worker connection must name this exact control instance and listener.');
    progress.advance('tls_identity');
    const issued = await trusted.issueIdentity({ directory: join(root, 'tls'), dstackEndpoint: '/var/run/dstack.sock', hostname, rootSpkiSha256: value.tlsRootSpkiSha256 });
    invariant(issued.instanceId === instanceId && issued.hostname === hostname, 'CONTROL_BOOTSTRAP_IDENTITY', 'The issued control identity changed during startup.');
    identity = issued;
    bootstrapReceipt = validateControlBootstrapReceipt({ bootstrapId: received.bootstrapId, environmentDigest: received.environmentDigest, instanceId });
    previousFailure = await priorFailure(root, bootstrapReceipt);
    const admitted = await admittedBefore(root, bootstrapReceipt);
    if (admitted || (!previousFailure && await exists(join(root, 'state', 'control.db')))) progress.admissionStarted();
    failureReadCompleted = true;
    if (previousFailure) {
      progress.advance(previousFailure.stage);
      invariant(progress.diagnosticEligible, 'CONTROL_STARTUP_RECORD', 'Prior admission cannot expose startup diagnostics.');
      return await diagnose(previousFailure);
    }
    const exactReceipt = bootstrapReceipt;
    progress.admissionFence(async () => {
      if (!await admittedBefore(root, exactReceipt)) await publishPrivateRecord(root, 'startup-admitted.json', { schema: 'tee-agents/control-startup-admitted@1', ...exactReceipt });
    });
    progress.advance('configuration_publication');
    const finalDirectory = join(privateRoot, `configuration-${randomUUID()}`);
    const temporary = await mkdtemp(join(privateRoot, '.preparing-'));
    const config = controlConfiguration(value, finalDirectory, identity, root);
    const files: Record<string, string> = {
      'tenants.json': JSON.stringify(value.documents.tenants), 'release.json': JSON.stringify(value.documents.release),
      'phala-template.json': JSON.stringify(value.documents.phalaTemplate), 'worker-template.json': JSON.stringify(value.documents.workerTemplate),
      'inference-policy.json': JSON.stringify(value.documents.inferencePolicy), 'assignments.json': JSON.stringify(value.documents.marketPolicy),
      'phala-token': value.credentials.phalaApiKey, 'near-token': value.credentials.nearApiKey, 'market-token': value.credentials.marketToken,
      'root-ca.pem': identity.ca, 'control.json': JSON.stringify(config),
      ...(value.credentials.operatorToken === undefined ? {} : { 'operator-token': value.credentials.operatorToken }),
      ...(value.credentials.githubProvenanceToken === undefined ? {} : { 'github-provenance-token': value.credentials.githubProvenanceToken }),
      ...(value.settings.backup.kind === 's3' ? { 'backup-s3.json': JSON.stringify(value.credentials.backupS3) } : {}),
    };
    // This directory is never overwritten or shared with agents. Incomplete generations stay unavailable.
    for (const [name, content] of Object.entries(files)) await writeNew(join(temporary, name), content);
    await syncDirectory(temporary); await rename(temporary, finalDirectory); await syncDirectory(privateRoot);
    running = await trusted.start(join(finalDirectory, 'control.json'), bootstrapReceipt, progress);
    return own(running, 'serving');
  } catch (error) {
    // Never replace a recorded failure or retry a diagnostic listener. Keep the
    // original startup error if persistence, diagnostic bind or cleanup fails.
    if (identity && bootstrapReceipt) {
      if (!previousFailure && failureReadCompleted) {
        const failure = controlStartupFailure(bootstrapReceipt, progress, error);
        try {
          await publishFailure(root, failure);
          if (failure.diagnosticEligible) return await diagnose(failure);
        } catch { /* The original error remains authoritative. */ }
      }
      try { await running?.close(); } catch { /* Retain the lifetime fence either way. */ }
      uncertainOwners.add(lock); throw error;
    }
    try { await running?.close(); } catch { uncertainOwners.add(lock); throw error; }
    await lock.close();
    throw error;
  }
}
async function main(): Promise<void> {
  invariant(process.argv.length === 2 && process.getuid?.() === 1000, 'CONTROL_CONFIG', 'Sealed control startup requires UID1000 and no configuration arguments.');
  const progress = new ControlStartupProgress();
  let control: Awaited<ReturnType<typeof startSealedControl>>;
  try { control = await startSealedControl(process.env, actual, progress); }
  catch (error) { process.stderr.write(JSON.stringify({ schema: 'tee-agents/control-startup-local@1', stage: progress.stage, code: controlStartupCode(error) }) + '\n'); process.exit(1); }
  process.stdout.write(control.mode === 'diagnostic' ? 'Sealed control diagnostic listener active; startup failed.\n' : 'Sealed control listener ready.\n');
  let closing = false;
  const stop = () => {
    if (closing) return; closing = true;
    const deadline = setTimeout(() => { process.stderr.write('Control shutdown: DEADLINE\n'); process.exit(1); }, control.shutdownTimeoutMs);
    void control.close().then(() => clearTimeout(deadline), error => { process.stderr.write(`Control shutdown: ${controlStartupCode(error)}\n`); process.exit(1); });
  };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
}
if (import.meta.main) main().catch(error => { delete process.env.TEE_CONTROL_BOOTSTRAP; delete process.env.TEE_BOOTSTRAP_ID; process.stderr.write(`Control startup: ${controlStartupCode(error)}\n`); process.exit(1); });
