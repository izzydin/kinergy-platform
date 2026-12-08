import {
  KnowledgeDocument as PrismaKnowledgeDocument,
  DocumentVersion as PrismaDocumentVersion,
  VisibilityScope as PrismaVisibilityScope,
  InitialKnowledgeCategory as PrismaInitialKnowledgeCategory,
  DataClassification as PrismaDataClassification,
  KnowledgeApprovalStatus as PrismaKnowledgeApprovalStatus,
  DocumentLifecycleStatus as PrismaDocumentLifecycleStatus,
  DocumentVersionStatus as PrismaDocumentVersionStatus,
} from '@prisma/client';
import { KnowledgeDocument } from '../../../../domain/models/knowledge-document.aggregate';
import { DocumentVersion } from '../../../../domain/models/document-version.entity';
import { DocumentId } from '../../../../domain/value-objects/document-id.vo';
import { VisibilityScope } from '../../../../domain/enums/visibility-scope.enum';
import { InitialKnowledgeCategory } from '../../../../domain/enums/initial-knowledge-category.enum';
import { DataClassification } from '../../../../domain/enums/data-classification.enum';
import { KnowledgeApprovalStatus } from '../../../../domain/enums/knowledge-approval-status.enum';
import { DocumentLifecycleStatus } from '../../../../domain/enums/document-lifecycle-status.enum';
import { DocumentVersionStatus } from '../../../../domain/enums/document-version-status.enum';

export type PrismaKnowledgeDocumentWithVersions = PrismaKnowledgeDocument & {
  versions?: PrismaDocumentVersion[];
};

export class PrismaKnowledgeDocumentMapper {
  public static toDomain(raw: PrismaKnowledgeDocumentWithVersions): KnowledgeDocument {
    const versions = (raw.versions || []).map((v) =>
      DocumentVersion.create({
        id: v.id,
        documentId: v.documentId,
        versionNumber: v.versionNumber,
        status: (v.status as unknown as DocumentVersionStatus) ?? DocumentVersionStatus.ACTIVE,
        originalFileName: v.originalFileName,
        mimeType: v.mimeType,
        fileSize: v.fileSize,
        checksum: v.checksum,
        storageKey: v.storageKey,
        language: v.language,
        uploadedBy: v.uploadedBy,
        createdAt: v.createdAt,
      }),
    );

    return KnowledgeDocument.reconstitute({
      id: DocumentId.create(raw.id),
      title: raw.title,
      description: raw.description,
      tenantId: raw.tenantId,
      uploadedBy: raw.uploadedBy,
      visibilityScope: raw.visibilityScope as unknown as VisibilityScope,
      category:
        (raw.category as unknown as InitialKnowledgeCategory) ??
        InitialKnowledgeCategory.BUSINESS_PROCEDURES,
      dataClassification:
        (raw.dataClassification as unknown as DataClassification) ?? DataClassification.INTERNAL,
      approvalStatus:
        (raw.approvalStatus as unknown as KnowledgeApprovalStatus) ??
        KnowledgeApprovalStatus.APPROVED_FOR_RAG,
      quarantineReason: raw.quarantineReason ?? null,
      reviewedBy: raw.reviewedBy ?? null,
      reviewedAt: raw.reviewedAt ?? null,
      lifecycleStatus:
        (raw.lifecycleStatus as unknown as DocumentLifecycleStatus) ??
        DocumentLifecycleStatus.ACTIVE,
      currentVersionId: raw.currentVersionId,
      activeVersionId: raw.activeVersionId ?? null,
      legalHold: raw.legalHold ?? false,
      holdReason: raw.holdReason ?? null,
      version: raw.version,
      versions,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
      archivedAt: raw.archivedAt ?? null,
      deletedAt: raw.deletedAt,
    });
  }

  public static toPrismaVisibilityScope(scope: VisibilityScope): PrismaVisibilityScope {
    return scope as unknown as PrismaVisibilityScope;
  }

  public static toPrismaCategory(
    category: InitialKnowledgeCategory,
  ): PrismaInitialKnowledgeCategory {
    return category as unknown as PrismaInitialKnowledgeCategory;
  }

  public static toPrismaDataClassification(
    classification: DataClassification,
  ): PrismaDataClassification {
    return classification as unknown as PrismaDataClassification;
  }

  public static toPrismaApprovalStatus(
    status: KnowledgeApprovalStatus,
  ): PrismaKnowledgeApprovalStatus {
    return status as unknown as PrismaKnowledgeApprovalStatus;
  }

  public static toPrismaLifecycleStatus(
    status: DocumentLifecycleStatus,
  ): PrismaDocumentLifecycleStatus {
    return status as unknown as PrismaDocumentLifecycleStatus;
  }

  public static toPrismaVersionStatus(status: DocumentVersionStatus): PrismaDocumentVersionStatus {
    return status as unknown as PrismaDocumentVersionStatus;
  }
}
