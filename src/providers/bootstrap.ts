import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { CvmInfoDetailV20261111Schema, encryptEnvVars, getAppEnvEncryptPubKey, updateCvmEnvs, verifyEnvEncryptPublicKey, verifyEnvEncryptPublicKeyLegacy, type EnvVar } from '@phala/cloud';
import { invariant, PlatformError } from '../core/errors.ts';
import { identifier, positiveInteger } from '../core/validate.ts';
import { hex, object } from './attestation.ts';
import { createPhalaClient } from './phala-client.ts';
import { canonicalManagementId, managementIdFromRow } from './phala-identity.ts';

export const BOOTSTRAP_ID_ENV = 'TEE_BOOTSTRAP_ID';
export type BootstrapKeyEvidence = 'timestamp-v1' | 'legacy-pinned-root';
export interface BootstrapWorker { workerId: string; appId: string; composeHash: string }
export interface BootstrapTarget extends BootstrapWorker {
  environmentKeys: readonly string[];
  /** Management metadata only. This never substitutes for verified guest readiness. */
  readyForEnvironmentUpdate: boolean;
}
export interface BootstrapObservation extends BootstrapWorker { instanceId: string; bootstrapId: string; environmentDigest: string }
/** Injectable test seam. The production implementation uses the logging-isolated official SDK. */
export interface PhalaBootstrapApi {
  inspect(workerId: string, signal: AbortSignal): Promise<BootstrapTarget>;
  encryptionKey(appId: string, signal: AbortSignal): Promise<unknown>;
  updateEnvironment(workerId: string, encrypted: string, signal: AbortSignal): Promise<void>;
}
export function createPhalaBootstrapApi(options: { apiKey: string; workspace: string; timeoutMs?: number }): PhalaBootstrapApi {
  invariant(options.apiKey.trim() && options.workspace.trim(), 'PHALA_CONFIG_REQUIRED', 'Explicit Phala credentials and workspace are required.');
  const timeout = positiveInteger(options.timeoutMs ?? 30_000, 120_000);
  const client = (signal: AbortSignal) => createPhalaClient({ apiKey: options.apiKey, workspace: options.workspace, timeout, signal });
  async function call<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) { if (error instanceof PlatformError) throw error; throw new PlatformError('PHALA_BOOTSTRAP_UNAVAILABLE', 'Phala bootstrap operation failed; reconcile its durable record.', 503); }
  }
  return {
    inspect(workerId, signal) { return call(async () => {
      // Retain explicit management state: the official schema defaults an absent
      // in_progress to false, which is not evidence that initial boot completed.
      const received = object(await client(signal).get(`/cvms/${canonicalManagementId(workerId)}`, { params: { include_compose: true } }));
      const row = object(CvmInfoDetailV20261111Schema.parse(received));
      let raw = row.compose_file;
      if (typeof raw === 'string') { invariant(Buffer.byteLength(raw) <= 1024 * 1024, 'BOOTSTRAP_TARGET', 'Cloud compose metadata is too large.'); raw = JSON.parse(raw); }
      const compose = object(raw);
      return { workerId: managementIdFromRow(row), appId: hex(row.app_id, 20), composeHash: hex(row.compose_hash, 32), environmentKeys: environmentKeys(compose.allowed_envs), readyForEnvironmentUpdate: received.status === 'running' && received.in_progress === false };
    }); },
    // Raw mode preserves timestamp-protected fields if available. The caller's
    // explicit evidence policy decides which vendor signature contract to use.
    encryptionKey(appId, signal) { return call(() => getAppEnvEncryptPubKey(client(signal), { kms: 'phala', app_id: hex(appId, 20) }, { schema: false })); },
    updateEnvironment(workerId, encrypted, signal) { return call(async () => {
      const result = await updateCvmEnvs(client(signal), { uuid: canonicalManagementId(workerId), encrypted_env: encrypted });
      invariant(result.status !== 'precondition_required' && result.allowed_envs_changed === false, 'BOOTSTRAP_ALLOWLIST_CHANGED', 'An environment-only bootstrap must preserve the approved compose and environment allowlist.');
    }); },
  };
}

