import { InferenceError, checkSignal, requireInference } from './errors.ts';
import { object } from './policy.ts';
import type { InferenceLimits, InferenceResponseDiagnostic, ValidatedChat, VerifiedOutput } from './types.ts';

export interface ParsedCompletion extends VerifiedOutput {
  id: string;
  completionTokens: number;
  totalTokens: number;
}

export async function readBoundedBody(body: ReadableStream<Uint8Array> | null, maximum: number, signal: AbortSignal): Promise<Uint8Array> {
  requireInference(body, 'INFERENCE_RESPONSE');
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    checkSignal(signal);
    while (true) {
      const next = await reader.read();
      checkSignal(signal);
      if (next.done) break;
      size += next.value.byteLength;
      requireInference(size <= maximum, 'INFERENCE_LIMIT');
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { throw new InferenceError('INFERENCE_RESPONSE'); }
}

interface ToolFragment { id: string; name: string; args: string }

function validTools(tools: ToolFragment[], request: ValidatedChat): void {
  const ids = new Set<string>();
  for (const tool of tools) {
    requireInference(tool.id.length > 0 && !ids.has(tool.id) && request.toolNames.has(tool.name), 'INFERENCE_RESPONSE');
    ids.add(tool.id);
    requireInference(object(parseJson(tool.args)), 'INFERENCE_RESPONSE');
  }
}

function usage(value: unknown, request: ValidatedChat, limits: InferenceLimits): { completionTokens: number; totalTokens: number } {
  requireInference(object(value), 'INFERENCE_RESPONSE');
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) requireInference(Number.isSafeInteger(value[key]) && Number(value[key]) >= 0, 'INFERENCE_RESPONSE');
  requireInference(Number(value.total_tokens) === Number(value.prompt_tokens) + Number(value.completion_tokens), 'INFERENCE_RESPONSE');
  requireInference(Number(value.completion_tokens) <= request.outputTokens && Number(value.total_tokens) <= limits.maxTotalTokens, 'INFERENCE_LIMIT');
  return { completionTokens: Number(value.completion_tokens), totalTokens: Number(value.total_tokens) };
}

function envelope(value: unknown, request: ValidatedChat, kind: string): asserts value is Record<string, unknown> {
  requireInference(object(value) && value.error === undefined && value.object === kind && value.model === request.model, 'INFERENCE_RESPONSE');
  requireInference(typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 256, 'INFERENCE_RESPONSE');
  requireInference(Array.isArray(value.choices) && value.choices.length <= 1, 'INFERENCE_RESPONSE');
}

function deltaFields(value: Record<string, unknown>): void {
  if (value.role !== undefined) requireInference(value.role === 'assistant', 'INFERENCE_RESPONSE');
  for (const key of ['content', 'refusal', 'reasoning', 'reasoning_content', 'reasoning_text']) {
    requireInference(value[key] === undefined || value[key] === null || typeof value[key] === 'string', 'INFERENCE_RESPONSE');
  }
}

function finish(reason: unknown, tools: ToolFragment[], request: ValidatedChat, hasRefusal: boolean): void {
  requireInference(reason === 'stop' || reason === 'tool_calls', 'INFERENCE_RESPONSE');
  // vLLM preserves "stop" for a forced single named tool. This opt-in changes
  // format acceptance only: original bytes and all receipt/release gates remain.
  const compatibleStop = reason === 'stop' && request.stopToolCallName !== undefined
    && tools.length === 1 && tools[0]!.name === request.stopToolCallName && !hasRefusal;
  requireInference((reason === 'tool_calls') === (tools.length > 0) || compatibleStop, 'INFERENCE_RESPONSE');
  validTools(tools, request);
}

function parseCompletion(text: string, request: ValidatedChat, limits: InferenceLimits): Omit<ParsedCompletion, keyof VerifiedOutput> {
  const value = parseJson(text);
  envelope(value, request, 'chat.completion');
  const choices = value.choices as unknown[];
  requireInference(choices.length === 1 && object(choices[0]), 'INFERENCE_RESPONSE');
  const choice = choices[0];
  requireInference(choice.index === 0 && object(choice.message) && choice.message.role === 'assistant', 'INFERENCE_RESPONSE');
  deltaFields(choice.message);
  const tools: ToolFragment[] = [];
  if (choice.message.tool_calls !== undefined) {
    requireInference(Array.isArray(choice.message.tool_calls), 'INFERENCE_RESPONSE');
    for (const call of choice.message.tool_calls) {
      requireInference(object(call) && typeof call.id === 'string' && call.type === 'function' && object(call.function) && typeof call.function.name === 'string' && typeof call.function.arguments === 'string', 'INFERENCE_RESPONSE');
      tools.push({ id: call.id, name: call.function.name, args: call.function.arguments });
    }
  }
  finish(choice.finish_reason, tools, request, typeof choice.message.refusal === 'string' && choice.message.refusal.length > 0);
  return { id: String(value.id), ...usage(value.usage, request, limits) };
}

