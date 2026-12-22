import { requireInference } from './errors.ts';
import { object } from './policy.ts';
import type { InferencePolicy, ValidatedChat } from './types.ts';

const fields = new Set(['model', 'messages', 'tools', 'stream', 'stream_options', 'max_completion_tokens', 'max_tokens', 'temperature', 'top_p', 'stop', 'frequency_penalty', 'presence_penalty', 'seed', 'tool_choice', 'parallel_tool_calls', 'response_format', 'reasoning_effort', 'n']);
const messageFields = new Set(['role', 'content', 'name', 'tool_call_id', 'tool_calls', 'reasoning_content', 'reasoning_text', 'reasoning']);
const namePattern = /^[a-zA-Z0-9_-]{1,128}$/;

function functionCall(value: unknown): void {
  requireInference(object(value) && value.type === 'function' && typeof value.id === 'string' && value.id.length > 0, 'INFERENCE_REQUEST');
  requireInference(object(value.function) && typeof value.function.name === 'string' && namePattern.test(value.function.name) && typeof value.function.arguments === 'string', 'INFERENCE_REQUEST');
  requireInference(Object.keys(value).every(k => ['id', 'type', 'function'].includes(k)) && Object.keys(value.function).every(k => ['name', 'arguments'].includes(k)), 'INFERENCE_REQUEST');
}

