export enum DocumentLifecycleStatus {
  ACTIVE = 'ACTIVE',
  ARCHIVED = 'ARCHIVED',
  DELETION_PENDING = 'DELETION_PENDING',
  DELETION_IN_PROGRESS = 'DELETION_IN_PROGRESS',
  DELETION_FAILED = 'DELETION_FAILED',
  DELETED = 'DELETED',
}

export const DELETION_LIFECYCLE_STATUSES: ReadonlySet<DocumentLifecycleStatus> = new Set([
  DocumentLifecycleStatus.DELETION_PENDING,
  DocumentLifecycleStatus.DELETION_IN_PROGRESS,
  DocumentLifecycleStatus.DELETION_FAILED,
  DocumentLifecycleStatus.DELETED,
]);
