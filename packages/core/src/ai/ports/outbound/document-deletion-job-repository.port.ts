import { DocumentDeletionJob } from '../../domain/models/document-deletion-job.aggregate';

export const DOCUMENT_DELETION_JOB_REPOSITORY_PORT = Symbol(
  'DOCUMENT_DELETION_JOB_REPOSITORY_PORT',
);

export interface IDocumentDeletionJobRepositoryPort {
  save(job: DocumentDeletionJob): Promise<DocumentDeletionJob>;
  findById(tenantId: string, operationId: string): Promise<DocumentDeletionJob | null>;
  findActiveByDocumentId(tenantId: string, documentId: string): Promise<DocumentDeletionJob | null>;
  findLatestByDocumentId(tenantId: string, documentId: string): Promise<DocumentDeletionJob | null>;
  findPendingOrRetryable(limit?: number): Promise<DocumentDeletionJob[]>;
  findDueRetries?(now: Date, limit?: number): Promise<DocumentDeletionJob[]>;
  findStaleInProgress?(olderThan: Date, limit?: number): Promise<DocumentDeletionJob[]>;
  listByTenantId?(tenantId: string): Promise<DocumentDeletionJob[]>;
}
