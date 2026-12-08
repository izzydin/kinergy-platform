import { ForbiddenException } from '@nestjs/common';
import {
  AiResourceAuthorizationPolicy,
  DataClassification,
  DocumentLifecycleStatus,
  IngestionJob,
  IngestionStatus,
  InitialKnowledgeCategory,
  KnowledgeApprovalStatus,
  KnowledgeDocument,
  VisibilityScope,
} from '@kinergy-platform/core';
import { SensitiveContentContainmentService } from '../services/sensitive-content-containment.service';
import { AiDocumentController } from '../controllers/ai-document.controller';
import { ConversationPrivacyGuardService } from '../services/rag/conversation-privacy-guard.service';
import { PERMISSIONS } from '../../platform/identity/authorization/permissions';

describe('AI-10.9-06: Accidental Sensitive Content Containment and Incident Response', () => {
  const tenantId = 'tenant-incident-001';
  const adminUser = {
    userId: 'usr-owner-001',
    tenantId,
    roles: ['Owner'],
    permissions: [PERMISSIONS.AI.DOCUMENTS_MANAGE],
  };
  const ordinaryUser = {
    userId: 'usr-trainer-001',
    tenantId,
    roles: ['Trainer'],
    permissions: [],
  };

  function createIndexedDocument(options?: { legalHold?: boolean }): {
    doc: KnowledgeDocument;
    versionId: string;
  } {
    const doc = KnowledgeDocument.create({
      tenantId,
      title: 'Operational SOP with Accidental Clinical Attachment',
      uploadedBy: 'usr-staff-001',
      visibilityScope: VisibilityScope.ALL_STAFF,
      category: InitialKnowledgeCategory.OPERATIONAL_GUIDES,
      dataClassification: DataClassification.INTERNAL,
      approvalStatus: KnowledgeApprovalStatus.APPROVED_FOR_RAG,
      initialVersion: {
        originalFileName: 'sop-attachment.pdf',
        mimeType: 'application/pdf',
        fileSize: 4096,
        checksum: 'c'.repeat(64),
        storageKey: 'tenants/tenant-incident-001/knowledge_base/sop.pdf',
      },
    });
    const version = doc.getCurrentVersion()!;
    doc.activateVersion(version.id);
    if (options?.legalHold) {
      doc.setLegalHold(true, 'Active privacy investigation');
    }
    return { doc, versionId: version.id };
  }

  it('contains an already-indexed document immediately, cleans vectors, initiates deletion, and emits safe audit evidence', async () => {
    const { doc } = createIndexedDocument();
    const documentRepo = {
      findById: jest.fn().mockResolvedValue(doc),
      save: jest.fn().mockImplementation(async (d: KnowledgeDocument) => d),
    };
    const ingestionJobRepo = {
      findByVersionId: jest.fn().mockResolvedValue([]),
      save: jest.fn(),
    };
    const deletionOrchestrator = {
      requestDeletion: jest.fn().mockResolvedValue({
        operationId: 'del-op-123',
        documentId: doc.id.value,
        tenantId,
        lifecycleStatus: DocumentLifecycleStatus.DELETION_PENDING,
        deletionStatus: 'PENDING',
        accepted: true,
        completed: false,
        correlationId: 'corr-1',
      }),
    };
    const vectorCleanupService = {
      cleanupDocumentVectors: jest.fn().mockResolvedValue(undefined),
    };
    const auditService = {
      recordIndependent: jest.fn().mockResolvedValue(undefined),
    };

    const service = new SensitiveContentContainmentService(
      documentRepo as never,
      ingestionJobRepo as never,
      deletionOrchestrator as never,
      vectorCleanupService as never,
      auditService as never,
    );

    const result = await service.containDocument(
      {
        documentId: doc.id.value,
        reasonCode: 'POST_INDEX_PHI_DISCOVERY',
      },
      adminUser as never,
    );

    expect(result.incidentId).toBeDefined();
    expect(result.approvalStatus).toBe(KnowledgeApprovalStatus.QUARANTINED);
    expect(result.deletionOperationId).toBe('del-op-123');
    expect(doc.isEligibleForRetrieval()).toBe(false);
    expect(doc.activeVersionId).toBeNull();
    expect(vectorCleanupService.cleanupDocumentVectors).toHaveBeenCalledWith(
      tenantId,
      doc.id.value,
    );
    expect(deletionOrchestrator.requestDeletion).toHaveBeenCalledWith(doc.id.value, adminUser);

    // Retrieval policy immediately blocks contained document
    const policy = new AiResourceAuthorizationPolicy();
    expect(
      policy.isDocumentEligibleAsKnowledgeSource(
        {
          id: doc.id.value,
          tenantId,
          visibilityScope: doc.visibilityScope,
          lifecycleStatus: doc.lifecycleStatus,
          approvalStatus: doc.approvalStatus,
          deletedAt: doc.deletedAt,
        },
        tenantId,
        [VisibilityScope.ALL_STAFF],
      ),
    ).toBe(false);

    // Audit record must not leak sensitive document content
    expect(auditService.recordIndependent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'DOCUMENT_QUARANTINED',
        resourceId: doc.id.value,
        outcome: 'SUCCESS',
        reasonCode: 'POST_INDEX_PHI_DISCOVERY',
      }),
    );
  });

  it('cancels in-flight ingestion jobs during containment so they cannot reactivate the document', async () => {
    const { doc, versionId } = createIndexedDocument();
    const activeJob = IngestionJob.create({
      id: 'job-inflight-1',
      tenantId,
      documentId: doc.id.value,
      documentVersionId: versionId,
    });
    activeJob.startValidation();
    activeJob.startProcessing();

    const documentRepo = {
      findById: jest.fn().mockResolvedValue(doc),
      save: jest.fn().mockImplementation(async (d: KnowledgeDocument) => d),
    };
    const ingestionJobRepo = {
      findByVersionId: jest.fn().mockResolvedValue([activeJob]),
      save: jest.fn().mockImplementation(async (j: IngestionJob) => j),
    };

    const service = new SensitiveContentContainmentService(
      documentRepo as never,
      ingestionJobRepo as never,
    );

    const result = await service.containDocument(
      {
        documentId: doc.id.value,
        initiateDeletion: false,
      },
      adminUser as never,
    );

    expect(activeJob.status).toBe(IngestionStatus.CANCELLED);
    expect(result.cancelledIngestionJobIds).toEqual(['job-inflight-1']);
    expect(result.deletionSkippedReason).toBe('CONTAINMENT_ONLY_REQUESTED');
  });

  it('preserves containment without bypassing legal hold when legalHold is active', async () => {
    const { doc } = createIndexedDocument({ legalHold: true });
    const documentRepo = {
      findById: jest.fn().mockResolvedValue(doc),
      save: jest.fn().mockImplementation(async (d: KnowledgeDocument) => d),
    };
    const deletionOrchestrator = { requestDeletion: jest.fn() };

    const service = new SensitiveContentContainmentService(
      documentRepo as never,
      { findByVersionId: jest.fn().mockResolvedValue([]) } as never,
      deletionOrchestrator as never,
    );

    const result = await service.containDocument({ documentId: doc.id.value }, adminUser as never);

    expect(doc.approvalStatus).toBe(KnowledgeApprovalStatus.QUARANTINED);
    expect(doc.isEligibleForRetrieval()).toBe(false);
    expect(deletionOrchestrator.requestDeletion).not.toHaveBeenCalled();
    expect(result.deletionSkippedReason).toBe('LEGAL_HOLD_ACTIVE');
  });

  it('prevents non-authorized users from triggering containment and prevents restoring quarantined documents', async () => {
    const { doc } = createIndexedDocument();
    doc.quarantine('POST_INDEX_PHI_DISCOVERY');
    doc.softDelete(adminUser.userId);

    const documentRepo = {
      findById: jest.fn().mockResolvedValue(doc),
      save: jest.fn(),
    };

    const containmentService = new SensitiveContentContainmentService(
      documentRepo as never,
      { findByVersionId: jest.fn().mockResolvedValue([]) } as never,
    );

    await expect(
      containmentService.containDocument({ documentId: doc.id.value }, ordinaryUser as never),
    ).rejects.toThrow(ForbiddenException);

    const controller = new AiDocumentController(
      {} as never,
      documentRepo as never,
      { findByVersionId: jest.fn().mockResolvedValue([]) } as never,
      { download: jest.fn() } as never,
    );

    await expect(controller.restoreDocument(doc.id.value, adminUser as never)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('excludes previously exposed sensitive conversation messages from future context without silently deleting history', () => {
    const guard = new ConversationPrivacyGuardService();
    const sanitized = guard.sanitizeHistoryMessages([
      {
        role: 'user',
        content: 'Paciente: Maria Demo, C.I.: 7654321-CB, Motivo de consulta: lumbalgia.',
      },
      { role: 'user', content: '¿Cuál es el horario de cierre?' },
    ]);

    expect(sanitized[0]!.content).toBe(
      ConversationPrivacyGuardService.REDACTED_HISTORY_PLACEHOLDER,
    );
    expect(sanitized[1]!.content).toBe('¿Cuál es el horario de cierre?');
  });
});
