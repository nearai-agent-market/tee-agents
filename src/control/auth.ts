import { createHash } from 'node:crypto';
import { invariant } from '../core/errors.ts';
import { identifier } from '../core/validate.ts';

export class TenantAuthenticator {
  private readonly records = new Map<string, string>();
  constructor(entries: { tenantId: string; token: string }[]) {
    invariant(entries.length > 0, 'AUTH_CONFIG_REQUIRED', 'At least one tenant credential is required.', 503);
    for (const entry of entries) {
      identifier(entry.tenantId);
      invariant(typeof entry.token === 'string' && entry.token.length >= 32 && entry.token.length <= 256, 'INVALID_AUTH_CONFIG', 'Tenant credentials must contain at least 32 characters.', 503);
      const hash = this.hash(entry.token);
      invariant(!this.records.has(hash), 'INVALID_AUTH_CONFIG', 'Duplicate credential.', 503);
      this.records.set(hash, entry.tenantId);
    }
  }
  private hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
  authenticate(header: string | undefined): string {
    invariant(typeof header === 'string' && header.startsWith('Bearer ') && header.length <= 263, 'UNAUTHORIZED', 'Authentication required.', 401);
    const tenant = this.records.get(this.hash(header.slice(7)));
    invariant(tenant, 'UNAUTHORIZED', 'Authentication required.', 401);
    return tenant;
  }
}
