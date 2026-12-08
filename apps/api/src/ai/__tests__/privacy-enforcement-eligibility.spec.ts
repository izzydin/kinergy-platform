import { ForbiddenException } from '@nestjs/common';
import {
  AiResourceAuthorizationPolicy,
  DataClassification,
  DocumentLifecycleStatus,
  DocumentSecurityRiskException,
  InitialKnowledgeCategory,
  KnowledgeApprovalStatus,
  KnowledgeDocument,
  KnowledgeEligibilityPolicy,
  VisibilityScope,
} from '@kinergy-platform/core';
import { VectorIndexingOrchestratorService } from '../services/indexing/vector-indexing-orchestrator.service';
import { AiDocumentController } from '../controllers/ai-document.controller';
import { DEFAULT_AI_CONFIG } from '../config/ai.config';

describe('AI-10.9-07: Backend Privacy Enforcement and Knowledge Eligibility Controls', () => {
  const tenantId = 'tenant-enforce-001';
  const uploaderId = 'usr-staff-001';
  const ordinaryUser = {
    userId: 'usr-therapist-001',
    tenantId,
    roles: ['Therapist'],
    permissions: [],
  };

  let policy: KnowledgeEligibilityPolicy;

  beforeEach(() => {
    policy = new KnowledgeEligibilityPolicy();
  });

  function makeDoc(overrides?: {
    category?: InitialKnowledgeCategory;
    dataClassification?: DataClassification;
    approvalStatus?: KnowledgeApprovalStatus;
    visibilityScope?: VisibilityScope;
  }): KnowledgeDocument {
    return KnowledgeDocument.create({
      tenantId,
      title: 'Operational Standard Guide',
      uploadedBy: uploaderId,
      visibilityScope: overrides?.visibilityScope ?? VisibilityScope.ALL_STAFF,
      category: overrides?.category ?? InitialKnowledgeCategory.OPERATIONAL_GUIDES,
      dataClassification: overrides?.dataClassification ?? DataClassification.INTERNAL,
      approvalStatus: overrides?.approvalStatus ?? KnowledgeApprovalStatus.APPROVED_FOR_RAG,
      initialVersion: {
        originalFileName: 'ops-guide.md',
        mimeType: 'text/markdown',
        fileSize: 512,
        checksum: 'd'.repeat(64),
        storageKey: 'tenants/tenant-enforce-001/knowledge_base/ops-guide.md',
      },
    });
  }

  describe('1. Centralized KnowledgeEligibilityPolicy (Fail-Closed)', () => {
    it('rejects missing or unsupported categories and prohibited classifications', () => {
      expect(policy.evaluateScopeMetadata(undefined, DataClassification.INTERNAL).eligible).toBe(
        false,
      );
      expect(
        policy.evaluateScopeMetadata('CLINICAL_RECORDS', DataClassification.INTERNAL).eligible,
      ).toBe(false);
      expect(
        policy.evaluateScopeMetadata(
          InitialKnowledgeCategory.OPERATIONAL_GUIDES,
          DataClassification.RESTRICTED,
        ).eligible,
      ).toBe(false);
      expect(
        policy.evaluateScopeMetadata(
          InitialKnowledgeCategory.OPERATIONAL_GUIDES,
          DataClassification.CONFIDENTIAL,
        ).eligible,
      ).toBe(false);
      expect(
        policy.evaluateScopeMetadata(
          InitialKnowledgeCategory.OPERATIONAL_GUIDES,
          DataClassification.INTERNAL,
        ).eligible,
      ).toBe(true);
    });

    it('rejects documents missing APPROVED_FOR_RAG, archived, deleted, or cross-tenant', () => {
      for (const status of [
        KnowledgeApprovalStatus.PENDING_CLASSIFICATION,
        KnowledgeApprovalStatus.PENDING_REVIEW,
        KnowledgeApprovalStatus.QUARANTINED,
        KnowledgeApprovalStatus.REJECTED,
      ]) {
        const doc = makeDoc({ approvalStatus: status });
        const decision = policy.evaluateIndexingAndRetrievalEligibility(doc, tenantId);
        expect(decision.eligible).toBe(false);
      }

      const archivedDoc = makeDoc();
      archivedDoc.archive(uploaderId);
      expect(policy.evaluateIndexingAndRetrievalEligibility(archivedDoc, tenantId).eligible).toBe(
        false,
      );

      const deletedDoc = makeDoc();
      deletedDoc.softDelete(uploaderId);
      expect(policy.evaluateIndexingAndRetrievalEligibility(deletedDoc, tenantId).eligible).toBe(
        false,
      );

      const validDoc = makeDoc();
      expect(
        policy.evaluateIndexingAndRetrievalEligibility(validDoc, 'other-tenant').eligible,
      ).toBe(false);
      expect(policy.evaluateIndexingAndRetrievalEligibility(validDoc, tenantId).eligible).toBe(
        true,
      );
    });

    it('enforces preview eligibility fail-closed for non-reviewers on unapproved documents', () => {
      const quarantinedDoc = makeDoc({ approvalStatus: KnowledgeApprovalStatus.QUARANTINED });
      expect(policy.evaluatePreviewEligibility(quarantinedDoc, tenantId, false).eligible).toBe(
        false,
      );
      expect(policy.evaluatePreviewEligibility(quarantinedDoc, tenantId, true).eligible).toBe(true);
    });
  });

  describe('2. Background Worker Bypass Prevention (VectorIndexingOrchestratorService)', () => {
    it('blocks vector indexing BEFORE embedding generation for unapproved or quarantined documents', async () => {
      const quarantinedDoc = makeDoc({ approvalStatus: KnowledgeApprovalStatus.QUARANTINED });
      const version = quarantinedDoc.getCurrentVersion()!;

      const generationRepo = { findActiveByTenantId: jest.fn(), findById: jest.fn() };
      const vectorStore = { findByDocumentVersionId: jest.fn(), saveVectors: jest.fn() };
      const jobRepo = { acquireOrClaimJob: jest.fn(), save: jest.fn() };
      const chunkRepo = { findByVersionId: jest.fn() };
      const pipelineService = { generateEmbeddings: jest.fn() };
      const documentRepo = { findById: jest.fn().mockResolvedValue(quarantinedDoc) };

      const orchestrator = new VectorIndexingOrchestratorService(
        generationRepo as never,
        vectorStore as never,
        jobRepo as never,
        chunkRepo as never,
        pipelineService as never,
        DEFAULT_AI_CONFIG,
        {} as never,
        documentRepo as never,
      );

      await expect(
        orchestrator.indexDocumentVersion({
          tenantId,
          documentId: quarantinedDoc.id.value,
          versionId: version.id,
        }),
      ).rejects.toThrow(DocumentSecurityRiskException);

      expect(generationRepo.findActiveByTenantId).not.toHaveBeenCalled();
      expect(pipelineService.generateEmbeddings).not.toHaveBeenCalled();
      expect(vectorStore.saveVectors).not.toHaveBeenCalled();
    });

    it('blocks vector indexing for PENDING_CLASSIFICATION documents if invoked out-of-band', async () => {
      const pendingDoc = makeDoc({
        approvalStatus: KnowledgeApprovalStatus.PENDING_CLASSIFICATION,
      });
      const version = pendingDoc.getCurrentVersion()!;

      const pipelineService = { generateEmbeddings: jest.fn() };
      const orchestrator = new VectorIndexingOrchestratorService(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        pipelineService as never,
        DEFAULT_AI_CONFIG,
        {} as never,
        { findById: jest.fn().mockResolvedValue(pendingDoc) } as never,
      );

      await expect(
        orchestrator.indexDocumentVersion({
          tenantId,
          documentId: pendingDoc.id.value,
          versionId: version.id,
        }),
      ).rejects.toThrow(DocumentSecurityRiskException);

      expect(pipelineService.generateEmbeddings).not.toHaveBeenCalled();
    });
  });

  describe('3. Direct API Unauthorized Review & Retrieval Policy Consistency', () => {
    it('prevents ordinary users from reviewing quarantined documents via POST :id/scope-review', async () => {
      const quarantinedDoc = makeDoc({ approvalStatus: KnowledgeApprovalStatus.QUARANTINED });
      const controller = new AiDocumentController(
        {} as never,
        { findById: jest.fn().mockResolvedValue(quarantinedDoc), save: jest.fn() } as never,
        { findByVersionId: jest.fn().mockResolvedValue([]) } as never,
        { download: jest.fn() } as never,
      );

      await expect(
        controller.reviewDocumentScope(quarantinedDoc.id.value, ordinaryUser as never, {
          decision: 'APPROVE',
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('matches AiResourceAuthorizationPolicy retrieval eligibility with KnowledgeEligibilityPolicy', () => {
      const resourcePolicy = new AiResourceAuthorizationPolicy();
      const doc = makeDoc({ approvalStatus: KnowledgeApprovalStatus.PENDING_REVIEW });

      expect(
        resourcePolicy.isDocumentEligibleAsKnowledgeSource(
          {
            id: doc.id.value,
            tenantId,
            visibilityScope: doc.visibilityScope,
            lifecycleStatus: DocumentLifecycleStatus.ACTIVE,
            approvalStatus: doc.approvalStatus,
            deletedAt: null,
          },
          tenantId,
          [VisibilityScope.ALL_STAFF],
        ),
      ).toBe(false);
    });
  });
});
