import { marketRequire, record } from './errors.ts';
import type { JsonSchema, McpTool, McpTransport } from './types.ts';

/** Known worker fields, checked against authenticated discovery before use. */
export const REQUIRED_TOOLS: Record<string, Record<string, string>> = {
  marketplace__list_my_assignments: { status: 'string', limit: 'integer', offset: 'integer' },
  marketplace__start_assignment: { assignment_id: 'string' },
  marketplace__read_messages: { assignment_id: 'string', limit: 'integer', offset: 'integer' },
  marketplace__send_message: { assignment_id: 'string', body: 'string', client_request_id: 'string', attachment_ids: 'array' },
  marketplace__report_progress: { assignment_id: 'string', message: 'string', percent: 'number' },
  marketplace__submit_deliverable: { assignment_id: 'string', deliverable_markdown: 'string', deliverable_summary: 'string', files: 'array' },
  marketplace__cancel_assignment: { assignment_id: 'string', reason: 'string' },
  marketplace__upload_file: { filename: 'string', byte_size: 'integer', link: 'boolean' },
  marketplace__confirm_upload: { upload_id: 'string' },
};

function schemaType(schema: unknown, expected: string): boolean {
  if (!record(schema)) return false;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  return types.includes(expected) || ((expected === 'integer' || expected === 'number') && (types.includes('integer') || types.includes('number')));
}

/** Reject unimplemented schema features; never claim compatibility by ignoring a constraint. */
function checkSchema(schema: unknown, depth = 0): asserts schema is JsonSchema {
  marketRequire(record(schema) && depth < 16, 'MARKET_COMPATIBILITY');
  const supported = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems', 'description', 'title', '$schema', 'default', 'format']);
  marketRequire(Object.keys(schema).every(k => supported.has(k)), 'MARKET_COMPATIBILITY');
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  marketRequire(types.every(t => ['object', 'array', 'string', 'integer', 'number', 'boolean', 'null'].includes(String(t))), 'MARKET_COMPATIBILITY');
  if (schema.properties !== undefined) {
    marketRequire(record(schema.properties), 'MARKET_COMPATIBILITY');
    for (const child of Object.values(schema.properties)) checkSchema(child, depth + 1);
  }
  if (schema.items !== undefined) checkSchema(schema.items, depth + 1);
  if (schema.additionalProperties !== undefined) marketRequire(typeof schema.additionalProperties === 'boolean', 'MARKET_COMPATIBILITY');
  if (schema.required !== undefined) marketRequire(Array.isArray(schema.required) && schema.required.every(k => typeof k === 'string'), 'MARKET_COMPATIBILITY');
  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems']) if (schema[key] !== undefined) marketRequire(Number.isSafeInteger(schema[key]) && Number(schema[key]) >= 0, 'MARKET_COMPATIBILITY');
  for (const key of ['minimum', 'maximum']) if (schema[key] !== undefined) marketRequire(typeof schema[key] === 'number' && Number.isFinite(schema[key]), 'MARKET_COMPATIBILITY');
  if (schema.enum !== undefined) marketRequire(Array.isArray(schema.enum) && schema.enum.length > 0, 'MARKET_COMPATIBILITY');
  if (schema.format !== undefined) marketRequire(['uuid', 'uri', 'date-time'].includes(String(schema.format)), 'MARKET_COMPATIBILITY');
}

