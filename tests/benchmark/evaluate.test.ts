import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateBenchmark } from '../../src/benchmark/evaluate.ts';
import { freezeManifest, manifestDigest, validateManifest } from '../../src/benchmark/manifest.ts';
import { digest, fixture, fixtureManifest, START } from './fixtures.ts';

test('unit authority-shaped fixture satisfies arithmetic; no live readiness result is produced', async () => {
  const f = fixture(); const result = await evaluateBenchmark(f.observer, f.manifest.runId);
  assert.deepEqual(result.failures, []); assert.equal(result.status, 'passed'); assert.equal(f.authorityChecks(), 1);
  assert.deepEqual(result.metrics, { participants: 50, commonActiveMs: 600_000, restoredThreads: 10, warmAllocations: 50, warmP95Ms: 2000,
    additionalWarmAllocations: 0, additionalWarmP95Ms: null,
    coldAllocations: 10, coldP95Ms: 11_000, admissionP95Ms: 5000, restoreP95Ms: 11_000, firstWorkP95Ms: 250_000, totalCostMicros: 1000 });
});

test('synthetic adapters and failed independent authentication never pass', async () => {
  const f = fixture();
  assert.deepEqual((await evaluateBenchmark({ ...f.observer, mode: 'synthetic' }, f.manifest.runId)).failures, ['LIVE_OBSERVER_REQUIRED']);
  assert.equal(f.authorityChecks(), 0);
  assert.deepEqual((await evaluateBenchmark({ ...f.observer, verifyAuthority: async () => { throw new Error('private upstream details'); } }, f.manifest.runId)).failures, ['AUTHORITATIVE_EVIDENCE_UNAVAILABLE_OR_INVALID']);
});

