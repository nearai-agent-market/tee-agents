import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runBenchmark } from '../../src/benchmark/runner.ts';
import { evaluateBenchmark } from '../../src/benchmark/evaluate.ts';
import type { BenchmarkDriver, BenchmarkRunGuard } from '../../src/benchmark/runner.ts';
import { fixture, START } from './fixtures.ts';

function setup(target: 11 | 50 = 50) {
  const f = fixture(target); const calls: string[] = []; let now = START; let cost = 1; const controller = new AbortController();
  const driver: BenchmarkDriver = {
    mode: 'live', verifyPrerequisites: async () => { calls.push('prerequisites'); },
    budgetExposure: async () => ({ observedAt: now, currency: 'USD', totalMicros: cost, liveCvms: target }),
    runStage: async (_freeze, target, guard) => { await guard.assertAdmission(); calls.push(`stage-${target}`); },
    runRecovery: async (_freeze, count, guard) => { await guard.assertAdmission(); calls.push(`recovery-${count}`); },
    stopWork: async (_runId, options) => { assert.equal(options.preserveUnsaved, true); calls.push('stop-preserving-unsaved'); },
    finishRun: async (_runId, outcome) => { calls.push(`finish-${outcome}`); },
  };
  const options = { driver, observer: f.observer, signal: controller.signal, clock: { now: () => now }, budgetPollMs: 20,
    authority: { freeze: async () => { calls.push('freeze'); return { frozenAt: f.freeze.frozenAt, authorityRef: f.freeze.authorityRef }; } } };
  return { ...f, calls, driver, options, controller, setTime: (value: number) => { now = value; }, setCost: (value: number) => { cost = value; } };
}
test('runner freezes before prerequisites and drives exact ordered ramp followed by one fresh restore without waiting for the deadline', { timeout: 1000 }, async () => {
  const f = setup(); const result = await runBenchmark(f.manifest, f.options);
  assert.equal(result.status, 'passed'); assert.equal(f.options.clock.now(), START);
  assert.deepEqual(f.calls, ['freeze', 'prerequisites', 'stage-1', 'stage-5', 'stage-10', 'stage-25', 'stage-50', 'recovery-1', 'finish-completed']);
});
test('runner refuses synthetic driver before freezing or invoking any work', async () => {
  const f = setup();
  await assert.rejects(runBenchmark(f.manifest, { ...f.options, driver: { ...f.driver, mode: 'synthetic' } }), /live driver/);
  assert.deepEqual(f.calls, []);
});
test('reaching the budget prevents the next stage and preserves unsaved workers', async () => {
  const f = setup(); f.driver.runStage = async (_freeze, target) => { f.calls.push(`stage-${target}`); f.setCost(f.manifest.budget.maximumMicros); };
  const result = await runBenchmark(f.manifest, f.options);
  assert.equal(result.status, 'failed'); assert.deepEqual(result.failures, ['BENCHMARK_BUDGET_OR_RESOURCE']);
  assert.deepEqual(f.calls, ['freeze', 'prerequisites', 'stage-1', 'stop-preserving-unsaved', 'finish-failed']);
});
test('deadline prevents recovery even if a driver stage returns success', async () => {
  const f = setup(); f.driver.runStage = async (_freeze, target) => { f.calls.push(`stage-${target}`); if (target === 50) f.setTime(START + f.manifest.completionDeadlineMs); };
  const result = await runBenchmark(f.manifest, f.options);
  assert.equal(result.status, 'failed'); assert.deepEqual(result.failures, ['BENCHMARK_DEADLINE']); assert.ok(!f.calls.includes('recovery-1'));
});
test('external cancellation interrupts an unfinished stage and quiesces without deleting state', async () => {
  const f = setup(); f.driver.runStage = async (_freeze, _target, guard) => { f.controller.abort(); guard.signal.throwIfAborted(); };
  const result = await runBenchmark(f.manifest, f.options);
  assert.equal(result.status, 'failed'); assert.deepEqual(result.failures, ['BENCHMARK_CANCELLED']); assert.ok(f.calls.includes('stop-preserving-unsaved'));
});
test('stale budget observations fail closed before work admission', async () => {
  const f = setup(); f.driver.budgetExposure = async () => ({ observedAt: START - 1000, currency: 'USD', totalMicros: 1, liveCvms: 0 });
  const result = await runBenchmark(f.manifest, f.options);
  assert.deepEqual(result.failures, ['BUDGET_OBSERVATION_INVALID']); assert.ok(!f.calls.some(c => c.startsWith('stage-')));
});
test('a budget observer that never returns is bounded and fails before work admission', async () => {
  const f = setup(); f.driver.budgetExposure = async () => new Promise(() => {});
  const result = await runBenchmark(f.manifest, f.options);
  assert.deepEqual(result.failures, ['BUDGET_OBSERVER_UNAVAILABLE']); assert.ok(!f.calls.some(c => c.startsWith('stage-')));
});
test('cancellation during evidence evaluation cannot return a passing result', async () => {
  const f = setup(); f.options.observer = { ...f.observer, verifyAuthority: async () => { f.controller.abort(); } };
  const result = await runBenchmark(f.manifest, f.options);
  assert.equal(result.status, 'failed'); assert.deepEqual(result.failures, ['BENCHMARK_CANCELLED']);
});
test('failed cleanup is reported without substituting a successful benchmark', async () => {
  const f = setup(); f.driver.runStage = async () => { throw new Error('private infrastructure details'); }; f.driver.stopWork = async () => { throw new Error('private cleanup details'); };
  const result = await runBenchmark(f.manifest, f.options);
  assert.deepEqual(result.failures, ['BENCHMARK_DRIVER_FAILED', 'BENCHMARK_QUIESCENCE_OR_RECORDING_FAILED']); assert.ok(!JSON.stringify(result).includes('private'));
});
test('a successful return permanently fences the retained driver guard', async () => {
  const f = setup(); let retainedGuard: BenchmarkRunGuard | undefined;
  const recover = f.driver.runRecovery;
  f.driver.runRecovery = async (freeze, count, guard) => { retainedGuard = guard; await recover(freeze, count, guard); };
  const result = await runBenchmark(f.manifest, f.options);
  assert.equal(result.status, 'passed'); assert.ok(retainedGuard);
  assert.equal(retainedGuard.signal.aborted, true);
  await assert.rejects(retainedGuard.assertAdmission(), /admission stopped/);
});
test('failed evaluation fences admission before preserving work and records failure without losing evidence codes', async () => {
  const f = setup(); f.run.sessions.pop();
  const expected = await evaluateBenchmark(f.observer, f.manifest.runId);
  let retainedGuard: BenchmarkRunGuard | undefined;
  const recover = f.driver.runRecovery; const stop = f.driver.stopWork;
  f.driver.runRecovery = async (freeze, count, guard) => { retainedGuard = guard; await recover(freeze, count, guard); };
  f.driver.stopWork = async (runId, options) => {
    assert.ok(retainedGuard); assert.equal(retainedGuard.signal.aborted, true);
    await assert.rejects(retainedGuard.assertAdmission(), /admission stopped/);
    await stop(runId, options);
  };
  const result = await runBenchmark(f.manifest, f.options);
  assert.equal(result.status, 'failed'); assert.deepEqual(result.failures, expected.failures);
  assert.deepEqual(result.metrics, expected.metrics);
  assert.deepEqual(f.calls.slice(-3), ['finish-completed', 'stop-preserving-unsaved', 'finish-failed']);
  assert.ok(retainedGuard); assert.equal(retainedGuard.signal.aborted, true);
  await assert.rejects(retainedGuard.assertAdmission(), /admission stopped/);
});
test('cleanup failure appends to the original evaluator failure codes', async () => {
  const f = setup(); f.run.sessions.pop();
  const expected = await evaluateBenchmark(f.observer, f.manifest.runId);
  f.driver.stopWork = async () => { throw new Error('private cleanup details'); };
  const result = await runBenchmark(f.manifest, f.options);
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.failures, [...expected.failures, 'BENCHMARK_QUIESCENCE_OR_RECORDING_FAILED']);
  assert.equal(f.calls.at(-1), 'finish-failed'); assert.ok(!JSON.stringify(result).includes('private'));
});

