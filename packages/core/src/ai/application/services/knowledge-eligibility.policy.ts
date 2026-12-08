import {
  DataClassification,
  PERMITTED_INITIAL_CLASSIFICATIONS,
} from '../../domain/enums/data-classification.enum';
import { DocumentLifecycleStatus } from '../../domain/enums/document-lifecycle-status.enum';
import { DocumentVersionStatus } from '../../domain/enums/document-version-status.enum';
import { PERMITTED_INITIAL_CATEGORIES } from '../../domain/enums/initial-knowledge-category.enum';
import { KnowledgeApprovalStatus } from '../../domain/enums/knowledge-approval-status.enum';
import { VisibilityScope } from '../../domain/enums/visibility-scope.enum';
import { KnowledgeDocument } from '../../domain/models/knowledge-document.aggregate';

export interface KnowledgeEligibilityDecision {
  readonly eligible: boolean;
  readonly reasonCode: string;
}

/**
 * Centralized application policy for AI-10.9-07 knowledge eligibility & privacy enforcement.
 *
 * Single source of truth across upload validation, ingestion orchestration,
 * vector indexing, retrieval, context construction, and document preview/review.
 * Fails closed whenever classification, approval, lifecycle, version, or tenant state
 * is missing or inconsistent.
 */
export class KnowledgeEligibilityPolicy {
  public evaluateScopeMetadata(
    category?: string | null,
    dataClassification?: string | null,
  ): KnowledgeEligibilityDecision {
    if (!category || !PERMITTED_INITIAL_CATEGORIES.has(category)) {
      return { eligible: false, reasonCode: 'UNSUPPORTED_INITIAL_CATEGORY' };
    }

    if (
      !dataClassification ||
      !PERMITTED_INITIAL_CLASSIFICATIONS.has(dataClassification as DataClassification)
    ) {
      return { eligible: false, reasonCode: 'PROHIBITED_DATA_CLASSIFICATION' };
    }

    return { eligible: true, reasonCode: 'SCOPE_ELIGIBLE' };
  }

  public evaluateProcessingEligibility(
    doc: KnowledgeDocument | null | undefined,
    tenantId: string,
    versionId?: string,
  ): KnowledgeEligibilityDecision {
    if (!doc) {
      return { eligible: false, reasonCode: 'DOCUMENT_NOT_FOUND' };
    }
    if (!tenantId || doc.tenantId !== tenantId.trim()) {
      return { eligible: false, reasonCode: 'TENANT_MISMATCH' };
    }
    if (doc.isDeleted() || doc.lifecycleStatus !== DocumentLifecycleStatus.ACTIVE) {
      return { eligible: false, reasonCode: 'DOCUMENT_LIFECYCLE_INELIGIBLE' };
    }

    const scopeDecision = this.evaluateScopeMetadata(doc.category, doc.dataClassification);
    if (!scopeDecision.eligible) {
      return scopeDecision;
    }

    if (
      doc.approvalStatus === KnowledgeApprovalStatus.QUARANTINED ||
      doc.approvalStatus === KnowledgeApprovalStatus.REJECTED ||
      doc.approvalStatus === KnowledgeApprovalStatus.PENDING_REVIEW
    ) {
      return { eligible: false, reasonCode: `APPROVAL_${doc.approvalStatus}` };
    }

    if (versionId) {
      const version = doc.getVersionById(versionId);
      if (!version || version.status === DocumentVersionStatus.DELETED) {
        return { eligible: false, reasonCode: 'VERSION_INELIGIBLE' };
      }
    }

    return { eligible: true, reasonCode: 'PROCESSING_ELIGIBLE' };
  }

  public evaluateIndexingAndRetrievalEligibility(
    doc: KnowledgeDocument | null | undefined,
    tenantId: string,
    options?: {
      readonly versionId?: string;
      readonly allowedScopes?: readonly VisibilityScope[];
    },
  ): KnowledgeEligibilityDecision {
    const base = this.evaluateProcessingEligibility(doc, tenantId, options?.versionId);
    if (!base.eligible || !doc) {
      return base;
    }

    if (doc.approvalStatus !== KnowledgeApprovalStatus.APPROVED_FOR_RAG) {
      return { eligible: false, reasonCode: 'DOCUMENT_NOT_APPROVED_FOR_RAG' };
    }

    if (!doc.isEligibleForRetrieval()) {
      return { eligible: false, reasonCode: 'DOCUMENT_NOT_RETRIEVAL_ELIGIBLE' };
    }

    if (
      options?.allowedScopes &&
      options.allowedScopes.length > 0 &&
      !options.allowedScopes.includes(doc.visibilityScope)
    ) {
      return { eligible: false, reasonCode: 'VISIBILITY_SCOPE_FORBIDDEN' };
    }

    return { eligible: true, reasonCode: 'RAG_ELIGIBLE' };
  }

  public evaluatePreviewEligibility(
    doc: KnowledgeDocument | null | undefined,
    tenantId: string,
    isReviewer: boolean,
    allowedScopes?: readonly VisibilityScope[],
  ): KnowledgeEligibilityDecision {
    if (!doc || !tenantId || doc.tenantId !== tenantId.trim() || doc.isDeleted()) {
      return { eligible: false, reasonCode: 'DOCUMENT_NOT_FOUND' };
    }

    if (allowedScopes && allowedScopes.length > 0 && !allowedScopes.includes(doc.visibilityScope)) {
      return { eligible: false, reasonCode: 'VISIBILITY_SCOPE_FORBIDDEN' };
    }

    if (doc.approvalStatus !== KnowledgeApprovalStatus.APPROVED_FOR_RAG && !isReviewer) {
      return { eligible: false, reasonCode: 'DOCUMENT_QUARANTINED_OR_UNAPPROVED' };
    }

    return { eligible: true, reasonCode: 'PREVIEW_ELIGIBLE' };
  }
}
