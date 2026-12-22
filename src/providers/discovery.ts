import { resolveCname, resolveTxt } from 'node:dns/promises';
import { getCvmInfo, getCvmList, getCvmNetwork } from '@phala/cloud';
import type { Clock } from '../core/contracts.ts';
import { systemClock } from '../core/contracts.ts';
import { invariant, PlatformError } from '../core/errors.ts';
import { positiveInteger } from '../core/validate.ts';
import type { DiscoverWorker, WorkerDiscovery } from '../pool/contracts.ts';
import { hex, object } from './attestation.ts';
import { createPhalaClient } from './phala-client.ts';
import { canonicalManagementId, managementIdFromRow } from './phala-identity.ts';
export { canonicalManagementId } from './phala-identity.ts';

/** Injectable read-only seam. Production uses createPhalaDiscoveryApi. */
export interface PhalaDiscoveryApi {
  listPage(page: number, pageSize: number, signal: AbortSignal): Promise<unknown>;
  info(workerId: string, signal: AbortSignal): Promise<unknown | null>;
  network(workerId: string, signal: AbortSignal): Promise<unknown>;
}
export interface AccountInventorySink {
  observeAccount(workerIds: readonly string[], complete: boolean, observedAt: number): void | Promise<void>;
}
export interface AccountObservation { workerIds: readonly string[]; complete: boolean; observedAt: number; pagesRead: number; errorCode?: string }
export interface InventoryOptions { pageSize?: number; maxPages?: number; maxItems?: number; timeoutMs?: number }
export type InstanceRoutingPolicy =
  | { kind: 'gateway-passthrough'; gatewayDomains: readonly string[]; guestPort: number }
  | { kind: 'custom-domain'; gatewayDomains: readonly string[]; guestPort: number; domainSuffix: string };
export interface RoutingDns {
  txt(hostname: string, signal: AbortSignal): Promise<readonly (readonly string[])[]>;
  cname(hostname: string, signal: AbortSignal): Promise<readonly string[]>;
}
export const systemRoutingDns: RoutingDns = {
  txt: (hostname, signal) => bounded(resolveTxt(hostname), signal),
  cname: (hostname, signal) => bounded(resolveCname(hostname), signal),
};

function domain(value: unknown): string {
  invariant(typeof value === 'string' && value.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(value), 'PHALA_ROUTING_POLICY', 'An explicit DNS domain without wildcards is required.');
  return value;
}
async function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) { void promise.catch(() => {}); throw new PlatformError('PHALA_DISCOVERY_TIMEOUT', 'Phala discovery timed out or was cancelled.', 503); }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new PlatformError('PHALA_DISCOVERY_TIMEOUT', 'Phala discovery timed out or was cancelled.', 503));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try { return await Promise.race([promise, aborted]); }
  finally { if (onAbort) signal.removeEventListener('abort', onAbort); }
}
function redactedCode(error: unknown): string {
  return error instanceof PlatformError && /^[A-Z0-9_]{1,80}$/.test(error.code) ? error.code : 'PHALA_DISCOVERY_UNAVAILABLE';
}

export function createPhalaDiscoveryApi(options: { apiKey: string; workspace: string; timeoutMs?: number }): PhalaDiscoveryApi {
  invariant(options.apiKey.trim().length > 0 && options.workspace.trim().length > 0, 'PHALA_CONFIG_REQUIRED', 'Explicit Phala credentials and workspace are required.');
  const timeout = positiveInteger(options.timeoutMs ?? 30_000, 120_000);
  const client = (signal: AbortSignal) => createPhalaClient({ apiKey: options.apiKey, workspace: options.workspace, timeout, signal });
  async function call<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch { throw new PlatformError('PHALA_DISCOVERY_UNAVAILABLE', 'Phala management discovery is unavailable.', 503); }
  }
  return {
    // No status, name, region, node, family or instance-type filters may hide CVMs.
    listPage: (page, pageSize, signal) => call(() => getCvmList(client(signal), { page, page_size: pageSize, family: 'all' })),
    async info(workerId, signal) {
      const id = canonicalManagementId(workerId);
      return call(async () => {
        try { return await getCvmInfo(client(signal), { uuid: id, include_compose: false }); }
        catch (error) { if (typeof error === 'object' && error !== null && 'status' in error && error.status === 404) return null; throw error; }
      });
    },
    // The pinned default schema omits ingress. Keep raw metadata so discovery
    // can validate and enforce an explicitly reported measured port policy.
    network(workerId, signal) { const uuid = canonicalManagementId(workerId); return call(() => getCvmNetwork(client(signal), { uuid }, { schema: false })); },
  };
}

