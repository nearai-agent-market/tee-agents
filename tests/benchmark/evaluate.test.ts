import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateBenchmark } from '../../src/benchmark/evaluate.ts';
import { freezeManifest, manifestDigest, validateManifest } from '../../src/benchmark/manifest.ts';
import { digest, fixture, fixtureManifest, START } from './fixtures.ts';

test('unit authority-shaped fixture satisfies arithmetic; no live readiness result is produced', async () => {
  const f = fixture(); const result = await evaluateBenchmark(f.observer, f.manifest.runId);
  assert.deepEqual(result.failures, []); assert.equal(result.status, 'passed'); assert.equal(result.schema, 'tee-agents/benchmark-result/v2'); assert.equal(f.authorityChecks(), 1);
  assert.deepEqual(result.metrics, { participants: 50, commonActiveMs: 1000, restoredThreads: 1, warmAllocations: 50, warmP95Ms: 2000,
    additionalWarmAllocations: 0, additionalWarmP95Ms: null,
    coldAllocations: 1, coldP95Ms: 11_000, admissionP95Ms: 0, restoreP95Ms: 11_000, firstWorkP95Ms: 14_000, totalCostMicros: 1000 });
});

test('synthetic adapters and failed independent authentication never pass', async () => {
  const f = fixture();
  assert.deepEqual((await evaluateBenchmark({ ...f.observer, mode: 'synthetic' }, f.manifest.runId)).failures, ['LIVE_OBSERVER_REQUIRED']);
  assert.equal(f.authorityChecks(), 0);
  assert.deepEqual((await evaluateBenchmark({ ...f.observer, verifyAuthority: async () => { throw new Error('private upstream details'); } }, f.manifest.runId)).failures, ['AUTHORITATIVE_EVIDENCE_UNAVAILABLE_OR_INVALID']);
});

const cases: [string, (f: ReturnType<typeof fixture>) => void, string][] = [
  ['modified manifest', f => { f.freeze.manifest.commonActiveMs = 2000; }, 'MANIFEST_FREEZE_INVALID'],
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
  ['wrong model', f => { f.run.work.find(w => w.kind === 'inference')!.modelId = 'other-model'; }, 'NEAR_MODEL_OR_USAGE_INVALID'],
  ['missing verified receipt', f => { delete f.run.work.find(w => w.kind === 'inference')!.verificationRef; }, 'VERIFIED_INFERENCE_REQUIRED'],
  ['early output release', f => { const w = f.run.work.find(w => w.kind === 'inference')!; w.releasedAt = w.endedAt; }, 'VERIFIED_INFERENCE_REQUIRED'],
  ['inference release after lease end and destruction', f => { f.run.work.find(w => w.ref === 'inference-0')!.releasedAt = START + 25_000; }, 'INFERENCE_LEASE_FENCE_REQUIRED'],
  ['inference verification after lease end', f => { const w = f.run.work.find(w => w.ref === 'inference-0')!; w.verifiedAt = START + 25_000; w.releasedAt = START + 25_001; }, 'INFERENCE_LEASE_FENCE_REQUIRED'],
  ['inference release at lease fence', f => { f.run.work.find(w => w.ref === 'inference-0')!.releasedAt = START + 20_000; }, 'INFERENCE_LEASE_FENCE_REQUIRED'],
  ['inference verification at lease fence', f => { const w = f.run.work.find(w => w.ref === 'inference-0')!; w.verifiedAt = START + 20_000; w.releasedAt = START + 20_000; }, 'INFERENCE_LEASE_FENCE_REQUIRED'],
  ['short overlap', f => { f.run.stages[4]!.endedAt -= 1; }, 'RAMP_DURATION_TOO_SHORT'],
  ['skipped ramp', f => { f.run.stages.splice(1, 1); }, 'ORDERED_RAMP_REQUIRED'],
  ['unvalidated report', f => { f.run.reports[0]!.verdict = 'failed'; }, 'REPORT_VALIDATION_REQUIRED'],
  ['wrong report rubric', f => { f.run.reports[0]!.rubricDigest = digest('0'); }, 'REPORT_VALIDATION_REQUIRED'],
  ['absent final checkpoint', f => { f.run.sessions[0]!.checkpointRef = 'missing'; }, 'SESSION_COMPLETION_REQUIRED'],
  ['missing restore', f => { f.run.restores.pop(); }, 'FRESH_SESSION_RESTORE_REQUIRED'],
  ['restore assignment mismatch', f => { f.run.restores[0]!.assignmentId = 'wrong-assignment'; }, 'RESTORE_SCOPE_INVALID'],
  ['same restore worker', f => { f.run.restores[0]!.newWorkerRef = f.run.restores[0]!.oldWorkerRef; }, 'FRESH_WORKER_RESTORE_REQUIRED'],
  ['file continuity mismatch', f => { f.run.restores[0]!.restoredFilesDigest = digest('0'); }, 'RESTORE_CONTINUITY_INVALID'],
  ['conversation continuity mismatch', f => { f.run.restores[0]!.restoredConversationDigest = digest('0'); }, 'RESTORE_CONTINUITY_INVALID'],
  ['continuation released after restore completes', f => { const w = f.run.work.find(w => w.ref === 'continuation-0')!; w.verifiedAt = START + 57_000; w.releasedAt = START + 57_001; }, 'CONTINUED_CONVERSATION_REQUIRED'],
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
  w.verifiedAt = START + 19_998; w.releasedAt = START + 19_999;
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
  assert.equal(result.metrics?.additionalWarmAllocations, 1); assert.equal(result.metrics?.additionalWarmP95Ms, 2000);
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
  for (const bad of [{ ...value, extra: true }, { ...value, packageDigest: 'unset' }, { ...value, commonActiveMs: 999 }, { ...value, budget: { currency: 'USD', maximumMicros: 0 } }, { ...value, observationWindowMs: 501 }]) assert.throws(() => validateManifest(bad), /manifest/);
});


