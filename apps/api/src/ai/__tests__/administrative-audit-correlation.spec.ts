import { createHash } from 'crypto';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  DocumentVersion,
  IngestionJob,
  IngestionStatus,
  ISecurityAuditEventRepositoryPort,
  KnowledgeDocument,
  SecurityAuditEvent,
  SecurityAuditEventPage,
  SecurityAuditEventQuery,
  VisibilityScope,
} from '@kinergy-platform/core';
import { CorrelationContext } from '../../platform/audit/correlation-context';
import { SecurityAuditService } from '../../platform/audit/security-audit.service';
import { AuthenticatedUserPayload } from '../../platform/identity/decorators/current-user.decorator';
import { AiDocumentController } from '../controllers/ai-document.controller';
import { IngestionOrchestratorService } from '../services/ingestion-orchestrator.service';
import { IngestionErrorCode } from '../services/ingestion-retry.policy';
import { RetrievalSecurityPolicyService } from '../services/retrieval/retrieval-security-policy.service';

describe('AI-10.7-07: Administrative Audit Events & End-to-End Correlation', () => {
  let recordedEvents: SecurityAuditEvent[];
  let mockAuditRepo: jest.Mocked<ISecurityAuditEventRepositoryPort>;
  let auditService: SecurityAuditService;

  const ownerUser: AuthenticatedUserPayload = {
    userId: 'usr_owner_1',
    id: 'usr_owner_1',
    email: 'owner@kinergy.local',
    status: 'ACTIVE',
    roles: ['Owner'],
    permissions: ['ai.documents.manage', 'ai.documents.read'],
    tenantId: 'ten_alpha',
  };

  const trainerUser: AuthenticatedUserPayload = {
    userId: 'usr_trainer_1',
    id: 'usr_trainer_1',
    email: 'trainer@kinergy.local',
    status: 'ACTIVE',
    roles: ['Trainer'],
    permissions: ['ai.documents.manage'],
    tenantId: 'ten_alpha',
  };

  const makeDocument = (visibilityScope = VisibilityScope.CLINICAL_STAFF) => {
    const version = DocumentVersion.create({
      documentId: 'doc_admin_1',
      versionNumber: 1,
      originalFileName: 'guide.pdf',
      mimeType: 'application/pdf',
      fileSize: 1024,
      checksum: createHash('sha256').update(Buffer.from('hello world')).digest('hex'),
      storageKey: 'ten_alpha/doc_admin_1/v1/guide.pdf',
      uploadedBy: 'usr_owner_1',
    });
    const doc = KnowledgeDocument.create({
      tenantId: 'ten_alpha',
      title: 'Clinical Guide',
      visibilityScope,
      uploadedBy: 'usr_owner_1',
      initialVersion: version,
    });
    Object.defineProperty(doc, 'id', { value: { value: 'doc_admin_1' } });
    return { doc, version };
  };

  beforeEach(() => {
    recordedEvents = [];
    mockAuditRepo = {
      append: jest.fn<Promise<SecurityAuditEvent>, [SecurityAuditEvent]>(async (ev) => {
        recordedEvents.push(ev);
        return ev;
      }),
      findById: jest.fn<Promise<SecurityAuditEvent | null>, [string, string]>(async () => null),
      query: jest.fn<Promise<SecurityAuditEventPage>, [SecurityAuditEventQuery]>(async () => ({
        items: [],
        nextCursor: null,
        hasMore: false,
      })),
    };
    auditService = new SecurityAuditService(mockAuditRepo);
  });

  it('records DOCUMENT_RETRY_REQUESTED for authorized retry and DOCUMENT_RETRY_DENIED for unauthorized or terminal-state retry', async () => {
    const { doc, version } = makeDocument(VisibilityScope.CLINICAL_STAFF);
    const failedJob = IngestionJob.create({
      tenantId: 'ten_alpha',
      documentId: doc.id.value,
      documentVersionId: version.id,
    });
    failedJob.startValidation();
    failedJob.fail(IngestionErrorCode.NETWORK_TRANSIENT_ERROR, 'Temporary network error');

    const documentRepo = { findById: jest.fn().mockResolvedValue(doc), save: jest.fn() };
    const ingestionJobRepo = {
      findByVersionId: jest.fn().mockResolvedValue([failedJob]),
      save: jest.fn(async (j: IngestionJob) => j),
    };
    const controller = new AiDocumentController(
      {} as unknown as ConstructorParameters<typeof AiDocumentController>[0],
      documentRepo as unknown as ConstructorParameters<typeof AiDocumentController>[1],
      ingestionJobRepo as unknown as ConstructorParameters<typeof AiDocumentController>[2],
      {} as unknown as ConstructorParameters<typeof AiDocumentController>[3],
      undefined,
      undefined,
      new RetrievalSecurityPolicyService(
        documentRepo as unknown as ConstructorParameters<typeof RetrievalSecurityPolicyService>[0],
      ),
      undefined,
      auditService,
    );

    // 1. Unauthorized retry by Trainer on CLINICAL_STAFF document
    await expect(controller.retryCurrentIngestion(doc.id.value, trainerUser)).rejects.toThrow(
      ForbiddenException,
    );
    expect(recordedEvents[0]?.eventType).toBe('DOCUMENT_RETRY_DENIED');
    expect(recordedEvents[0]?.outcome).toBe('DENIED');

    // 2. Authorized retry by Owner
    await CorrelationContext.run(
      {
        correlationId: 'corr_retry_flow_1',
        requestId: 'req_1',
        ipAddress: '127.0.0.1',
        userAgent: 'Jest',
        sourceChannel: 'API',
      },
      () => controller.retryCurrentIngestion(doc.id.value, ownerUser),
    );
    expect(recordedEvents[1]?.eventType).toBe('DOCUMENT_RETRY_REQUESTED');
    expect(recordedEvents[1]?.outcome).toBe('SUCCESS');
    expect(recordedEvents[1]?.correlationId).toBe('corr_retry_flow_1');

    // 3. Terminal failure retry rejected
    const terminalJob = IngestionJob.create({
      tenantId: 'ten_alpha',
      documentId: doc.id.value,
      documentVersionId: version.id,
    });
    terminalJob.startValidation();
    terminalJob.fail(IngestionErrorCode.MAX_ATTEMPTS_EXCEEDED, 'Max attempts');
    ingestionJobRepo.findByVersionId.mockResolvedValue([terminalJob]);

    await expect(controller.retryCurrentIngestion(doc.id.value, ownerUser)).rejects.toThrow(
      BadRequestException,
    );
    expect(recordedEvents[2]?.eventType).toBe('DOCUMENT_RETRY_DENIED');
    expect(recordedEvents[2]?.outcome).toBe('REJECTED');
  });

  it('correlates DOCUMENT_REPROCESSING_REQUESTED (ADMIN) with worker DOCUMENT_REPROCESSING_COMPLETED and DOCUMENT_REPROCESSING_FAILED (WORKER)', async () => {
    const { doc, version } = makeDocument(VisibilityScope.ALL_STAFF);
    const readyJob = IngestionJob.create({
      tenantId: 'ten_alpha',
      documentId: doc.id.value,
      documentVersionId: version.id,
    });
    readyJob.startValidation();
    readyJob.startProcessing();
    readyJob.startIndexing();
    // Simulate job in INDEXING state ready to complete in orchestrator
    const jobRepo = {
      findById: jest.fn().mockResolvedValue(readyJob),
      save: jest.fn(async (j: IngestionJob) => j),
      findByVersionId: jest.fn().mockResolvedValue([]),
      findPendingRetries: jest.fn().mockResolvedValue([]),
      findPendingUploads: jest.fn().mockResolvedValue([]),
    };
    const documentRepo = { findById: jest.fn().mockResolvedValue(doc), save: jest.fn() };
    const storagePort = {
      exists: jest.fn().mockResolvedValue(true),
      download: jest.fn().mockResolvedValue({ data: Buffer.from('hello world') }),
    };

    const orchestrator = new IngestionOrchestratorService(
      documentRepo as unknown as ConstructorParameters<typeof IngestionOrchestratorService>[0],
      jobRepo as unknown as ConstructorParameters<typeof IngestionOrchestratorService>[1],
      storagePort as unknown as ConstructorParameters<typeof IngestionOrchestratorService>[2],
      undefined,
      undefined,
      undefined,
      undefined,
      auditService,
    );

    const controller = new AiDocumentController(
      {} as unknown as ConstructorParameters<typeof AiDocumentController>[0],
      documentRepo as unknown as ConstructorParameters<typeof AiDocumentController>[1],
      jobRepo as unknown as ConstructorParameters<typeof AiDocumentController>[2],
      storagePort as unknown as ConstructorParameters<typeof AiDocumentController>[3],
      orchestrator,
      undefined,
      new RetrievalSecurityPolicyService(
        documentRepo as unknown as ConstructorParameters<typeof RetrievalSecurityPolicyService>[0],
      ),
      undefined,
      auditService,
    );

    // Trigger reprocess request under HTTP correlationId
    await CorrelationContext.run(
      {
        correlationId: 'corr_e2e_reprocess_99',
        requestId: 'req_99',
        ipAddress: '127.0.0.1',
        userAgent: 'Jest',
        sourceChannel: 'API',
      },
      () => controller.reprocessDocument(doc.id.value, ownerUser),
    );

    expect(recordedEvents[0]?.eventType).toBe('DOCUMENT_REPROCESSING_REQUESTED');
    expect(recordedEvents[0]?.actorType).toBe('ADMIN');
    expect(recordedEvents[0]?.sourceChannel).toBe('API');
    expect(recordedEvents[0]?.correlationId).toBe('corr_e2e_reprocess_99');

    // Simulate worker execution with the originating correlationId reaching READY
    const freshJob = IngestionJob.create({
      tenantId: 'ten_alpha',
      documentId: doc.id.value,
      documentVersionId: version.id,
    });
    jobRepo.findById.mockResolvedValue(freshJob);
    const completed = await orchestrator.processJob(
      freshJob.id,
      'ten_alpha',
      'corr_e2e_reprocess_99',
    );
    expect(completed.status).toBe(IngestionStatus.READY);

    expect(recordedEvents[1]?.eventType).toBe('DOCUMENT_REPROCESSING_COMPLETED');
    expect(recordedEvents[1]?.actorType).toBe('WORKER');
    expect(recordedEvents[1]?.actorId).toBe('IngestionOrchestratorService');
    expect(recordedEvents[1]?.sourceChannel).toBe('WORKER');
    expect(recordedEvents[1]?.correlationId).toBe('corr_e2e_reprocess_99');

    // Failed worker execution emits DOCUMENT_REPROCESSING_FAILED with WORKER identity
    const failJob = IngestionJob.create({
      tenantId: 'ten_alpha',
      documentId: doc.id.value,
      documentVersionId: version.id,
      maxAttempts: 1,
    });
    jobRepo.findById.mockResolvedValue(failJob);
    storagePort.download.mockRejectedValueOnce(new Error('Storage object missing'));

    const failed = await orchestrator.processJob(failJob.id, 'ten_alpha', 'corr_e2e_fail_100');
    expect(failed.status).toBe(IngestionStatus.FAILED);
    expect(recordedEvents[2]?.eventType).toBe('DOCUMENT_REPROCESSING_FAILED');
    expect(recordedEvents[2]?.outcome).toBe('FAILED');
    expect(recordedEvents[2]?.actorType).toBe('WORKER');
    expect(recordedEvents[2]?.correlationId).toBe('corr_e2e_fail_100');
  });
});