export function validateChat(input: unknown, policy: InferencePolicy): ValidatedChat {
  let serialized: string;
  try { serialized = JSON.stringify(input); } catch { requireInference(false, 'INFERENCE_REQUEST'); }
  requireInference(typeof serialized === 'string' && Buffer.byteLength(serialized) <= policy.limits.requestBytes, 'INFERENCE_LIMIT');
  const body: unknown = JSON.parse(serialized);
  requireInference(object(body) && Object.keys(body).every(k => fields.has(k)), 'INFERENCE_REQUEST');
  requireInference(body.model === policy.model, 'INFERENCE_MODEL');
  requireInference(Array.isArray(body.messages) && body.messages.length > 0, 'INFERENCE_REQUEST');
  for (const message of body.messages) {
    requireInference(object(message) && Object.keys(message).every(k => messageFields.has(k)), 'INFERENCE_REQUEST');
    requireInference(typeof message.role === 'string' && ['system', 'developer', 'user', 'assistant', 'tool'].includes(message.role), 'INFERENCE_REQUEST');
    const content = message.content;
    requireInference(typeof content === 'string' || (content === null && message.role === 'assistant') || (content === undefined && message.role === 'assistant' && Array.isArray(message.tool_calls)) || Array.isArray(content), 'INFERENCE_REQUEST');
    if (Array.isArray(content)) for (const part of content) {
      requireInference(object(part) && part.type === 'text' && typeof part.text === 'string' && Object.keys(part).every(k => ['type', 'text'].includes(k)), 'INFERENCE_REQUEST');
    }
    if (message.role === 'tool') requireInference(typeof message.tool_call_id === 'string' && message.tool_call_id.length > 0, 'INFERENCE_REQUEST');
    if (message.name !== undefined) requireInference(typeof message.name === 'string' && namePattern.test(message.name), 'INFERENCE_REQUEST');
    for (const key of ['reasoning_content', 'reasoning_text', 'reasoning']) if (message[key] !== undefined) requireInference(message.role === 'assistant' && typeof message[key] === 'string', 'INFERENCE_REQUEST');
    if (message.tool_calls !== undefined) {
      requireInference(message.role === 'assistant' && Array.isArray(message.tool_calls), 'INFERENCE_REQUEST');
      message.tool_calls.forEach(functionCall);
    }
  }
  requireInference(body.stream === undefined || typeof body.stream === 'boolean', 'INFERENCE_REQUEST');
  const stream = body.stream === true;
  if (body.stream_options !== undefined) requireInference(stream && object(body.stream_options) && Object.keys(body.stream_options).every(k => k === 'include_usage') && body.stream_options.include_usage === true, 'INFERENCE_REQUEST');
  requireInference(!(body.max_tokens !== undefined && body.max_completion_tokens !== undefined), 'INFERENCE_REQUEST');
  const outputTokens = body.max_completion_tokens ?? body.max_tokens;
  requireInference(Number.isSafeInteger(outputTokens) && Number(outputTokens) > 0 && Number(outputTokens) <= policy.limits.maxOutputTokens, 'INFERENCE_LIMIT');
  requireInference(body.n === undefined || body.n === 1, 'INFERENCE_REQUEST');
  const toolNames = new Set<string>();
  if (body.tools !== undefined) {
    requireInference(Array.isArray(body.tools) && body.tools.length <= 256, 'INFERENCE_REQUEST');
    for (const tool of body.tools) {
      requireInference(object(tool) && tool.type === 'function' && object(tool.function), 'INFERENCE_REQUEST');
      requireInference(Object.keys(tool).every(k => ['type', 'function'].includes(k)), 'INFERENCE_REQUEST');
      const f = tool.function;
      requireInference(typeof f.name === 'string' && namePattern.test(f.name) && !toolNames.has(f.name), 'INFERENCE_REQUEST');
      requireInference(Object.keys(f).every(k => ['name', 'description', 'parameters', 'strict'].includes(k)), 'INFERENCE_REQUEST');
      if (f.description !== undefined) requireInference(typeof f.description === 'string', 'INFERENCE_REQUEST');
      requireInference(object(f.parameters), 'INFERENCE_REQUEST');
      if (f.strict !== undefined) requireInference(typeof f.strict === 'boolean', 'INFERENCE_REQUEST');
      toolNames.add(f.name);
    }
  }
  if (body.tool_choice !== undefined) {
    const choice = body.tool_choice;
    requireInference((typeof choice === 'string' && ['none', 'auto', 'required'].includes(choice)) || (object(choice) && choice.type === 'function' && object(choice.function) && typeof choice.function.name === 'string' && toolNames.has(choice.function.name) && Object.keys(choice).every(k => ['type', 'function'].includes(k)) && Object.keys(choice.function).length === 1), 'INFERENCE_REQUEST');
  }
  if (body.parallel_tool_calls !== undefined) requireInference(typeof body.parallel_tool_calls === 'boolean', 'INFERENCE_REQUEST');
  for (const field of ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty']) if (body[field] !== undefined) requireInference(typeof body[field] === 'number' && Number.isFinite(body[field]), 'INFERENCE_REQUEST');
  if (body.seed !== undefined) requireInference(Number.isSafeInteger(body.seed), 'INFERENCE_REQUEST');
  if (body.stop !== undefined) requireInference(typeof body.stop === 'string' || (Array.isArray(body.stop) && body.stop.length <= 4 && body.stop.every(v => typeof v === 'string')), 'INFERENCE_REQUEST');
  if (body.reasoning_effort !== undefined) requireInference(typeof body.reasoning_effort === 'string' && ['none', 'minimal', 'low', 'medium', 'high'].includes(body.reasoning_effort), 'INFERENCE_REQUEST');
  if (body.response_format !== undefined) requireInference(object(body.response_format) && typeof body.response_format.type === 'string' && ['text', 'json_object'].includes(body.response_format.type) && Object.keys(body.response_format).length === 1, 'INFERENCE_REQUEST');
  // Usage is required for post-response budget accounting.
  if (stream) body.stream_options = { include_usage: true };
  serialized = JSON.stringify(body);
  requireInference(Buffer.byteLength(serialized) <= policy.limits.requestBytes, 'INFERENCE_LIMIT');
  const choice = body.tool_choice;
  const stopToolCallName = policy.responseCompatibility?.allowStopForForcedToolCalls === true
    && object(choice) && object(choice.function) && typeof choice.function.name === 'string'
    ? choice.function.name : undefined;
  return { serialized, stream, model: policy.model, outputTokens: Number(outputTokens), toolNames,
    ...(stopToolCallName === undefined ? {} : { stopToolCallName }) };
}