const cases: [string, (f: ReturnType<typeof fixture>) => void, string][] = [
  ['modified manifest', f => { f.freeze.manifest.progressWindowMs = 50_000; }, 'MANIFEST_FREEZE_INVALID'],
  ['freeze after start', f => { f.freeze.frozenAt = START + 1; }, 'RUN_BINDING_INVALID'],
  ['wrong run digest', f => { f.run.manifestDigest = digest('0'); }, 'RUN_BINDING_INVALID'],
  ['local source', f => { f.run.workers[0]!.origin = 'local'; }, 'LIVE_EVIDENCE_REQUIRED'],
  ['49 sessions', f => { f.run.sessions.pop(); }, 'FIFTY_DISTINCT_ASSIGNMENTS_REQUIRED'],
  ['reused assignment', f => { f.run.sessions[1]!.assignmentId = f.run.sessions[0]!.assignmentId; }, 'FIFTY_DISTINCT_ASSIGNMENTS_REQUIRED'],
  ['reused CVM', f => { f.run.workers[1]!.cvmId = f.run.workers[0]!.cvmId; }, 'WORKER_CVM_REUSE'],
  ['wrong package', f => { f.run.workers[0]!.packageDigest = digest('0'); }, 'WORKER_POLICY_MISMATCH'],
  ['ready is not active', f => { f.run.sessions[49]!.samples[1]!.state = 'ready'; }, 'COMMON_ACTIVE_OBSERVATIONS_REQUIRED'],
  ['sleep is not active', f => { f.run.sessions[49]!.samples[1]!.state = 'sleeping'; }, 'COMMON_ACTIVE_OBSERVATIONS_REQUIRED'],
  ['admission blocking is not active', f => { f.run.sessions[49]!.samples[1]!.state = 'provider-admission-blocked'; }, 'COMMON_ACTIVE_OBSERVATIONS_REQUIRED'],
  ['missing sample interval', f => { f.run.sessions[49]!.samples.splice(2, 1); }, 'COMMON_ACTIVE_OBSERVATIONS_REQUIRED'],
  ['active label without actual work', f => { f.run.sessions[49]!.samples[1]!.workRef = 'unknown'; }, 'ACTIVE_WORK_REFERENCE_INVALID'],
  ['no window progress', f => { f.run.sessions[49]!.progressRefs = []; }, 'WINDOW_PROGRESS_REQUIRED'],
  ['wrong model', f => { f.run.work.find(w => w.kind === 'inference')!.modelId = 'other-model'; }, 'NEAR_MODEL_OR_USAGE_INVALID'],
  ['missing verified receipt', f => { delete f.run.work.find(w => w.kind === 'inference')!.verificationRef; }, 'VERIFIED_INFERENCE_REQUIRED'],
  ['early output release', f => { const w = f.run.work.find(w => w.kind === 'inference')!; w.releasedAt = w.endedAt; }, 'VERIFIED_INFERENCE_REQUIRED'],
  ['inference release after lease end and destruction', f => { f.run.work.find(w => w.ref === 'inference-0')!.releasedAt = START + 900_000; }, 'INFERENCE_LEASE_FENCE_REQUIRED'],
  ['inference verification after lease end', f => { const w = f.run.work.find(w => w.ref === 'inference-0')!; w.verifiedAt = START + 900_000; w.releasedAt = START + 900_001; }, 'INFERENCE_LEASE_FENCE_REQUIRED'],
  ['inference release at lease fence', f => { f.run.work.find(w => w.ref === 'inference-0')!.releasedAt = START + 860_000; }, 'INFERENCE_LEASE_FENCE_REQUIRED'],
  ['inference verification at lease fence', f => { const w = f.run.work.find(w => w.ref === 'inference-0')!; w.verifiedAt = START + 860_000; w.releasedAt = START + 860_000; }, 'INFERENCE_LEASE_FENCE_REQUIRED'],
  ['short overlap', f => { f.run.stages[4]!.endedAt -= 10_000; }, 'RAMP_DURATION_TOO_SHORT'],
  ['skipped ramp', f => { f.run.stages.splice(1, 1); }, 'ORDERED_RAMP_REQUIRED'],
  ['unvalidated report', f => { f.run.reports[0]!.verdict = 'failed'; }, 'REPORT_VALIDATION_REQUIRED'],
  ['wrong report rubric', f => { f.run.reports[0]!.rubricDigest = digest('0'); }, 'REPORT_VALIDATION_REQUIRED'],
  ['absent final checkpoint', f => { f.run.sessions[0]!.checkpointRef = 'missing'; }, 'SESSION_COMPLETION_REQUIRED'],
  ['only nine restores', f => { f.run.restores.pop(); }, 'TEN_DISTINCT_RESTORES_REQUIRED'],
  ['same restore worker', f => { f.run.restores[0]!.newWorkerRef = f.run.restores[0]!.oldWorkerRef; }, 'FRESH_WORKER_RESTORE_REQUIRED'],
  ['file continuity mismatch', f => { f.run.restores[0]!.restoredFilesDigest = digest('0'); }, 'RESTORE_CONTINUITY_INVALID'],
  ['conversation continuity mismatch', f => { f.run.restores[0]!.restoredConversationDigest = digest('0'); }, 'RESTORE_CONTINUITY_INVALID'],
  ['restore peers idle', f => { f.run.sessions[49]!.samples.find(s => s.at === START + 880_000)!.state = 'idle'; }, 'RESTORE_ACTIVE_PEERS_REQUIRED'],
  ['unproven warm eligibility', f => { delete f.run.allocations[0]!.eligiblePoolRef; }, 'WARM_ELIGIBILITY_EVIDENCE_REQUIRED'],
  ['warm workers admitted after their requests', f => { for (const w of f.run.workers) if (w.generation === 1) w.admittedAt = START + 500; }, 'WARM_ELIGIBILITY_EVIDENCE_REQUIRED'],
  ['warm eligibility predates worker admission', f => { f.run.allocations[0]!.eligibleSince = START - 1000; }, 'WARM_ELIGIBILITY_EVIDENCE_REQUIRED'],
  ['insufficient warm cohort', f => { f.run.allocations[0]!.mode = 'cold'; }, 'WARM_P95_TARGET_FAILED'],
  ['duplicated allocation cannot dilute p95', f => { f.run.allocations.push({ ...f.run.allocations[0]!, ref: 'duplicate-allocation' }); }, 'UNIQUE_ALLOCATION_EVIDENCE_REQUIRED'],
  ['staggered warm cohort', f => { const a = f.run.allocations[0]!; a.requestedAt += 2000; a.admittedAt += 2000; a.leaseCommittedAt += 2000; a.commandUsableAt += 2000; }, 'WARM_CONCURRENT_COHORT_REQUIRED'],
  ['warm threshold is strict', f => { for (const a of f.run.allocations) if (a.mode === 'warm') a.commandUsableAt = a.requestedAt + 5000; }, 'WARM_P95_TARGET_FAILED'],
  ['budget reached', f => { f.run.resources.totalCostMicros = f.manifest.budget.maximumMicros; }, 'BUDGET_EVIDENCE_OR_LIMIT'],
  ['quota exceeded', f => { f.run.resources.sessions[0]!.storageBytes = f.manifest.limits.storageBytesPerSession + 1; }, 'SESSION_RESOURCE_LIMIT'],
  ['usage omits inference', f => { f.run.resources.sessions[0]!.inferenceRequests = 0; }, 'USAGE_RECONCILIATION_REQUIRED'],
  ['missing release isolation gate', f => { f.run.gates.splice(1, 1); }, 'INDEPENDENT_RELEASE_GATE_REQUIRED'],
  ['budget stop is not success', f => { f.run.termination = 'budget'; }, 'RUN_ABORTED_OR_DEADLINE'],
];
for (const [name, mutate, expected] of cases) test(`rejects ${name}`, async () => {
  const f = fixture(); mutate(f); const result = await evaluateBenchmark(f.observer, f.manifest.runId);
  assert.equal(result.status, 'failed'); assert.ok(result.failures.includes(expected), JSON.stringify(result));
});

