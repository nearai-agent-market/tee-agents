import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PoolEntry, PoolInventory, PoolSnapshot, PoolUpdate, ReserveWorkerInput } from '../../src/pool/contracts.ts';
import { inWorkerPipeline, liveEntries } from '../../src/pool/contracts.ts';
import { ReadinessProof, type PoolRelease } from '../../src/pool/readiness.ts';
import { channelReportData } from '../../src/providers/attestation.ts';

export const release: PoolRelease = { id: 'release-1', composeHash: 'bb'.repeat(32), osImageHash: 'cc'.repeat(32), keyProviderId: 'dd'.repeat(32), minimumAppEpoch: 1, allowedAdvisoryIds: [], runtimeVersion: '2.6.7', imageDigest: 'sha256:' + 'ff'.repeat(32), stateFormat: 1 };
export function entry(id: string, patch: Partial<PoolEntry> = {}): PoolEntry {
  return { id, requestId: 'request-' + id, role: 'worker', releaseId: release.id, state: 'provisioning', revision: 0, everAssigned: false, attempts: { provision: 0, readiness: 0, destroy: 0 }, nextAttemptAt: 0, ...patch };
}

/** Durable test adapter for the public contract; production uses the control store transaction. */
export class TestInventory implements PoolInventory {
  readonly db: DatabaseSync;
  beforeReady?: (id: string) => void;
  failUpdate?: (id: string, patch: PoolUpdate) => boolean;
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS pool (id TEXT PRIMARY KEY, payload TEXT NOT NULL); CREATE TABLE IF NOT EXISTS metadata (id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL, observed INTEGER NOT NULL, complete INTEGER NOT NULL);');
    this.db.prepare('INSERT OR IGNORE INTO metadata VALUES (1, ?, ?, 1)').run('active', Date.now());
  }
  close() { this.db.close(); }
  put(row: PoolEntry) { this.db.prepare('INSERT OR REPLACE INTO pool VALUES (?, ?)').run(row.id, JSON.stringify(row)); }
  get(id: string): PoolEntry | undefined {
    const row = this.db.prepare('SELECT payload FROM pool WHERE id=?').get(id);
    return row ? JSON.parse(String(row.payload)) as PoolEntry : undefined;
  }
  coverage(observedAt: number, complete = true) { this.db.prepare('UPDATE metadata SET observed=?, complete=? WHERE id=1').run(observedAt, complete ? 1 : 0); }
  #read(): PoolSnapshot {
    const metadata = this.db.prepare('SELECT * FROM metadata WHERE id=1').get()!;
    return { mode: metadata.mode as PoolSnapshot['mode'], coverage: { observedAt: Number(metadata.observed), complete: metadata.complete === 1 }, entries: this.db.prepare('SELECT payload FROM pool').all().map(row => JSON.parse(String(row.payload)) as PoolEntry) };
  }
  async snapshot() { return this.#read(); }
  async reserveWorker(input: ReserveWorkerInput): Promise<PoolEntry | undefined> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.#read();
      const age = input.now - current.coverage.observedAt;
      const eligible = current.mode === 'active' && current.coverage.complete && age >= 0 && age <= input.maxInventoryAgeMs && liveEntries(current).length < input.maxLive && liveEntries(current).filter(row => row.role === 'worker').length < (input.maxWorkers ?? input.maxLive) && current.entries.filter(row => row.state === 'provisioning').length < input.maxProvisioning && current.entries.filter(row => inWorkerPipeline(row, input.releaseId)).length < input.desiredPipeline;
      if (!eligible) { this.db.exec('COMMIT'); return undefined; }
      const row = entry(input.id, { requestId: input.requestId, releaseId: input.releaseId, nextAttemptAt: input.now });
      this.db.prepare('INSERT INTO pool VALUES (?, ?)').run(row.id, JSON.stringify(row));
      this.db.exec('COMMIT'); return row;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  async update(id: string, revision: number, patch: PoolUpdate): Promise<PoolEntry | undefined> {
    if (this.failUpdate?.(id, patch)) throw new Error('test durable storage failure');
    const current = this.get(id);
    if (!current || current.revision !== revision) return undefined;
    const changed = { ...current, ...patch, revision: revision + 1 };
    if (patch.state !== undefined) delete changed.ready;
    this.put(changed);
    return changed;
  }
  async markReady(id: string, revision: number, proof: ReadinessProof): Promise<PoolEntry | undefined> {
    assert(proof instanceof ReadinessProof);
    this.beforeReady?.(id);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.get(id);
      const record = proof.toRecord();
      if (!current || current.revision !== revision || current.everAssigned || current.state !== 'booting' || this.#read().mode !== 'active' || current.workerId !== record.workerId || current.releaseId !== record.releaseId || record.validUntil <= Date.now()) { this.db.exec('COMMIT'); return undefined; }
      const changed: PoolEntry = { ...current, state: 'ready', ready: record, revision: revision + 1, nextAttemptAt: record.validUntil, attempts: { ...current.attempts, readiness: 0 } };
      this.put(changed); this.db.exec('COMMIT'); return changed;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  async setMode(mode: 'active' | 'draining') { this.db.prepare('UPDATE metadata SET mode=? WHERE id=1').run(mode); }
  async retireUnused(id: string, revision: number, releaseId: string): Promise<PoolEntry | undefined> {
    const current = this.get(id);
    if (!current || current.revision !== revision || (this.#read().mode !== 'draining' && !(typeof current.ready?.certificateExpiresAt === 'number' && current.ready.certificateExpiresAt <= Date.now() + 6 * 3_600_000)) || current.role !== 'worker' || current.releaseId !== releaseId || current.everAssigned || !current.workerId || !['booting', 'ready'].includes(current.state)) return undefined;
    const next: PoolEntry = { ...current, state: 'destroy_pending', revision: revision + 1, nextAttemptAt: 0,
      destroyAuthorization: { kind: 'never_assigned', requestId: current.requestId, releaseId } };
    delete next.ready; this.put(next); return next;
  }
}

export function verdict(data: Buffer) {
  return { is_valid: true, details: { quote_verified: true, event_log_verified: true, os_image_hash_verified: true, os_image_is_dev: false, tee_variant: 'dstack-tdx', report_data: data.toString('hex'), tcb_status: 'UpToDate', advisory_ids: [] as string[], app_epoch: 1, key_provider: { name: 'kms', id: release.keyProviderId }, app_info: { app_id: 'aa'.repeat(20), instance_id: 'ee'.repeat(20), compose_hash: release.composeHash, os_image_hash: release.osImageHash } } };
}
async function listen(server: http.Server | https.Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  return `${server instanceof https.Server ? 'https' : 'http'}://127.0.0.1:${address.port}`;
}
async function stop(server: http.Server | https.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
export async function workerFixture(options: { health?: Record<string, unknown>; mutate?: (result: ReturnType<typeof verdict>) => void } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'tee-pool-tls-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem')], { stdio: 'ignore' });
  const cert = await readFile(join(directory, 'cert.pem'));
  const key = await readFile(join(directory, 'key.pem'));
  const spki = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' });
  const requests: string[] = [];
  const target = https.createServer({ cert, key }, (request, response) => {
    requests.push(request.url ?? '');
    assert.equal(request.headers.authorization, undefined);
    const url = new URL(request.url ?? '/', 'https://worker.invalid');
    response.setHeader('content-type', 'application/json');
    if (url.pathname === '/v1/attestation') {
      const result = verdict(channelReportData(Buffer.from(url.searchParams.get('nonce')!, 'hex'), spki));
      options.mutate?.(result);
      response.end(JSON.stringify({ attestation: Buffer.from(JSON.stringify(result)).toString('hex') }));
    } else if (url.pathname === '/v1/health') {
      response.end(JSON.stringify({ schema: 'tee-agents/worker-health@1', workerId: 'cvm-test', instanceId: 'ee'.repeat(20), runtimeVersion: release.runtimeVersion, imageDigest: release.imageDigest, stateFormat: 1, everAssigned: false, threadId: null, phase: 'unassigned', activeOperations: 0, browserReady: true, toolsReady: true, ...options.health }));
    } else response.writeHead(404).end();
  });
  const verifier = http.createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    const input = JSON.parse(body) as { attestation: string };
    response.writeHead(200, { 'content-type': 'application/json' }).end(Buffer.from(input.attestation, 'hex'));
  });
  const origin = await listen(target);
  const verifierOrigin = await listen(verifier);
  return { requests, discovery: { workerId: 'cvm-test', status: 'running' as const, appId: 'aa'.repeat(20), instanceId: 'ee'.repeat(20), origin }, readiness: { verifierOrigin, ca: cert }, async close() { await Promise.all([stop(target), stop(verifier)]); await rm(directory, { recursive: true, force: true }); } };
}
