import { isCount, isDigest, isId, manifestDigest, validateManifest } from './manifest.ts';
import type { ActivityObservation, BenchmarkObserver, BenchmarkResult, Evidence, ObservedRun, Scope, SessionObservation, WorkObservation } from './types.ts';

const sameScope = (a: Scope, b: Scope) => a.tenantId === b.tenantId && a.threadId === b.threadId && a.assignmentId === b.assignmentId;
const scopeValid = (s: Scope) => isId(s.tenantId) && isId(s.threadId) && isId(s.assignmentId);
function p95(values: number[]): number | null { return values.length ? [...values].sort((a, b) => a - b)[Math.ceil(values.length * .95) - 1]! : null; }
function boundedArrays(run: ObservedRun): void {
  for (const array of [run.stages, run.sessions, run.workers, run.work, run.reports, run.checkpoints, run.restores, run.allocations, run.gates, run.resources.sessions]) {
    if (!Array.isArray(array) || array.length > 100_000) throw new Error('Invalid bounded evidence');
  }
  if (run.sessions.length > 50 || run.workers.length > 1000 || run.stages.length > 5 || run.restores.length > 1000) throw new Error('Invalid evidence size');
  let samples = 0;
  for (const session of run.sessions) {
    if (!Array.isArray(session.samples) || !Array.isArray(session.progressRefs)) throw new Error('Invalid session evidence');
    samples += session.samples.length;
    if (samples > 500_000 || session.progressRefs.length > 100_000) throw new Error('Too much evidence');
  }
}

