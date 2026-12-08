import { Injectable, Inject } from '@nestjs/common';
import {
  VisibilityScope,
  IKnowledgeDocumentRepositoryPort,
  KNOWLEDGE_DOCUMENT_REPOSITORY_PORT,
  AiResourceAuthorizationPolicy,
} from '@kinergy-platform/core';

export interface DocumentAuthorizationResult {
  readonly authorizedDocumentIds?: string[];
  readonly isDenied: boolean;
}

/**
 * Service enforcing pre-retrieval access control, RBAC visibility scope mapping,
 * and document-level authorization boundaries.
 *
 * Implements the security principle of Least Privilege and Fail-Closed semantics.
 */
@Injectable()
export class RetrievalSecurityPolicyService {
  private readonly resourcePolicy = new AiResourceAuthorizationPolicy();

  constructor(
    @Inject(KNOWLEDGE_DOCUMENT_REPOSITORY_PORT)
    private readonly documentRepo: IKnowledgeDocumentRepositoryPort,
  ) {}

  /**
   * Resolves allowable document visibility scopes based on the authenticated user's assigned roles.
   * Fails closed by returning an empty array if no recognized roles are held.
   */
  public resolveAllowedVisibilityScopes(roles: readonly string[]): VisibilityScope[] {
    return AiResourceAuthorizationPolicy.resolveAllowedVisibilityScopes(roles);
  }

  /**
   * Evaluates requested document IDs against tenant ownership, soft-delete state,
   * and visibility clearance.
   *
   * Invariants:
   * - Documents belonging to other tenants are silently dropped (zero leakage of existence).
   * - Soft-deleted documents are silently dropped.
   * - Documents with higher visibility classification than allowedScopes are dropped.
   * - If an explicit subset of documentIds was requested, but NONE are authorized,
   *   returns `isDenied: true` to trigger an immediate zero-result response.
   */
  public async resolveAuthorizedDocumentIds(
    tenantId: string,
    requestedDocumentIds: string[] | undefined,
    allowedScopes: readonly VisibilityScope[],
  ): Promise<DocumentAuthorizationResult> {
    if (!requestedDocumentIds || requestedDocumentIds.length === 0) {
      return { authorizedDocumentIds: undefined, isDenied: false };
    }

    const cleanIds = Array.from(
      new Set(
        requestedDocumentIds
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter((id) => id.length > 0),
      ),
    );

    if (cleanIds.length === 0) {
      return { authorizedDocumentIds: undefined, isDenied: false };
    }

    const authorizedIds: string[] = [];

    // Verify each document individually through the tenant-scoped repository
    for (const docId of cleanIds) {
      try {
        const doc = await this.documentRepo.findById(tenantId, docId);
        if (!doc) {
          // Document does not exist in this tenant (or belongs to another tenant).
          // Silently discard to prevent existence enumeration.
          continue;
        }

        // Authoritative eligibility check via AiResourceAuthorizationPolicy
        const isEligible = this.resourcePolicy.isDocumentEligibleAsKnowledgeSource(
          {
            id: doc.id.value,
            tenantId: doc.tenantId,
            uploadedBy: doc.uploadedBy,
            visibilityScope: doc.visibilityScope,
            lifecycleStatus: doc.lifecycleStatus,
            deletedAt: doc.deletedAt,
          },
          tenantId,
          allowedScopes,
        );

        if (!isEligible) {
          continue;
        }

        authorizedIds.push(doc.id.value);
      } catch {
        // Persistence or validation error - fail closed for this document
        continue;
      }
    }

    if (authorizedIds.length === 0) {
      // User specifically requested a document subset, but has clearance for none of them.
      // Deny access without revealing document existence.
      return { authorizedDocumentIds: [], isDenied: true };
    }

    return { authorizedDocumentIds: authorizedIds, isDenied: false };
  }

  /**
   * Post-retrieval / pre-return authoritative eligibility check.
   * Guards against race conditions where a document is deleted, archived, or updated
   * while vector/lexical search, RRF fusion, or cross-encoder reranking was in flight.
   * Fails closed if a document cannot be verified.
   */
  public async filterEligibleChunks<
    T extends { readonly documentId: string; readonly documentVersionId?: string },
  >(
    tenantId: string,
    chunks: readonly T[],
    allowedScopes: readonly VisibilityScope[],
  ): Promise<T[]> {
    if (!chunks || chunks.length === 0) {
      return [];
    }

    const docCache = new Map<
      string,
      Awaited<ReturnType<IKnowledgeDocumentRepositoryPort['findById']>>
    >();
    const eligible: T[] = [];

    for (const chunk of chunks) {
      try {
        let doc = docCache.get(chunk.documentId);
        if (doc === undefined && !docCache.has(chunk.documentId)) {
          doc = await this.documentRepo.findById(tenantId, chunk.documentId);
          docCache.set(chunk.documentId, doc);
        }

        if (!doc || !doc.isEligibleForRetrieval()) {
          continue;
        }

        const isAuthorized = this.resourcePolicy.isDocumentEligibleAsKnowledgeSource(
          {
            id: doc.id.value,
            tenantId: doc.tenantId,
            uploadedBy: doc.uploadedBy,
            visibilityScope: doc.visibilityScope,
            lifecycleStatus: doc.lifecycleStatus,
            deletedAt: doc.deletedAt,
          },
          tenantId,
          allowedScopes,
        );
        if (!isAuthorized) {
          continue;
        }

        if (
          doc.activeVersionId &&
          chunk.documentVersionId &&
          chunk.documentVersionId !== doc.activeVersionId
        ) {
          continue;
        }

        eligible.push(chunk);
      } catch {
        // Fail closed if eligibility cannot be verified
        continue;
      }
    }

    return eligible;
  }
}
