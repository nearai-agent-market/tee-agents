import type { Clock } from '../core/contracts.ts';
import { systemClock } from '../core/contracts.ts';
import { evaluateBenchmark } from './evaluate.ts';
import { benchmarkResultProfile, freezeManifest, isCount } from './manifest.ts';
import type { ManifestAuthority } from './manifest.ts';
import type { BenchmarkManifest, BenchmarkObserver, BenchmarkResult, BenchmarkStageTarget, FrozenManifest } from './types.ts';

export interface BenchmarkRunGuard { signal: AbortSignal; assertAdmission(): Promise<void> }
export interface BenchmarkDriver {
  readonly mode: 'live' | 'synthetic';
  /** Read-only checks of approved policy, funded ceiling, quotas and test assignment ownership. */
  verifyPrerequisites(freeze: FrozenManifest): Promise<void>;
  /** Current incurred plus outstanding cost exposure, including preserved/quarantined compute. */
  budgetExposure(runId: string, signal: AbortSignal): Promise<{ observedAt: number; currency: 'USD'; totalMicros: number; liveCvms: number }>;
  /** Each side effect must recheck guard; it may not invent sleep to create active overlap. */
  runStage(freeze: FrozenManifest, target: BenchmarkStageTarget, guard: BenchmarkRunGuard): Promise<void>;
  runRecovery(freeze: FrozenManifest, distinctRestores: 1, guard: BenchmarkRunGuard): Promise<void>;
  /** Fence new work and resolve after managed work quiesces. Never delete unsaved state. */
  stopWork(runId: string, options: { preserveUnsaved: true; reason: string }): Promise<void>;
  finishRun(runId: string, outcome: 'completed' | 'failed'): Promise<void>;
}