function parseStream(text: string, request: ValidatedChat, limits: InferenceLimits): Omit<ParsedCompletion, keyof VerifiedOutput> {
  let id: string | undefined;
  let terminal = false;
  let done = false;
  let responseUsage: ReturnType<typeof usage> | undefined;
  let finalUsage = false;
  let hasRefusal = false;
  const tools = new Map<number, ToolFragment>();
  let data: string[] = [];
  const dispatch = () => {
    if (data.length === 0) return;
    const payload = data.join('\n');
    data = [];
    requireInference(!done, 'INFERENCE_RESPONSE');
    if (payload === '[DONE]') {
      requireInference(terminal && responseUsage && finalUsage, 'INFERENCE_RESPONSE');
      done = true;
      return;
    }
    const chunk = parseJson(payload);
    envelope(chunk, request, 'chat.completion.chunk');
    if (id === undefined) id = String(chunk.id);
    requireInference(chunk.id === id, 'INFERENCE_RESPONSE');
    const choices = chunk.choices as unknown[];
    if (chunk.usage !== undefined && chunk.usage !== null) {
      const next = usage(chunk.usage, request, limits);
      // Some providers include cumulative usage with each delta. Validate every
      // observation without letting an earlier progress count stand in for the final total.
      if (responseUsage) {
        requireInference(next.totalTokens - next.completionTokens === responseUsage.totalTokens - responseUsage.completionTokens
          && next.completionTokens >= responseUsage.completionTokens, 'INFERENCE_RESPONSE');
        if (finalUsage) requireInference(next.completionTokens === responseUsage.completionTokens && next.totalTokens === responseUsage.totalTokens, 'INFERENCE_RESPONSE');
      }
      responseUsage = next;
    }
    if (choices.length === 0) {
      requireInference(terminal && chunk.usage !== undefined && chunk.usage !== null, 'INFERENCE_RESPONSE');
      finalUsage = true;
      return;
    }
    requireInference(!terminal && object(choices[0]) && choices[0].index === 0 && object(choices[0].delta), 'INFERENCE_RESPONSE');
    const choice = choices[0];
    const delta = choice.delta as Record<string, unknown>;
    deltaFields(delta);
    hasRefusal ||= typeof delta.refusal === 'string' && delta.refusal.length > 0;
    if (delta.tool_calls !== undefined) {
      requireInference(Array.isArray(delta.tool_calls), 'INFERENCE_RESPONSE');
      for (const call of delta.tool_calls) {
        requireInference(object(call) && Number.isSafeInteger(call.index) && Number(call.index) >= 0 && Number(call.index) < 256, 'INFERENCE_RESPONSE');
        const index = Number(call.index);
        const tool = tools.get(index) ?? { id: '', name: '', args: '' };
        if (call.id !== undefined) { requireInference(typeof call.id === 'string', 'INFERENCE_RESPONSE'); tool.id += call.id; }
        if (call.type !== undefined) requireInference(call.type === 'function', 'INFERENCE_RESPONSE');
        if (call.function !== undefined) {
          requireInference(object(call.function), 'INFERENCE_RESPONSE');
          if (call.function.name !== undefined) { requireInference(typeof call.function.name === 'string', 'INFERENCE_RESPONSE'); tool.name += call.function.name; }
          if (call.function.arguments !== undefined) { requireInference(typeof call.function.arguments === 'string', 'INFERENCE_RESPONSE'); tool.args += call.function.arguments; }
        }
        tools.set(index, tool);
      }
    }
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
      requireInference([...tools.keys()].every((key, index) => key === index), 'INFERENCE_RESPONSE');
      finish(choice.finish_reason, [...tools.values()], request, hasRefusal);
      terminal = true;
      finalUsage = chunk.usage !== undefined && chunk.usage !== null;
    }
  };
  for (const line of text.split(/\r\n|\n|\r/)) {
    if (line === '') { dispatch(); continue; }
    if (line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data.push(value);
    else requireInference(field === 'event' && value === 'message', 'INFERENCE_RESPONSE');
  }
  requireInference(data.length === 0 && done && terminal && id && responseUsage && finalUsage, 'INFERENCE_RESPONSE');
  return { id, ...responseUsage };
}