test('v3 runner dispatches 1/5/10/11 and one fresh restore with explicit eleven-session result', async () => {
  const f = setup(11), result = await runBenchmark(f.manifest, f.options);
  assert.equal(result.status, 'passed'); assert.equal(result.schema, 'tee-agents/benchmark-result/v3'); assert.equal('targetSessions' in result && result.targetSessions, 11);
  assert.equal(result.manifestDigest, f.freeze.digest);
  assert.deepEqual(f.calls, ['freeze', 'prerequisites', 'stage-1', 'stage-5', 'stage-10', 'stage-11', 'recovery-1', 'finish-completed']);
});

test('v3 recovery failure fences retained admission and preserves unsaved workers with target eleven', async () => {
  const f = setup(11); let retained: BenchmarkRunGuard | undefined;
  f.driver.runRecovery = async (_freeze, count, guard) => { assert.equal(count, 1); retained = guard; throw new Error('private restore failure'); };
  const result = await runBenchmark(f.manifest, f.options);
  assert.equal(result.schema, 'tee-agents/benchmark-result/v3'); assert.equal('targetSessions' in result && result.targetSessions, 11);
  assert.deepEqual(result.failures, ['BENCHMARK_DRIVER_FAILED']); assert.deepEqual(f.calls.slice(-2), ['stop-preserving-unsaved', 'finish-failed']);
  assert(retained?.signal.aborted); await assert.rejects(retained.assertAdmission(), /admission stopped/); assert(!JSON.stringify(result).includes('private'));
});