/** Two complete matching scans detect pagination drift; this is not a transactional cloud snapshot. */
export class PhalaAccountInventory {
  readonly #api: PhalaDiscoveryApi;
  readonly #sink: AccountInventorySink;
  readonly #clock: Clock;
  readonly #options: Required<InventoryOptions>;
  #running: Promise<AccountObservation> | undefined;
  constructor(options: { api: PhalaDiscoveryApi; sink: AccountInventorySink; inventory?: InventoryOptions; clock?: Clock }) {
    this.#api = options.api; this.#sink = options.sink; this.#clock = options.clock ?? systemClock;
    const input = options.inventory ?? {};
    this.#options = { pageSize: positiveInteger(input.pageSize ?? 100, 1000), maxPages: positiveInteger(input.maxPages ?? 100, 1000), maxItems: positiveInteger(input.maxItems ?? 10_000, 100_000), timeoutMs: positiveInteger(input.timeoutMs ?? 30_000, 120_000) };
  }
  observe(signal?: AbortSignal): Promise<AccountObservation> {
    if (this.#running) return this.#running;
    this.#running = this.#observe(signal).finally(() => { this.#running = undefined; });
    return this.#running;
  }
  async #observe(parent?: AbortSignal): Promise<AccountObservation> {
    const timer = AbortSignal.timeout(this.#options.timeoutMs);
    const signal = parent ? AbortSignal.any([parent, timer]) : timer;
    const started = this.#clock.now();
    const seen = new Map<string, string>(); let pagesRead = 0;
    // Invalidate old coverage before I/O, including when a prior fresh observation exists.
    await this.#sink.observeAccount([], false, started);
    try {
      signal.throwIfAborted();
      const scan = async (): Promise<Map<string, string>> => {
        const found = new Map<string, string>();
        const recordIds = new Set<string>();
        let expected: { total: number; pages: number; pageSize: number } | undefined;
        for (let page = 1; page <= this.#options.maxPages; page++) {
          signal.throwIfAborted();
          const response = object(await bounded(this.#api.listPage(page, expected?.pageSize ?? this.#options.pageSize, signal), signal)); pagesRead++;
          invariant(Number.isSafeInteger(response.total) && Number(response.total) >= 0 && Number(response.total) <= this.#options.maxItems && Number.isSafeInteger(response.pages) && Number(response.pages) >= 0 && Number(response.pages) <= this.#options.maxPages && response.page === page && Number.isSafeInteger(response.page_size) && Number(response.page_size) > 0 && Number(response.page_size) <= this.#options.pageSize && Array.isArray(response.items), 'PHALA_PAGINATION_INVALID', 'Phala returned invalid or unbounded pagination.');
          const total = Number(response.total); const pages = Number(response.pages); const pageSize = Number(response.page_size);
          invariant(pages === Math.ceil(total / pageSize) || total === 0 && pages === 1, 'PHALA_PAGINATION_INVALID', 'Phala pagination totals are inconsistent.');
          if (expected) invariant(total === expected.total && pages === expected.pages && pageSize === expected.pageSize, 'PHALA_INVENTORY_CHANGED', 'Phala inventory changed while paging.');
          else expected = { total, pages, pageSize };
          const expectedLength = Math.min(pageSize, Math.max(0, total - (page - 1) * pageSize));
          invariant(response.items.length === expectedLength, 'PHALA_PAGINATION_INVALID', 'Phala omitted an inventory page item.');
          for (const raw of response.items) {
            const row = object(raw); const canonical = managementIdFromRow(row);
            invariant(!found.has(canonical), 'PHALA_INVENTORY_CHANGED', 'Phala repeated a CVM across inventory pages.');
            invariant(!recordIds.has(String(row.id)), 'PHALA_INVENTORY_IDENTITY', 'Phala reused a management record ID for different VM UUIDs.');
            recordIds.add(String(row.id));
            found.set(canonical, String(row.id)); seen.set(canonical, String(row.id));
          }
          if (page >= pages) { invariant(found.size === total, 'PHALA_PAGINATION_INVALID', 'Phala inventory is incomplete.'); return found; }
        }
        throw new PlatformError('PHALA_INVENTORY_LIMIT', 'Phala inventory exceeds the configured page limit.', 503);
      };
      const first = await scan(); const second = await scan();
      invariant(first.size === second.size && [...first.keys()].every(id => second.has(id) && first.get(id) === second.get(id)), 'PHALA_INVENTORY_CHANGED', 'Consecutive Phala inventory scans did not agree.');
      signal.throwIfAborted();
      const workerIds = Object.freeze([...second.keys()].sort());
      // Timestamp the beginning, not the end: a slow listing must not become freshly authoritative.
      await this.#sink.observeAccount(workerIds, true, started);
      return { workerIds, complete: true, observedAt: started, pagesRead };
    } catch (error) {
      const workerIds = Object.freeze([...seen.keys()].sort()); const observedAt = this.#clock.now();
      await this.#sink.observeAccount(workerIds, false, observedAt);
      return { workerIds, complete: false, observedAt, pagesRead, errorCode: redactedCode(error) };
    }
  }
}

function origin(value: unknown): URL {
  invariant(typeof value === 'string' && value.length <= 2048, 'PHALA_ENDPOINT_INVALID', 'Phala returned an invalid instance endpoint.');
  let url: URL;
  try { url = new URL(value); } catch { throw new PlatformError('PHALA_ENDPOINT_INVALID', 'Phala returned an invalid instance endpoint.'); }
  invariant(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/' && !url.port, 'PHALA_ENDPOINT_INVALID', 'Worker routes require a bare HTTPS origin on port 443.');
  return url;
}
function validateRouting(input: InstanceRoutingPolicy): Readonly<InstanceRoutingPolicy> {
  invariant(input.kind === 'gateway-passthrough' || input.kind === 'custom-domain', 'PHALA_ROUTING_POLICY', 'An explicit instance routing policy is required.');
  positiveInteger(input.guestPort, 65535);
  invariant(input.gatewayDomains.length > 0 && input.gatewayDomains.length <= 32, 'PHALA_ROUTING_POLICY', 'Reviewed gateway domains are required.');
  const gatewayDomains = Object.freeze(input.gatewayDomains.map(domain));
  invariant(new Set(gatewayDomains).size === gatewayDomains.length, 'PHALA_ROUTING_POLICY', 'Gateway domains must be unique.');
  if (input.kind === 'custom-domain') domain(input.domainSuffix);
  return Object.freeze({ ...input, gatewayDomains });
}
function identity(row: Record<string, unknown>, workerId: string): { recordId: string; appId: string; instanceId: string; gatewayDomain: string } | undefined {
  const requested = canonicalManagementId(workerId);
  invariant(managementIdFromRow(row) === requested, 'PHALA_WORKER_IDENTITY', 'Discovery returned another management worker.');
  invariant(typeof row.status === 'string' && typeof row.in_progress === 'boolean', 'PHALA_RESPONSE_INVALID', 'Phala omitted worker state.');
  if (row.status !== 'running' || row.in_progress || row.app_id == null || row.instance_id == null) return undefined;
  const gateway = object(row.gateway);
  return { recordId: String(row.id), appId: hex(row.app_id, 20), instanceId: hex(row.instance_id, 20), gatewayDomain: domain(gateway.base_domain) };
}

/** Management metadata is a discovery constraint, never a substitute for attestation. */
function assertIngress(value: unknown, guestPort: number): void {
  if (value == null) return;
  const ingress = object(value);
  invariant(typeof ingress.gateway_enabled === 'boolean' && Object.keys(ingress).every(key => key === 'gateway_enabled' || key === 'port_policy'), 'PHALA_NETWORK_INVALID', 'Phala returned invalid gateway ingress metadata.');
  invariant(ingress.gateway_enabled, 'PHALA_ENDPOINT_DENIED', 'The worker gateway is disabled.');
  if (ingress.port_policy == null) return;
  const policy = object(ingress.port_policy);
  invariant(typeof policy.restrict_mode === 'boolean' && Array.isArray(policy.ports) && policy.ports.length <= 512 && Object.keys(policy).every(key => key === 'restrict_mode' || key === 'ports'), 'PHALA_NETWORK_INVALID', 'Phala returned an invalid or unbounded port policy.');
  const ports = new Map<number, boolean>();
  for (const raw of policy.ports) {
    const port = object(raw);
    invariant(Number.isSafeInteger(port.port) && Number(port.port) > 0 && Number(port.port) <= 65535 && (port.pp === undefined || typeof port.pp === 'boolean') && Object.keys(port).every(key => key === 'port' || key === 'pp') && !ports.has(Number(port.port)), 'PHALA_NETWORK_INVALID', 'Phala returned an invalid or repeated gateway port.');
    ports.set(Number(port.port), port.pp === true);
  }
  invariant((policy.restrict_mode === false || ports.has(guestPort)) && ports.get(guestPort) !== true, 'PHALA_ENDPOINT_DENIED', 'The worker port is denied or requires an incompatible PROXY header.');
}

export function createPhalaWorkerDiscovery(options: { api: PhalaDiscoveryApi; routing: InstanceRoutingPolicy; dns?: RoutingDns; timeoutMs?: number }): DiscoverWorker {
  const routing = validateRouting(options.routing); const dns = options.dns ?? systemRoutingDns;
  const timeoutMs = positiveInteger(options.timeoutMs ?? 10_000, 120_000);
  return async (workerId: string, parent: AbortSignal): Promise<WorkerDiscovery | undefined> => {
    workerId = canonicalManagementId(workerId);
    const signal = AbortSignal.any([parent, AbortSignal.timeout(timeoutMs)]);
    try {
      signal.throwIfAborted();
      const raw = await bounded(options.api.info(workerId, signal), signal);
      if (raw === null) return undefined;
      const initial = identity(object(raw), workerId);
      if (!initial) return undefined;
      invariant(routing.gatewayDomains.includes(initial.gatewayDomain), 'PHALA_ROUTING_POLICY', 'The worker gateway is outside the reviewed routing policy.');
      const network = object(await bounded(options.api.network(workerId, signal), signal));
      invariant(typeof network.is_online === 'boolean' && typeof network.is_public === 'boolean' && (network.error === null || typeof network.error === 'string' && network.error.length <= 2048), 'PHALA_NETWORK_INVALID', 'Phala returned invalid gateway state.');
      if (network.is_online !== true || network.is_public !== true || network.error !== null) return undefined;
      assertIngress(network.ingress, routing.guestPort);
      let destination: string;
      if (routing.kind === 'gateway-passthrough') {
        invariant(network.public_urls == null || Array.isArray(network.public_urls) && network.public_urls.length <= 512, 'PHALA_ENDPOINT_INVALID', 'Phala returned an invalid or unbounded endpoint list.');
        for (const rawPair of network.public_urls ?? []) {
          const pair = object(rawPair); const instance = origin(pair.instance); const app = origin(pair.app);
          const instanceRoute = instance.hostname.match(/^([a-f0-9]{40})-([0-9]+)(s?)\.(.+)$/), appRoute = app.hostname.match(/^([a-f0-9]{40})-([0-9]+)(s?)\.(.+)$/);
          invariant(instanceRoute && appRoute && [instanceRoute[2], appRoute[2]].every(port => Number.isSafeInteger(Number(port)) && Number(port) > 0 && Number(port) <= 65535 && String(Number(port)) === port), 'PHALA_ENDPOINT_INVALID', 'Phala returned a malformed published gateway route.');
          if (Number(instanceRoute[2]) === routing.guestPort || Number(appRoute[2]) === routing.guestPort) {
            invariant(instanceRoute && appRoute && instanceRoute[1] === initial.instanceId && appRoute[1] === initial.appId && Number(instanceRoute[2]) === routing.guestPort && Number(appRoute[2]) === routing.guestPort && instanceRoute[3] === appRoute[3] && instanceRoute[4] === initial.gatewayDomain && appRoute[4] === initial.gatewayDomain, 'PHALA_ENDPOINT_IDENTITY', 'Published app and instance routes differ from the approved worker route.');
          }
        }
        // public_urls is a Compose-derived convenience list and omits host
        // listeners. The documented gateway SNI rule also routes those ports:
        // https://docs.phala.com/phala-cloud/networking/tls-passthrough
        destination = `https://${initial.instanceId}-${routing.guestPort}s.${initial.gatewayDomain}`;
        invariant(new URL(destination).hostname.length <= 253, 'PHALA_ENDPOINT_INVALID', 'The exact instance hostname is too long.');
      } else {
        const hostname = initial.instanceId + '.' + routing.domainSuffix;
        const [txt, cnames] = await Promise.all([
          bounded(dns.txt('_dstack-app-address.' + hostname, signal), signal),
          bounded(dns.cname(hostname, signal), signal),
        ]);
        invariant(txt.length === 1 && txt[0]?.join('') === `${initial.instanceId}:${routing.guestPort}`, 'PHALA_ENDPOINT_IDENTITY', 'Custom domain routing must name exactly this instance and port.');
        invariant(cnames.length === 1 && cnames[0]?.toLowerCase().replace(/\.$/, '') === 'gateway.' + initial.gatewayDomain, 'PHALA_ENDPOINT_IDENTITY', 'Custom domain CNAME does not match the reviewed gateway.');
        destination = 'https://' + hostname;
      }
      // Metadata may change while network/DNS lookups run. Recheck the exact management worker.
      const afterRaw = await bounded(options.api.info(workerId, signal), signal);
      if (afterRaw === null) return undefined;
      const after = identity(object(afterRaw), workerId);
      invariant(after && after.recordId === initial.recordId && after.appId === initial.appId && after.instanceId === initial.instanceId && after.gatewayDomain === initial.gatewayDomain, 'PHALA_WORKER_CHANGED', 'Worker identity changed during discovery.');
      return { workerId, status: 'running', appId: initial.appId, instanceId: initial.instanceId, origin: destination };
    } catch (error) {
      if (error instanceof PlatformError) throw error;
      throw new PlatformError('PHALA_DISCOVERY_UNAVAILABLE', 'Exact-instance discovery is unavailable.', 503);
    }
  };
}
