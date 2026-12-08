import { Prisma, PrismaClient } from '@prisma/client';
import { KnowledgeDocument } from '../../../../domain/models/knowledge-document.aggregate';
import { DocumentLifecycleStatus } from '../../../../domain/enums/document-lifecycle-status.enum';
import { DocumentId } from '../../../../domain/value-objects/document-id.vo';
import {
  FindDocumentsFilter,
  IKnowledgeDocumentRepositoryPort,
  KnowledgeDocumentMetrics,
} from '../../../../ports/outbound/knowledge-document-repository.port';
import { PrismaKnowledgeDocumentMapper } from '../mappers/prisma-knowledge-document.mapper';
import {
  DocumentAlreadyDeletedException,
  DocumentNotFoundException,
  DocumentVersionConflictException,
  DuplicateDocumentVersionException,
  UnauthorizedDocumentAccessException,
} from '../../../../domain/exceptions/knowledge-document.exceptions';
import { AiDomainException } from '../../../../domain/exceptions/ai-provider.exceptions';

/**
 * PostgreSQL and Prisma implementation of IKnowledgeDocumentRepositoryPort.
 * Enforces strict tenant isolation, transactional atomicity, and version immutability.
 */
export class PrismaKnowledgeDocumentRepository implements IKnowledgeDocumentRepositoryPort {
  constructor(private readonly prisma: PrismaClient) {}