/** A benchmark verdict, not a blanket release/TEE claim. Only a privileged live observer can supply evidence. */
export async function evaluateBenchmark(observer: BenchmarkObserver, runId: string): Promise<BenchmarkResult> {
  const result: BenchmarkResult = { schema: 'tee-agents/benchmark-result/v1', runId: isId(runId) ? runId : 'invalid', status: 'failed', failures: [] };
  if (!isId(runId) || observer.mode !== 'live') { result.failures.push('LIVE_OBSERVER_REQUIRED'); return result; }
  const failures = new Set<string>(); const check = (condition: unknown, code: string): boolean => { if (!condition) failures.add(code); return Boolean(condition); };
  try {
    const freeze = await observer.readFreeze(runId); const manifest = validateManifest(freeze.manifest);
    result.manifestDigest = manifestDigest(manifest);
    check(manifest.runId === runId && freeze.digest === result.manifestDigest && isId(freeze.authorityRef) && isCount(freeze.frozenAt), 'MANIFEST_FREEZE_INVALID');
    const run = await observer.readRun(runId); boundedArrays(run);
    // The adapter must independently authenticate every reference and its content before numerical evaluation.
    await observer.verifyAuthority(freeze, run);
    check(run.runId === runId && run.manifestDigest === freeze.digest && isCount(run.startedAt) && isCount(run.endedAt) && run.startedAt > freeze.frozenAt && run.endedAt > run.startedAt, 'RUN_BINDING_INVALID');
    check(run.endedAt - run.startedAt <= manifest.completionDeadlineMs && run.termination === 'completed', 'RUN_ABORTED_OR_DEADLINE');
    const withinRun = (time: unknown): time is number => isCount(time) && time >= run.startedAt && time <= run.endedAt;
    const records: Evidence[] = [...run.stages, ...run.workers, ...run.work, ...run.reports, ...run.checkpoints, ...run.restores, ...run.allocations, ...run.gates, run.resources];
    const references = new Set<string>();
    for (const record of records) {
      check(record.origin === 'live' && isId(record.ref), 'LIVE_EVIDENCE_REQUIRED');
      check(!references.has(record.ref), 'DUPLICATE_EVIDENCE_REFERENCE'); references.add(record.ref);
    }
    const workers = new Map(run.workers.map(w => [w.ref, w])); const work = new Map(run.work.map(w => [w.ref, w]));
    const sessions = new Map(run.sessions.map(s => [s.threadId, s])); const reports = new Map(run.reports.map(r => [r.ref, r]));
    const checkpoints = new Map(run.checkpoints.map(c => [c.ref, c]));
    check(run.sessions.length === 50 && sessions.size === 50 && new Set(run.sessions.map(s => s.assignmentId)).size === 50, 'FIFTY_DISTINCT_ASSIGNMENTS_REQUIRED');
    check(new Set(run.workers.map(w => w.workerId)).size === run.workers.length && new Set(run.workers.map(w => w.cvmId)).size === run.workers.length, 'WORKER_CVM_REUSE');
    for (const worker of run.workers) {
      check(scopeValid(worker) && worker.source === 'phala-admission' && worker.provider === 'phala' && isId(worker.workerId) && isId(worker.cvmId) && isCount(worker.generation) && worker.generation > 0, 'PHALA_WORKER_REQUIRED');
      check(worker.packageDigest === manifest.packageDigest && worker.imageDigest === manifest.imageDigest && worker.runtimeVersion === manifest.runtimeVersion && worker.phalaPolicyDigest === manifest.phalaPolicyDigest, 'WORKER_POLICY_MISMATCH');
      check(isCount(worker.admittedAt) && worker.admittedAt <= worker.leaseStartedAt && withinRun(worker.leaseStartedAt) && withinRun(worker.leaseEndedAt) && worker.leaseEndedAt >= worker.leaseStartedAt, 'LEASE_INTERVAL_INVALID');
      if (worker.destroyedAt !== undefined) check(withinRun(worker.destroyedAt) && worker.destroyedAt >= worker.leaseEndedAt, 'WORKER_DESTRUCTION_INVALID');
      const session = sessions.get(worker.threadId); check(session && sameScope(session, worker), 'WORKER_SCOPE_MISMATCH');
    }
    for (const session of run.sessions) {
      const owned = run.workers.filter(w => sameScope(w, session)).sort((a, b) => a.leaseStartedAt - b.leaseStartedAt);
      for (let i = 1; i < owned.length; i++) check(owned[i - 1]!.leaseEndedAt <= owned[i]!.leaseStartedAt, 'OVERLAPPING_THREAD_LEASES');
    }
    for (const item of run.work) {
      const worker = workers.get(item.workerRef);
      check(worker && sameScope(worker, item) && withinRun(item.startedAt) && withinRun(item.endedAt) && item.endedAt >= item.startedAt && item.startedAt >= worker.leaseStartedAt && item.endedAt <= worker.leaseEndedAt, 'WORK_SCOPE_OR_TIME_INVALID');
      check(item.outcome === 'succeeded' || item.outcome === 'failed', 'WORK_OUTCOME_INVALID');
      if (item.kind === 'inference') {
        check(item.source === 'near-verifier' && item.modelId === manifest.modelId && item.modelPolicyDigest === manifest.modelPolicyDigest && isCount(item.inputTokens) && isCount(item.outputTokens), 'NEAR_MODEL_OR_USAGE_INVALID');
        if (item.outcome === 'succeeded') {
          check(item.verification === 'provider_tee' && isId(item.verificationRef) && withinRun(item.verifiedAt) && item.verifiedAt >= item.endedAt && withinRun(item.releasedAt) && item.releasedAt >= item.verifiedAt, 'VERIFIED_INFERENCE_REQUIRED');
          check(worker && isCount(item.verifiedAt) && item.verifiedAt >= worker.leaseStartedAt && item.verifiedAt < worker.leaseEndedAt && isCount(item.releasedAt) && item.releasedAt >= worker.leaseStartedAt && item.releasedAt < worker.leaseEndedAt, 'INFERENCE_LEASE_FENCE_REQUIRED');
        }
        else check(item.releasedAt === undefined, 'FAILED_INFERENCE_RELEASED_OUTPUT');
      } else check(item.kind === 'tool' && item.source === 'runtime-observer' && ['files', 'shell', 'browser-local', 'market-mcp'].includes(item.toolClass ?? ''), 'OBSERVED_TOOL_REQUIRED');
    }
    const activeSample = (session: SessionObservation, sample: ActivityObservation): boolean => {
      const item = sample.workRef ? work.get(sample.workRef) : undefined; const worker = workers.get(sample.workerRef);
      return Boolean(item && worker && (sample.state === 'inference' || sample.state === 'tool') && item.kind === sample.state && item.workerRef === sample.workerRef
        && sameScope(item, session) && sameScope(worker, session) && item.outcome === 'succeeded' && sample.at >= item.startedAt && sample.at <= item.endedAt);
    };
    for (const session of run.sessions) {
      check(scopeValid(session) && manifest.fixtureIds.includes(session.fixtureId), 'SESSION_FIXTURE_OR_SCOPE_INVALID');
      let previous = -1;
      for (const sample of session.samples) {
        check(withinRun(sample.at) && sample.at > previous && workers.has(sample.workerRef), 'OBSERVATION_TIME_INVALID'); previous = sample.at;
        check(['inference', 'tool', 'idle', 'ready', 'queued', 'sleeping', 'retry-backoff', 'provider-admission-blocked'].includes(sample.state), 'OBSERVATION_STATE_INVALID');
        if (sample.state === 'inference' || sample.state === 'tool') check(activeSample(session, sample), 'ACTIVE_WORK_REFERENCE_INVALID');
      }
      check(new Set(session.progressRefs).size === session.progressRefs.length && session.progressRefs.every(ref => { const p = work.get(ref); return p && p.outcome === 'succeeded' && sameScope(p, session); }), 'PROGRESS_REFERENCE_INVALID');
    }
    function activeCoverage(session: SessionObservation, start: number, end: number): boolean {
      if (!withinRun(start) || !withinRun(end) || end < start || end - start > manifest.completionDeadlineMs) return false;
      let first = -1; let last = -1;
      for (let i = 0; i < session.samples.length; i++) {
        if (session.samples[i]!.at <= start) first = i;
        if (session.samples[i]!.at >= end) { last = i; break; }
      }
      if (first < 0 || last < first || start - session.samples[first]!.at > manifest.observationWindowMs || session.samples[last]!.at - end > manifest.observationWindowMs) return false;
      for (let i = first; i <= last; i++) {
        if (!activeSample(session, session.samples[i]!)) return false;
        if (i > first && session.samples[i]!.at - session.samples[i - 1]!.at > manifest.observationWindowMs) return false;
      }
      return true;
    }
    function progressCoverage(session: SessionObservation, start: number, end: number): boolean {
      if (!withinRun(start) || !withinRun(end) || end < start || end - start > manifest.completionDeadlineMs) return false;
      const times = session.progressRefs.map(ref => work.get(ref)!).filter(Boolean).map(p => p.kind === 'inference' ? p.verifiedAt! : p.endedAt).sort((a, b) => a - b);
      let next = 0;
      for (let cursor = start; cursor < end; cursor += manifest.progressWindowMs) {
        while (next < times.length && times[next]! <= cursor) next++;
        if (next === times.length || times[next]! > Math.min(end, cursor + manifest.progressWindowMs)) return false;
      }
      return true;
    }
    check(run.stages.length === 5 && JSON.stringify(run.stages.map(s => s.target)) === JSON.stringify(manifest.stages), 'ORDERED_RAMP_REQUIRED');
    let previousEnd = run.startedAt; let commonActiveMs = 0;
    const cohort = run.stages.find(stage => stage.target === 50);
    for (const stage of run.stages) {
      check(stage.source === 'benchmark-observer' && withinRun(stage.startedAt) && withinRun(stage.endedAt) && stage.startedAt >= previousEnd && stage.endedAt > stage.startedAt, 'RAMP_TIMING_INVALID'); previousEnd = stage.endedAt;
      check(stage.threadIds.length === stage.target && new Set(stage.threadIds).size === stage.target && stage.threadIds.every(id => sessions.has(id)), 'RAMP_PARTICIPANTS_INVALID');
      const minimum = stage.target === 50 ? manifest.commonActiveMs : manifest.progressWindowMs;
      check(stage.endedAt - stage.startedAt >= minimum, 'RAMP_DURATION_TOO_SHORT');
      const participants = stage.threadIds.map(id => sessions.get(id)).filter((s): s is SessionObservation => Boolean(s));
      const active = participants.length === stage.target && participants.every(s => activeCoverage(s, stage.startedAt, stage.endedAt));
      check(active, 'COMMON_ACTIVE_OBSERVATIONS_REQUIRED');
      check(run.sessions.filter(s => !stage.threadIds.includes(s.threadId)).every(s => !s.samples.some(sample => sample.at >= stage.startedAt && sample.at < stage.endedAt && activeSample(s, sample))), 'RAMP_CONCURRENCY_EXCEEDED');
      check(participants.every(s => progressCoverage(s, stage.startedAt, stage.endedAt)), 'WINDOW_PROGRESS_REQUIRED');
      const workerRefs = participants.map(s => s.samples.find(x => x.at >= stage.startedAt)?.workerRef);
      check(new Set(workerRefs).size === stage.target, 'EXCLUSIVE_CONCURRENT_WORKERS_REQUIRED');
      if (stage.target === 50 && active) commonActiveMs = stage.endedAt - stage.startedAt;
    }
    for (const report of run.reports) check(report.source === 'fixture-validator' && scopeValid(report) && report.verdict === 'passed' && report.packageDigest === manifest.packageDigest && report.fixtureSetDigest === manifest.fixtureSetDigest && report.rubricDigest === manifest.rubricDigest && isDigest(report.reportDigest) && isCount(report.bytes) && report.bytes > 0 && report.bytes <= manifest.limits.reportBytesPerSession && withinRun(report.validatedAt), 'REPORT_VALIDATION_REQUIRED');
    for (const checkpoint of run.checkpoints) {
      const worker = workers.get(checkpoint.workerRef);
      check(worker && sameScope(worker, checkpoint) && checkpoint.source === 'checkpoint-store' && checkpoint.packageDigest === manifest.packageDigest && checkpoint.imageDigest === manifest.imageDigest && checkpoint.runtimeVersion === manifest.runtimeVersion && [checkpoint.digest, checkpoint.filesDigest, checkpoint.conversationDigest].every(isDigest) && isCount(checkpoint.bytes) && checkpoint.bytes > 0 && checkpoint.bytes <= manifest.limits.checkpointBytesPerSession && withinRun(checkpoint.committedAt) && checkpoint.committedAt >= worker.leaseStartedAt && checkpoint.committedAt <= worker.leaseEndedAt, 'COMMITTED_CHECKPOINT_REQUIRED');
    }
    for (const session of run.sessions) {
      const report = reports.get(session.reportRef); const checkpoint = checkpoints.get(session.checkpointRef);
      check(report && checkpoint && sameScope(report, session) && sameScope(checkpoint, session) && report.validatedAt >= (cohort?.endedAt ?? Infinity) && checkpoint.committedAt >= report.validatedAt, 'SESSION_COMPLETION_REQUIRED');
      check(run.work.some(item => item.kind === 'inference' && item.outcome === 'succeeded' && sameScope(item, session)), 'SESSION_VERIFIED_INFERENCE_REQUIRED');
    }
    check(run.restores.length >= 10 && new Set(run.restores.map(r => r.threadId)).size >= 10, 'TEN_DISTINCT_RESTORES_REQUIRED');
    for (const restore of run.restores) {
      const oldWorker = workers.get(restore.oldWorkerRef); const newWorker = workers.get(restore.newWorkerRef); const cp = checkpoints.get(restore.checkpointRef); const continuation = work.get(restore.continuationWorkRef);
      check(restore.source === 'recovery-observer' && oldWorker && newWorker && cp && continuation && sameScope(oldWorker, restore) && sameScope(newWorker, restore) && sameScope(cp, restore) && sameScope(continuation, restore), 'RESTORE_SCOPE_INVALID');
      check(oldWorker && newWorker && oldWorker.workerId !== newWorker.workerId && oldWorker.cvmId !== newWorker.cvmId && newWorker.generation > oldWorker.generation && oldWorker.destroyedAt !== undefined && oldWorker.destroyedAt <= newWorker.leaseStartedAt, 'FRESH_WORKER_RESTORE_REQUIRED');
      check(cp && newWorker && cp.workerRef === restore.oldWorkerRef && withinRun(restore.startedAt) && withinRun(restore.readyAt) && withinRun(restore.completedAt) && restore.startedAt >= (cohort?.endedAt ?? Infinity) && cp.committedAt <= restore.startedAt && restore.readyAt >= restore.startedAt && restore.readyAt >= newWorker.leaseStartedAt && restore.completedAt >= restore.readyAt && restore.completedAt <= newWorker.leaseEndedAt && restore.restoredFilesDigest === cp.filesDigest && restore.restoredConversationDigest === cp.conversationDigest, 'RESTORE_CONTINUITY_INVALID');
      check(continuation && continuation.workerRef === restore.newWorkerRef && continuation.outcome === 'succeeded' && continuation.startedAt >= restore.readyAt && continuation.endedAt <= restore.completedAt && isId(restore.continuationValidationRef), 'CONTINUED_CONVERSATION_REQUIRED');
      const activePeers = run.sessions.filter(s => s.threadId !== restore.threadId && activeCoverage(s, restore.startedAt, restore.completedAt) && progressCoverage(s, restore.startedAt, restore.completedAt));
      check(activePeers.length >= manifest.recoveryMinimumActivePeers, 'RESTORE_ACTIVE_PEERS_REQUIRED');
      const session = sessions.get(restore.threadId); const finalCp = session ? checkpoints.get(session.checkpointRef) : undefined;
      check(finalCp && finalCp.workerRef === restore.newWorkerRef && finalCp.committedAt >= restore.completedAt, 'RESTORE_FINAL_CHECKPOINT_REQUIRED');
    }
    const warm: number[] = []; const additionalWarm: number[] = []; const cold: number[] = []; const admission: number[] = []; const firstWork: number[] = []; const warmThreads = new Set<string>(); const warmCohortRequests: number[] = [];
    check(run.allocations.length === run.workers.length && new Set(run.allocations.map(a => a.workerRef)).size === run.workers.length && run.workers.every(w => run.allocations.some(a => a.workerRef === w.ref)), 'UNIQUE_ALLOCATION_EVIDENCE_REQUIRED');
    for (const allocation of run.allocations) {
      const worker = workers.get(allocation.workerRef);
      check(worker && allocation.source === 'control-observer' && allocation.threadId === worker.threadId && [allocation.requestedAt, allocation.admittedAt, allocation.leaseCommittedAt, allocation.commandUsableAt].every(withinRun) && allocation.requestedAt <= allocation.admittedAt && allocation.admittedAt <= allocation.leaseCommittedAt && allocation.leaseCommittedAt <= allocation.commandUsableAt && allocation.leaseCommittedAt === worker.leaseStartedAt, 'ALLOCATION_TIME_INVALID');
      check(withinRun(allocation.firstUsefulWorkAt) && allocation.firstUsefulWorkAt >= allocation.commandUsableAt, 'FIRST_USEFUL_WORK_TIME_REQUIRED');
      check(allocation.firstUsefulWorkAt === Math.min(...run.work.filter(w => w.workerRef === allocation.workerRef && w.outcome === 'succeeded').map(w => w.startedAt)), 'FIRST_USEFUL_WORK_EVIDENCE_REQUIRED');
      admission.push(allocation.admittedAt - allocation.requestedAt);
      if (allocation.firstUsefulWorkAt !== undefined) firstWork.push(allocation.firstUsefulWorkAt - allocation.requestedAt);
      if (allocation.mode === 'warm') {
        const eligible = worker && isId(allocation.eligiblePoolRef) && Array.isArray(allocation.eligibleWorkerIds) && allocation.eligibleWorkerIds.includes(worker.workerId) && isCount(worker.admittedAt) && worker.admittedAt <= allocation.requestedAt && isCount(allocation.eligibleSince) && worker.admittedAt <= allocation.eligibleSince && allocation.eligibleSince <= allocation.requestedAt;
        check(eligible, 'WARM_ELIGIBILITY_EVIDENCE_REQUIRED');
        if (eligible) {
          const latency = allocation.commandUsableAt - allocation.requestedAt;
          if (allocation.commandUsableAt <= (cohort?.startedAt ?? -1)) {
            warm.push(latency); warmThreads.add(allocation.threadId); warmCohortRequests.push(allocation.requestedAt);
          } else additionalWarm.push(latency);
        }
      } else { check(allocation.mode === 'cold', 'ALLOCATION_KIND_INVALID'); cold.push(allocation.commandUsableAt - allocation.requestedAt); }
    }
    const warmP95 = p95(warm);
    check(warm.length === 50 && run.sessions.every(s => warmThreads.has(s.threadId)) && warmP95 !== null && warmP95 < 5000, 'WARM_P95_TARGET_FAILED');
    check(warmCohortRequests.length === 50 && Math.max(...warmCohortRequests) - Math.min(...warmCohortRequests) <= manifest.warmRequestWindowMs, 'WARM_CONCURRENT_COHORT_REQUIRED');
    const resources = run.resources;
    check(resources.source === 'resource-observer' && isCount(resources.observedAt) && resources.observedAt >= run.endedAt && resources.observedAt <= run.endedAt + manifest.observationWindowMs && resources.currency === manifest.budget.currency && isCount(resources.totalCostMicros) && resources.totalCostMicros < manifest.budget.maximumMicros, 'BUDGET_EVIDENCE_OR_LIMIT');
    check(isCount(resources.peakLiveCvms) && resources.peakLiveCvms >= 50 && resources.peakLiveCvms <= manifest.limits.peakLiveCvms, 'CVM_RESOURCE_LIMIT');
    check(resources.sessions.length === 50 && new Set(resources.sessions.map(r => r.threadId)).size === 50, 'SESSION_RESOURCE_EVIDENCE_REQUIRED');
    for (const usage of resources.sessions) {
      const session = sessions.get(usage.threadId); const inference = run.work.filter(w => w.threadId === usage.threadId && w.kind === 'inference');
      check(session && [usage.inputTokens, usage.outputTokens, usage.inferenceRequests, usage.cpuMs, usage.peakResidentBytes, usage.storageBytes].every(isCount), 'SESSION_RESOURCE_EVIDENCE_REQUIRED');
      check(usage.inputTokens === inference.reduce((sum, w) => sum + (w.inputTokens ?? 0), 0) && usage.outputTokens === inference.reduce((sum, w) => sum + (w.outputTokens ?? 0), 0) && usage.inferenceRequests === inference.length, 'USAGE_RECONCILIATION_REQUIRED');
      check(usage.inputTokens <= manifest.limits.inputTokensPerSession && usage.outputTokens <= manifest.limits.outputTokensPerSession && usage.inferenceRequests <= manifest.limits.inferenceRequestsPerSession && usage.cpuMs <= manifest.limits.cpuMsPerSession && usage.peakResidentBytes <= manifest.limits.residentBytesPerSession && usage.storageBytes <= manifest.limits.storageBytesPerSession, 'SESSION_RESOURCE_LIMIT');
    }
    for (const gate of ['portable-workload', 'mcp-only-isolation', 'fixture-no-artificial-wait']) {
      const matches = run.gates.filter(g => g.gate === gate);
      check(matches.length === 1 && matches[0]!.source === 'release-validator' && matches[0]!.outcome === 'passed' && matches[0]!.packageDigest === manifest.packageDigest && matches[0]!.networkPolicyDigest === manifest.networkPolicyDigest && matches[0]!.fixtureSetDigest === manifest.fixtureSetDigest, 'INDEPENDENT_RELEASE_GATE_REQUIRED');
    }
    result.metrics = { participants: run.sessions.length, commonActiveMs, restoredThreads: new Set(run.restores.map(r => r.threadId)).size,
      warmAllocations: warm.length, warmP95Ms: warmP95, additionalWarmAllocations: additionalWarm.length, additionalWarmP95Ms: p95(additionalWarm),
      coldAllocations: cold.length, coldP95Ms: p95(cold), admissionP95Ms: p95(admission),
      restoreP95Ms: p95(run.restores.map(r => r.readyAt - r.startedAt)), firstWorkP95Ms: p95(firstWork), totalCostMicros: resources.totalCostMicros };
  } catch { failures.add('AUTHORITATIVE_EVIDENCE_UNAVAILABLE_OR_INVALID'); }
  result.failures = [...failures].sort(); result.status = result.failures.length === 0 ? 'passed' : 'failed'; return result;
}
