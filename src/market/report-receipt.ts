import { createHash } from 'node:crypto';
import { marketRequire, record } from './errors.ts';

/** Local submitted-byte identity plus a successful mutation acknowledgment.
 * This is not an upstream stored deliverable hash or buyer acceptance. The
 * audited ordinary self-hosted backend hashes exact UTF-8 markdown; A2A stores
 * a different document. Only an independent ordinary-job observation can bind
 * this digest to the upstream deliverableHash. No normalization is applied.
 */
export function validateReportReceipt(value: unknown, assignmentId: string) {
  marketRequire(record(value) && Object.keys(value).length === 4
    && Object.keys(value).every(key => ['recorded', 'assignmentId', 'submittedMarkdownSha256', 'submittedAt'].includes(key))
    && value.recorded === true && value.assignmentId === assignmentId
    && typeof value.submittedMarkdownSha256 === 'string' && /^[a-f0-9]{64}$/.test(value.submittedMarkdownSha256)
    && typeof value.submittedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|\+00:00)$/.test(value.submittedAt)
    && Number.isFinite(Date.parse(value.submittedAt)), 'MARKET_COMPATIBILITY');
  marketRequire(new Date(value.submittedAt).toISOString().slice(0, 19) === value.submittedAt.slice(0, 19), 'MARKET_COMPATIBILITY');
  return { recorded: true as const, assignmentId, submittedMarkdownSha256: value.submittedMarkdownSha256, submittedAt: value.submittedAt };
}

/** Pinned backend c14f22a9: mcp_submit.rs submit_core_by_assignment returns
 * exactly {ok:true,submitted_at} after committing the assignment submission.
 * The exact request supplies assignment scope; the response echoes no ID/hash.
 */
export function reportAcknowledgment(assignmentId: string, submittedMarkdown: unknown, acknowledgment: unknown) {
  marketRequire(record(acknowledgment) && Object.keys(acknowledgment).length === 2
    && Object.keys(acknowledgment).every(key => ['ok', 'submitted_at'].includes(key))
    && acknowledgment.ok === true, 'MARKET_COMPATIBILITY');
  marketRequire(typeof submittedMarkdown === 'string' && Buffer.byteLength(submittedMarkdown) > 0
    && Buffer.byteLength(submittedMarkdown) <= 256 * 1024
    && Buffer.from(submittedMarkdown, 'utf8').toString('utf8') === submittedMarkdown, 'MARKET_COMPATIBILITY');
  return validateReportReceipt({ recorded: true, assignmentId,
    submittedMarkdownSha256: createHash('sha256').update(submittedMarkdown, 'utf8').digest('hex'),
    submittedAt: acknowledgment.submitted_at }, assignmentId);
}