function environmentKeys(value: unknown): string[] {
  invariant(Array.isArray(value) && value.length > 0 && value.length <= 64 && value.every(key => typeof key === 'string' && /^[A-Z][A-Z0-9_]{0,127}$/.test(key)), 'BOOTSTRAP_ENVIRONMENT', 'Bootstrap requires an explicit bounded supervisor environment allowlist.');
  const result = [...value].sort() as string[];
  invariant(new Set(result).size === result.length, 'BOOTSTRAP_ENVIRONMENT', 'Bootstrap environment keys must be unique.');
  return result;
}
function worker(value: BootstrapWorker): BootstrapWorker {
  return { workerId: canonicalManagementId(value.workerId), appId: hex(value.appId, 20), composeHash: hex(value.composeHash, 32) };
}
function sameWorker(a: BootstrapWorker, b: BootstrapWorker): boolean { return a.workerId === b.workerId && a.appId === b.appId && a.composeHash === b.composeHash; }
function fingerprint(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function keyHex(value: unknown, bytes: number): string { return hex(typeof value === 'string' && value.startsWith('0x') ? value.slice(2) : value, bytes); }

/** Uses the established vendor verifier, then compares its recovered signer with an approved pin. */
export function verifiedBootstrapEncryptionKey(value: unknown, appId: string, pinnedKmsSigningKey: string, keyEvidence: BootstrapKeyEvidence = 'timestamp-v1'): string {
  const row = object(value), publicKey = keyHex(row.public_key, 32);
  invariant(keyEvidence === 'timestamp-v1' || keyEvidence === 'legacy-pinned-root', 'BOOTSTRAP_KEY_POLICY', 'An explicit supported key evidence policy is required.');
  const pin = keyHex(pinnedKmsSigningKey, 33);
  invariant(/^(02|03)/.test(pin), 'BOOTSTRAP_KMS_PIN', 'An approved compressed KMS signing key is required.');
  if (keyEvidence === 'legacy-pinned-root') {
    // This vendor signature authenticates the app/key binding only. It proves
    // neither freshness nor app epoch. Never enter this mode as a fallback.
    const signature = keyHex(row.signature, 65);
    const recovered = verifyEnvEncryptPublicKeyLegacy(Buffer.from(publicKey, 'hex'), Buffer.from(signature, 'hex'), hex(appId, 20));
    invariant(recovered && keyHex(recovered, 33) === pin, 'BOOTSTRAP_KEY_UNTRUSTED', 'The environment encryption key is not signed by the approved KMS for this app.', 503);
    return publicKey;
  }
  invariant(Number.isSafeInteger(row.timestamp) && Number(row.timestamp) > 0 && typeof row.signature_v1 === 'string', 'BOOTSTRAP_KEY_EVIDENCE_REQUIRED', 'A fresh timestamp-protected KMS environment key response is required; legacy-only evidence is not accepted.', 503);
  const timestamp = Number(row.timestamp), now = Math.floor(Date.now() / 1000);
  invariant(timestamp <= now + 30 && timestamp >= now - 300, 'BOOTSTRAP_KEY_EXPIRED', 'The KMS environment encryption key evidence is stale.', 503);
  const signature = keyHex(row.signature_v1, 65);
  const recovered = verifyEnvEncryptPublicKey(Buffer.from(publicKey, 'hex'), Buffer.from(signature, 'hex'), hex(appId, 20), timestamp, { maxAgeSeconds: 300 });
  invariant(recovered && keyHex(recovered, 33) === pin, 'BOOTSTRAP_KEY_UNTRUSTED', 'The environment encryption key is not signed by the approved KMS for this app.', 503);
  return publicKey;
}

export interface BootstrapRecord extends BootstrapWorker {
  format: 1;
  bootstrapId: string;
  environmentDigest: string;
  policyDigest: string;
  phase: 'prepared' | 'submitting' | 'submitted' | 'ready';
  instanceId?: string;
}
/** Exactly one control owner per journal. Writes must resolve only after durable persistence. */
export interface BootstrapJournal { get(workerId: string): Promise<BootstrapRecord | undefined>; put(record: BootstrapRecord): Promise<void> }
function validateRecord(value: unknown): BootstrapRecord {
  const row = object(value);
  invariant(Object.keys(row).every(key => ['format', 'workerId', 'appId', 'composeHash', 'bootstrapId', 'environmentDigest', 'policyDigest', 'phase', 'instanceId'].includes(key)) && row.format === 1 && ['prepared', 'submitting', 'submitted', 'ready'].includes(String(row.phase)), 'BOOTSTRAP_JOURNAL', 'Bootstrap journal is invalid.');
  const target = worker(row as unknown as BootstrapWorker);
  invariant(target.workerId === row.workerId && target.appId === row.appId && target.composeHash === row.composeHash, 'BOOTSTRAP_JOURNAL', 'Bootstrap journal identities are not canonical.');
  identifier(row.bootstrapId as string); hex(row.environmentDigest, 32); hex(row.policyDigest, 32);
  if (row.instanceId !== undefined) hex(row.instanceId, 20);
  invariant((row.phase === 'ready') === (row.instanceId !== undefined), 'BOOTSTRAP_JOURNAL', 'Bootstrap ready record requires its observed instance.');
  return row as unknown as BootstrapRecord;
}
export class FileBootstrapJournal implements BootstrapJournal {
  readonly directory: string;
  #initializing: Promise<void> | undefined;
  constructor(directory: string) {
    invariant(path.isAbsolute(directory) && path.resolve(directory) === directory && directory !== path.parse(directory).root, 'BOOTSTRAP_JOURNAL', 'Bootstrap journal requires an owned canonical absolute directory.');
    this.directory = directory;
  }
  async #init(): Promise<void> {
    this.#initializing ??= (async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      invariant(await realpath(this.directory) === this.directory, 'BOOTSTRAP_JOURNAL', 'Bootstrap journal must not contain symlink ancestors.');
      const handle = await open(this.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { const stat = await handle.stat(); invariant((stat.mode & 0o077) === 0 && stat.uid === process.getuid?.(), 'BOOTSTRAP_JOURNAL', 'Bootstrap journal must be private and owned by this process.'); await handle.sync(); } finally { await handle.close(); }
      const parent = await open(path.dirname(this.directory), 'r'); try { await parent.sync(); } finally { await parent.close(); }
    })();
    await this.#initializing;
  }
  async get(workerId: string): Promise<BootstrapRecord | undefined> {
    await this.#init(); workerId = canonicalManagementId(workerId);
    let handle;
    try { handle = await open(path.join(this.directory, workerId + '.json'), constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
    try {
      const stat = await handle.stat();
      invariant(stat.isFile() && stat.size <= 8192 && (stat.mode & 0o077) === 0 && stat.uid === process.getuid?.(), 'BOOTSTRAP_JOURNAL', 'Bootstrap journal file is not a bounded private regular file.');
      const record = validateRecord(JSON.parse(await handle.readFile('utf8')));
      invariant(record.workerId === workerId, 'BOOTSTRAP_JOURNAL', 'Bootstrap journal belongs to another worker.'); return record;
    } finally { await handle.close(); }
  }
  async put(input: BootstrapRecord): Promise<void> {
    await this.#init(); const record = validateRecord(input);
    const target = path.join(this.directory, record.workerId + '.json'), temporary = path.join(this.directory, '.pending-' + randomUUID());
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify(record)); await handle.sync(); } finally { await handle.close(); }
      await rename(temporary, target);
      const directory = await open(this.directory, 'r'); try { await directory.sync(); } finally { await directory.close(); }
    } finally { await rm(temporary, { force: true }); }
  }
}

