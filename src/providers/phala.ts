import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { provisionCvm, commitCvmProvision, deleteCvm, getCvmInfo, getComposeHash, type AppCompose, type ProvisionCvmRequest, type CommitCvmProvisionRequest } from '@phala/cloud';
import { parse as parseYaml } from 'yaml';
import type { WorkerProvider } from '../core/contracts.ts';
import { invariant, PlatformError } from '../core/errors.ts';
import { hex, object } from './attestation.ts';
import { createPhalaClient } from './phala-client.ts';
import { canonicalManagementId, managementIdFromRow } from './phala-identity.ts';

export { PHALA_API_VERSION, PHALA_API_ORIGIN } from './phala-client.ts';
/** id is the canonical management vm_uuid, never the API's opaque record id. */
export interface CloudWorker { id: string; name: string; appId: string; instanceId?: string; status: string }
export interface PreparedWorker { appId: string; composeHash: string; token: string; osImageHash: string }
/** Injectable only for tests; production factory below always uses the pinned official SDK. */
export interface PhalaApi {
  prepare(input: ProvisionCvmRequest, signal: AbortSignal): Promise<PreparedWorker>;
  commit(input: CommitCvmProvisionRequest, signal: AbortSignal): Promise<CloudWorker>;
  findByName(name: string, signal: AbortSignal): Promise<CloudWorker | null>;
  findById(id: string, signal: AbortSignal): Promise<CloudWorker | null>;
  destroy(id: string, signal: AbortSignal): Promise<void>;
}
/** Abort is checked before invoking the SDK and bounds even an adapter that misses cancellation. */
async function cloudOperation<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const result = await Promise.race([Promise.resolve().then(() => { signal.throwIfAborted(); return operation(); }), cancelled]);
    signal.throwIfAborted(); return result;
  } finally { signal.removeEventListener('abort', onAbort); }
}
function cloudWorker(value: unknown): CloudWorker {
  const row = object(value);
  invariant(typeof row.id === 'string' && row.id.length > 0 && typeof row.name === 'string' && typeof row.status === 'string', 'PHALA_RESPONSE_INVALID', 'Phala returned incomplete worker metadata.');
  return { id: managementIdFromRow(row), name: row.name, appId: hex(row.app_id, 20), status: row.status, ...(typeof row.instance_id === 'string' && row.instance_id.length > 0 ? { instanceId: hex(row.instance_id, 20) } : {}) };
}
export function createPhalaApi(options: { apiKey: string; workspace: string; timeoutMs?: number }): PhalaApi {
  invariant(options.apiKey.trim().length > 0 && options.workspace.trim().length > 0, 'PHALA_CONFIG_REQUIRED', 'Explicit Phala credentials and workspace are required.');
  const timeout = options.timeoutMs ?? 30_000;
  invariant(Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 120_000, 'PHALA_CONFIG_REQUIRED', 'Invalid Phala API timeout.');
  const client = (signal: AbortSignal) => createPhalaClient({ apiKey: options.apiKey, workspace: options.workspace, timeout, signal });
  return {
    async prepare(input, signal) {
      const prepared = await provisionCvm(client(signal), input);
      invariant(typeof prepared.token === 'string' && prepared.token.length > 0, 'PHALA_RESPONSE_INVALID', 'Phala did not return a commit token.');
      return { appId: hex(prepared.app_id, 20), composeHash: hex(prepared.compose_hash, 32), token: prepared.token, osImageHash: hex(prepared.os_image_hash, 32) };
    },
    async commit(input, signal) { return cloudWorker(await commitCvmProvision(client(signal), input)); },
    async findByName(name, signal) {
      try {
        const worker = cloudWorker(await getCvmInfo(client(signal), { name, include_compose: false }));
        invariant(worker.name === name, 'PHALA_WORKER_IDENTITY', 'Phala returned another worker name.');
        return worker;
      }
      catch (error) { if (typeof error === 'object' && error !== null && 'status' in error && error.status === 404) return null; throw error; }
    },
    async findById(id, signal) {
      id = canonicalManagementId(id);
      try {
        const worker = cloudWorker(await getCvmInfo(client(signal), { uuid: id, include_compose: false }));
        invariant(worker.id === id, 'PHALA_WORKER_IDENTITY', 'Phala returned another management worker.');
        return worker;
      }
      catch (error) { if (typeof error === 'object' && error !== null && 'status' in error && error.status === 404) return null; throw error; }
    },
    async destroy(id, signal) {
      id = canonicalManagementId(id);
      try { await deleteCvm(client(signal), { uuid: id }); }
      catch (error) { if (typeof error === 'object' && error !== null && 'status' in error && error.status === 404) return; throw error; }
    },
  };
}

