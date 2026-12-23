import type { OperationGuard } from '../core/contracts.ts';
import { InferenceAdmission } from './admission.ts';
import { collectCompletion } from './buffer.ts';
import { InferenceError, checkSignal, requireInference, sanitizeInferenceError } from './errors.ts';
import { validatePolicy } from './policy.ts';
import { validateChat } from './request.ts';
import type { InferenceClientFactory, InferenceEvidence, InferencePolicy, InferenceRequest, InferenceResponseDiagnostic, ValidatedChat, VerifiedInferenceClient } from './types.ts';

export interface GatewayDependencies {
  clientFactory: InferenceClientFactory;
  /** Persist metadata only. Failure prevents release. */
  recordEvidence(evidence: InferenceEvidence): Promise<void>;
  /** Synchronous failure-only compatibility metadata, never verified output. */
  onResponseFailure?(diagnostic: Readonly<InferenceResponseDiagnostic>): void;
}

async function guardActive(guard: OperationGuard, signal: AbortSignal): Promise<void> {
  checkSignal(signal);
  try { await guard.assertActive(); } catch { throw new InferenceError('INFERENCE_CANCELLED'); }
  checkSignal(signal);
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => { try { checkSignal(signal); } catch (error) { reject(error); } };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    operation.then(
      value => { signal.removeEventListener('abort', abort); resolve(value); },
      error => { signal.removeEventListener('abort', abort); reject(error); },
    );
  });
}

function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); try { checkSignal(signal); } catch (error) { reject(error); } };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, milliseconds);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

export class VerifiedChatGateway {
  private readonly policy: InferencePolicy;
  private readonly dependencies: GatewayDependencies;
  private readonly admission: InferenceAdmission;
  private readonly tasks = new Set<Promise<InferenceEvidence>>();
  private readonly controllers = new Set<AbortController>();

  constructor(policy: InferencePolicy, dependencies: GatewayDependencies) {
    this.policy = validatePolicy(policy);
    this.dependencies = dependencies;
    this.admission = new InferenceAdmission(this.policy.limits.queueDepth, this.policy.limits.queueTimeoutMs, this.policy.limits.maxConcurrentRequests);
  }

  get state(): { active: number; queued: number } { return { active: this.admission.running, queued: this.admission.queued }; }
  get requestByteLimit(): number { return this.policy.limits.requestBytes; }
  get requestTimeoutMs(): number { return this.policy.limits.operationTimeoutMs; }

  async request(request: InferenceRequest): Promise<InferenceEvidence> {
    const body = validateChat(request.body, this.policy);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, request.guard.signal]);
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(new InferenceError('INFERENCE_DEADLINE')), this.policy.limits.operationTimeoutMs);
    const dispose = () => { clearTimeout(timer); this.controllers.delete(controller); };
    let releaseAdmission: (() => void) | undefined;
    try {
      releaseAdmission = await this.admission.acquire(signal);
      const task = this.perform(body, request, controller, signal);
      this.tasks.add(task);
      const finish = () => { this.tasks.delete(task); releaseAdmission?.(); dispose(); };
      // Keep the slot occupied if an SDK call ignores cancellation. A caller
      // deadline suppresses output, but does not pretend that work has stopped.
      void task.then(finish, finish);
      return await abortable(task, signal);
    } catch (error) {
      if (releaseAdmission === undefined) dispose();
      throw sanitizeInferenceError(error);
    }
  }

  close(): void {
    this.admission.close();
    for (const controller of this.controllers) controller.abort(new InferenceError('INFERENCE_CANCELLED'));
  }

  /** Visible adapter calls only. SDK internal evidence I/O may require process termination. */
  async whenRequestsSettled(): Promise<void> { await Promise.allSettled([...this.tasks]); }

  private async perform(body: ValidatedChat, request: InferenceRequest, controller: AbortController, signal: AbortSignal): Promise<InferenceEvidence> {
    let client: VerifiedInferenceClient | undefined;
    let response: Response | undefined;
    let buffered: Uint8Array | undefined;
    let released = false;
    try {
      await guardActive(request.guard, signal);
      client = this.dependencies.clientFactory();
      response = await client.fetch(body.serialized, signal);
      checkSignal(signal);
      const completion = await collectCompletion(response, body, this.policy.limits, signal, this.dependencies.onResponseFailure);
      buffered = completion.body;
      await this.verify(client, completion.id, controller, signal);
      const evidence: InferenceEvidence = {
        completionId: completion.id, model: body.model, policyVersion: this.policy.version,
        signatureKind: 'provider_tee', completionTokens: completion.completionTokens,
        totalTokens: completion.totalTokens, outputBytes: completion.body.byteLength,
      };
      checkSignal(signal);
      await this.dependencies.recordEvidence(evidence);
      await guardActive(request.guard, signal);
      // No await between the final cancellation check and synchronous release.
      checkSignal(signal);
      request.release({ body: completion.body, contentType: completion.contentType });
      released = true;
      return evidence;
    } finally {
      if (!released) buffered?.fill(0);
      await response?.body?.cancel().catch(() => undefined);
      client?.clear();
    }
  }

  private async verify(client: VerifiedInferenceClient, id: string, controller: AbortController, signal: AbortSignal): Promise<void> {
    const timer = setTimeout(() => controller.abort(new InferenceError('INFERENCE_VERIFICATION')), this.policy.limits.receiptTimeoutMs);
    try {
      for (let attempt = 0; attempt < this.policy.limits.receiptAttempts; attempt++) {
        checkSignal(signal);
        try {
          const receipt = await client.verifyResponse(id);
          checkSignal(signal);
          requireInference(receipt.id === id && receipt.signatureKind === 'provider_tee', 'INFERENCE_VERIFICATION');
          return;
        } catch (error) {
          checkSignal(signal);
          if (attempt + 1 >= this.policy.limits.receiptAttempts || !client.retryableReceiptError(error)) throw new InferenceError('INFERENCE_VERIFICATION');
          await delay(this.policy.limits.receiptRetryDelayMs, signal);
        }
      }
      throw new InferenceError('INFERENCE_VERIFICATION');
    } finally { clearTimeout(timer); }
  }
}