test('v3 deadline at the final eleven stage prevents recovery without changing the frozen target', async () => {
  const f = setup(11); f.driver.runStage = async (_freeze, target) => { f.calls.push(`stage-${target}`); if (target === 11) f.setTime(START + f.manifest.completionDeadlineMs); };
  const result = await runBenchmark(f.manifest, f.options);
  assert.equal(result.schema, 'tee-agents/benchmark-result/v3'); assert.equal('targetSessions' in result && result.targetSessions, 11);
  assert.deepEqual(result.failures, ['BENCHMARK_DEADLINE']); assert(!f.calls.includes('recovery-1')); assert(f.calls.includes('stop-preserving-unsaved'));
});

test('runner rejects an independently passing observer for another same-run frozen profile', async () => {
  for (const target of [11, 50] as const) {
    const f = setup(target), other = fixture(target === 11 ? 50 : 11);
    assert.equal(f.manifest.runId, other.manifest.runId);
    const result = await runBenchmark(f.manifest, { ...f.options, observer: other.observer });
    assert.equal(result.status, 'failed'); assert.equal(result.manifestDigest, f.freeze.digest); assert.deepEqual(result.failures, ['BENCHMARK_RESULT_BINDING']);
    assert.equal(result.schema, target === 11 ? 'tee-agents/benchmark-result/v3' : 'tee-agents/benchmark-result/v2');
    assert.equal('targetSessions' in result ? result.targetSessions : 50, target); assert.equal(result.metrics, undefined);
    assert(f.calls.includes('stop-preserving-unsaved')); assert.equal(f.calls.at(-1), 'finish-failed');
  }
});

test('v3 failed evaluation keeps its exact eleven-target evidence failures and metrics', async () => {
  const f = setup(11); f.run.sessions.pop();
  const result = await runBenchmark(f.manifest, f.options);
  assert.equal(result.status, 'failed'); assert.equal(result.schema, 'tee-agents/benchmark-result/v3'); assert.equal('targetSessions' in result && result.targetSessions, 11);
  assert(result.failures.includes('ELEVEN_DISTINCT_ASSIGNMENTS_REQUIRED')); assert.equal(result.metrics?.participants, 10); assert(f.calls.includes('stop-preserving-unsaved'));
});

test('unknown evaluator freeze preserves finite evidence failure while runner retains its original profile', async () => {
  for (const target of [11, 50] as const) {
    const f = setup(target); f.options.observer = { ...f.observer, readFreeze: async () => { throw new Error('private missing freeze'); } };
    const result = await runBenchmark(f.manifest, f.options);
    assert.deepEqual(result.failures, ['AUTHORITATIVE_EVIDENCE_UNAVAILABLE_OR_INVALID']); assert.equal(result.manifestDigest, f.freeze.digest);
    assert.equal('targetSessions' in result ? result.targetSessions : 50, target); assert.equal(result.metrics, undefined);
  }
});
