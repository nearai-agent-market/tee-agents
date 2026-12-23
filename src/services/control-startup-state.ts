import { invariant } from '../core/errors.ts';
import { validateControlBootstrapReceipt, type ControlBootstrapReceipt } from './control-health.ts';

const STAGES = ['sealed_configuration', 'primary_storage', 'environment_binding', 'instance_identity', 'tls_identity', 'configuration_publication', 'service_configuration', 'service_files', 'service_policy', 'service_storage', 'service_gateways', 'market_discovery', 'worker_adapters', 'service_construction', 'listener', 'serving'] as const;
export type ControlStartupStage = typeof STAGES[number];
const CODES = new Set([
  'STARTUP_FAILED', 'CONFIG_PATH', 'CONFIG_FILE', 'CONTROL_CONFIG', 'CONTROL_PATH', 'CONTROL_SECRET', 'CONTROL_LOCK', 'CONTROL_OWNER_ACTIVE',
  'CONTROL_BOOTSTRAP', 'CONTROL_BOOTSTRAP_PENDING', 'CONTROL_BOOTSTRAP_CONFLICT', 'CONTROL_BOOTSTRAP_IDENTITY', 'CONTROL_BOOTSTRAP_RECEIPT', 'CONTROL_STARTUP_RECORD',
  'BACKUP_MOUNT', 'BACKUP_KMS', 'BACKUP_CONFIG', 'AUTH_CONFIG_REQUIRED', 'OPERATOR_CONFIG', 'BOOTSTRAP_CONFIG', 'MODEL_PROFILE', 'UNAPPROVED_RELEASE',
  'INFERENCE_POLICY', 'INFERENCE_CONFIG', 'MARKET_POLICY', 'MARKET_COMPATIBILITY', 'MARKET_UNAVAILABLE', 'MARKET_CANCELLED', 'MARKET_LIMIT', 'GATEWAY_LIMIT',
  'IDENTITY_PATH', 'IDENTITY_INSTANCE', 'IDENTITY_HOSTNAME', 'IDENTITY_ROOT_PIN', 'IDENTITY_ISSUANCE', 'IDENTITY_CERTIFICATE', 'DSTACK_SOCKET_REQUIRED',
  'TLS_IDENTITY_INVALID', 'EACCES', 'EPERM', 'ENOENT', 'EEXIST', 'ENOSPC', 'EROFS', 'EADDRINUSE', 'EADDRNOTAVAIL', 'ERR_SQLITE_ERROR',
]);
/** Read only a fixed code. Never serialize an error, message, cause, stack or arbitrary property name. */
export function controlStartupCode(error: unknown): string {
  try { const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined; return typeof code === 'string' && CODES.has(code) ? code : 'STARTUP_FAILED'; }
  catch { return 'STARTUP_FAILED'; }
}
/** Trusted startup bookkeeping only. No account data or error objects are retained. */
export class ControlStartupProgress {
  #stage: ControlStartupStage = 'sealed_configuration';
  #cleanupConfirmed = true;
  #admitted = false;
  #incompleteConstructions = 0;
  #persistAdmission: (() => Promise<void>) | undefined;
  get stage(): ControlStartupStage { return this.#stage; }
  advance(stage: ControlStartupStage): void { invariant(STAGES.includes(stage), 'CONTROL_STARTUP_RECORD', 'Invalid startup stage.'); this.#stage = stage; }
  resourcesAcquired(): void { this.#cleanupConfirmed = false; }
  cleanupConfirmed(): void { this.#cleanupConfirmed = true; }
  admissionStarted(): void { this.#admitted = true; }
  /** A throwing resource constructor has no returned handle proving cleanup. */
  construct<T>(factory: () => T): T { this.#incompleteConstructions++; const value = factory(); this.#incompleteConstructions--; return value; }
  admissionFence(persist: () => Promise<void>): void { this.#persistAdmission = persist; }
  async beforeAdmission(): Promise<void> { this.#admitted = true; await this.#persistAdmission?.(); }
  get diagnosticEligible(): boolean { return this.#cleanupConfirmed && !this.#admitted && this.#incompleteConstructions === 0; }
}
/** Deadline does not assert cancellation: timed-out cleanup remains uncertain. */
export async function settleControlStartupCleanup(operations: Array<() => Promise<unknown> | unknown>, timeoutMs: number): Promise<'complete' | 'rejected' | 'timeout'> {
  invariant(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 300_000, 'CONTROL_STARTUP_RECORD', 'A bounded startup cleanup deadline is required.');
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.allSettled(operations.map(operation => Promise.resolve().then(operation))).then(results => results.every(result => result.status === 'fulfilled') ? 'complete' as const : 'rejected' as const),
      new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
}
/** A rejected deadline is not a lifetime barrier. Keep stores owned until confirmed settlement. */
export async function closeControlOwnedStorage(settle: () => Promise<unknown>, stores: readonly { close(): void }[]): Promise<void> {
  await settle();
  for (const store of stores) store.close();
}
export interface ControlStartupFailure extends ControlBootstrapReceipt {
  schema: 'tee-agents/control-startup-failure@1';
  stage: ControlStartupStage;
  code: string;
  diagnosticEligible: boolean;
}
export function controlStartupFailure(receipt: ControlBootstrapReceipt, progress: ControlStartupProgress, error: unknown): Readonly<ControlStartupFailure> {
  return Object.freeze({ schema: 'tee-agents/control-startup-failure@1', ...validateControlBootstrapReceipt(receipt), stage: progress.stage, code: controlStartupCode(error), diagnosticEligible: progress.diagnosticEligible });
}
export function validateControlStartupFailure(raw: unknown, expected: ControlBootstrapReceipt): Readonly<ControlStartupFailure> {
  const receipt = validateControlBootstrapReceipt(expected);
  invariant(raw && typeof raw === 'object' && !Array.isArray(raw), 'CONTROL_STARTUP_RECORD', 'A complete exact startup failure record is required.');
  const row = raw as ControlStartupFailure;
  invariant(Object.keys(row).length === 7 && row.schema === 'tee-agents/control-startup-failure@1' && row.bootstrapId === receipt.bootstrapId && row.environmentDigest === receipt.environmentDigest && row.instanceId === receipt.instanceId && STAGES.includes(row.stage) && CODES.has(row.code) && typeof row.diagnosticEligible === 'boolean', 'CONTROL_STARTUP_RECORD', 'The startup failure record does not match the exact sealed receipt.');
  return Object.freeze({ schema: row.schema, ...receipt, stage: row.stage, code: row.code, diagnosticEligible: row.diagnosticEligible });
}
