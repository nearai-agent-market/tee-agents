import { invariant } from '../core/errors.ts';

// Match the pinned SDK's UUIDv4 version/variant rules. Other 32-hex strings
// would be interpreted by its generic `id` selector as names/opaque aliases.
const uuid = /^(?:[a-f0-9]{12}4[a-f0-9]{3}[89ab][a-f0-9]{15}|[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/i;

/** Exact management UUIDs only: an app/name alias can select another replica. */
export function canonicalManagementId(value: unknown): string {
  invariant(typeof value === 'string' && uuid.test(value), 'PHALA_EXACT_ID_REQUIRED', 'An exact management VM UUID is required; app and name aliases are not accepted.');
  return value.replaceAll('-', '').toLowerCase();
}

/**
 * In the pinned 2026 API, `id` is an opaque record ID and `vm_uuid` identifies
 * the management VM. Missing UUIDs cannot establish exact-instance identity.
 * Never substitute an app, name, opaque ID, or attested runtime instance ID.
 */
export function managementIdFromRow(row: Record<string, unknown>): string {
  invariant(typeof row.id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(row.id), 'PHALA_RESPONSE_INVALID', 'Phala omitted its management record ID.');
  const canonical = canonicalManagementId(row.vm_uuid);
  // Older/equivalent responses can repeat the UUID in id. If they do, the two
  // exact UUIDs must agree; never silently choose one contradictory identity.
  if (uuid.test(row.id)) invariant(canonicalManagementId(row.id) === canonical, 'PHALA_WORKER_IDENTITY', 'Phala returned conflicting management UUIDs.');
  return canonical;
}