/** Explicit runner adapter only. No vendor client, credentials, spend or automatic invocation is bundled. */
export async function runBenchmark(value: unknown, options: {
  authority: ManifestAuthority; observer: BenchmarkObserver; driver: BenchmarkDriver;
  signal: AbortSignal; clock?: Clock; budgetPollMs?: number;
}): Promise<BenchmarkResult> {
  if (options.driver.mode !== 'live' || options.observer.mode !== 'live') throw new Error('A privileged live driver and observer are required.');
  const pollMs = options.budgetPollMs ?? 1000;
  if (!Number.isSafeInteger(pollMs) || pollMs < 10 || pollMs > 5000) throw new Error('Invalid bounded budget observation interval.');
  const freeze = await freezeManifest(value, options.authority); const manifest: BenchmarkManifest = freeze.manifest;
  const clock = options.clock ?? systemClock; const deadline = clock.now() + manifest.completionDeadlineMs;
  const controller = new AbortController(); const signal = AbortSignal.any([options.signal, controller.signal]);
  let failure: string | undefined; let evaluationFailure: BenchmarkResult | undefined; let monitoring = false; let started = false;
  const abort = (code: string) => { failure ??= code; controller.abort(); };
  async function assertAdmission() {
    if (signal.aborted) throw new Error('Benchmark admission stopped.');
    if (clock.now() >= deadline) { abort('BENCHMARK_DEADLINE'); throw new Error('Benchmark deadline exceeded.'); }
    let budgetTimer: ReturnType<typeof setTimeout> | undefined;
    let exposure: Awaited<ReturnType<BenchmarkDriver['budgetExposure']>>;
    try {
      exposure = await Promise.race([options.driver.budgetExposure(manifest.runId, signal), interrupted,
        new Promise<never>((_resolve, reject) => { budgetTimer = setTimeout(() => { abort('BUDGET_OBSERVER_UNAVAILABLE'); reject(new Error('Budget observation timed out.')); }, pollMs * 2); })]);
    } finally { if (budgetTimer) clearTimeout(budgetTimer); }
    if (!isCount(exposure.observedAt) || exposure.observedAt > clock.now() || clock.now() - exposure.observedAt > pollMs * 2 || exposure.currency !== manifest.budget.currency || !isCount(exposure.totalMicros) || !isCount(exposure.liveCvms)) { abort('BUDGET_OBSERVATION_INVALID'); throw new Error('Budget evidence unavailable.'); }
    if (exposure.totalMicros >= manifest.budget.maximumMicros || exposure.liveCvms > manifest.limits.peakLiveCvms) { abort('BENCHMARK_BUDGET_OR_RESOURCE'); throw new Error('Benchmark ceiling reached.'); }
    if (signal.aborted) throw new Error('Benchmark admission stopped.');
  }
  const guard = { signal, assertAdmission };
  let abortListener: (() => void) | undefined;
  const interrupted = new Promise<never>((_resolve, reject) => {
    abortListener = () => reject(new Error('Benchmark stopped.'));
    if (signal.aborted) abortListener(); else signal.addEventListener('abort', abortListener, { once: true });
  });
  void interrupted.catch(() => undefined);
  const timer = setInterval(() => {
    if (clock.now() >= deadline) { abort('BENCHMARK_DEADLINE'); return; }
    if (monitoring || signal.aborted) return;
    monitoring = true;
    void assertAdmission().catch(() => abort(failure ?? 'BUDGET_OBSERVER_UNAVAILABLE')).finally(() => { monitoring = false; });
  }, pollMs);
  try {
    await Promise.race([options.driver.verifyPrerequisites(freeze), interrupted]);
    await assertAdmission(); started = true;
    for (const target of manifest.stages) {
      await assertAdmission();
      await Promise.race([options.driver.runStage(freeze, target, guard), interrupted]);
    }
    await assertAdmission();
    await Promise.race([options.driver.runRecovery(freeze, 1, guard), interrupted]);
    await assertAdmission();
    await Promise.race([options.driver.finishRun(manifest.runId, 'completed'), interrupted]);
    const result = await Promise.race([evaluateBenchmark(options.observer, manifest.runId), interrupted]);
    const profile = benchmarkResultProfile(manifest);
    if ((result.status === 'passed' || result.manifestDigest !== undefined) && (result.manifestDigest !== freeze.digest || result.schema !== profile.schema || (profile.schema === 'tee-agents/benchmark-result/v3' && (result.schema !== profile.schema || result.targetSessions !== profile.targetSessions)))) {
      failure = 'BENCHMARK_RESULT_BINDING'; throw new Error('Benchmark evidence belongs to another frozen profile.');
    }
    if (result.status === 'failed') {
      evaluationFailure = result; failure ??= 'BENCHMARK_EVIDENCE_FAILED';
      throw new Error('Benchmark evidence failed acceptance.');
    }
    await assertAdmission();
    return result;
  } catch {
    failure ??= options.signal.aborted ? 'BENCHMARK_CANCELLED' : 'BENCHMARK_DRIVER_FAILED';
    abort(failure);
    let cleanupFailed = false;
    if (started) {
      try { await options.driver.stopWork(manifest.runId, { preserveUnsaved: true, reason: failure }); } catch { cleanupFailed = true; }
    }
    try { await options.driver.finishRun(manifest.runId, 'failed'); } catch { cleanupFailed = true; }
    return { ...benchmarkResultProfile(manifest), runId: manifest.runId, manifestDigest: freeze.digest, status: 'failed',
      ...(evaluationFailure?.metrics ? { metrics: evaluationFailure.metrics } : {}),
      failures: [...(evaluationFailure?.failures ?? [failure]), ...(cleanupFailed ? ['BENCHMARK_QUIESCENCE_OR_RECORDING_FAILED'] : [])] };
  } finally {
    // A retained driver guard must never outlive its monitored run, including successful completion.
    controller.abort(); clearInterval(timer);
    if (abortListener) signal.removeEventListener('abort', abortListener);
  }
}