  public async save(document: KnowledgeDocument): Promise<KnowledgeDocument> {
    const docIdStr = document.id.value;
    const tenantId = document.tenantId;

    try {
      await this.prisma.$transaction(async (tx) => {
        // 1. Verify tenant consistency and lifecycle concurrency invariants if document exists
        const existing = await tx.knowledgeDocument.findUnique({
          where: { id: docIdStr },
          select: { tenantId: true, lifecycleStatus: true, version: true, deletedAt: true },
        });

        if (existing && existing.tenantId !== tenantId) {
          throw new UnauthorizedDocumentAccessException(
            `Cross-tenant document mutation forbidden. Document '${docIdStr}' belongs to '${existing.tenantId}'.`,
          );
        }

        if (existing) {
          if (existing.lifecycleStatus === 'DELETED') {
            throw new DocumentAlreadyDeletedException(docIdStr);
          }

          const existingIsDeletion =
            existing.deletedAt !== null ||
            existing.lifecycleStatus === 'DELETION_PENDING' ||
            existing.lifecycleStatus === 'DELETION_IN_PROGRESS' ||
            existing.lifecycleStatus === 'DELETION_FAILED';

          // Prevent concurrent background jobs / version activation from reactivating a deleted doc
          if (
            existingIsDeletion &&
            document.lifecycleStatus === DocumentLifecycleStatus.ACTIVE &&
            document.version <= existing.version
          ) {
            throw new DocumentAlreadyDeletedException(docIdStr);
          }

          // Prevent stale concurrent writes from overwriting newer lifecycle state
          if (
            existingIsDeletion &&
            existing.lifecycleStatus !== 'DELETION_PENDING' &&
            document.lifecycleStatus === DocumentLifecycleStatus.ACTIVE
          ) {
            throw new DocumentAlreadyDeletedException(docIdStr);
          }
        }

        // 2. Upsert parent document aggregate root
        await tx.knowledgeDocument.upsert({
          where: { id: docIdStr },
          create: {
            id: docIdStr,
            tenantId,
            title: document.title,
            description: document.description,
            uploadedBy: document.uploadedBy,
            visibilityScope: document.visibilityScope,
            category: PrismaKnowledgeDocumentMapper.toPrismaCategory(document.category),
            dataClassification: PrismaKnowledgeDocumentMapper.toPrismaDataClassification(
              document.dataClassification,
            ),
            approvalStatus: PrismaKnowledgeDocumentMapper.toPrismaApprovalStatus(
              document.approvalStatus,
            ),
            quarantineReason: document.quarantineReason,
            reviewedBy: document.reviewedBy,
            reviewedAt: document.reviewedAt,
            lifecycleStatus: PrismaKnowledgeDocumentMapper.toPrismaLifecycleStatus(
              document.lifecycleStatus,
            ),
            currentVersionId: document.currentVersionId,
            activeVersionId: document.activeVersionId,
            legalHold: document.legalHold,
            holdReason: document.holdReason,
            version: document.version,
            createdAt: document.createdAt,
            updatedAt: document.updatedAt,
            archivedAt: document.archivedAt,
            deletedAt: document.deletedAt,
          },
          update: {
            title: document.title,
            description: document.description,
            visibilityScope: document.visibilityScope,
            category: PrismaKnowledgeDocumentMapper.toPrismaCategory(document.category),
            dataClassification: PrismaKnowledgeDocumentMapper.toPrismaDataClassification(
              document.dataClassification,
            ),
            approvalStatus: PrismaKnowledgeDocumentMapper.toPrismaApprovalStatus(
              document.approvalStatus,
            ),
            quarantineReason: document.quarantineReason,
            reviewedBy: document.reviewedBy,
            reviewedAt: document.reviewedAt,
            lifecycleStatus: PrismaKnowledgeDocumentMapper.toPrismaLifecycleStatus(
              document.lifecycleStatus,
            ),
            currentVersionId: document.currentVersionId,
            activeVersionId: document.activeVersionId,
            legalHold: document.legalHold,
            holdReason: document.holdReason,
            version: document.version,
            updatedAt: document.updatedAt,
            archivedAt: document.archivedAt,
            deletedAt: document.deletedAt,
          },
        });

        // 3. Atomically persist versions (binary metadata immutable; lifecycle status updatable)
        for (const v of document.getAllVersions()) {
          await tx.documentVersion.upsert({
            where: {
              unique_document_version_number: {
                documentId: docIdStr,
                versionNumber: v.versionNumber,
              },
            },
            create: {
              id: v.id,
              documentId: docIdStr,
              versionNumber: v.versionNumber,
              status: PrismaKnowledgeDocumentMapper.toPrismaVersionStatus(v.status),
              originalFileName: v.originalFileName,
              mimeType: v.mimeType,
              fileSize: v.fileSize,
              checksum: v.checksum,
              storageKey: v.storageKey,
              language: v.language,
              uploadedBy: v.uploadedBy,
              createdAt: v.createdAt,
            },
            update: {
              status: PrismaKnowledgeDocumentMapper.toPrismaVersionStatus(v.status),
            },
          });
        }
      });

      return document;
    } catch (error: unknown) {
      if (error instanceof AiDomainException) {
        throw error;
      }

      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const target = String(error.meta?.target || '');
        if (target.includes('checksum')) {
          throw new DuplicateDocumentVersionException(
            'Checksum already registered in this document.',
            0,
          );
        }
        if (target.includes('version_number')) {
          throw new DocumentVersionConflictException(
            `Version conflict detected for document '${docIdStr}'.`,
          );
        }
      }

      throw error;
    }
  }

  public async findById(
    tenantId: string,
    id: DocumentId | string,
  ): Promise<KnowledgeDocument | null> {
    const idStr = typeof id === 'string' ? id.trim() : id.value;
    if (!idStr || !tenantId) return null;

    const raw = await this.prisma.knowledgeDocument.findFirst({
      where: {
        id: idStr,
        tenantId: tenantId.trim(),
      },
      include: {
        versions: {
          orderBy: { versionNumber: 'asc' },
        },
      },
    });

    if (!raw) return null;
    return PrismaKnowledgeDocumentMapper.toDomain(raw);
  }

  public async findByChecksum(
    tenantId: string,
    checksum: string,
  ): Promise<KnowledgeDocument | null> {
    if (!checksum || !tenantId) return null;

    const versionRecord = await this.prisma.documentVersion.findFirst({
      where: {
        checksum: checksum.trim().toLowerCase(),
        document: {
          tenantId: tenantId.trim(),
          deletedAt: null,
        },
      },
      include: {
        document: {
          include: {
            versions: {
              orderBy: { versionNumber: 'asc' },
            },
          },
        },
      },
    });

    if (!versionRecord?.document) return null;
    return PrismaKnowledgeDocumentMapper.toDomain(versionRecord.document);
  }

  private buildWhereClause(
    tenantId: string,
    filter?: FindDocumentsFilter,
  ): Prisma.KnowledgeDocumentWhereInput {
    const where: Prisma.KnowledgeDocumentWhereInput = {
      tenantId: tenantId.trim(),
    };

    if (!filter?.includeDeleted) {
      where.deletedAt = null;
    }

    if (filter?.visibilityScopes && filter.visibilityScopes.length > 0) {
      if (filter.visibilityScope) {
        where.visibilityScope = filter.visibilityScopes.includes(filter.visibilityScope)
          ? filter.visibilityScope
          : { in: [] };
      } else {
        where.visibilityScope = { in: filter.visibilityScopes };
      }
    } else if (filter?.visibilityScope) {
      where.visibilityScope = filter.visibilityScope;
    }

    if (filter?.search) {
      where.title = {
        contains: filter.search.trim(),
        mode: 'insensitive',
      };
    }

    if (filter?.uploadedBy) {
      where.uploadedBy = filter.uploadedBy.trim();
    }

    if (filter?.mimeType) {
      where.versions = {
        some: {
          mimeType: filter.mimeType.trim(),
        },
      };
    }

    if (filter?.createdFrom || filter?.createdTo) {
      where.createdAt = {};
      if (filter.createdFrom) {
        where.createdAt.gte = filter.createdFrom;
      }
      if (filter.createdTo) {
        where.createdAt.lte = filter.createdTo;
      }
    }

    return where;
  }

  public async findAll(
    tenantId: string,
    filter?: FindDocumentsFilter,
  ): Promise<KnowledgeDocument[]> {
    if (!tenantId) return [];

    const where = this.buildWhereClause(tenantId, filter);
    const orderField = filter?.orderBy ?? 'createdAt';
    const orderDirection = filter?.orderDirection ?? 'desc';

    const records = await this.prisma.knowledgeDocument.findMany({
      where,
      include: {
        versions: {
          orderBy: { versionNumber: 'asc' },
        },
      },
      orderBy: [{ [orderField]: orderDirection }, { id: 'asc' }],
      take: filter?.limit,
      skip: filter?.offset,
    });

    return records.map((r) => PrismaKnowledgeDocumentMapper.toDomain(r));
  }

  public async count(tenantId: string, filter?: FindDocumentsFilter): Promise<number> {
    if (!tenantId) return 0;
    const where = this.buildWhereClause(tenantId, filter);
    return this.prisma.knowledgeDocument.count({ where });
  }

  public async getMetrics(
    tenantId: string,
    filter?: FindDocumentsFilter,
  ): Promise<KnowledgeDocumentMetrics> {
    const empty: KnowledgeDocumentMetrics = {
      totalDocuments: 0,
      indexedCount: 0,
      processingCount: 0,
      failedCount: 0,
      cancelledCount: 0,
      untrackedCount: 0,
    };

    const normalizedTenantId = tenantId?.trim();
    if (!normalizedTenantId) {
      return empty;
    }

    const conditions: Prisma.Sql[] = [Prisma.sql`kd.tenant_id = ${normalizedTenantId}`];

    if (!filter?.includeDeleted) {
      conditions.push(Prisma.sql`kd.deleted_at IS NULL`);
    }

    if (filter?.visibilityScopes && filter.visibilityScopes.length > 0) {
      if (filter.visibilityScope) {
        if (!filter.visibilityScopes.includes(filter.visibilityScope)) {
          return empty;
        }
        conditions.push(Prisma.sql`kd.visibility_scope::text = ${filter.visibilityScope}`);
      } else {
        conditions.push(
          Prisma.sql`kd.visibility_scope::text IN (${Prisma.join(filter.visibilityScopes)})`,
        );
      }
    } else if (filter?.visibilityScope) {
      conditions.push(Prisma.sql`kd.visibility_scope::text = ${filter.visibilityScope}`);
    }

    if (filter?.search) {
      const pattern = `%${filter.search.trim()}%`;
      conditions.push(Prisma.sql`kd.title ILIKE ${pattern}`);
    }

    if (filter?.uploadedBy) {
      conditions.push(Prisma.sql`kd.uploaded_by = ${filter.uploadedBy.trim()}`);
    }

    if (filter?.createdFrom) {
      conditions.push(Prisma.sql`kd.created_at >= ${filter.createdFrom}`);
    }

    if (filter?.createdTo) {
      conditions.push(Prisma.sql`kd.created_at <= ${filter.createdTo}`);
    }

    if (filter?.mimeType) {
      conditions.push(
        Prisma.sql`EXISTS (
          SELECT 1
          FROM document_versions dv
          WHERE dv.document_id = kd.id
            AND dv.mime_type = ${filter.mimeType.trim()}
        )`,
      );
    }

    const whereSql = Prisma.join(conditions, ' AND ');

    interface MetricsRow {
      total_documents: number | bigint;
      indexed_count: number | bigint;
      processing_count: number | bigint;
      failed_count: number | bigint;
      cancelled_count: number | bigint;
      untracked_count: number | bigint;
    }

    const rows = await this.prisma.$queryRaw<MetricsRow[]>(Prisma.sql`
      SELECT
        COUNT(*)::int AS total_documents,
        COUNT(*) FILTER (WHERE latest_job.status = 'READY')::int AS indexed_count,
        COUNT(*) FILTER (
          WHERE latest_job.status IN ('UPLOADED', 'VALIDATING', 'PROCESSING', 'INDEXING')
        )::int AS processing_count,
        COUNT(*) FILTER (WHERE latest_job.status = 'FAILED')::int AS failed_count,
        COUNT(*) FILTER (WHERE latest_job.status = 'CANCELLED')::int AS cancelled_count,
        COUNT(*) FILTER (WHERE latest_job.status IS NULL)::int AS untracked_count
      FROM knowledge_documents kd
      LEFT JOIN LATERAL (
        SELECT ij.status
        FROM ingestion_jobs ij
        WHERE ij.tenant_id = kd.tenant_id
          AND ij.document_version_id = kd.current_version_id
        ORDER BY ij.created_at DESC
        LIMIT 1
      ) latest_job ON kd.current_version_id IS NOT NULL
      WHERE ${whereSql}
    `);

    const row = rows[0];
    if (!row) {
      return empty;
    }

    return {
      totalDocuments: Number(row.total_documents ?? 0),
      indexedCount: Number(row.indexed_count ?? 0),
      processingCount: Number(row.processing_count ?? 0),
      failedCount: Number(row.failed_count ?? 0),
      cancelledCount: Number(row.cancelled_count ?? 0),
      untrackedCount: Number(row.untracked_count ?? 0),
    };
  }

  public async softDelete(
    tenantId: string,
    id: DocumentId | string,
    deletedBy: string,
  ): Promise<void> {
    const doc = await this.findById(tenantId, id);
    if (!doc) {
      const idStr = typeof id === 'string' ? id : id.value;
      throw new DocumentNotFoundException(idStr);
    }

    doc.softDelete(deletedBy);
    await this.save(doc);
  }
}