/** Only explicit known fields become booleans, bounded counts or fixed enums. */
function responseDiagnostic(response: Response, request: ValidatedChat, body: Uint8Array | undefined, stage: InferenceResponseDiagnostic['stage']): Readonly<InferenceResponseDiagnostic> {
  const media = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  const count = (value: unknown): number | null => Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 1_000_000_000 ? Number(value) : null;
  const result: { -readonly [K in keyof InferenceResponseDiagnostic]: InferenceResponseDiagnostic[K] } = {
    schemaVersion: 1, verification: 'unverified', stage, stream: request.stream,
    status: response.status, contentType: media === 'application/json' ? 'json' : media === 'text/event-stream' ? 'sse' : media === undefined ? 'missing' : 'other',
    bodyBytes: body?.byteLength ?? null, json: 'unread', objectMatches: null, modelMatches: null, idValid: null, errorPresent: null,
    choiceCount: null, choiceIndexValid: null, messageRoleValid: null, textFieldsValid: null, finishReason: 'missing',
    toolCount: null, toolNamesDeclared: null, toolArgumentsObject: null, toolIdsValid: null,
    usagePresent: null, usageCountsValid: null, usageTotalMatches: null, completionTokens: null, totalTokens: null,
  };
  if (body === undefined || request.stream) return Object.freeze(result);
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)); }
  catch { result.json = 'invalid'; return Object.freeze(result); }
  if (!object(value)) { result.json = 'other'; return Object.freeze(result); }
  result.json = 'object'; result.objectMatches = value.object === 'chat.completion'; result.modelMatches = value.model === request.model;
  result.idValid = typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 256; result.errorPresent = value.error !== undefined;
  result.choiceCount = Array.isArray(value.choices) ? count(value.choices.length) : null;
  const choice: unknown = Array.isArray(value.choices) ? value.choices[0] : undefined;
  if (object(choice)) {
    result.choiceIndexValid = choice.index === 0;
    const reason = choice.finish_reason;
    result.finishReason = reason === undefined || reason === null ? 'missing'
      : reason === 'stop' || reason === 'tool_calls' || reason === 'length' || reason === 'content_filter' || reason === 'function_call' ? reason : 'other';
    const message = choice.message;
    result.messageRoleValid = object(message) && message.role === 'assistant';
    if (object(message)) {
      result.textFieldsValid = ['content', 'refusal', 'reasoning', 'reasoning_content', 'reasoning_text'].every(key => message[key] === undefined || message[key] === null || typeof message[key] === 'string');
      const tools = message.tool_calls === undefined ? [] : message.tool_calls;
      result.toolCount = Array.isArray(tools) ? count(tools.length) : null;
      // The diagnostic never scans more than the maximum supported declared tools.
      if (Array.isArray(tools) && tools.length <= 256) {
        const ids = new Set<string>();
        result.toolNamesDeclared = tools.every(tool => object(tool) && tool.type === 'function' && object(tool.function) && typeof tool.function.name === 'string' && request.toolNames.has(tool.function.name));
        result.toolArgumentsObject = tools.every(tool => {
          if (!object(tool) || !object(tool.function) || typeof tool.function.arguments !== 'string') return false;
          try { return object(JSON.parse(tool.function.arguments)); } catch { return false; }
        });
        result.toolIdsValid = tools.every(tool => {
          if (!object(tool) || typeof tool.id !== 'string' || tool.id.length === 0 || ids.has(tool.id)) return false;
          ids.add(tool.id); return true;
        });
      }
    }
  }
  result.usagePresent = object(value.usage);
  if (object(value.usage)) {
    const prompt = count(value.usage.prompt_tokens), completion = count(value.usage.completion_tokens), total = count(value.usage.total_tokens);
    result.completionTokens = completion; result.totalTokens = total;
    result.usageCountsValid = prompt !== null && completion !== null && total !== null;
    result.usageTotalMatches = prompt !== null && completion !== null && total !== null && total === prompt + completion;
  }
  return Object.freeze(result);
}

export async function collectCompletion(response: Response, request: ValidatedChat, limits: InferenceLimits, signal: AbortSignal,
  onResponseFailure?: (diagnostic: Readonly<InferenceResponseDiagnostic>) => void): Promise<ParsedCompletion> {
  let body: Uint8Array | undefined;
  let stage: InferenceResponseDiagnostic['stage'] = 'headers';
  try {
    if (!response.ok) throw new InferenceError('INFERENCE_UPSTREAM');
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    requireInference(contentType === (request.stream ? 'text/event-stream' : 'application/json'), 'INFERENCE_RESPONSE');
    const declared = response.headers.get('content-length');
    if (declared !== null) requireInference(/^\d+$/.test(declared) && Number(declared) <= limits.responseBytes, 'INFERENCE_LIMIT');
    stage = 'body'; body = await readBoundedBody(response.body, limits.responseBytes, signal);
    let text: string;
    stage = 'utf8';
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(body); } catch { throw new InferenceError('INFERENCE_RESPONSE'); }
    stage = 'completion';
    const completion = request.stream ? parseStream(text, request, limits) : parseCompletion(text, request, limits);
    return { ...completion, body, contentType };
  } catch (error) {
    if (onResponseFailure && !signal.aborted && error instanceof InferenceError && (error.code === 'INFERENCE_RESPONSE' || error.code === 'INFERENCE_LIMIT')) {
      // Diagnostics cannot change the failing result, release data or replace a receipt.
      try { onResponseFailure(responseDiagnostic(response, request, body, stage)); } catch { /* Optional observer failures are isolated. */ }
    }
    body?.fill(0);
    await response.body?.cancel().catch(() => undefined);
    throw error;
  }
}
