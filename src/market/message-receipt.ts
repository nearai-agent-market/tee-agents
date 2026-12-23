import { marketRequire, record } from './errors.ts';

/** Only the bounded acknowledgment persisted by a completed message send. */
export function validateMessageReceipt(value: unknown, assignmentId: string) {
  marketRequire(record(value) && Object.keys(value).length === 4
    && Object.keys(value).every(key => ['recorded', 'messageId', 'assignmentId', 'createdAt'].includes(key))
    && value.recorded === true && value.assignmentId === assignmentId
    && typeof value.messageId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.messageId)
    && typeof value.createdAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value.createdAt)
    && Number.isFinite(Date.parse(value.createdAt)), 'MARKET_COMPATIBILITY');
  marketRequire(new Date(value.createdAt).toISOString().slice(0, 19) === value.createdAt.slice(0, 19), 'MARKET_COMPATIBILITY');
  return { recorded: true as const, messageId: value.messageId, assignmentId, createdAt: value.createdAt };
}