test('one second of overlap can complete and verify after observation, followed by one restore while peers are idle', async () => {
  const f = fixture(); const cohort = f.run.stages[4]!; const restore = f.run.restores[0]!;
  assert.equal(cohort.endedAt - cohort.startedAt, 1000);
  for (const session of f.run.sessions) {
    const operation = f.run.work.find(w => w.ref === `inference-${session.threadId.slice('thread-'.length)}`)!;
    assert.ok(operation.startedAt < cohort.endedAt && operation.endedAt > cohort.endedAt);
    assert.ok(operation.verifiedAt! > cohort.endedAt);
    // Neither periodic completion records nor busy recovery peers are required.
    session.progressRefs = [];
  }
  assert.equal(f.run.restores.length, 1);
  assert.ok(f.run.work.filter(w => w.threadId !== restore.threadId).every(w => w.endedAt < restore.startedAt));
  const result = await evaluateBenchmark(f.observer, f.manifest.runId);
  assert.equal(result.status, 'passed'); assert.equal(result.metrics?.restoredThreads, 1);
});

test('successful verified inference can itself supply the complete short overlap', async () => {
  const f = fixture(); const session = f.run.sessions[49]!;
  const inference = f.run.work.find(w => w.ref === 'inference-49')!;
  inference.startedAt = f.run.stages[4]!.startedAt;
  for (const sample of session.samples) { sample.state = 'inference'; sample.workRef = inference.ref; }
  const result = await evaluateBenchmark(f.observer, f.manifest.runId);
  assert.equal(result.status, 'passed'); assert.deepEqual(result.failures, []);
});

test('fresh active samples cannot bridge an actual gap between successful work intervals', async () => {
  const f = fixture(); const session = f.run.sessions[49]!;
  const initial = f.run.work.find(w => w.ref === 'span-49-old')!;
  const next = { ...initial, ref: 'second-span-49', startedAt: START + 14_500 };
  initial.endedAt = START + 14_400; f.run.work.push(next);
  for (const sample of session.samples) if (sample.at >= next.startedAt) sample.workRef = next.ref;
  const result = await evaluateBenchmark(f.observer, f.manifest.runId);
  assert.equal(result.status, 'failed'); assert.deepEqual(result.failures, ['COMMON_ACTIVE_OBSERVATIONS_REQUIRED']);
});

test('touching successful intervals cover the short stage without an artificial completion window', async () => {
  const f = fixture(); const session = f.run.sessions[49]!;
  const initial = f.run.work.find(w => w.ref === 'span-49-old')!;
  const next = { ...initial, ref: 'second-span-49', startedAt: START + 14_500 };
  initial.endedAt = next.startedAt; f.run.work.push(next);
  for (const sample of session.samples) if (sample.at >= next.startedAt) sample.workRef = next.ref;
  const result = await evaluateBenchmark(f.observer, f.manifest.runId);
  assert.equal(result.status, 'passed'); assert.deepEqual(result.failures, []);
});

