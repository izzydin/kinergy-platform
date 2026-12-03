import { ForbiddenException, BadRequestException } from '@nestjs/common';
import type { Response } from 'express';
import {
  DocumentSecurityRiskException,
  DocumentVersion,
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
import { RetrievalSecurityPolicyService } from '../services/retrieval/retrieval-security-policy.service';

describe('AI-10.7-05: Document Lifecycle & Knowledge Administration Audit Integration', () => {
  let recordedEvents: SecurityAuditEvent[];
  let mockAuditRepo: jest.Mocked<ISecurityAuditEventRepositoryPort>;
  let auditService: SecurityAuditService;

  const ownerUser: AuthenticatedUserPayload = {
    userId: 'usr_owner_1',
    id: 'usr_owner_1',
    email: 'owner@kinergy.local',
    status: 'ACTIVE',
    roles: ['Owner'],
    permissions: ['ai.documents.upload', 'ai.documents.manage', 'ai.documents.read'],
    tenantId: 'ten_alpha',
  };

  const clientUser: AuthenticatedUserPayload = {
    userId: 'usr_client_1',
    id: 'usr_client_1',
    email: 'client@kinergy.local',
    status: 'ACTIVE',
    roles: ['Client'],
    permissions: ['ai.documents.read'],
    tenantId: 'ten_alpha',
  };

  const buildController = (overrides?: {
    uploadDocument?: jest.Mock;
    findById?: jest.Mock;
    save?: jest.Mock;
    download?: jest.Mock;
  }) => {
    const uploadService = {
      uploadDocument:
        overrides?.uploadDocument ??
        jest.fn().mockResolvedValue({
          documentId: 'doc_100',
          versionId: 'ver_1',
          versionNumber: 1,
          title: 'Clinical Guide',
          mimeType: 'application/pdf',
          fileSize: 2048,
          checksum: 'abc123',
          visibilityScope: VisibilityScope.CLINICAL_STAFF,
          ingestionStatus: 'PENDING',
          createdAt: new Date('2026-12-03T12:00:00.000Z'),
        }),
    };

    const documentRepo = {
      findById: overrides?.findById ?? jest.fn(),
      save: overrides?.save ?? jest.fn(async (d: KnowledgeDocument) => d),
      findAll: jest.fn(),
    };

    const ingestionJobRepo = {
      findByVersionId: jest.fn().mockResolvedValue([]),
      save: jest.fn(),
    };

    const storagePort = {
      download:
        overrides?.download ?? jest.fn().mockResolvedValue({ data: Buffer.from('pdf-bytes') }),
      upload: jest.fn(),
      delete: jest.fn(),
    };

    const securityPolicy = new RetrievalSecurityPolicyService(
      documentRepo as unknown as ConstructorParameters<typeof RetrievalSecurityPolicyService>[0],
    );

    return new AiDocumentController(
      uploadService as unknown as ConstructorParameters<typeof AiDocumentController>[0],
      documentRepo as unknown as ConstructorParameters<typeof AiDocumentController>[1],
      ingestionJobRepo as unknown as ConstructorParameters<typeof AiDocumentController>[2],
      storagePort as unknown as ConstructorParameters<typeof AiDocumentController>[3],
      undefined,
      undefined,
      securityPolicy,
      undefined,
      auditService,
    );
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

  it('records DOCUMENT_UPLOAD_COMPLETED on success and DOCUMENT_UPLOAD_REJECTED on failure without false success', async () => {
    const controller = buildController();
    const file = {
      fieldname: 'file',
      encoding: '7bit',
      originalname: 'secret-patient-name.pdf',
      mimetype: 'application/pdf',
      size: 2048,
      buffer: Buffer.from('%PDF-1.4'),
    };

    await CorrelationContext.run(
      {
        correlationId: 'corr_doc_upload_1',
        requestId: 'req_1',
        ipAddress: '127.0.0.1',
        userAgent: 'Jest',
        sourceChannel: 'API',
      },
      () =>
        controller.uploadDocument(ownerUser, file, {
          title: 'Clinical Guide',
          visibilityScope: VisibilityScope.CLINICAL_STAFF,
        }),
    );

    expect(recordedEvents).toHaveLength(1);
    expect(recordedEvents[0]?.eventType).toBe('DOCUMENT_UPLOAD_COMPLETED');
    expect(recordedEvents[0]?.actorType).toBe('ADMIN');
    expect(recordedEvents[0]?.actorId).toBe('usr_owner_1');
    expect(recordedEvents[0]?.tenantId).toBe('ten_alpha');
    expect(recordedEvents[0]?.resourceId).toBe('doc_100');
    expect(recordedEvents[0]?.correlationId).toBe('corr_doc_upload_1');
    expect(recordedEvents[0]?.metadata).toMatchObject({
      fileSizeBytes: 2048,
      mimeType: 'application/pdf',
      visibilityScope: VisibilityScope.CLINICAL_STAFF,
    });
    expect(JSON.stringify(recordedEvents[0]?.metadata)).not.toContain('secret-patient-name.pdf');

    // Rejected upload must emit DOCUMENT_UPLOAD_REJECTED and never COMPLETED
    recordedEvents = [];
    const failingController = buildController({
      uploadDocument: jest
        .fn()
        .mockRejectedValue(new DocumentSecurityRiskException('Malicious payload')),
    });

    await expect(
      failingController.uploadDocument(ownerUser, file, {
        title: 'Bad',
        visibilityScope: VisibilityScope.CLINICAL_STAFF,
      }),
    ).rejects.toThrow(BadRequestException);

    expect(recordedEvents).toHaveLength(1);
    expect(recordedEvents[0]?.eventType).toBe('DOCUMENT_UPLOAD_REJECTED');
    expect(recordedEvents[0]?.outcome).toBe('REJECTED');
  });

  it('records DOCUMENT_PERMISSION_CHANGED, DOCUMENT_DELETED, DOCUMENT_RESTORED, DOCUMENT_ACCESS_GRANTED, and DOCUMENT_ACCESS_DENIED', async () => {
    const initialVersion = DocumentVersion.create({
      documentId: 'doc_proto_1',
      versionNumber: 1,
      originalFileName: 'protocol.pdf',
      mimeType: 'application/pdf',
      fileSize: 1024,
      checksum: 'a'.repeat(64),
      storageKey: 'ten_alpha/doc/v1/protocol.pdf',
      uploadedBy: 'usr_owner_1',
    });

    const doc = KnowledgeDocument.create({
      tenantId: 'ten_alpha',
      title: 'Protocol',
      visibilityScope: VisibilityScope.ALL_STAFF,
      uploadedBy: 'usr_owner_1',
      initialVersion,
    });

    const controller = buildController({
      findById: jest.fn().mockResolvedValue(doc),
    });

    // 1. Permission change
    await controller.updateDocumentMetadata(doc.id.value, ownerUser, {
      visibilityScope: VisibilityScope.CLINICAL_STAFF,
    });
    expect(recordedEvents[0]?.eventType).toBe('DOCUMENT_PERMISSION_CHANGED');
    expect(recordedEvents[0]?.metadata).toMatchObject({
      previousVisibilityScope: VisibilityScope.ALL_STAFF,
      newVisibilityScope: VisibilityScope.CLINICAL_STAFF,
    });

    // 2. Denied download by lower-clearance Client user
    const res = { setHeader: jest.fn(), send: jest.fn() } as unknown as Response;
    await expect(
      controller.downloadContent(doc.id.value, undefined, undefined, clientUser, res),
    ).rejects.toThrow(ForbiddenException);
    expect(recordedEvents[1]?.eventType).toBe('DOCUMENT_ACCESS_DENIED');
    expect(recordedEvents[1]?.outcome).toBe('DENIED');
    expect(recordedEvents[1]?.actorId).toBe('usr_client_1');

    // 3. Authorized download by Owner
    await controller.downloadContent(doc.id.value, undefined, undefined, ownerUser, res);
    expect(recordedEvents[2]?.eventType).toBe('DOCUMENT_ACCESS_GRANTED');
    expect(recordedEvents[2]?.outcome).toBe('SUCCESS');

    // 4. Soft-delete preserves resourceId & audit history
    await controller.deleteDocument(doc.id.value, ownerUser);
    expect(recordedEvents[3]?.eventType).toBe('DOCUMENT_DELETED');
    expect(recordedEvents[3]?.resourceId).toBe(doc.id.value);

    // 5. Restore
    await controller.restoreDocument(doc.id.value, ownerUser);
    expect(recordedEvents[4]?.eventType).toBe('DOCUMENT_RESTORED');
    expect(recordedEvents[4]?.resourceId).toBe(doc.id.value);
    expect(recordedEvents).toHaveLength(5);
  });
});
