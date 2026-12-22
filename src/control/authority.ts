import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { ThreadScope } from '../core/contracts.ts';
import { invariant } from '../core/errors.ts';
import { identifier } from '../core/validate.ts';

/** Keep this directory outside metadata-database backup/restore operations. */
export class AuthorityLedger {
  readonly epoch: string;
  readonly directory: string;
  private readonly deleted = new Map<string, ThreadScope>();
  private readonly log: string;

  constructor(directory: string, existingDatabase: boolean) {
    this.directory = directory;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const epochFile = join(directory, 'epoch');
    this.log = join(directory, 'deletions.jsonl');
    invariant(!existingDatabase || (existsSync(epochFile) && existsSync(this.log)), 'AUTHORITY_MISSING', 'Existing metadata requires its independent authority ledger.', 503);
    if (!existsSync(epochFile)) {
      const fd = openSync(epochFile, 'wx', 0o600);
      try { writeSync(fd, randomUUID()); fsyncSync(fd); } finally { closeSync(fd); }
    }
    if (!existsSync(this.log)) writeFileSync(this.log, '', { flag: 'wx', mode: 0o600 });
    this.epoch = identifier(readFileSync(epochFile, 'utf8').trim());
    for (const line of readFileSync(this.log, 'utf8').split('\n').filter(Boolean)) {
      const item = JSON.parse(line) as ThreadScope;
      identifier(item.tenantId); identifier(item.threadId);
      this.deleted.set(this.key(item), item);
    }
    const fd = openSync(directory, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
  private key(scope: ThreadScope): string { return `${scope.tenantId}/${scope.threadId}`; }
  contains(scope: ThreadScope): boolean { return this.deleted.has(this.key(scope)); }
  entries(): ThreadScope[] { return [...this.deleted.values()]; }
  tombstone(scope: ThreadScope): void {
    identifier(scope.tenantId); identifier(scope.threadId);
    if (this.contains(scope)) return;
    const fd = openSync(this.log, 'a', 0o600);
    try { writeSync(fd, `${JSON.stringify({ tenantId: scope.tenantId, threadId: scope.threadId })}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    this.deleted.set(this.key(scope), { ...scope });
  }
}
