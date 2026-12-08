import { PrismaClient, DocumentDeletionJobStatus as PrismaStatus } from '@prisma/client';
import {
  DeletionFailureClassification,
  DocumentDeletionJob,
  DocumentDeletionJobStatus,
} from '../../../../domain/models/document-deletion-job.aggregate';
import { IDocumentDeletionJobRepositoryPort } from '../../../../ports/outbound/document-deletion-job-repository.port';

export class PrismaDocumentDeletionJobRepository implements IDocumentDeletionJobRepositoryPort {
  constructor(private readonly prisma: PrismaClient) {}

  public async save(job: DocumentDeletionJob): Promise<DocumentDeletionJob> {
    const raw = await this.prisma.documentDeletionJob.upsert({
      where: { id: job.id },
      create: {
        id: job.id,
        tenantId: job.tenantId,
        documentId: job.documentId,
        requestedBy: job.requestedBy,
        correlationId: job.correlationId,
        status: job.status as unknown as PrismaStatus,
        deletionScope: job.deletionScope,
        targetVersionIds: [...job.targetVersionIds],
        attemptCount: job.attemptCount,
        maxAttempts: job.maxAttempts,
        vectorsCleaned: job.vectorsCleaned,
        chunksCleaned: job.chunksCleaned,
        storageCleaned: job.storageCleaned,
        citationsRedacted: job.citationsRedacted,
        lastErrorCode: job.lastErrorCode,
        lastErrorMessage: job.lastErrorMessage,
        failureClassification: job.failureClassification,
        requestedAt: job.requestedAt,
        lastAttemptAt: job.lastAttemptAt,
        nextRetryAt: job.nextRetryAt,
        startedAt: job.startedAt,
        completedAt: job.completedAt,
      },
      update: {
        status: job.status as unknown as PrismaStatus,
        attemptCount: job.attemptCount,
        vectorsCleaned: job.vectorsCleaned,
        chunksCleaned: job.chunksCleaned,
        storageCleaned: job.storageCleaned,
        citationsRedacted: job.citationsRedacted,
        lastErrorCode: job.lastErrorCode,
        lastErrorMessage: job.lastErrorMessage,
        failureClassification: job.failureClassification,
        lastAttemptAt: job.lastAttemptAt,
        nextRetryAt: job.nextRetryAt,
        startedAt: job.startedAt,
        completedAt: job.completedAt,
      },
    });
    return this.toDomain(raw);
  }

  public async findById(
    tenantId: string,
    operationId: string,
  ): Promise<DocumentDeletionJob | null> {
    const raw = await this.prisma.documentDeletionJob.findFirst({
      where: { id: operationId, tenantId },
    });
    return raw ? this.toDomain(raw) : null;
  }

  public async findActiveByDocumentId(
    tenantId: string,
    documentId: string,
  ): Promise<DocumentDeletionJob | null> {
    const raw = await this.prisma.documentDeletionJob.findFirst({
      where: {
        tenantId,
        documentId,
        status: {
          in: [
            PrismaStatus.ACCEPTED,
            PrismaStatus.IN_PROGRESS,
            PrismaStatus.RETRY_PENDING,
            PrismaStatus.FAILED,
            PrismaStatus.PARTIAL_FAILED,
            PrismaStatus.MANUAL_INTERVENTION_REQUIRED,
          ],
        },
      },
      orderBy: { requestedAt: 'desc' },
    });
    return raw ? this.toDomain(raw) : null;
  }

  public async findLatestByDocumentId(
    tenantId: string,
    documentId: string,
  ): Promise<DocumentDeletionJob | null> {
    const raw = await this.prisma.documentDeletionJob.findFirst({
      where: { tenantId, documentId },
      orderBy: { requestedAt: 'desc' },
    });
    return raw ? this.toDomain(raw) : null;
  }

  public async findPendingOrRetryable(limit = 20): Promise<DocumentDeletionJob[]> {
    const rows = await this.prisma.documentDeletionJob.findMany({
      where: {
        status: {
          in: [
            PrismaStatus.ACCEPTED,
            PrismaStatus.RETRY_PENDING,
            PrismaStatus.FAILED,
            PrismaStatus.PARTIAL_FAILED,
          ],
        },
      },
      orderBy: { requestedAt: 'asc' },
      take: limit,
    });
    return rows.map((r) => this.toDomain(r));
  }

  public async findDueRetries(now: Date, limit = 20): Promise<DocumentDeletionJob[]> {
    const rows = await this.prisma.documentDeletionJob.findMany({
      where: {
        OR: [
          { status: PrismaStatus.ACCEPTED },
          {
            status: PrismaStatus.RETRY_PENDING,
            nextRetryAt: { lte: now },
          },
        ],
      },
      orderBy: { requestedAt: 'asc' },
      take: limit,
    });
    return rows.map((r) => this.toDomain(r));
  }

  public async findStaleInProgress(olderThan: Date, limit = 50): Promise<DocumentDeletionJob[]> {
    const rows = await this.prisma.documentDeletionJob.findMany({
      where: {
        status: PrismaStatus.IN_PROGRESS,
        lastAttemptAt: { lt: olderThan },
      },
      orderBy: { lastAttemptAt: 'asc' },
      take: limit,
    });
    return rows.map((r) => this.toDomain(r));
  }

  public async listByTenantId(tenantId: string): Promise<DocumentDeletionJob[]> {
    const rows = await this.prisma.documentDeletionJob.findMany({
      where: { tenantId },
      orderBy: { requestedAt: 'desc' },
    });
    return rows.map((r) => this.toDomain(r));
  }

  private toDomain(raw: {
    id: string;
    tenantId: string;
    documentId: string;
    requestedBy: string;
    correlationId: string;
    status: PrismaStatus;
    deletionScope: string;
    targetVersionIds: string[];
    attemptCount: number;
    maxAttempts: number;
    vectorsCleaned: boolean;
    chunksCleaned: boolean;
    storageCleaned: boolean;
    citationsRedacted: boolean;
    failureClassification: string | null;
    lastErrorCode: string | null;
    lastErrorMessage: string | null;
    requestedAt: Date;
    lastAttemptAt: Date | null;
    nextRetryAt: Date | null;
    startedAt: Date | null;
    completedAt: Date | null;
    updatedAt: Date;
  }): DocumentDeletionJob {
    return DocumentDeletionJob.reconstitute({
      id: raw.id,
      tenantId: raw.tenantId,
      documentId: raw.documentId,
      requestedBy: raw.requestedBy,
      correlationId: raw.correlationId,
      status: raw.status as unknown as DocumentDeletionJobStatus,
      deletionScope: raw.deletionScope,
      targetVersionIds: raw.targetVersionIds,
      attemptCount: raw.attemptCount,
      maxAttempts: raw.maxAttempts,
      vectorsCleaned: raw.vectorsCleaned,
      chunksCleaned: raw.chunksCleaned,
      storageCleaned: raw.storageCleaned,
      citationsRedacted: raw.citationsRedacted,
      failureClassification:
        (raw.failureClassification as DeletionFailureClassification | null) ?? null,
      lastErrorCode: raw.lastErrorCode,
      lastErrorMessage: raw.lastErrorMessage,
      requestedAt: raw.requestedAt,
      lastAttemptAt: raw.lastAttemptAt,
      nextRetryAt: raw.nextRetryAt,
      startedAt: raw.startedAt,
      completedAt: raw.completedAt,
      updatedAt: raw.updatedAt,
    });
  }
}
