import { createHash } from 'node:crypto';
import type { RuntimeVersion, ThreadScope } from '../core/contracts.ts';
import type { ApprovedAssignment, AssignmentBinding } from '../control/store.ts';
import { invariant } from '../core/errors.ts';
import { digest, identifier } from '../core/validate.ts';
import { LOCAL_TOOLS } from '../market/catalog.ts';
import type { MarketContext, MarketScope, MarketTool } from '../market/types.ts';

type OutputKind = 'message' | 'progress' | 'report' | 'artifact' | 'cancel';
interface Grant { expiresAt: number; tools: MarketTool[]; outputKinds: OutputKind[] }
export interface AssignmentApproval extends MarketScope, Grant { packageDigest: string }
/** Preapproved immutable deployment content; random thread/deployment IDs are bound by an operator later. */
export interface RuntimeAssignmentApproval extends Grant {
  approvalId: string; tenantId: string; assignmentId: string; deployment: RuntimeVersion;
}
export type AssignmentAuthorization = AssignmentApproval | RuntimeAssignmentApproval;
interface RuntimeAuthorization {
  deploymentFor(scope: ThreadScope): RuntimeVersion & { deploymentId: string };
  bindingFor(scope: ThreadScope): AssignmentBinding | undefined;
}
const kinds: readonly OutputKind[] = ['message', 'progress', 'report', 'artifact', 'cancel'];
const versionKeys = ['packageDigest', 'imageDigest', 'runtimeVersion', 'stateFormat'] as const;
function sameVersion(a: RuntimeVersion, b: RuntimeVersion): boolean { return versionKeys.every(key => a[key] === b[key]); }
function approvalDigest(approval: RuntimeAssignmentApproval): string {
  // Explicit field order makes policy identity independent of source JSON key order.
  return 'sha256:' + createHash('sha256').update(JSON.stringify({ approvalId: approval.approvalId, tenantId: approval.tenantId,
    assignmentId: approval.assignmentId, deployment: { packageDigest: approval.deployment.packageDigest, imageDigest: approval.deployment.imageDigest,
      runtimeVersion: approval.deployment.runtimeVersion, stateFormat: approval.deployment.stateFormat }, expiresAt: approval.expiresAt,
    tools: [...approval.tools].sort(), outputKinds: [...approval.outputKinds].sort() })).digest('hex');
}

