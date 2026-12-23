import type { OperationGuard } from '../../src/core/contracts.ts';
import type { InferencePolicy, VerifiedInferenceClient } from '../../src/inference/types.ts';

export const MODEL = 'synthetic/approved-model';
export const policy = (): InferencePolicy => ({
  version: 'synthetic-policy-v1', model: MODEL,
  gatewayDeployments: [{
    appCompose: '{"synthetic":"gateway"}',
    measurements: { osImageHash: 'a'.repeat(64), composeHash: 'b'.repeat(64) },
    provenance: { kind: 'images', imagePolicies: { 'example.invalid/gateway': { repository: 'synthetic/gateway', workflow: '.github/workflows/build.yml', commit: 'c'.repeat(40) } } },
  }],
  modelDeployments: [{
    appCompose: '{"synthetic":"model"}',
    measurements: { osImageHash: 'd'.repeat(64), composeHash: 'e'.repeat(64) },
    provenance: { kind: 'images', imagePolicies: { 'example.invalid/model': { repository: 'synthetic/model', workflow: '.github/workflows/build.yml', commit: 'f'.repeat(40) } } },
  }],
  limits: { requestBytes: 64 * 1024, responseBytes: 64 * 1024, maxOutputTokens: 1024, maxTotalTokens: 8192, queueDepth: 2, queueTimeoutMs: 2000, operationTimeoutMs: 5000, receiptTimeoutMs: 1000, receiptAttempts: 1, receiptRetryDelayMs: 0 },
});

export function guard(controller = new AbortController()): OperationGuard {
  return { signal: controller.signal, assertActive: async () => { controller.signal.throwIfAborted(); } };
}

export const chat = (stream = false) => ({
  model: MODEL, messages: [{ role: 'user', content: 'Synthetic input.' }], max_completion_tokens: 512, stream,
  tools: [{ type: 'function', function: { name: 'read_fixture', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }],
});

export function jsonCompletion(extra: Record<string, unknown> = {}) {
  return { id: 'synthetic-completion', object: 'chat.completion', model: MODEL, choices: [{ index: 0, message: { role: 'assistant', content: 'synthetic private output' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 }, ...extra };
}

export function sseChunks(tool = false): Record<string, unknown>[] {
  const base = { id: 'synthetic-completion', object: 'chat.completion.chunk', model: MODEL };
  const chunks = tool ? [
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_synthetic', type: 'function', function: { name: 'read_', arguments: '{"pa' } }] }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'fixture', arguments: 'th":"synthetic.txt"}' } }] }, finish_reason: null }] },
  ] : [
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'synthetic private output 🦉' }, finish_reason: null }] },
  ];
  return [...chunks,
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }] },
    { ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } },
  ];
}

export const sse = (chunks = sseChunks(), done = true) => chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + (done ? 'data: [DONE]\n\n' : '');

export function syntheticClient(response: () => Response, overrides: Partial<VerifiedInferenceClient> = {}): VerifiedInferenceClient {
  return {
    fetch: async () => response(), verifyResponse: async id => ({ id, signatureKind: 'provider_tee' }),
    retryableReceiptError: () => false, clear: () => undefined, ...overrides,
  };
}

export const jsonResponse = () => new Response(JSON.stringify(jsonCompletion()), { headers: { 'content-type': 'application/json' } });
export const streamResponse = (text = sse()) => new Response(text, { headers: { 'content-type': 'text/event-stream' } });

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

export const tick = () => new Promise<void>(resolve => setImmediate(resolve));