test('warm admission and eligibility at the request instant remain valid', async () => {
  const f = fixture();
  for (const worker of f.run.workers) if (worker.generation === 1) worker.admittedAt = START;
  for (const allocation of f.run.allocations) if (allocation.mode === 'warm') allocation.eligibleSince = START;
  const result = await evaluateBenchmark(f.observer, f.manifest.runId);
  assert.equal(result.status, 'passed'); assert.deepEqual(result.failures, []);
});

test('inference verified and released immediately before its lease fence remains valid', async () => {
  const f = fixture(); const w = f.run.work.find(item => item.ref === 'inference-0')!;
  w.verifiedAt = START + 859_998; w.releasedAt = START + 859_999;
  const result = await evaluateBenchmark(f.observer, f.manifest.runId);
  assert.equal(result.status, 'passed'); assert.deepEqual(result.failures, []);
});

test('fast warm restores cannot dilute the fixed concurrent cohort p95', async () => {
  const f = fixture();
  const cohort = f.run.allocations.filter(a => a.mode === 'warm');
  for (const a of cohort.slice(0, 3)) a.commandUsableAt = a.requestedAt + 6000;
  const initial = await evaluateBenchmark(f.observer, f.manifest.runId);
  assert.equal(initial.status, 'failed'); assert.equal(initial.metrics?.warmP95Ms, 6000);
  for (const a of f.run.allocations.filter(a => a.mode === 'cold')) {
    const worker = f.run.workers.find(w => w.ref === a.workerRef)!;
    a.mode = 'warm'; a.requestedAt = worker.admittedAt; a.admittedAt = worker.admittedAt;
    a.eligibleSince = worker.admittedAt; a.eligibleWorkerIds = [worker.workerId]; a.eligiblePoolRef = `restore-pool-${worker.ref}`;
  }
  const result = await evaluateBenchmark(f.observer, f.manifest.runId);
  assert.equal(result.status, 'failed'); assert.deepEqual(result.failures, ['WARM_P95_TARGET_FAILED']);
  assert.equal(result.metrics?.warmAllocations, 50); assert.equal(result.metrics?.warmP95Ms, 6000);
  assert.equal(result.metrics?.additionalWarmAllocations, 10); assert.equal(result.metrics?.additionalWarmP95Ms, 2000);
  assert.equal(result.metrics?.coldAllocations, 0);
});

test('malformed snapshots fail without leaking observer error details', async () => {
  const f = fixture();
  const result = await evaluateBenchmark({ ...f.observer, readRun: async () => null as never }, f.manifest.runId);
  assert.equal(result.status, 'failed'); assert.deepEqual(result.failures, ['AUTHORITATIVE_EVIDENCE_UNAVAILABLE_OR_INVALID']);
});
test('freeze validates every field and creates canonical immutable content identity', async () => {
  const value = fixtureManifest();
  const reordered = Object.fromEntries(Object.entries(value).reverse());
  assert.equal(manifestDigest(value), manifestDigest(validateManifest(reordered)));
  const freeze = await freezeManifest(value, { freeze: async (_manifest, hash) => { assert.equal(hash, manifestDigest(value)); return { frozenAt: START - 1, authorityRef: 'durable-record' }; } });
  value.modelId = 'changed'; assert.notEqual(freeze.manifest.modelId, value.modelId);
  assert.throws(() => { freeze.manifest.modelId = 'adapter-mutation'; }, TypeError);
  assert.throws(() => { freeze.manifest.limits.peakLiveCvms = 1000; }, TypeError);
  for (const bad of [{ ...value, extra: true }, { ...value, packageDigest: 'unset' }, { ...value, commonActiveMs: 599_999 }, { ...value, budget: { currency: 'USD', maximumMicros: 0 } }, { ...value, observationWindowMs: 10_001 }]) assert.throws(() => validateManifest(bad), /manifest/);
});
