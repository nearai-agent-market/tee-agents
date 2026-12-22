/** UNIT TEST DATA ONLY. This is intentionally fabricated authority-shaped data,
 * never evidence of a live Phala, NEAR or Market run. No production adapter imports it. */
import { manifestDigest } from '../../src/benchmark/manifest.ts';
import type { BenchmarkManifest, BenchmarkObserver, FrozenManifest, ObservedRun, Scope, WorkObservation } from '../../src/benchmark/types.ts';

export const digest = (character = 'a') => `sha256:${character.repeat(64)}`;
export const START = 1_000_000;
export function fixtureManifest(): BenchmarkManifest {
  return {
    schema: 'tee-agents/benchmark-manifest/v1', runId: 'unit-test-only', packageDigest: digest(), imageDigest: digest('b'), runtimeVersion: '2.6.7',
    modelId: 'unit-fixture-model', modelPolicyDigest: digest('c'), phalaPolicyDigest: digest('d'), networkPolicyDigest: digest('e'),
    fixtureSetDigest: digest('f'), rubricDigest: digest('1'), fixtureIds: ['unit-fixture'], assignmentEnvironment: 'owner-controlled-non-paying', authorizationRef: 'unit-authorization',
    stages: [1, 5, 10, 25, 50], commonActiveMs: 600_000, observationWindowMs: 10_000, progressWindowMs: 60_000, warmRequestWindowMs: 1000,
    completionDeadlineMs: 2_000_000, recoveryMinimumActivePeers: 40, budget: { currency: 'USD', maximumMicros: 1_000_000_000 },
    limits: { peakLiveCvms: 60, inputTokensPerSession: 10_000, outputTokensPerSession: 10_000, inferenceRequestsPerSession: 100,
      cpuMsPerSession: 10_000_000, residentBytesPerSession: 1_000_000_000, storageBytesPerSession: 1_000_000_000,
      reportBytesPerSession: 1_000_000, checkpointBytesPerSession: 10_000_000 },
  };
}
export function fixture() {
  const manifest = fixtureManifest();
  const freeze: FrozenManifest = { manifest, digest: manifestDigest(manifest), frozenAt: START - 1000, authorityRef: 'unit-freeze' };
  const time = (offset: number) => START + offset;
  const record = (ref: string) => ({ ref, origin: 'live' as const }); // Only simulate the privileged adapter boundary inside tests.
  const run: ObservedRun = {
    runId: manifest.runId, manifestDigest: freeze.digest, startedAt: START, endedAt: time(1_000_000), termination: 'completed',
    stages: [], sessions: [], workers: [], work: [], reports: [], checkpoints: [], restores: [], allocations: [], gates: [],
    resources: { ...record('resources'), source: 'resource-observer', observedAt: time(1_000_000), currency: 'USD', totalCostMicros: 1000, peakLiveCvms: 50, sessions: [] },
  };
  let stageStart = 10_000;
  for (const target of manifest.stages) {
    const duration = target === 50 ? 600_000 : 60_000;
    run.stages.push({ ...record(`stage-${target}`), source: 'benchmark-observer', target, startedAt: time(stageStart), endedAt: time(stageStart + duration), threadIds: Array.from({ length: target }, (_, i) => `thread-${i}`) });
    stageStart += duration;
  }
  const inference = (scope: Scope, workerRef: string, label: string, start: number, end: number): WorkObservation => ({
    ...record(label), ...scope, source: 'near-verifier', kind: 'inference', workerRef, startedAt: time(start), endedAt: time(end), outcome: 'succeeded',
    modelId: manifest.modelId, modelPolicyDigest: manifest.modelPolicyDigest, verification: 'provider_tee', verificationRef: `receipt-${label}`,
    verifiedAt: time(end + 1), releasedAt: time(end + 2), inputTokens: 10, outputTokens: 20,
  });
  for (let i = 0; i < 50; i++) {
    const scope = { tenantId: 'tenant', threadId: `thread-${i}`, assignmentId: `assignment-${i}` };
    const intro = i === 0 ? 10_000 : i < 5 ? 70_000 : i < 10 ? 130_000 : i < 25 ? 190_000 : 250_000;
    const restored = i < 10; const oldEnd = restored ? 860_000 : 1_000_000;
    const workerRef = `worker-${i}`;
    run.workers.push({ ...record(workerRef), ...scope, source: 'phala-admission', provider: 'phala', workerId: `id-${i}`, cvmId: `cvm-${i}`, generation: 1,
      packageDigest: manifest.packageDigest, imageDigest: manifest.imageDigest, runtimeVersion: manifest.runtimeVersion, phalaPolicyDigest: manifest.phalaPolicyDigest,
      admittedAt: START - 500, leaseStartedAt: time(1000), leaseEndedAt: time(oldEnd), ...(restored ? { destroyedAt: time(860_000) } : {}) });
    const session = { ...scope, fixtureId: 'unit-fixture', samples: [] as ObservedRun['sessions'][number]['samples'], progressRefs: [] as string[], reportRef: `report-${i}`, checkpointRef: `final-cp-${i}` };
    run.sessions.push(session);
    function activity(ref: string, begin: number, end: number, suffix: string) {
      const spanRef = `span-${i}-${suffix}`;
      run.work.push({ ...record(spanRef), ...scope, source: 'runtime-observer', kind: 'tool', toolClass: 'files', workerRef: ref, startedAt: time(begin), endedAt: time(end), outcome: 'succeeded' });
      for (let at = begin; at <= end; at += 10_000) {
        session.samples.push({ at: time(at), state: 'tool', workerRef: ref, workRef: spanRef });
        if (at === begin) continue;
        const progressRef = `progress-${i}-${suffix}-${at}`;
        run.work.push({ ...record(progressRef), ...scope, source: 'runtime-observer', kind: 'tool', toolClass: 'files', workerRef: ref, startedAt: time(at - 100), endedAt: time(at), outcome: 'succeeded' });
        session.progressRefs.push(progressRef);
      }
    }
    activity(workerRef, intro, oldEnd, 'old');
    const initialInference = inference(scope, workerRef, `inference-${i}`, intro + 1, intro + 1000);
    run.work.push(initialInference); session.progressRefs.push(initialInference.ref);
    run.allocations.push({ ...record(`allocation-${i}`), source: 'control-observer', threadId: scope.threadId, workerRef, mode: 'warm',
      requestedAt: START, admittedAt: START, leaseCommittedAt: time(1000), commandUsableAt: time(2000), firstUsefulWorkAt: time(intro),
      eligiblePoolRef: 'pool-snapshot', eligibleWorkerIds: [`id-${i}`], eligibleSince: START - 500 });
    const currentWorkerRef = restored ? `new-worker-${i}` : workerRef;
    if (restored) {
      run.workers.push({ ...record(currentWorkerRef), ...scope, source: 'phala-admission', provider: 'phala', workerId: `new-id-${i}`, cvmId: `new-cvm-${i}`, generation: 2,
        packageDigest: manifest.packageDigest, imageDigest: manifest.imageDigest, runtimeVersion: manifest.runtimeVersion, phalaPolicyDigest: manifest.phalaPolicyDigest,
        admittedAt: time(879_000), leaseStartedAt: time(880_000), leaseEndedAt: time(1_000_000) });
      activity(currentWorkerRef, 890_000, 1_000_000, 'new');
      run.checkpoints.push({ ...record(`restore-cp-${i}`), ...scope, source: 'checkpoint-store', workerRef, digest: digest('2'), bytes: 1000, committedAt: time(855_000),
        packageDigest: manifest.packageDigest, imageDigest: manifest.imageDigest, runtimeVersion: manifest.runtimeVersion, filesDigest: digest('3'), conversationDigest: digest('4') });
      const continuation = inference(scope, currentWorkerRef, `continuation-${i}`, 882_000, 889_000);
      run.work.push(continuation); session.progressRefs.push(continuation.ref);
      run.restores.push({ ...record(`restore-${i}`), ...scope, source: 'recovery-observer', oldWorkerRef: workerRef, newWorkerRef: currentWorkerRef, checkpointRef: `restore-cp-${i}`,
        startedAt: time(870_000), readyAt: time(881_000), completedAt: time(890_000), restoredFilesDigest: digest('3'), restoredConversationDigest: digest('4'),
        continuationWorkRef: continuation.ref, continuationValidationRef: `continuation-validation-${i}` });
      run.allocations.push({ ...record(`cold-allocation-${i}`), source: 'control-observer', threadId: scope.threadId, workerRef: currentWorkerRef, mode: 'cold',
        requestedAt: time(870_000), admittedAt: time(875_000), leaseCommittedAt: time(880_000), commandUsableAt: time(881_000), firstUsefulWorkAt: time(882_000), restoreCompletedAt: time(881_000) });
    }
    run.reports.push({ ...record(`report-${i}`), ...scope, source: 'fixture-validator', packageDigest: manifest.packageDigest, fixtureSetDigest: manifest.fixtureSetDigest,
      rubricDigest: manifest.rubricDigest, reportDigest: digest('5'), bytes: 1000, validatedAt: time(950_000), verdict: 'passed' });
    run.checkpoints.push({ ...record(`final-cp-${i}`), ...scope, source: 'checkpoint-store', workerRef: currentWorkerRef, digest: digest('6'), bytes: 1000, committedAt: time(960_000),
      packageDigest: manifest.packageDigest, imageDigest: manifest.imageDigest, runtimeVersion: manifest.runtimeVersion, filesDigest: digest('7'), conversationDigest: digest('8') });
    run.resources.sessions.push({ threadId: scope.threadId, inputTokens: restored ? 20 : 10, outputTokens: restored ? 40 : 20, inferenceRequests: restored ? 2 : 1, cpuMs: 1000, peakResidentBytes: 1000, storageBytes: 2000 });
  }
  for (const gate of ['portable-workload', 'mcp-only-isolation', 'fixture-no-artificial-wait'] as const) run.gates.push({ ...record(`gate-${gate}`), source: 'release-validator', gate,
    packageDigest: manifest.packageDigest, networkPolicyDigest: manifest.networkPolicyDigest, fixtureSetDigest: manifest.fixtureSetDigest, outcome: 'passed' });
  let authorityChecks = 0;
  const observer: BenchmarkObserver = { mode: 'live', readFreeze: async () => freeze, readRun: async () => run,
    verifyAuthority: async () => { authorityChecks++; } }; // Unit stub, deliberately not a deployable live observer.
  return { manifest, freeze, run, observer, authorityChecks: () => authorityChecks };
}
