import { ForbiddenException, BadRequestException } from '@nestjs/common';
import {
  AiResourceAuthorizationPolicy,
  DataClassification,
  DocumentLifecycleStatus,
  DocumentSecurityRiskException,
  DocumentValidationException,
  IngestionJob,
  InitialKnowledgeCategory,
  KnowledgeApprovalStatus,
  KnowledgeDocument,
  UnsupportedDocumentFormatException,
  VisibilityScope,
} from '@kinergy-platform/core';
import { SensitiveContentDetectorService } from '../services/sensitive-content-detector.service';
import { SecureDocumentUploadService } from '../services/secure-document-upload.service';
import { DocumentContentValidatorService } from '../services/document-content-validator.service';
import { IngestionOrchestratorService } from '../services/ingestion-orchestrator.service';
import { DocumentProcessingPipelineService } from '../services/document-processing-pipeline.service';
import { AiDocumentController } from '../controllers/ai-document.controller';
import { RetrievalSecurityPolicyService } from '../services/retrieval/retrieval-security-policy.service';
import { PERMISSIONS } from '../../platform/identity/authorization/permissions';

describe('AI-10.9-04: Sensitive Content Detection and Initial Knowledge Scope Enforcement', () => {
  const tenantId = 'tenant-scope-001';
  const uploaderId = 'user-ops-001';
  const reviewerUser = {
    userId: 'user-owner-001',
    tenantId,
    roles: ['Owner'],
    permissions: [PERMISSIONS.AI.DOCUMENTS_MANAGE],
  };
  const ordinaryUser = {
    userId: 'user-therapist-001',
    tenantId,
    roles: ['Therapist'],
    permissions: [],
  };

  let detector: SensitiveContentDetectorService;

  beforeEach(() => {
    detector = new SensitiveContentDetectorService();
  });

  describe('1. Multi-layered SensitiveContentDetectorService (Synthetic Inputs)', () => {
    it('approves clean operational and platform documentation', async () => {
      const result = await detector.screenContent({
        tenantId,
        documentId: 'doc-ops-1',
        title: 'Standard Clinic Opening and Reception Checklist',
        description: 'Daily operational procedures for front-desk staff.',
        originalFileName: 'reception-checklist.md',
        category: InitialKnowledgeCategory.OPERATIONAL_GUIDES,
        dataClassification: DataClassification.INTERNAL,
        extractedText:
          'Opening Checklist:\n1. Unlock main entrance at 07:45.\n2. Verify appointment calendar in Kynergy.\n3. Confirm billing terminal connectivity and printer paper.',
      });

      expect(result.outcome).toBe('APPROVED');
      expect(result.reasonCode).toBe('SCOPE_SCREENING_PASSED');
      expect(result.requiresHumanReview).toBe(false);
    });

    it('quarantines structured SOAP-style clinical note even when disguised as operational guide', async () => {
      const result = await detector.screenContent({
        tenantId,
        documentId: 'doc-soap-1',
        title: 'Daily Workflow Handbook',
        originalFileName: 'workflow-handbook.txt',
        category: InitialKnowledgeCategory.OPERATIONAL_GUIDES,
        dataClassification: DataClassification.INTERNAL,
        extractedText: [
          'Subjective: Patient reports acute lumbar pain radiating to left leg.',
          'Objective: Limited flexion at 35 degrees, positive Lasegue sign.',
          'Assessment: Suspected lumbar radiculopathy.',
          'Plan: Manual therapy and core stabilization protocol 3x/week.',
        ].join('\n'),
      });

      expect(result.outcome).toBe('QUARANTINED');
      expect(result.reasonCode).toBe('SENSITIVE_CONTENT_SOAP_DETECTED');
      expect(result.detectedSignals).toContain('SOAP_STRUCTURE_DETECTED');
    });

    it('quarantines synthetic patient history with national ID / MRN / DOB', async () => {
      const result = await detector.screenContent({
        tenantId,
        documentId: 'doc-pii-1',
        title: 'Administrative Intake Export',
        category: InitialKnowledgeCategory.ADMINISTRATIVE_PROCEDURES,
        dataClassification: DataClassification.INTERNAL,
        extractedText: [
          'Historia Clínica Nro: HC-009812',
          'Paciente: Juan Ejemplo',
          'C.I.: 4829103-LP',
          'Fecha de nacimiento: 14/05/1988',
          'Motivo de consulta: Dolor cervical crónico.',
        ].join('\n'),
      });

      expect(result.outcome).toBe('QUARANTINED');
      expect(result.reasonCode).toBe('SENSITIVE_CONTENT_PII_PHI_DETECTED');
    });

    it('quarantines clinical assessment and medical terminology clusters', async () => {
      const result = await detector.screenContent({
        tenantId,
        documentId: 'doc-clin-1',
        title: 'Service Summary',
        category: InitialKnowledgeCategory.GENERAL_SERVICE_DESCRIPTIONS,
        dataClassification: DataClassification.PUBLIC,
        extractedText: [
          'Evaluación clínica inicial del paciente con diagnóstico CIE-10 M54.5.',
          'Signos vitales: presión arterial 120/80, frecuencia cardíaca 72 lpm.',
          'Alergias reportadas: penicilina. Prescripción y evolución clínica adjuntas.',
        ].join('\n'),
      });

      expect(result.outcome).toBe('QUARANTINED');
      expect(result.reasonCode).toBe('SENSITIVE_CONTENT_CLINICAL_DETECTED');
    });

    it('quarantines mixed operational + clinical document', async () => {
      const result = await detector.screenContent({
        tenantId,
        documentId: 'doc-mixed-1',
        title: 'Kynergy Scheduling SOP with Example Case',
        category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
        dataClassification: DataClassification.INTERNAL,
        extractedText: [
          'Section 1: How to book an appointment in Kynergy.',
          'Click New Booking, select room, and confirm.',
          'Section 2: Attached Real Intake Example:',
          'Motivo de consulta: Lesión de rodilla derecha.',
          'Diagnóstico clínico: Esguince grado II. Exploración física y signos vitales registrados.',
        ].join('\n'),
      });

      expect(result.outcome).toBe('QUARANTINED');
    });

    it('flags ambiguous sensitive signals for human review (fail-closed)', async () => {
      const result = await detector.screenContent({
        tenantId,
        documentId: 'doc-ambig-1',
        title: 'Template Document',
        category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
        dataClassification: DataClassification.INTERNAL,
        extractedText:
          'Standard intake template.\nMotivo de consulta:\nPlease leave blank until session.',
      });

      expect(result.outcome).toBe('REVIEW_REQUIRED');
      expect(result.requiresHumanReview).toBe(true);
    });

    it('fails closed on empty extracted text', async () => {
      const result = await detector.screenContent({
        tenantId,
        documentId: 'doc-empty-1',
        title: 'Empty Scan',
        category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
        dataClassification: DataClassification.INTERNAL,
        extractedText: '   \n\t  ',
      });

      expect(result.outcome).toBe('SCREENING_FAILED');
      expect(result.reasonCode).toBe('EMPTY_EXTRACTED_TEXT');
    });

    it('fails closed when detection times out', async () => {
      const result = await detector.screenContent({
        tenantId,
        documentId: 'doc-timeout-1',
        title: 'Operational Guide',
        category: InitialKnowledgeCategory.OPERATIONAL_GUIDES,
        dataClassification: DataClassification.INTERNAL,
        extractedText: 'Normal operational guide text.',
        timeoutMs: 0,
      });

      expect(result.outcome).toBe('SCREENING_FAILED');
      expect(result.reasonCode).toBe('DETECTION_TIMEOUT');
    });
  });

  describe('2. Backend Upload Category, Classification & Format Gates', () => {
    function createUploadService() {
      const storagePort = {
        upload: jest.fn().mockResolvedValue({ key: 'tenants/t/knowledge_base/obj.txt' }),
        delete: jest.fn().mockResolvedValue(undefined),
      };
      const documentRepo = {
        findById: jest.fn(),
        findByChecksum: jest.fn().mockResolvedValue(null),
        save: jest.fn().mockImplementation(async (doc: KnowledgeDocument) => doc),
      };
      const jobRepo = {
        save: jest.fn().mockImplementation(async (job) => job),
      };
      const validator = new DocumentContentValidatorService({
        maxFileSizeBytes: 10 * 1024 * 1024,
      } as never);
      const service = new SecureDocumentUploadService(
        storagePort as never,
        documentRepo as never,
        jobRepo as never,
        validator,
      );
      return { service, storagePort, documentRepo, jobRepo };
    }

    it('rejects unsupported categories regardless of frontend validation', async () => {
      const { service, storagePort } = createUploadService();
      const buf = Buffer.from('Clean operational text', 'utf8');

      await expect(
        service.uploadDocument({
          tenantId,
          uploadedBy: uploaderId,
          category: 'CLINICAL_NOTES' as InitialKnowledgeCategory,
          dataClassification: DataClassification.INTERNAL,
          file: {
            originalFileName: 'guide.txt',
            mimeType: 'text/plain',
            buffer: buf,
            size: buf.length,
          },
        }),
      ).rejects.toThrow(DocumentValidationException);

      expect(storagePort.upload).not.toHaveBeenCalled();
    });

    it('rejects CONFIDENTIAL and RESTRICTED classifications in initial release', async () => {
      const { service, storagePort } = createUploadService();
      const buf = Buffer.from('Clean operational text', 'utf8');

      await expect(
        service.uploadDocument({
          tenantId,
          uploadedBy: uploaderId,
          category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
          dataClassification: DataClassification.RESTRICTED,
          file: {
            originalFileName: 'guide.txt',
            mimeType: 'text/plain',
            buffer: buf,
            size: buf.length,
          },
        }),
      ).rejects.toThrow(DocumentSecurityRiskException);

      expect(storagePort.upload).not.toHaveBeenCalled();
    });

    it('rejects unsupported file formats (e.g. executable/image)', async () => {
      const { service } = createUploadService();
      const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

      await expect(
        service.uploadDocument({
          tenantId,
          uploadedBy: uploaderId,
          category: InitialKnowledgeCategory.OPERATIONAL_GUIDES,
          dataClassification: DataClassification.INTERNAL,
          file: {
            originalFileName: 'scan.png',
            mimeType: 'image/png',
            buffer: buf,
            size: buf.length,
          },
        }),
      ).rejects.toThrow(UnsupportedDocumentFormatException);
    });

    it('creates newly uploaded valid documents in PENDING_CLASSIFICATION (not immediately retrievable)', async () => {
      const { service, documentRepo } = createUploadService();
      const buf = Buffer.from('Standard appointment booking procedure.', 'utf8');

      await service.uploadDocument({
        tenantId,
        uploadedBy: uploaderId,
        category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
        dataClassification: DataClassification.INTERNAL,
        file: {
          originalFileName: 'booking.txt',
          mimeType: 'text/plain',
          buffer: buf,
          size: buf.length,
        },
      });

      const savedDoc: KnowledgeDocument = documentRepo.save.mock.calls[0][0];
      expect(savedDoc.approvalStatus).toBe(KnowledgeApprovalStatus.PENDING_CLASSIFICATION);
      expect(savedDoc.isEligibleForRetrieval()).toBe(false);
    });
  });

  describe('3. Pre-Chunking Screening Gate in Pipeline & Orchestrator', () => {
    it('quarantines spoofed clinical content BEFORE chunking or vector indexing runs', async () => {
      const soapPayload = Buffer.from(
        [
          'Subjective: Patient complains of severe shoulder pain.',
          'Objective: ROM restricted to 70 degrees abduction.',
          'Assessment: Rotator cuff tendinopathy.',
          'Plan: Ultrasound therapy and eccentric loading.',
        ].join('\n'),
        'utf8',
      );
      const { createHash } = await import('crypto');
      const actualSha = createHash('sha256').update(soapPayload).digest('hex');

      const doc = KnowledgeDocument.create({
        tenantId,
        title: 'Innocent Operational SOP',
        uploadedBy: uploaderId,
        visibilityScope: VisibilityScope.ALL_STAFF,
        category: InitialKnowledgeCategory.OPERATIONAL_GUIDES,
        dataClassification: DataClassification.INTERNAL,
        approvalStatus: KnowledgeApprovalStatus.PENDING_CLASSIFICATION,
        initialVersion: {
          originalFileName: 'innocent-sop.txt',
          mimeType: 'text/plain',
          fileSize: soapPayload.length,
          checksum: actualSha,
          storageKey: 'tenants/t/knowledge_base/obj.txt',
        },
      });
      const version = doc.getCurrentVersion()!;

      const chunkRepo = {
        saveChunks: jest.fn(),
        deleteByDocumentVersion: jest.fn(),
      };
      const indexingPort = {
        indexDocumentVersion: jest.fn(),
      };
      const auditService = {
        recordIndependent: jest.fn().mockResolvedValue(undefined),
      };

      const pipeline = new DocumentProcessingPipelineService(
        {
          parserName: 'MockTxtParser',
          validateCompatibility: jest.fn().mockResolvedValue({ isCompatible: true }),
          parse: jest.fn().mockResolvedValue({
            documentId: doc.id.value,
            versionId: version.id,
            format: 'TXT',
            blocks: [{ text: soapPayload.toString('utf8') }],
            metadata: { characterCount: soapPayload.length },
          }),
        } as never,
        {
          normalize: jest.fn().mockImplementation(async (extracted) => ({
            ...extracted,
            normalizationConfig: { version: '1.0' },
            documentLanguage: { language: 'en' },
          })),
        } as never,
        {
          chunk: jest.fn().mockReturnValue([]),
        } as never,
        chunkRepo as never,
        { upload: jest.fn() } as never,
      );

      const job = IngestionJob.create({
        id: 'job-1',
        tenantId,
        documentId: doc.id.value,
        documentVersionId: version.id,
        maxAttempts: 3,
      });

      const documentRepo = {
        findById: jest.fn().mockResolvedValue(doc),
        save: jest.fn().mockImplementation(async (d: KnowledgeDocument) => d),
      };
      const jobRepo = {
        findById: jest.fn().mockResolvedValue(job),
        save: jest.fn().mockImplementation(async (j) => j),
      };
      const storagePort = {
        exists: jest.fn().mockResolvedValue(true),
        download: jest.fn().mockResolvedValue({ data: soapPayload }),
      };

      const orchestrator = new IngestionOrchestratorService(
        documentRepo as never,
        jobRepo as never,
        storagePort as never,
        indexingPort as never,
        pipeline,
        undefined,
        undefined,
        auditService as never,
        detector,
      );

      await orchestrator.processJob('job-1', tenantId, 'corr-1');

      expect(doc.approvalStatus).toBe(KnowledgeApprovalStatus.QUARANTINED);
      expect(doc.isEligibleForRetrieval()).toBe(false);
      expect(chunkRepo.saveChunks).not.toHaveBeenCalled();
      expect(indexingPort.indexDocumentVersion).not.toHaveBeenCalled();
      expect(auditService.recordIndependent).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'DOCUMENT_SENSITIVE_CONTENT_REJECTED',
          outcome: 'REJECTED',
        }),
      );
      // Audit metadata must not contain raw document text
      const auditArg = auditService.recordIndependent.mock.calls[0][0];
      expect(JSON.stringify(auditArg)).not.toContain('shoulder pain');
    });
  });

  describe('4. Authorization, Quarantine Bypass Prevention & Retrieval Eligibility', () => {
    it('blocks non-approved documents in AiResourceAuthorizationPolicy', () => {
      const policy = new AiResourceAuthorizationPolicy();
      for (const status of [
        KnowledgeApprovalStatus.PENDING_CLASSIFICATION,
        KnowledgeApprovalStatus.PENDING_REVIEW,
        KnowledgeApprovalStatus.QUARANTINED,
        KnowledgeApprovalStatus.REJECTED,
      ]) {
        expect(
          policy.isDocumentEligibleAsKnowledgeSource(
            {
              id: 'doc-1',
              tenantId,
              visibilityScope: VisibilityScope.ALL_STAFF,
              lifecycleStatus: DocumentLifecycleStatus.ACTIVE,
              approvalStatus: status,
              deletedAt: null,
            },
            tenantId,
            [VisibilityScope.ALL_STAFF],
          ),
        ).toBe(false);
      }

      expect(
        policy.isDocumentEligibleAsKnowledgeSource(
          {
            id: 'doc-1',
            tenantId,
            visibilityScope: VisibilityScope.ALL_STAFF,
            lifecycleStatus: DocumentLifecycleStatus.ACTIVE,
            approvalStatus: KnowledgeApprovalStatus.APPROVED_FOR_RAG,
            deletedAt: null,
          },
          tenantId,
          [VisibilityScope.ALL_STAFF],
        ),
      ).toBe(true);
    });

    it('prevents ordinary users from bypassing quarantine via PATCH, download, or preview, and allows reviewer decision', async () => {
      const doc = KnowledgeDocument.create({
        tenantId,
        title: 'Quarantined Doc',
        uploadedBy: ordinaryUser.userId,
        visibilityScope: VisibilityScope.ALL_STAFF,
        category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
        dataClassification: DataClassification.INTERNAL,
        approvalStatus: KnowledgeApprovalStatus.PENDING_CLASSIFICATION,
        initialVersion: {
          originalFileName: 'doc.txt',
          mimeType: 'text/plain',
          fileSize: 50,
          checksum: 'b'.repeat(64),
          storageKey: 'tenants/t/knowledge_base/doc.txt',
        },
      });
      doc.quarantine('SENSITIVE_CONTENT_CLINICAL_DETECTED');

      const documentRepo = {
        findById: jest.fn().mockResolvedValue(doc),
        save: jest.fn().mockImplementation(async (d: KnowledgeDocument) => d),
      };
      const auditService = {
        recordIndependent: jest.fn().mockResolvedValue(undefined),
      };

      const controller = new AiDocumentController(
        {} as never,
        documentRepo as never,
        { findByVersionId: jest.fn().mockResolvedValue([]) } as never,
        { download: jest.fn() } as never,
        undefined,
        undefined,
        new RetrievalSecurityPolicyService(documentRepo as never),
        auditService as never,
      );

      // 1. Ordinary user cannot preview or download quarantined doc
      await expect(
        controller.getPreviewMetadata(doc.id.value, undefined, undefined, ordinaryUser as never),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        controller.downloadContent(
          doc.id.value,
          undefined,
          undefined,
          ordinaryUser as never,
          {} as never,
        ),
      ).rejects.toThrow(ForbiddenException);

      // 2. Ordinary user cannot bypass via PATCH
      await expect(
        controller.updateDocumentMetadata(doc.id.value, ordinaryUser as never, {
          category: InitialKnowledgeCategory.OPERATIONAL_GUIDES,
        }),
      ).rejects.toThrow(ForbiddenException);

      // 3. Reviewer can approve or reject via POST :id/scope-review
      const approved = await controller.reviewDocumentScope(doc.id.value, reviewerUser as never, {
        decision: 'APPROVE',
      });
      expect(approved.id).toBe(doc.id.value);
      expect(doc.approvalStatus).toBe(KnowledgeApprovalStatus.APPROVED_FOR_RAG);
      expect(doc.isEligibleForRetrieval()).toBe(true);

      // Invalid decision / prohibited category check
      doc.updateScopeMetadata(
        InitialKnowledgeCategory.OPERATIONAL_GUIDES,
        DataClassification.RESTRICTED,
      );
      await expect(
        controller.reviewDocumentScope(doc.id.value, reviewerUser as never, {
          decision: 'APPROVE',
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });
});