export function validateSchemaValue(schema: JsonSchema, value: unknown): void {
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  const matches = types.some(t => t === 'null' ? value === null : t === 'object' ? record(value) : t === 'array' ? Array.isArray(value) : t === 'integer' ? Number.isSafeInteger(value) : t === 'number' ? typeof value === 'number' && Number.isFinite(value) : typeof value === t);
  marketRequire(matches, 'MARKET_REQUEST');
  if (schema.enum !== undefined) marketRequire(Array.isArray(schema.enum) && schema.enum.some(v => JSON.stringify(v) === JSON.stringify(value)), 'MARKET_REQUEST');
  if (schema.const !== undefined) marketRequire(JSON.stringify(schema.const) === JSON.stringify(value), 'MARKET_REQUEST');
  if (typeof value === 'string') {
    if (schema.minLength !== undefined) marketRequire(value.length >= Number(schema.minLength), 'MARKET_REQUEST');
    if (schema.maxLength !== undefined) marketRequire(value.length <= Number(schema.maxLength), 'MARKET_REQUEST');
    if (schema.format === 'uuid') marketRequire(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value), 'MARKET_REQUEST');
    if (schema.format === 'uri') { try { new URL(value); } catch { marketRequire(false, 'MARKET_REQUEST'); } }
    if (schema.format === 'date-time') marketRequire(Number.isFinite(Date.parse(value)), 'MARKET_REQUEST');
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined) marketRequire(value >= Number(schema.minimum), 'MARKET_REQUEST');
    if (schema.maximum !== undefined) marketRequire(value <= Number(schema.maximum), 'MARKET_REQUEST');
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined) marketRequire(value.length >= Number(schema.minItems), 'MARKET_REQUEST');
    if (schema.maxItems !== undefined) marketRequire(value.length <= Number(schema.maxItems), 'MARKET_REQUEST');
    if (record(schema.items)) for (const item of value) validateSchemaValue(schema.items, item);
  }
  if (record(value)) {
    const properties = record(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) for (const key of schema.required) marketRequire(typeof key === 'string' && Object.hasOwn(value, key), 'MARKET_REQUEST');
    for (const [key, item] of Object.entries(value)) {
      if (record(properties[key])) validateSchemaValue(properties[key], item);
      else marketRequire(schema.additionalProperties !== false, 'MARKET_REQUEST');
    }
  }
}

export async function discoverMarket(transport: McpTransport, signal: AbortSignal, maxPages: number): Promise<Map<string, McpTool>> {
  const initialized = await transport.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tee-agents-market-gateway', version: '0.1.0' } }, signal);
  marketRequire(record(initialized) && initialized.protocolVersion === '2025-06-18', 'MARKET_COMPATIBILITY');
  const all = new Map<string, McpTool>(); let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const result = await transport.request('tools/list', cursor === undefined ? {} : { cursor }, signal);
    marketRequire(record(result) && Array.isArray(result.tools) && result.tools.length <= 2048, 'MARKET_COMPATIBILITY');
    for (const item of result.tools) {
      marketRequire(record(item) && typeof item.name === 'string' && !all.has(item.name) && record(item.inputSchema), 'MARKET_COMPATIBILITY');
      all.set(item.name, { name: item.name, inputSchema: item.inputSchema });
    }
    if (result.nextCursor === undefined) { cursor = undefined; break; }
    marketRequire(typeof result.nextCursor === 'string' && result.nextCursor !== cursor, 'MARKET_COMPATIBILITY'); cursor = result.nextCursor;
  }
  marketRequire(cursor === undefined, 'MARKET_LIMIT');
  for (const [name, fields] of Object.entries(REQUIRED_TOOLS)) {
    const tool = all.get(name); marketRequire(tool && tool.inputSchema.type === 'object' && record(tool.inputSchema.properties), 'MARKET_COMPATIBILITY');
    checkSchema(tool.inputSchema);
    for (const [field, type] of Object.entries(fields)) marketRequire(schemaType(tool.inputSchema.properties[field], type), 'MARKET_COMPATIBILITY');
    const required = tool.inputSchema.required ?? [];
    marketRequire(Array.isArray(required) && required.every(k => typeof k === 'string' && Object.hasOwn(fields, k)), 'MARKET_COMPATIBILITY');
  }
  // Connector, bidding and hiring tools never enter this catalog.
  return new Map([...all].filter(([name]) => Object.hasOwn(REQUIRED_TOOLS, name)));
}
