import type { ThreadScope } from '../core/contracts.ts';
import { invariant } from '../core/errors.ts';
import { digest, identifier } from '../core/validate.ts';
import { LOCAL_TOOLS } from '../market/catalog.ts';
import type { MarketContext, MarketScope, MarketTool } from '../market/types.ts';

type OutputKind = 'message' | 'progress' | 'report' | 'artifact' | 'cancel';
export interface AssignmentApproval extends MarketScope {
  packageDigest: string;
  expiresAt: number;
  tools: MarketTool[];
  outputKinds: OutputKind[];
}
const kinds: readonly OutputKind[] = ['message', 'progress', 'report', 'artifact', 'cancel'];

/** Operator authorization is scoped to an existing thread, package and assignment. */
export class AssignmentPolicy {
  readonly approvals: readonly Readonly<AssignmentApproval>[];
  readonly #packageFor: (scope: ThreadScope) => string;
  readonly #now: () => number;
  constructor(value: unknown, packageFor: (scope: ThreadScope) => string, now: () => number = Date.now) {
    invariant(Array.isArray(value) && value.length <= 1000, 'MARKET_POLICY', 'An explicit assignment policy list is required.');
    const seen = new Set<string>();
    this.approvals = Object.freeze(value.map(raw => {
      invariant(raw && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).every(key => ['tenantId', 'threadId', 'assignmentId', 'packageDigest', 'expiresAt', 'tools', 'outputKinds'].includes(key)), 'MARKET_POLICY', 'Invalid assignment authorization.');
      const approval = raw as AssignmentApproval;
      identifier(approval.tenantId); identifier(approval.threadId); identifier(approval.assignmentId); digest(approval.packageDigest);
      invariant(Number.isSafeInteger(approval.expiresAt) && approval.expiresAt > now(), 'MARKET_POLICY', 'Assignment authorization has expired.');
      invariant(Array.isArray(approval.tools) && approval.tools.length > 0 && approval.tools.every(tool => Object.hasOwn(LOCAL_TOOLS, tool)) && new Set(approval.tools).size === approval.tools.length, 'MARKET_POLICY', 'Assignment tool authorization must be explicit.');
      invariant(Array.isArray(approval.outputKinds) && approval.outputKinds.every(kind => kinds.includes(kind)) && new Set(approval.outputKinds).size === approval.outputKinds.length, 'MARKET_POLICY', 'Assignment output authorization must be explicit.');
      const key = approval.tenantId + '/' + approval.threadId;
      invariant(!seen.has(key), 'MARKET_POLICY', 'Duplicate assignment authorization.'); seen.add(key);
      return Object.freeze({ ...approval, tools: [...approval.tools], outputKinds: [...approval.outputKinds] });
    }));
    this.#packageFor = packageFor; this.#now = now;
  }
  #get(scope: MarketScope): Readonly<AssignmentApproval> {
    const result = this.approvals.find(item => item.tenantId === scope.tenantId && item.threadId === scope.threadId && item.assignmentId === scope.assignmentId);
    invariant(result && result.expiresAt > this.#now() && result.packageDigest === this.#packageFor(scope), 'MARKET_POLICY', 'No current assignment authorization matches this package.');
    return result;
  }
  allowedTools(scope: MarketScope): ReadonlySet<MarketTool> { return new Set(this.#get(scope).tools); }
  async approveOutput(context: MarketContext, kind: OutputKind, _value: unknown): Promise<void> {
    context.guard.signal.throwIfAborted(); await context.guard.assertActive();
    invariant(this.#get(context).outputKinds.includes(kind), 'MARKET_OUTPUT_DENIED', 'This assignment output is not authorized.');
    context.guard.signal.throwIfAborted();
  }
}
