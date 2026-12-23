import { createHash, randomBytes } from 'node:crypto';
import type { Lease, OperationGuard, RuntimeVersion, WorkerRuntime } from '../core/contracts.ts';
import { invariant, PlatformError } from '../core/errors.ts';
import { runtimeEnvironment, trustedOpenCodeConfig } from './config.ts';
import type { TrustedRuntimePolicy } from './config.ts';
import type { ManagedRuntimeBoundary } from './processes.ts';
import { TurnFailureError, turnFailureDiagnostic, type TurnFailureStage } from './turn-diagnostics.ts';

export interface OpenCodeRuntimeOptions {
  boundary: ManagedRuntimeBoundary;
  /** Fixed loopback endpoint, or a trusted boundary resolver returning its inspected private address. */
  baseURL: string | (() => Promise<string>);
  policy: TrustedRuntimePolicy;
  password?: string;
  fetch?: typeof globalThis.fetch;
  turnTimeoutMs?: number;
  requestTimeoutMs?: number;
  readinessTimeoutMs?: number;
  maxResponseBytes?: number;
  maxPromptBytes?: number;
}
interface SessionResult { data: { id: string; outcome?: string; location?: { directory: string } } }

/** Pinned foreground V2 adapter. The privileged API remains inside the supervisor boundary. */
export class OpenCodeRuntime implements WorkerRuntime {
  readonly options: OpenCodeRuntimeOptions;
  private readonly password: string;
  private readonly fetcher: typeof globalThis.fetch;
  private sessionId: string | undefined;
  private running = false;
  private busy = false;
  private baseURL = '';
  constructor(options: OpenCodeRuntimeOptions) {
    if (typeof options.baseURL === 'string') this.baseURL = this.validateURL(options.baseURL, false);
    this.options = options;
    this.password = options.password ?? randomBytes(32).toString('base64url');
    this.fetcher = options.fetch ?? globalThis.fetch;
  }
  private validateURL(value: string, privateBoundary: boolean): string {
    const url = new URL(value);
    const parts = url.hostname.split('.').map(Number);
    const privateAddress = parts.length === 4 && parts.every(part => Number.isInteger(part) && part >= 0 && part <= 255) && (parts[0] === 10 || (parts[0] === 192 && parts[1] === 168) || (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31));
    invariant(url.protocol === 'http:' && (['127.0.0.1', '[::1]'].includes(url.hostname) || (privateBoundary && privateAddress)) && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password, 'RUNTIME_API', 'OpenCode API must use the owned supervisor boundary.');
    return url.href;
  }
  private async request(method: string, route: string, body?: unknown, signal?: AbortSignal, timeoutMs = this.options.requestTimeoutMs ?? 10_000): Promise<{ status: number; body: unknown }> {
    const signals = [AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])];
    const response = await this.fetcher(new URL(route, this.baseURL), {
      method, redirect: 'error', signal: AbortSignal.any(signals),
      headers: { authorization: 'Basic ' + Buffer.from(`opencode:${this.password}`).toString('base64'), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const limit = this.options.maxResponseBytes ?? 4 * 1024 * 1024;
    const declared = response.headers.get('content-length');
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
      await response.body?.cancel(); throw new PlatformError('RUNTIME_RESPONSE_LIMIT', 'OpenCode response exceeded its limit.', 502);
    }
    let bytes = 0;
    const chunks: Uint8Array[] = [];
    const reader = response.body?.getReader();
    try {
      if (reader) while (true) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.length;
        invariant(bytes <= limit, 'RUNTIME_RESPONSE_LIMIT', 'OpenCode response exceeded its limit.', 502);
        chunks.push(part.value);
      }
    } catch (error) { await reader?.cancel().catch(() => undefined); throw error; }
    finally { reader?.releaseLock(); }
    let value: unknown = undefined;
    if (bytes > 0) {
      try { value = JSON.parse(Buffer.concat(chunks).toString()); }
      catch { throw new PlatformError('RUNTIME_RESPONSE', 'OpenCode returned invalid JSON.', 502); }
    }
    return { status: response.status, body: value };
  }
  private success(result: { status: number; body: unknown }): unknown {
    invariant(result.status >= 200 && result.status < 300, 'RUNTIME_API_ERROR', `OpenCode request failed with status ${result.status}.`, 502);
    return result.body;
  }
  async start(lease: Lease, version: RuntimeVersion): Promise<void> {
    invariant(!this.running, 'RUNTIME_RUNNING', 'Runtime already started.');
    invariant(version.runtimeVersion === '2.6.7' && version.stateFormat === 1, 'RUNTIME_VERSION', 'This adapter requires OpenCode 2.6.7 and state format 1.');
    this.sessionId = 'ses_' + createHash('sha256').update(`${lease.tenantId}\0${lease.threadId}`).digest('hex').slice(0, 40);
    await this.options.boundary.start({ environment: runtimeEnvironment(this.password), config: trustedOpenCodeConfig(this.options.policy), version });
    const deadline = Date.now() + (this.options.readinessTimeoutMs ?? 30_000);
    try {
      if (typeof this.options.baseURL === 'function') this.baseURL = this.validateURL(await this.options.baseURL(), true);
      let ready = false;
      while (Date.now() < deadline) {
        try {
          const response = await this.request('GET', '/api/info', undefined, undefined, Math.min(1000, Math.max(1, deadline - Date.now())));
          if (response.status === 200) {
            const info = response.body as { version?: unknown };
            invariant(info.version === version.runtimeVersion, 'RUNTIME_VERSION', 'Running OpenCode version differs from the pinned release.', 503);
            ready = true; break;
          }
        } catch (error) { if (error instanceof PlatformError && error.code === 'RUNTIME_VERSION') throw error; }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      invariant(ready, 'RUNTIME_NOT_READY', 'OpenCode readiness deadline exceeded.', 503);
      const current = await this.request('GET', `/api/session/${this.sessionId}`);
      if (current.status === 404) {
        this.success(await this.request('POST', '/api/session', {
          id: this.sessionId, title: 'Agent conversation', location: { directory: '/workspace' }, model: { providerID: 'verified-near', id: 'approved' },
        }));
      } else {
        const session = this.success(current) as SessionResult;
        invariant(session?.data?.id === this.sessionId && session.data.location?.directory === '/workspace', 'RUNTIME_SESSION', 'Restored session has an unexpected identity or location.');
      }
      this.running = true;
    } catch (error) { await this.options.boundary.stopAndWait(); throw error; }
  }
  async runTurn(messageId: string, text: string, guard: OperationGuard): Promise<void> {
    invariant(this.running && this.sessionId && !this.busy, 'RUNTIME_BUSY', 'Runtime is not accepting a turn.');
    invariant(typeof messageId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(messageId), 'RUNTIME_MESSAGE', 'A stable control-plane message ID is required.');
    const runtimeMessageId = 'msg_' + createHash('sha256').update(`${this.sessionId}\0${messageId}`).digest('hex');
    invariant(typeof text === 'string' && Buffer.byteLength(text) <= (this.options.maxPromptBytes ?? 256 * 1024), 'RUNTIME_PROMPT_LIMIT', 'Prompt exceeds the runtime limit.');
    this.busy = true;
    let stage: TurnFailureStage = 'authorize';
    try {
      guard.signal.throwIfAborted(); await guard.assertActive(); guard.signal.throwIfAborted();
      stage = 'prompt';
      this.success(await this.request('POST', `/api/session/${this.sessionId}/prompt`, { id: runtimeMessageId, text }, guard.signal));
      stage = 'wait';
      this.success(await this.request('POST', `/api/experimental/session/${this.sessionId}/wait`, undefined, guard.signal, this.options.turnTimeoutMs ?? 120_000));
      stage = 'outcome';
      const session = this.success(await this.request('GET', `/api/session/${this.sessionId}`, undefined, guard.signal)) as SessionResult;
      await guard.assertActive(); guard.signal.throwIfAborted();
      invariant(session?.data?.outcome === 'succeeded', 'RUNTIME_TURN', 'OpenCode turn did not succeed.', 502);
    } catch (error) { throw new TurnFailureError(turnFailureDiagnostic(stage, error)); }
    finally { this.busy = false; }
  }
  /** Bounded history reconciliation; guard is rechecked before returning any model output. */
  async history(guard: OperationGuard, maxMessages = 1000): Promise<unknown[]> {
    invariant(this.running && this.sessionId && Number.isSafeInteger(maxMessages) && maxMessages > 0 && maxMessages <= 1000, 'RUNTIME_HISTORY', 'Invalid history request.');
    await guard.assertActive(); guard.signal.throwIfAborted();
    const messages: unknown[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 11; page++) {
      const query = cursor ? `cursor=${encodeURIComponent(cursor)}&limit=100&type=assistant` : 'order=asc&limit=100&type=assistant';
      const response = this.success(await this.request('GET', `/api/session/${this.sessionId}/message?${query}`, undefined, guard.signal)) as { data?: unknown[]; cursor?: { next?: string } };
      invariant(Array.isArray(response.data), 'RUNTIME_RESPONSE', 'OpenCode history response is invalid.', 502);
      messages.push(...response.data);
      invariant(messages.length <= maxMessages, 'RUNTIME_RESPONSE_LIMIT', 'History exceeds its message limit.');
      if (response.data.length === 0 || !response.cursor?.next) { await guard.assertActive(); guard.signal.throwIfAborted(); return messages; }
      invariant(typeof response.cursor.next === 'string' && response.cursor.next.length <= 2048, 'RUNTIME_RESPONSE', 'Invalid OpenCode cursor.');
      cursor = response.cursor.next;
    }
    throw new PlatformError('RUNTIME_RESPONSE_LIMIT', 'History exceeds its page limit.');
  }
  async quiesce(): Promise<void> {
    let apiError: unknown;
    if (this.running && this.sessionId) {
      try {
        this.success(await this.request('POST', `/api/session/${this.sessionId}/interrupt?resume=false`));
        this.success(await this.request('POST', `/api/experimental/session/${this.sessionId}/wait`));
      } catch (error) { apiError = error; }
    }
    // This is the actual barrier. It covers detached processes that /interrupt and /wait do not.
    await this.options.boundary.stopAndWait();
    this.running = false; this.busy = false;
    if (apiError !== undefined) throw apiError;
  }
  async stop(): Promise<void> {
    await this.options.boundary.stopAndWait();
    this.running = false; this.busy = false;
  }
}