test('instantaneous operations at sample times cannot manufacture active overlap', async () => {
  const f = fixture(); const session = f.run.sessions[49]!;
  const original = f.run.work.find(w => w.ref === 'span-49-old')!;
  for (const [i, sample] of session.samples.entries()) {
    const ref = `instantaneous-${i}`;
    f.run.work.push({ ...original, ref, startedAt: sample.at, endedAt: sample.at }); sample.workRef = ref;
  }
  const result = await evaluateBenchmark(f.observer, f.manifest.runId);
  assert.equal(result.status, 'failed'); assert.ok(result.failures.includes('COMMON_ACTIVE_OBSERVATIONS_REQUIRED'));
  assert.ok(result.failures.includes('ACTIVE_WORK_REFERENCE_INVALID'));
});

test('fifty serial successful jobs do not establish parallelism', async () => {
  const f = fixture();
  for (let i = 0; i < 50; i++) {
    const session = f.run.sessions[i]!; const begin = START + 10_000 + i * 100;
    for (const item of f.run.work.filter(w => w.threadId === session.threadId && w.workerRef === `worker-${i}`)) {
      item.startedAt = begin; item.endedAt = begin + 100;
      if (item.kind === 'inference') { item.verifiedAt = begin + 101; item.releasedAt = begin + 102; }
    }
    session.samples = [{ at: begin, state: 'tool', workerRef: `worker-${i}`, workRef: `span-${i}-old` }];
    f.run.allocations.find(a => a.workerRef === `worker-${i}`)!.firstUsefulWorkAt = begin;
  }
  const result = await evaluateBenchmark(f.observer, f.manifest.runId);
  assert.equal(result.status, 'failed'); assert.ok(result.failures.includes('COMMON_ACTIVE_OBSERVATIONS_REQUIRED'));
});

for (const outcome of ['succeeded', 'failed'] as const) test(`nonparticipant ${outcome} work cannot hide ramp oversubscription by omitting samples`, async () => {
  const f = fixture();
  if (outcome === 'succeeded') {
    const inference = f.run.work.find(w => w.ref === 'inference-49')!;
    inference.startedAt = START + 10_000; inference.endedAt = START + 10_100;
    inference.verifiedAt = START + 10_101; inference.releasedAt = START + 10_102;
    f.run.allocations.find(a => a.workerRef === inference.workerRef)!.firstUsefulWorkAt = inference.startedAt;
  } else {
    const operation = f.run.work.find(w => w.ref === 'span-49-old')!;
    f.run.work.push({ ...operation, ref: 'hidden-failed-tool', startedAt: START + 10_000, endedAt: START + 10_100, outcome });
  }
  const result = await evaluateBenchmark(f.observer, f.manifest.runId);
  assert.equal(result.status, 'failed'); assert.deepEqual(result.failures, ['RAMP_CONCURRENCY_EXCEEDED']);
});

test('an operation ending exactly when a stage starts does not exceed that stage concurrency', async () => {
  const f = fixture(); const operation = f.run.work.find(w => w.ref === 'span-49-old')!;
  // An unsuccessful preflight finishes at the first stage boundary; it is not
  // active during any ramp interval and cannot count toward successful coverage.
  f.run.work.push({ ...operation, ref: 'boundary-failed-tool', startedAt: START + 9000, endedAt: START + 10_000, outcome: 'failed' });
  const result = await evaluateBenchmark(f.observer, f.manifest.runId);
  assert.equal(result.status, 'passed'); assert.deepEqual(result.failures, []);
});

test('manifest v2 rejects v1 endurance semantics and bounds short observation and whole-run ceilings', () => {
  const value = fixtureManifest();
  for (const invalid of [
    { ...value, schema: 'tee-agents/benchmark-manifest/v1' },
    { ...value, progressWindowMs: 60_000 }, { ...value, recoveryMinimumActivePeers: 40 },
    { ...value, commonActiveMs: 60_001 }, { ...value, observationWindowMs: 99 },
    { ...value, commonActiveMs: 60_000, observationWindowMs: 1001 },
    { ...value, completionDeadlineMs: 900_001 },
  ]) assert.throws(() => validateManifest(invalid), /manifest/);
  assert.equal(validateManifest({ ...value, commonActiveMs: 60_000, observationWindowMs: 1000, completionDeadlineMs: 900_000 }).commonActiveMs, 60_000);
});

test('a v1 frozen run cannot be silently reinterpreted as short functional acceptance', async () => {
  const f = fixture(); const manifest = f.freeze.manifest as unknown as { schema: string };
  manifest.schema = 'tee-agents/benchmark-manifest/v1';
  const result = await evaluateBenchmark(f.observer, f.manifest.runId);
  assert.equal(result.status, 'failed'); assert.deepEqual(result.failures, ['AUTHORITATIVE_EVIDENCE_UNAVAILABLE_OR_INVALID']);
});
