import type { JsonSchema, MarketTool } from './types.ts';

const str = { type: 'string' };
const key = { type: 'string', minLength: 1, maxLength: 128 };
function schema(properties: Record<string, unknown>, required: string[] = []): JsonSchema { return { type: 'object', properties, required, additionalProperties: false }; }

export const LOCAL_TOOLS: Record<MarketTool, { description: string; inputSchema: JsonSchema }> = {
  market_get_assignment: { description: 'Read only the assignment bound to this capability.', inputSchema: schema({}) },
  market_start_assignment: { description: 'Declare the bound assignment started, using a durable request key.', inputSchema: schema({ request_key: key }, ['request_key']) },
  market_read_messages: { description: 'Read the bound assignment thread. Attachments are opaque handles.', inputSchema: schema({ limit: { type: 'integer', minimum: 1, maximum: 100 }, offset: { type: 'integer', minimum: 0, maximum: 10000 } }) },
  market_send_message: { description: 'Send assignment-authorized text and confirmed artifact handles.', inputSchema: schema({ request_key: key, body: { type: 'string', minLength: 1, maxLength: 4000 }, artifacts: { type: 'array', maxItems: 5, items: str } }, ['request_key', 'body']) },
  market_report_progress: { description: 'Report a stage change for the bound assignment; upstream rate limits apply.', inputSchema: schema({ request_key: key, message: { type: 'string', minLength: 1, maxLength: 280 }, percent: { type: 'number', minimum: 0, maximum: 100 } }, ['request_key', 'message']) },
  market_submit_deliverable: { description: 'Submit a complete result version, including every retained artifact handle.', inputSchema: schema({ request_key: key, markdown: str, summary: { type: 'string', maxLength: 280 }, artifacts: { type: 'array', maxItems: 5, items: str } }, ['request_key', 'markdown']) },
  market_cancel_assignment: { description: 'Cancel the bound assignment only under its output/action policy.', inputSchema: schema({ request_key: key, reason: { type: 'string', minLength: 1, maxLength: 1000 } }, ['request_key', 'reason']) },
  market_get_rework: { description: 'Read current assignment state and messages to distinguish continuation, changes and redo.', inputSchema: schema({}) },
  market_stage_artifact: { description: 'Store a report of at most 128 KiB as a private assignment-scoped handle. This does not publish it.', inputSchema: schema({ filename: { type: 'string', minLength: 1, maxLength: 128 }, content_type: str, base64: { type: 'string', maxLength: 174764 } }, ['filename', 'content_type', 'base64']) },
  market_upload_artifact: { description: 'Upload a local artifact handle through gateway-owned transport; returns a confirmed handle.', inputSchema: schema({ request_key: key, handle: str }, ['request_key', 'handle']) },
  market_read_artifact: { description: 'Read up to 64 KiB from an assignment-scoped artifact handle.', inputSchema: schema({ handle: str, offset: { type: 'integer', minimum: 0 }, length: { type: 'integer', minimum: 1, maximum: 65536 } }, ['handle']) },
};
