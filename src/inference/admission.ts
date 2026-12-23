import { InferenceError, checkSignal, requireInference } from './errors.ts';

interface Waiting {
  signal: AbortSignal;
  resolve(release: () => void): void;
  reject(error: unknown): void;
  dispose(): void;
}

/** Counted active slots, bounded FIFO waiters, and independent queue deadlines. */
export class InferenceAdmission {
  private active = 0;
  private closed = false;
  private waiting: Waiting[] = [];
  private readonly depth: number;
  private readonly timeoutMs: number;
  private readonly maximum: number;
  constructor(depth: number, timeoutMs: number, maximum = 1) {
    requireInference(Number.isSafeInteger(maximum) && maximum >= 1 && maximum <= 50, 'INFERENCE_POLICY');
    this.depth = depth; this.timeoutMs = timeoutMs; this.maximum = maximum;
  }

  get queued(): number { return this.waiting.length; }
  get running(): number { return this.active; }

  async acquire(signal: AbortSignal): Promise<() => void> {
    checkSignal(signal);
    if (this.closed) throw new InferenceError('INFERENCE_CLOSED');
    if (this.active < this.maximum && this.waiting.length === 0) { this.active++; return this.release(); }
    if (this.waiting.length >= this.depth) throw new InferenceError('INFERENCE_QUEUE_FULL');
    return new Promise((resolve, reject) => {
      const remove = (error: unknown) => {
        const index = this.waiting.indexOf(waiter);
        if (index < 0) return;
        this.waiting.splice(index, 1);
        waiter.dispose();
        reject(error);
      };
      const abort = () => remove(signal.reason instanceof InferenceError ? signal.reason : new InferenceError('INFERENCE_CANCELLED'));
      const timer = setTimeout(() => remove(new InferenceError('INFERENCE_QUEUE_TIMEOUT')), this.timeoutMs);
      const waiter: Waiting = { signal, resolve, reject, dispose: () => { clearTimeout(timer); signal.removeEventListener('abort', abort); } };
      this.waiting.push(waiter);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiting.splice(0)) {
      waiter.dispose();
      waiter.reject(new InferenceError('INFERENCE_CLOSED'));
    }
  }

  private release(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      const next = this.waiting.shift();
      if (next === undefined) return;
      next.dispose();
      this.active++;
      next.resolve(this.release());
    };
  }
}
