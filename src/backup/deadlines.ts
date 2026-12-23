/** Fixed diagnostic vocabulary; repository names, command output and keys never appear here. */
export const backupDeadlineCode = {
  queue: 'BACKUP_QUEUE_TIMEOUT', authority: 'BACKUP_AUTHORITY_TIMEOUT', key: 'BACKUP_KEY_TIMEOUT',
  repository: 'BACKUP_REPOSITORY_TIMEOUT', snapshots: 'BACKUP_SNAPSHOTS_TIMEOUT', init: 'BACKUP_INIT_TIMEOUT',
  backup: 'BACKUP_SAVE_TIMEOUT', check: 'BACKUP_CHECK_TIMEOUT', restore: 'BACKUP_RESTORE_TIMEOUT',
  forget: 'BACKUP_FORGET_TIMEOUT', prune: 'BACKUP_PRUNE_TIMEOUT', purge: 'BACKUP_PURGE_TIMEOUT',
} as const;
export type BackupPhase = keyof typeof backupDeadlineCode;