export interface ProvisionRecord {
  requestId: string;
  name: string;
  templateHash: string;
  phase: 'preparing' | 'prepared' | 'committing' | 'committed';
  prepared?: PreparedWorker;
  worker?: CloudWorker;
}
/** Writes must be durable before resolving. Run exactly one control owner per journal. */
export interface ProvisionJournal {
  get(requestId: string): Promise<ProvisionRecord | undefined>;
  put(record: ProvisionRecord): Promise<void>;
}
/** Atomic replace + file and directory fsync. Store only on the control CVM's encrypted disk. */
export class FileProvisionJournal implements ProvisionJournal {
  readonly #directory: string;
  constructor(directory: string) { this.#directory = directory; }
  #path(requestId: string): string { return join(this.#directory, createHash('sha256').update(requestId).digest('hex') + '.json'); }
  async get(requestId: string): Promise<ProvisionRecord | undefined> {
    try {
      const value: unknown = JSON.parse(await readFile(this.#path(requestId), 'utf8'));
      const row = object(value);
      invariant(row.requestId === requestId && typeof row.name === 'string' && typeof row.templateHash === 'string' && ['preparing', 'prepared', 'committing', 'committed'].includes(String(row.phase)), 'PROVISION_JOURNAL_INVALID', 'Provision journal is invalid.');
      if (row.prepared !== undefined) {
        const prepared = object(row.prepared);
        hex(prepared.appId, 20); hex(prepared.composeHash, 32); hex(prepared.osImageHash, 32);
        invariant(typeof prepared.token === 'string' && prepared.token.length > 0, 'PROVISION_JOURNAL_INVALID', 'Prepared commit token is missing.');
      }
      if (row.worker !== undefined) {
        const worker = object(row.worker);
        invariant(typeof worker.id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(worker.id) && worker.name === row.name && typeof worker.status === 'string', 'PROVISION_JOURNAL_INVALID', 'Committed worker record is invalid.');
        invariant(worker.id === canonicalManagementId(worker.id), 'PROVISION_JOURNAL_INVALID', 'Committed worker UUID is not canonical.');
        hex(worker.appId, 20);
        if (worker.instanceId !== undefined) hex(worker.instanceId, 20);
      }
      return value as ProvisionRecord;
    } catch (error) { if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return undefined; throw error; }
  }
  async put(record: ProvisionRecord): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const destination = this.#path(record.requestId);
    const temporary = destination + '.' + randomUUID();
    const file = await open(temporary, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(record)); await file.sync(); } finally { await file.close(); }
    await rename(temporary, destination);
    const directory = await open(this.#directory, 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  }
}

export interface PhalaTemplate {
  namePrefix: string;
  dockerCompose: string;
  instanceType: string;
  osImage: string;
  approvedOsImageHash: string;
  approvedComposeHash: string;
  diskSizeGb: number;
  kms: 'phala';
  region?: string;
  /** Optional physical node name, fixed for the lifetime of a provisioning request. */
  node?: string;
  /** Immutable measured supervisor environment allowlist; values arrive after commit. */
  environmentKeys?: readonly string[];
  /** Complete reviewed vendor app manifest. Its stable name is independent of each management worker name. */
  appCompose?: AppCompose;
}
function validateTemplate(template: PhalaTemplate): PhalaTemplate {
  invariant(/^[a-z][a-z0-9-]{0,20}$/.test(template.namePrefix), 'PHALA_TEMPLATE_INVALID', 'Invalid worker name prefix.');
  invariant(/^tdx\.[a-z]+$/.test(template.instanceType) && /^dstack-[0-9][a-z0-9.-]*$/.test(template.osImage), 'PHALA_TEMPLATE_INVALID', 'An explicit TDX instance and versioned OS image are required.');
  invariant(Number.isSafeInteger(template.diskSizeGb) && template.diskSizeGb >= 20 && template.kms === 'phala', 'PHALA_TEMPLATE_INVALID', 'Invalid disk or KMS configuration.');
  invariant(template.node === undefined || (typeof template.node === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(template.node)), 'PHALA_TEMPLATE_INVALID', 'The optional physical node must be a bounded literal name.');
  invariant(!template.dockerCompose.replaceAll('$$', '').includes('${'), 'PHALA_TEMPLATE_INVALID', 'Render every Compose placeholder before provisioning.');
  const environmentKeys = template.environmentKeys ?? [];
  invariant(Array.isArray(environmentKeys) && environmentKeys.length <= 64 && environmentKeys.every(key => typeof key === 'string' && /^[A-Z][A-Z0-9_]{0,127}$/.test(key)) && new Set(environmentKeys).size === environmentKeys.length, 'PHALA_TEMPLATE_INVALID', 'Environment allowlist requires unique bounded literal supervisor keys.');
  const compose = object(parseYaml(template.dockerCompose));
  const services = object(compose.services);
  invariant(Object.keys(services).length > 0, 'PHALA_TEMPLATE_INVALID', 'A worker Compose definition is required.');
  for (const service of Object.values(services)) {
    const definition = object(service);
    invariant(typeof definition.image === 'string' && /^[^\s]+@sha256:[a-f0-9]{64}$/.test(definition.image) && !('build' in definition), 'PHALA_TEMPLATE_INVALID', 'Every service image must be pinned by digest.');
  }
  const approvedComposeHash = hex(template.approvedComposeHash, 32), approvedOsImageHash = hex(template.approvedOsImageHash, 32);
  let appCompose: AppCompose | undefined;
  if (template.appCompose !== undefined) {
    appCompose = structuredClone(template.appCompose);
    const manifest = object(appCompose);
    invariant(Buffer.byteLength(JSON.stringify(manifest)) <= 2 * 1024 * 1024 && typeof manifest.name === 'string' && /^[a-z][a-z0-9-]{4,62}$/.test(manifest.name), 'PHALA_TEMPLATE_INVALID', 'The complete app manifest requires a bounded explicit stable name.');
    invariant(manifest.runner === 'docker-compose' && manifest.docker_compose_file === template.dockerCompose && manifest.kms_enabled === true && manifest.gateway_enabled === true && manifest.public_logs === false && manifest.public_sysinfo === false && manifest.public_tcbinfo === false && manifest.no_instance_id === false && manifest.local_key_provider_enabled === false && (manifest.key_provider === undefined || manifest.key_provider === 'kms') && manifest.tproxy_enabled !== false, 'PHALA_TEMPLATE_INVALID', 'The app manifest must preserve the approved worker topology, private metadata and KMS identity.');
    invariant(Array.isArray(manifest.allowed_envs) && JSON.stringify([...manifest.allowed_envs].sort()) === JSON.stringify([...environmentKeys].sort()), 'PHALA_TEMPLATE_INVALID', 'The app manifest environment allowlist differs from the immutable template.');
    invariant(getComposeHash(appCompose, template.osImage.slice('dstack-'.length)) === approvedComposeHash, 'UNAPPROVED_RELEASE', 'The complete app manifest does not hash to the approved release.');
  }
  return Object.freeze({ ...template, ...(appCompose === undefined ? {} : { appCompose }), environmentKeys: Object.freeze([...environmentKeys].sort()), approvedComposeHash, approvedOsImageHash });
}

/** Provisioning is not readiness. The caller must attest the endpoint before registering ready. */
export class PhalaWorkerProvider implements WorkerProvider {
  readonly mode = 'phala' as const;
  readonly #api: PhalaApi;
  readonly #journal: ProvisionJournal;
  readonly #template: PhalaTemplate;
  readonly #hash: string;
  readonly #timeoutMs: number;
  readonly #pending = new Map<string, Promise<{ workerId: string }>>();
  readonly #destroying = new Map<string, Promise<void>>();
  constructor(options: { api: PhalaApi; journal: ProvisionJournal; template: PhalaTemplate; timeoutMs?: number }) {
    this.#api = options.api;
    this.#journal = options.journal;
    this.#template = validateTemplate(options.template);
    this.#hash = createHash('sha256').update(JSON.stringify(this.#template)).digest('hex');
    this.#timeoutMs = options.timeoutMs ?? 60_000;
    invariant(Number.isSafeInteger(this.#timeoutMs) && this.#timeoutMs > 0 && this.#timeoutMs <= 300_000, 'PHALA_CONFIG_REQUIRED', 'Invalid provisioning deadline.');
  }
  /** Public immutable identity only; never includes account credentials or commit tokens. */
  get templateHash(): string { return this.#hash; }
  provision(requestId: string): Promise<{ workerId: string }> {
    invariant(/^[a-zA-Z0-9_-]{1,128}$/.test(requestId), 'INVALID_REQUEST_ID', 'Invalid provisioning request ID.');
    const existing = this.#pending.get(requestId);
    if (existing) return existing;
    const result = this.#provision(requestId).finally(() => this.#pending.delete(requestId));
    this.#pending.set(requestId, result);
    return result;
  }
  async #provision(requestId: string): Promise<{ workerId: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      let record = await this.#journal.get(requestId);
      controller.signal.throwIfAborted();
      const name = this.#template.namePrefix + '-' + createHash('sha256').update(requestId).digest('hex').slice(0, 24);
      if (record) invariant(record.templateHash === this.#hash && record.name === name, 'PROVISION_CONFLICT', 'A provisioning request cannot change its template.');
      if (record?.phase === 'committed') {
        invariant(record.worker, 'PROVISION_JOURNAL_INVALID', 'Committed worker metadata is missing.');
        return { workerId: canonicalManagementId(record.worker.id) };
      }
      // Reconcile an uncertain commit; never issue a second create after losing its response.
      if (record?.phase === 'committing') {
        const found = await cloudOperation(controller.signal, () => this.#api.findByName(name, controller.signal));
        invariant(found && record.prepared && found.name === name && found.appId === record.prepared.appId, 'PROVISION_UNCERTAIN', 'An earlier cloud create is unresolved; reconcile it before allocating another worker.', 503);
        found.id = canonicalManagementId(found.id);
        await this.#journal.put({ ...record, phase: 'committed', worker: found });
        return { workerId: found.id };
      }
      if (!record) {
        // A pre-existing name without our durable record is not safe to adopt.
        invariant(await cloudOperation(controller.signal, () => this.#api.findByName(name, controller.signal)) === null, 'PROVISION_CONFLICT', 'The worker name already exists outside this provisioning journal.');
        record = { requestId, name, templateHash: this.#hash, phase: 'preparing' };
        await this.#journal.put(record);
        controller.signal.throwIfAborted();
      }
      if (record.phase === 'preparing') {
        const t = this.#template;
        const composeFile = t.appCompose === undefined
          ? { docker_compose_file: t.dockerCompose, kms_enabled: true, gateway_enabled: true, public_logs: false, public_sysinfo: false, public_tcbinfo: false, no_instance_id: false, allowed_envs: [...t.environmentKeys!] }
          : structuredClone(t.appCompose) as NonNullable<ProvisionCvmRequest['compose_file']>;
        const prepared = await cloudOperation(controller.signal, () => this.#api.prepare({ name, instance_type: t.instanceType, image: t.osImage, disk_size: t.diskSizeGb, kms: t.kms, listed: false, ssh_key_ids: [], guest_agent_gateway_access: 'closed', env_keys: [...t.environmentKeys!], ...(t.region === undefined ? {} : { region: t.region }), ...(t.node === undefined ? {} : { node: t.node }), compose_file: composeFile }, controller.signal));
        invariant(prepared.composeHash === t.approvedComposeHash && prepared.osImageHash === t.approvedOsImageHash, 'UNAPPROVED_RELEASE', 'Prepared cloud measurements differ from the approved release.');
        record = { ...record, phase: 'prepared', prepared };
        await this.#journal.put(record);
        controller.signal.throwIfAborted();
      }
      invariant(record.prepared, 'PROVISION_JOURNAL_INVALID', 'Prepared worker metadata is missing.');
      const prepared = record.prepared;
      record = { ...record, phase: 'committing' };
      await this.#journal.put(record);
      const worker = await cloudOperation(controller.signal, () => this.#api.commit({ app_id: prepared.appId, compose_hash: prepared.composeHash, token: prepared.token, env_keys: [...this.#template.environmentKeys!] }, controller.signal));
      invariant(worker.name === name && worker.appId === record.prepared!.appId, 'PHALA_RESPONSE_INVALID', 'Committed worker identity differs from the prepared worker.');
      worker.id = canonicalManagementId(worker.id);
      await this.#journal.put({ ...record, phase: 'committed', worker });
      return { workerId: worker.id };
    } catch (error) {
      if (error instanceof PlatformError) throw error;
      // SDK errors can retain request metadata. Do not propagate credentials or commit tokens.
      throw new PlatformError('PHALA_OPERATION_FAILED', 'Phala provisioning failed or timed out; reconcile its durable operation record.', 503);
    } finally { clearTimeout(timer); }
  }
  async destroy(workerId: string): Promise<void> {
    workerId = canonicalManagementId(workerId);
    const pending = this.#destroying.get(workerId);
    if (pending) return pending;
    const result = this.#destroy(workerId).finally(() => this.#destroying.delete(workerId));
    this.#destroying.set(workerId, result);
    return result;
  }
  async #destroy(workerId: string): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      await cloudOperation(controller.signal, () => this.#api.destroy(workerId, controller.signal));
      // Delete acceptance is asynchronous. Submit once, then use read-only
      // confirmation within the original operation deadline. Concurrent pool
      // cleanup and suspension share this operation for the exact canonical VM.
      for (;;) {
        const worker = await cloudOperation(controller.signal, () => this.#api.findById(workerId, controller.signal));
        if (worker === null) return;
        invariant(canonicalManagementId(worker.id) === workerId, 'PHALA_WORKER_IDENTITY', 'Deletion observation returned another management worker.');
        await pause(1000, undefined, { signal: controller.signal });
      }
    }
    catch { throw new PlatformError('PHALA_DELETE_UNCONFIRMED', 'Worker deletion failed or timed out; keep it unavailable and retry reconciliation.', 503); }
    finally { clearTimeout(timer); }
  }
}