/** No grant is learned from an agent or a Market response. Runtime grants require a durable operator binding. */
export class AssignmentPolicy {
  readonly approvals: readonly Readonly<AssignmentApproval>[];
  readonly #runtimeApprovals: readonly Readonly<RuntimeAssignmentApproval>[];
  readonly #packageFor: (scope: ThreadScope) => string;
  readonly #now: () => number;
  readonly #runtime: RuntimeAuthorization | undefined;
  constructor(value: unknown, packageFor: (scope: ThreadScope) => string, now: () => number = Date.now, runtime?: RuntimeAuthorization) {
    invariant(Array.isArray(value) && value.length <= 1000, 'MARKET_POLICY', 'An explicit assignment policy list is required.');
    const seen = new Set<string>(), assignments = new Set<string>();
    const legacy: AssignmentApproval[] = [], dynamic: RuntimeAssignmentApproval[] = [];
    for (const raw of value) {
      invariant(raw && typeof raw === 'object' && !Array.isArray(raw), 'MARKET_POLICY', 'Invalid assignment authorization.');
      const runtimeGrant = Object.hasOwn(raw, 'approvalId');
      const allowed = runtimeGrant ? ['approvalId', 'tenantId', 'assignmentId', 'deployment', 'expiresAt', 'tools', 'outputKinds'] : ['tenantId', 'threadId', 'assignmentId', 'packageDigest', 'expiresAt', 'tools', 'outputKinds'];
      invariant(Object.keys(raw).every(key => allowed.includes(key)), 'MARKET_POLICY', 'Invalid assignment authorization.');
      const approval = raw as AssignmentAuthorization;
      identifier(approval.tenantId); identifier(approval.assignmentId);
      invariant(Number.isSafeInteger(approval.expiresAt) && approval.expiresAt > now(), 'MARKET_POLICY', 'Assignment authorization has expired.');
      invariant(Array.isArray(approval.tools) && approval.tools.length > 0 && approval.tools.every(tool => Object.hasOwn(LOCAL_TOOLS, tool)) && new Set(approval.tools).size === approval.tools.length, 'MARKET_POLICY', 'Assignment tool authorization must be explicit.');
      invariant(Array.isArray(approval.outputKinds) && approval.outputKinds.every(kind => kinds.includes(kind)) && new Set(approval.outputKinds).size === approval.outputKinds.length, 'MARKET_POLICY', 'Assignment output authorization must be explicit.');
      // Freeze nested arrays as well: neither caller mutation nor a public approval view may broaden a grant.
      const copy = { ...approval, tools: [...approval.tools], outputKinds: [...approval.outputKinds] };
      Object.freeze(copy.tools); Object.freeze(copy.outputKinds);
      let key: string;
      if ('approvalId' in copy) {
        identifier(copy.approvalId); const version = copy.deployment;
        invariant(version && typeof version === 'object' && !Array.isArray(version) && Object.keys(version).length === 4 && Object.keys(version).every(key => versionKeys.includes(key as typeof versionKeys[number])), 'MARKET_POLICY', 'Approval requires an exact deployment version.');
        digest(version.packageDigest); digest(version.imageDigest);
        invariant(version.runtimeVersion === '2.6.7' && version.stateFormat === 1, 'MARKET_POLICY', 'Approval requires the supported pinned deployment version.');
        copy.deployment = Object.freeze({ ...version }); key = `runtime/${copy.tenantId}/${copy.approvalId}`;
        dynamic.push(Object.freeze(copy));
      } else {
        identifier(copy.threadId); digest(copy.packageDigest); key = `thread/${copy.tenantId}/${copy.threadId}`;
        legacy.push(Object.freeze(copy));
      }
      invariant(!seen.has(key) && !assignments.has(copy.assignmentId), 'MARKET_POLICY', 'Duplicate assignment authorization.');
      seen.add(key); assignments.add(copy.assignmentId);
    }
    this.approvals = Object.freeze(legacy); this.#runtimeApprovals = Object.freeze(dynamic);
    this.#packageFor = packageFor; this.#now = now; this.#runtime = runtime;
  }
  /** Only the separately authenticated operator handler calls this before the transactional binding. */
  approvalForBinding(scope: ThreadScope, deploymentId: string, approvalId: string): ApprovedAssignment {
    identifier(deploymentId); identifier(approvalId);
    const approval = this.#runtimeApprovals.find(item => item.tenantId === scope.tenantId && item.approvalId === approvalId);
    invariant(approval && this.#runtime && approval.expiresAt > this.#now(), 'MARKET_POLICY', 'No current runtime assignment authorization matches.');
    const deployment = this.#runtime.deploymentFor(scope);
    invariant(deployment.deploymentId === deploymentId && sameVersion(approval.deployment, deployment), 'MARKET_POLICY', 'Assignment approval differs from the exact thread deployment.');
    return { ...approval.deployment, tenantId: approval.tenantId, assignmentId: approval.assignmentId, approvalId: approval.approvalId, approvalDigest: approvalDigest(approval), expiresAt: approval.expiresAt };
  }
  #get(scope: MarketScope): Readonly<Grant> {
    const binding = this.#runtime?.bindingFor(scope);
    if (binding) {
      const approval = this.approvalForBinding(scope, binding.deploymentId, binding.approvalId);
      invariant(binding.tenantId === scope.tenantId && binding.threadId === scope.threadId && binding.assignmentId === scope.assignmentId &&
        approval.assignmentId === scope.assignmentId && approval.approvalDigest === binding.approvalDigest,
        'MARKET_POLICY', 'Durable assignment binding differs from the current authorization.');
      return this.#runtimeApprovals.find(item => item.tenantId === scope.tenantId && item.approvalId === binding.approvalId)!;
    }
    const result = this.approvals.find(item => item.tenantId === scope.tenantId && item.threadId === scope.threadId && item.assignmentId === scope.assignmentId);
    invariant(result && result.expiresAt > this.#now() && result.packageDigest === this.#packageFor(scope), 'MARKET_POLICY', 'No current assignment authorization matches this package.');
    return result;
  }
  allowedTools(scope: MarketScope): ReadonlySet<MarketTool> { return new Set(this.#get(scope).tools); }
  async approveOutput(context: MarketContext, kind: OutputKind, _value: unknown): Promise<void> {
    context.guard.signal.throwIfAborted(); await context.guard.assertActive();
    invariant(this.#get(context).outputKinds.includes(kind), 'MARKET_OUTPUT_DENIED', 'This assignment output is not authorized.');
    context.guard.signal.throwIfAborted(); await context.guard.assertActive();
  }
}
