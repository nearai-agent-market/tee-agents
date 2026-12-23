import type { Lease, OperationGuard } from '../core/contracts.ts';
import { invariant } from '../core/errors.ts';
import type { ControlStore } from '../control/store.ts';
import type { MarketScope } from '../market/types.ts';

export function assertGatewayLeaseActive(store: ControlStore, signal: AbortSignal, lease: Lease): void {
  signal.throwIfAborted(); store.assertWorkerBinding(lease);
  const thread = store.assertLease(lease);
  invariant(store.workerStatus(lease.workerId) === 'leased' && ['active', 'checkpointing'].includes(thread.status), 'WORKER_QUARANTINED', 'Worker admission is closed.');
}

/** Token expiry fences new requests; admitted work is fenced by its exact renewed lease. */
export function admitGatewayCapability(options: {
  store: ControlStore; signal: AbortSignal; token: string; purpose: 'inference' | 'market';
  authorizeAssignment(scope: MarketScope): void;
}): { lease: Lease; assignmentId?: string; guard: OperationGuard } {
  const { store, signal, purpose } = options;
  signal.throwIfAborted();
  const authorized = store.authenticateCapability(options.token, purpose);
  assertGatewayLeaseActive(store, signal, authorized.lease);
  const lease = { ...authorized.lease }, assignmentId = authorized.assignmentId;
  const checkAssignment = () => {
    invariant(assignmentId && store.assignmentFor(lease) === assignmentId, 'MARKET_SCOPE', 'Market requires its assigned thread.');
    options.authorizeAssignment({ tenantId: lease.tenantId, threadId: lease.threadId, assignmentId });
  };
  if (purpose === 'market') checkAssignment();
  const guard: OperationGuard = { signal, assertActive: async () => {
    assertGatewayLeaseActive(store, signal, lease);
    if (purpose === 'market') checkAssignment();
  } };
  return { lease, ...(assignmentId === undefined ? {} : { assignmentId }), guard };
}