export interface PhalaWorkerBootstrapOptions {
  api: PhalaBootstrapApi;
  journal: BootstrapJournal;
  pinnedKmsSigningKey: string;
  /** Legacy mode authenticates only app/key binding; it makes no freshness or app-epoch claim. */
  keyEvidence?: BootstrapKeyEvidence;
  /** Exact initial compose allowed_envs, including TEE_BOOTSTRAP_ID. Never changed by this adapter. */
  environmentKeys: readonly string[];
  /** Full supervisor environment replacement. Embed bootstrapId in worker configuration health too. */
  environment(worker: BootstrapWorker, bootstrapId: string): Promise<readonly EnvVar[]>;
  /** Must use fresh verified TLS/attestation, check release/instance and return only idle unassigned health with the digest of the actual received environment bytes. */
  observe(worker: BootstrapWorker, bootstrapId: string, signal: AbortSignal): Promise<BootstrapObservation | null>;
  timeoutMs?: number;
}
export interface BootstrapResult { workerId: string; bootstrapId: string; environmentDigest: string; phase: 'submitted' | 'uncertain' | 'ready'; instanceId?: string }
async function bounded<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted(); let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => { abort = () => reject(new PlatformError('BOOTSTRAP_CANCELLED', 'Bootstrap deadline expired or was cancelled; reconcile its durable record.', 503)); signal.addEventListener('abort', abort, { once: true }); });
  try { const value = await Promise.race([Promise.resolve().then(() => { signal.throwIfAborted(); return operation(); }), cancelled]); signal.throwIfAborted(); return value; }
  finally { signal.removeEventListener('abort', abort); }
}
/** Post-commit, pre-readiness bootstrap; an uncertain mutation is never automatically repeated. */
export class PhalaWorkerBootstrap {
  readonly #options: PhalaWorkerBootstrapOptions;
  readonly #keys: string[];
  readonly #policyDigest: string;
  readonly #pending = new Map<string, { target: BootstrapWorker; result: Promise<BootstrapResult> }>();
  constructor(options: PhalaWorkerBootstrapOptions) {
    const pin = keyHex(options.pinnedKmsSigningKey, 33);
    invariant(/^(02|03)/.test(pin), 'BOOTSTRAP_KMS_PIN', 'An approved compressed KMS signing key is required.');
    this.#keys = environmentKeys(options.environmentKeys);
    invariant(this.#keys.includes(BOOTSTRAP_ID_ENV), 'BOOTSTRAP_ENVIRONMENT', 'The initial allowlist must include the bootstrap receipt nonce.');
    const keyEvidence = options.keyEvidence ?? 'timestamp-v1';
    invariant(keyEvidence === 'timestamp-v1' || keyEvidence === 'legacy-pinned-root', 'BOOTSTRAP_KEY_POLICY', 'An explicit supported key evidence policy is required.');
    this.#options = { ...options, keyEvidence, pinnedKmsSigningKey: pin, timeoutMs: positiveInteger(options.timeoutMs ?? 60_000, 300_000) };
    this.#policyDigest = fingerprint({ keys: this.#keys, pin, keyEvidence });
  }
  ensure(input: BootstrapWorker, parent?: AbortSignal): Promise<BootstrapResult> {
    const target = worker(input), existing = this.#pending.get(target.workerId);
    if (existing) { invariant(sameWorker(existing.target, target), 'BOOTSTRAP_CONFLICT', 'A pending worker bootstrap cannot change its app or release.'); return existing.result; }
    const deadline = AbortSignal.timeout(this.#options.timeoutMs!);
    const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
    const result = this.#ensure(target, signal).catch(error => {
      if (error instanceof PlatformError) throw error;
      throw new PlatformError('PHALA_BOOTSTRAP_UNAVAILABLE', 'Bootstrap failed; reconcile its durable record before taking further action.', 503);
    }).finally(() => this.#pending.delete(target.workerId));
    this.#pending.set(target.workerId, { target, result }); return result;
  }
  async #assertTarget(target: BootstrapWorker, signal: AbortSignal): Promise<BootstrapTarget> {
    const found = await bounded(signal, () => this.#options.api.inspect(target.workerId, signal));
    invariant(sameWorker(worker(found), target) && JSON.stringify(environmentKeys(found.environmentKeys)) === JSON.stringify(this.#keys), 'BOOTSTRAP_TARGET', 'Worker identity, approved compose or initial environment allowlist differs.');
    return found;
  }
  async #ensure(target: BootstrapWorker, signal: AbortSignal): Promise<BootstrapResult> {
    const { api, journal } = this.#options;
    let record = await journal.get(target.workerId); signal.throwIfAborted();
    if (record) { record = validateRecord(record); invariant(sameWorker(record, target) && record.policyDigest === this.#policyDigest, 'BOOTSTRAP_CONFLICT', 'A worker bootstrap cannot change its app, release or trust policy.'); }
    const bootstrapId = record?.bootstrapId ?? randomUUID();
    const env = await bounded(signal, () => this.#options.environment(target, bootstrapId));
    invariant(Array.isArray(env) && env.length < 64 && env.every(entry => entry && typeof entry.key === 'string' && typeof entry.value === 'string' && !entry.value.includes('\0') && entry.key !== BOOTSTRAP_ID_ENV), 'BOOTSTRAP_ENVIRONMENT', 'Bootstrap requires a bounded full supervisor environment replacement.');
    const full = [...env.map(entry => ({ key: entry.key, value: entry.value })), { key: BOOTSTRAP_ID_ENV, value: bootstrapId }].sort((a, b) => a.key.localeCompare(b.key));
    invariant(JSON.stringify(environmentKeys(full.map(entry => entry.key))) === JSON.stringify(this.#keys) && Buffer.byteLength(JSON.stringify(full)) <= 512 * 1024, 'BOOTSTRAP_ENVIRONMENT', 'Bootstrap environment must exactly match the initial allowlist and size limit.');
    const environmentDigest = fingerprint(full);
    if (record) invariant(record.environmentDigest === environmentDigest, 'BOOTSTRAP_CONFLICT', 'A worker bootstrap cannot replace an earlier configuration.');
    else { record = { format: 1, ...target, bootstrapId, environmentDigest, policyDigest: this.#policyDigest, phase: 'prepared' }; await journal.put(record); }
    const inspected = await this.#assertTarget(target, signal);
    if (record.phase === 'prepared') {
      invariant(inspected.readyForEnvironmentUpdate === true, 'BOOTSTRAP_NOT_READY', 'Wait for the initial worker management operation to finish before sealed bootstrap.', 503);
      const evidence = await bounded(signal, () => api.encryptionKey(target.appId, signal));
      const key = verifiedBootstrapEncryptionKey(evidence, target.appId, this.#options.pinnedKmsSigningKey, this.#options.keyEvidence);
      const encrypted = await bounded(signal, () => encryptEnvVars(full, key));
      // Recheck target and key freshness immediately before the sole mutation.
      const final = await this.#assertTarget(target, signal);
      invariant(final.readyForEnvironmentUpdate === true, 'BOOTSTRAP_NOT_READY', 'Worker management state changed before sealed bootstrap.', 503);
      verifiedBootstrapEncryptionKey(evidence, target.appId, this.#options.pinnedKmsSigningKey, this.#options.keyEvidence);
      record = { ...record, phase: 'submitting' }; await journal.put(record);
      try { await bounded(signal, () => api.updateEnvironment(target.workerId, encrypted, signal)); }
      catch { return { workerId: target.workerId, bootstrapId, environmentDigest: record.environmentDigest, phase: 'uncertain' }; }
      record = { ...record, phase: 'submitted' }; await journal.put(record);
    }
    const observed = await bounded(signal, () => this.#options.observe(target, bootstrapId, signal));
    if (observed) {
      invariant(sameWorker(worker(observed), target) && observed.bootstrapId === bootstrapId && observed.environmentDigest === record.environmentDigest, 'BOOTSTRAP_OBSERVATION', 'Attested bootstrap health belongs to another configuration or worker.');
      const instanceId = hex(observed.instanceId, 20);
      if (record.instanceId !== undefined) invariant(record.instanceId === instanceId, 'BOOTSTRAP_OBSERVATION', 'A ready bootstrap cannot adopt a changed worker instance.');
      await this.#assertTarget(target, signal);
      record = { ...record, phase: 'ready', instanceId }; await journal.put(record);
      return { workerId: target.workerId, bootstrapId, environmentDigest: record.environmentDigest, phase: 'ready', instanceId };
    }
    return { workerId: target.workerId, bootstrapId, environmentDigest: record.environmentDigest, phase: record.phase === 'submitting' ? 'uncertain' : 'submitted' };
  }
}
