import type { IncomingMessage } from 'node:http';
import type { Lease, ThreadScope } from '../core/contracts.ts';
import { MarketError, marketRequire, marketSignal, record } from './errors.ts';
import type { MarketAuthorizer } from './http.ts';
import type { ArtifactRecord, ArtifactRepository, MarketContext, MarketJournal, MarketScope, MarketTool, MutationIntent } from './types.ts';

/** Structural interface deliberately leaves ownership of the shared control store elsewhere. */
export interface MarketControlStore {
  authenticateCapability(token: string, purpose: string): { lease: Lease; assignmentId?: string };
  assignmentFor(scope: ThreadScope): string | undefined;
  prepareOutbox(lease: Lease, kind: string, requestKey: string, payloadRef: string): { id: string; status: string };
  transitionOutbox(lease: Lease, id: string, next: 'sending' | 'unknown' | 'completed'): void;
  reconcileOutbox(lease: Lease, id: string, proofRef: string, outcome: 'completed' | 'cancelled'): void;
}

export function createControlMarketAuthorizer(store: Pick<MarketControlStore, 'authenticateCapability' | 'assignmentFor'>, options: {
  allowedTools(scope: MarketScope): ReadonlySet<MarketTool>;
  signalFor(lease: Lease): AbortSignal;
}): MarketAuthorizer {
  return async (request: IncomingMessage): Promise<MarketContext> => {
    try {
      const authorization = request.headers.authorization;
      marketRequire(typeof authorization === 'string' && /^Bearer [A-Za-z0-9_-]{1,256}$/.test(authorization), 'MARKET_SCOPE');
      const token = authorization.slice(7);
      const authorized = store.authenticateCapability(token, 'market');
      marketRequire(authorized.assignmentId && store.assignmentFor(authorized.lease) === authorized.assignmentId, 'MARKET_SCOPE');
      const scope = { tenantId: authorized.lease.tenantId, threadId: authorized.lease.threadId, assignmentId: authorized.assignmentId };
      const signal = options.signalFor(authorized.lease);
      const allowedTools = new Set(options.allowedTools(scope));
      return { ...scope, lease: { ...authorized.lease }, allowedTools, guard: {
        signal,
        async assertActive() {
          marketSignal(signal);
          try {
            const current = store.authenticateCapability(token, 'market');
            marketRequire(current.assignmentId === scope.assignmentId && store.assignmentFor(current.lease) === scope.assignmentId
              && current.lease.tenantId === scope.tenantId && current.lease.threadId === scope.threadId
              && current.lease.workerId === authorized.lease.workerId && current.lease.generation === authorized.lease.generation
              && current.lease.epoch === authorized.lease.epoch, 'MARKET_SCOPE');
          } catch { throw new MarketError('MARKET_SCOPE'); }
          marketSignal(signal);
        },
      } };
    } catch { throw new MarketError('MARKET_SCOPE'); }
  };
}

export interface DurableMarketRecords {
  /** Content-addressed reference: identical canonical content must give the same ref. */
  putPayload(scope: MarketScope, canonicalPayload: string): Promise<string>;
  putResult(scope: MarketScope, intentId: string, value: unknown): Promise<void>;
  getResult(scope: MarketScope, intentId: string): Promise<unknown>;
  /** The trusted reconciler writes this independent observation, never the agent. */
  getProof(scope: MarketScope, intentId: string, proofRef: string): Promise<{ intentId: string; assignmentId: string; outcome: 'completed' | 'cancelled'; result?: unknown }>;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (record(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  marketRequire(value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)), 'MARKET_REQUEST');
  return JSON.stringify(value);
}

export function createControlMarketJournal(store: Pick<MarketControlStore, 'prepareOutbox' | 'transitionOutbox' | 'reconcileOutbox'>, records: DurableMarketRecords): MarketJournal {
  return {
    async prepare(context, kind, key, payload) {
      const ref = await records.putPayload(context, canonical(payload));
      await context.guard.assertActive(); marketSignal(context.guard.signal);
      const intent = store.prepareOutbox(context.lease, kind, key, ref);
      marketRequire(['pending', 'sending', 'completed', 'unknown', 'cancelled'].includes(intent.status), 'MARKET_UNKNOWN');
      return intent as MutationIntent;
    },
    async transition(context, id, next) {
      try { store.transitionOutbox(context.lease, id, next); }
      catch { throw new MarketError('MARKET_UNKNOWN'); }
    },
    async saveResult(context, id, value) { await records.putResult(context, id, value); },
    async readResult(context, id) { return records.getResult(context, id); },
    async reconcile(context, id, proofRef) {
      const proof = await records.getProof(context, id, proofRef);
      marketRequire(proof.intentId === id && proof.assignmentId === context.assignmentId && (proof.outcome === 'completed' || proof.outcome === 'cancelled'), 'MARKET_UNKNOWN');
      if (proof.outcome === 'completed') {
        marketRequire(proof.result !== undefined, 'MARKET_UNKNOWN');
        await records.putResult(context, id, proof.result);
      }
      await context.guard.assertActive(); marketSignal(context.guard.signal);
      store.reconcileOutbox(context.lease, id, proofRef, proof.outcome);
      return { outcome: proof.outcome };
    },
  };
}

export interface PrivateContentStore {
  put(scope: ThreadScope, bytes: Uint8Array): Promise<{ ref: string }>;
  read(scope: ThreadScope, ref: string): Promise<Uint8Array>;
}

/** The backing store must provide durable private per-thread storage and integrity checks. */
export function createContentArtifactRepository(content: PrivateContentStore): ArtifactRepository {
  return {
    async register(artifact) {
      const { bytes, ...metadata } = artifact;
      const value = { ...metadata, ...(bytes === undefined ? {} : { base64: Buffer.from(bytes).toString('base64') }) };
      const stored = await content.put(artifact.scope, Buffer.from(JSON.stringify(value)));
      return stored.ref;
    },
    async get(scope, handle) {
      try {
        const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await content.read(scope, handle)));
        marketRequire(record(value) && record(value.scope), 'MARKET_ARTIFACT');
        marketRequire(value.scope.tenantId === scope.tenantId && value.scope.threadId === scope.threadId && value.scope.assignmentId === scope.assignmentId, 'MARKET_SCOPE');
        marketRequire(typeof value.filename === 'string' && typeof value.contentType === 'string' && typeof value.byteSize === 'number' && typeof value.sha256 === 'string', 'MARKET_ARTIFACT');
        for (const key of ['downloadUrl', 'uploadId', 'fileUrl', 'base64']) marketRequire(value[key] === undefined || typeof value[key] === 'string', 'MARKET_ARTIFACT');
        const { base64, ...metadata } = value;
        return { ...metadata, ...(typeof base64 === 'string' ? { bytes: Buffer.from(base64, 'base64') } : {}) } as unknown as ArtifactRecord;
      } catch (error) { throw error instanceof MarketError ? error : new MarketError('MARKET_ARTIFACT'); }
    },
  };
}
