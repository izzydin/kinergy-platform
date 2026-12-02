import { AiSourceAttributionService } from '../services/ai-source-attribution.service';
import { AiResourceAuthorizationPolicy } from '../services/ai-resource-authorization.policy';
import { GetCitationDetailUseCase } from '../use-cases/get-citation-detail.use-case';
import { GetCitationPreviewUseCase } from '../use-cases/get-citation-preview.use-case';
import { GetCitationDocumentStreamUseCase } from '../use-cases/get-citation-document-stream.use-case';
import { GetMessageCitationsUseCase } from '../use-cases/get-message-citations.use-case';
import { IAiConversationRepositoryPort } from '../../ports/outbound/ai-conversation-repository.port';
import { IAiConversationMessageRepositoryPort } from '../../ports/outbound/ai-conversation-message-repository.port';
import { IAiConversationCitationRepositoryPort } from '../../ports/outbound/ai-conversation-citation-repository.port';
import { IKnowledgeDocumentRepositoryPort } from '../../ports/outbound/knowledge-document-repository.port';
import { IDocumentStoragePort } from '../../ports/outbound/document-storage.port';
import { AiConversation } from '../../domain/models/ai-conversation.entity';
import { AiConversationMessage } from '../../domain/models/ai-conversation-message.entity';
import { AiConversationCitation } from '../../domain/models/ai-conversation-citation.entity';
import { KnowledgeDocument } from '../../domain/models/knowledge-document.aggregate';
import { VisibilityScope } from '../../domain/enums/visibility-scope.enum';
import { ConversationRole } from '../../domain/enums/conversation-role.enum';
import { GenerationStatus } from '../../domain/enums/generation-status.enum';
import { ConversationId } from '../../domain/value-objects/conversation-id.vo';
import { TurnId } from '../../domain/value-objects/turn-id.vo';
import { MessageId } from '../../domain/value-objects/message-id.vo';
import { ConversationTitle } from '../../domain/value-objects/conversation-title.vo';
import {
  CitationNotFoundError,
  TenantOwnershipViolationError,
  DocumentAccessRestrictedError,
  DocumentArchivedOrDeletedError,
} from '../errors/ai-conversation-application.error';

describe('AI-10.5-04 — Citation Integrity and Authorization Security Suite', () => {
  const tenantAlpha = 'tenant_cit_alpha';
  const tenantBeta = 'tenant_cit_beta';
  const userAlpha = 'usr_cit_alpha';
  const peerUserAlpha = 'usr_cit_peer_alpha';
  const convId = 'conv_cit_1';
  const turnId = 'turn_cit_1';
  const msgId = 'msg_cit_1';
  const citeId = 'cite_cit_1';
  const docId = 'doc_cit_1';

  let convRepo: jest.Mocked<IAiConversationRepositoryPort>;
  let messageRepo: jest.Mocked<IAiConversationMessageRepositoryPort>;
  let citationRepo: jest.Mocked<IAiConversationCitationRepositoryPort>;
  let docRepo: jest.Mocked<IKnowledgeDocumentRepositoryPort>;
  let storagePort: jest.Mocked<IDocumentStoragePort>;

  let detailUseCase: GetCitationDetailUseCase;
  let previewUseCase: GetCitationPreviewUseCase;
  let streamUseCase: GetCitationDocumentStreamUseCase;
  let listUseCase: GetMessageCitationsUseCase;

  const conversation = AiConversation.create({
    id: ConversationId.create(convId),
    tenantId: tenantAlpha,
    userId: userAlpha,
    title: ConversationTitle.create('Consulta Clínica Segura'),
  });

  const message = AiConversationMessage.create({
    id: MessageId.create(msgId),
    turnId: TurnId.create(turnId),
    conversationId: ConversationId.create(convId),
    tenantId: tenantAlpha,
    role: ConversationRole.ASSISTANT,
    sequenceNumber: 2,
    attemptNumber: 1,
    isCanonical: true,
    status: GenerationStatus.SUCCESS,
    content: 'Protocolo verificado [1].',
  });

  const citation = AiConversationCitation.create({
    id: citeId,
    messageId: msgId,
    turnId,
    conversationId: convId,
    tenantId: tenantAlpha,
    documentId: docId,
    documentVersionId: 'ver_1',
    chunkId: 'chunk_1',
    citationPosition: 1,
    documentTitleSnapshot: 'Guía Clínica Cervical',
    excerpt: 'Evidencia clínica verificada.',
    pageNumber: 4,
    headingPath: ['Sección 1', 'Contraindicaciones'],
    retrievalRank: 1,
    relevanceScore: 0.94,
    sourceStrategy: 'HYBRID',
    metadata: null,
  });

  beforeEach(() => {
    convRepo = {
      findById: jest.fn().mockResolvedValue(conversation),
    } as unknown as jest.Mocked<IAiConversationRepositoryPort>;

    messageRepo = {
      findById: jest.fn().mockResolvedValue(message),
    } as unknown as jest.Mocked<IAiConversationMessageRepositoryPort>;

    citationRepo = {
      findById: jest.fn().mockResolvedValue(citation),
      listByMessage: jest.fn().mockResolvedValue([citation]),
    } as unknown as jest.Mocked<IAiConversationCitationRepositoryPort>;

    const activeDoc = KnowledgeDocument.create({
      id: docId,
      tenantId: tenantAlpha,
      title: 'Guía Clínica Cervical',
      visibilityScope: VisibilityScope.CLINICAL_STAFF,
      uploadedBy: userAlpha,
      initialVersion: {
        id: 'ver_1',
        originalFileName: 'guia-cervical.pdf',
        mimeType: 'application/pdf',
        fileSize: 4096,
        checksum: 'a'.repeat(64),
        storageKey: 'tenants/alpha/guia-cervical.pdf',
        uploadedBy: userAlpha,
      },
    });

    docRepo = {
      findById: jest.fn().mockResolvedValue(activeDoc),
    } as unknown as jest.Mocked<IKnowledgeDocumentRepositoryPort>;

    storagePort = {
      exists: jest.fn().mockResolvedValue(true),
      download: jest.fn().mockResolvedValue({ data: Buffer.from('%PDF-1.4 safe') }),
    } as unknown as jest.Mocked<IDocumentStoragePort>;

    detailUseCase = new GetCitationDetailUseCase(convRepo, messageRepo, citationRepo, docRepo);
    previewUseCase = new GetCitationPreviewUseCase(
      convRepo,
      messageRepo,
      citationRepo,
      docRepo,
      storagePort,
    );
    streamUseCase = new GetCitationDocumentStreamUseCase(
      convRepo,
      messageRepo,
      citationRepo,
      docRepo,
      storagePort,
    );
    listUseCase = new GetMessageCitationsUseCase(convRepo, messageRepo, citationRepo, docRepo);
  });

  describe('1. Fabricated Identifiers & Attribution Sanitization', () => {
    it('rejects fabricated document ID outside authorized retrieval set', () => {
      const sanitized = AiSourceAttributionService.validateAndSanitize(
        [
          {
            documentId: 'doc_fabricated_999',
            documentTitle: 'Documento Inventado',
            chunkId: 'chunk_1',
            relevanceScore: 0.99,
          },
        ],
        { allowedDocumentIds: [docId] },
      );

      expect(sanitized).toHaveLength(0);
    });

    it('rejects fabricated chunk ID and unknown citation reference', async () => {
      citationRepo.findById.mockResolvedValueOnce(null);

      await expect(
        detailUseCase.execute({
          tenantId: tenantAlpha,
          userId: userAlpha,
          conversationId: convId,
          messageId: msgId,
          citationId: 'cite_unknown_999',
          userRoles: ['Doctor'],
        }),
      ).rejects.toThrow(CitationNotFoundError);
    });
  });

  describe('2. Malformed Page, Section, and Display Metadata', () => {
    it('neutralizes malformed pageNumber, headingPath, and dangerous documentTitle schemes', () => {
      const sanitized = AiSourceAttributionService.validateAndSanitize([
        {
          documentId: docId,
          documentTitle: 'javascript:alert(1)',
          chunkId: 'chunk_bad_title',
          relevanceScore: 0.9,
        },
        {
          documentId: docId,
          documentTitle: '/etc/passwd',
          chunkId: 'chunk_bad_path',
          relevanceScore: 0.9,
        },
        {
          documentId: docId,
          documentTitle: 'Protocolo \u202EgniteS\u202C Válido',
          chunkId: 'chunk_valid_sanitized',
          pageNumber: -5,
          documentVersionNumber: 0,
          retrievalRank: -1,
          headingPath: ['Sección\x07 1', '   ', 'Sección\u200B 2'],
          excerpt: 'Texto\x08 clínico\u202E seguro.',
          relevanceScore: 0.92,
        },
      ]);

      expect(sanitized).toHaveLength(1);
      const item = sanitized[0]!;
      expect(item.chunkId).toBe('chunk_valid_sanitized');
      expect(item.documentTitle).toBe('Protocolo gniteS Válido');
      expect(item.pageNumber).toBeNull();
      expect(item.documentVersionNumber).toBeUndefined();
      expect(item.retrievalRank).toBeUndefined();
      expect(item.headingPath).toEqual(['Sección 1', 'Sección 2']);
      expect(item.excerpt).toBe('Texto clínico seguro.');
    });
  });

  describe('3. Cross-Response, Cross-User & Cross-Tenant Isolation', () => {
    it('rejects citation copied from another message or conversation', async () => {
      citationRepo.findById.mockResolvedValueOnce(null);

      await expect(
        previewUseCase.execute({
          tenantId: tenantAlpha,
          userId: userAlpha,
          conversationId: convId,
          messageId: 'msg_other_999',
          citationId: citeId,
          userRoles: ['Doctor'],
        }),
      ).rejects.toThrow(CitationNotFoundError);
    });

    it('rejects cross-user citation replay from a peer user', async () => {
      await expect(
        previewUseCase.execute({
          tenantId: tenantAlpha,
          userId: peerUserAlpha,
          conversationId: convId,
          messageId: msgId,
          citationId: citeId,
          userRoles: ['Doctor'],
        }),
      ).rejects.toThrow(TenantOwnershipViolationError);
    });

    it('rejects cross-tenant citation access', async () => {
      await expect(
        streamUseCase.execute({
          tenantId: tenantBeta,
          userId: userAlpha,
          conversationId: convId,
          messageId: msgId,
          citationId: citeId,
          userRoles: ['Doctor'],
        }),
      ).rejects.toThrow(TenantOwnershipViolationError);
    });
  });

  describe('4. Dynamic Authorization, Lifecycle Changes & Concurrent Revocation', () => {
    it('hides restricted file metadata and blocks stream when permission is revoked after generation', async () => {
      const restrictedDoc = KnowledgeDocument.create({
        id: docId,
        tenantId: tenantAlpha,
        title: 'Protocolo Confidencial Actualizado',
        visibilityScope: VisibilityScope.MANAGEMENT,
        uploadedBy: userAlpha,
        initialVersion: {
          id: 'ver_1',
          originalFileName: 'confidencial-mgmt.pdf',
          mimeType: 'application/pdf',
          fileSize: 8192,
          checksum: 'b'.repeat(64),
          storageKey: 'tenants/alpha/confidencial.pdf',
          uploadedBy: userAlpha,
        },
      });
      docRepo.findById.mockResolvedValue(restrictedDoc);

      const preview = await previewUseCase.execute({
        tenantId: tenantAlpha,
        userId: userAlpha,
        conversationId: convId,
        messageId: msgId,
        citationId: citeId,
        userRoles: ['Doctor'], // Doctor lacks MANAGEMENT clearance
      });

      expect(preview.preview.previewStatus).toBe('DOCUMENT_RESTRICTED');
      expect(preview.preview.canPreview).toBe(false);
      expect(preview.preview.downloadAllowed).toBe(false);
      // Restricted live file metadata must not leak
      expect(preview.preview.originalFileName).toBeNull();
      expect(preview.preview.fileSizeBytes).toBeNull();
      expect(preview.preview.documentTitle).toBe('Guía Clínica Cervical');

      const listResult = await listUseCase.execute({
        tenantId: tenantAlpha,
        userId: userAlpha,
        conversationId: convId,
        messageId: msgId,
        userRoles: ['Doctor'],
      });
      expect(listResult.citations[0]?.previewStatus).toBe('DOCUMENT_RESTRICTED');
      expect(listResult.citations[0]?.originalFileName).toBeNull();

      await expect(
        streamUseCase.execute({
          tenantId: tenantAlpha,
          userId: userAlpha,
          conversationId: convId,
          messageId: msgId,
          citationId: citeId,
          userRoles: ['Doctor'],
        }),
      ).rejects.toThrow(DocumentAccessRestrictedError);
    });

    it('blocks stream and hides file metadata when source is soft-deleted/archived', async () => {
      const deletedDoc = KnowledgeDocument.create({
        id: docId,
        tenantId: tenantAlpha,
        title: 'Guía Archivada',
        visibilityScope: VisibilityScope.ALL_STAFF,
        uploadedBy: userAlpha,
        initialVersion: {
          id: 'ver_1',
          originalFileName: 'archivada.pdf',
          mimeType: 'application/pdf',
          fileSize: 2048,
          checksum: 'c'.repeat(64),
          storageKey: 'tenants/alpha/archivada.pdf',
          uploadedBy: userAlpha,
        },
      });
      deletedDoc.softDelete('admin');
      docRepo.findById.mockResolvedValue(deletedDoc);

      const detail = await detailUseCase.execute({
        tenantId: tenantAlpha,
        userId: userAlpha,
        conversationId: convId,
        messageId: msgId,
        citationId: citeId,
        userRoles: ['Doctor'],
      });
      expect(detail.citation.previewStatus).toBe('DOCUMENT_SOFT_DELETED');
      expect(detail.citation.originalFileName).toBeNull();

      await expect(
        streamUseCase.execute({
          tenantId: tenantAlpha,
          userId: userAlpha,
          conversationId: convId,
          messageId: msgId,
          citationId: citeId,
          userRoles: ['Doctor'],
        }),
      ).rejects.toThrow(DocumentArchivedOrDeletedError);
    });

    it('handles superseded version without silent fallback to newer version', async () => {
      const supersededDoc = KnowledgeDocument.create({
        id: docId,
        tenantId: tenantAlpha,
        title: 'Guía Clínica Cervical',
        visibilityScope: VisibilityScope.CLINICAL_STAFF,
        uploadedBy: userAlpha,
        initialVersion: {
          id: 'ver_2_newer',
          originalFileName: 'guia-v2.pdf',
          mimeType: 'application/pdf',
          fileSize: 4096,
          checksum: 'd'.repeat(64),
          storageKey: 'tenants/alpha/guia-v2.pdf',
          uploadedBy: userAlpha,
        },
      });
      docRepo.findById.mockResolvedValue(supersededDoc);

      const preview = await previewUseCase.execute({
        tenantId: tenantAlpha,
        userId: userAlpha,
        conversationId: convId,
        messageId: msgId,
        citationId: citeId,
        userRoles: ['Doctor'],
      });
      expect(preview.preview.previewStatus).toBe('EXCERPT_ONLY');
      expect(preview.preview.canPreview).toBe(false);

      await expect(
        streamUseCase.execute({
          tenantId: tenantAlpha,
          userId: userAlpha,
          conversationId: convId,
          messageId: msgId,
          citationId: citeId,
          userRoles: ['Doctor'],
        }),
      ).rejects.toThrow(DocumentArchivedOrDeletedError);
    });

    it('enforces concurrent permission change between preview check and document stream', async () => {
      const docInitial = KnowledgeDocument.create({
        id: docId,
        tenantId: tenantAlpha,
        title: 'Guía Clínica Cervical',
        visibilityScope: VisibilityScope.CLINICAL_STAFF,
        uploadedBy: userAlpha,
        initialVersion: {
          id: 'ver_1',
          originalFileName: 'guia-cervical.pdf',
          mimeType: 'application/pdf',
          fileSize: 4096,
          checksum: 'a'.repeat(64),
          storageKey: 'tenants/alpha/guia-cervical.pdf',
          uploadedBy: userAlpha,
        },
      });

      const docTightened = KnowledgeDocument.create({
        id: docId,
        tenantId: tenantAlpha,
        title: 'Guía Clínica Cervical',
        visibilityScope: VisibilityScope.MANAGEMENT,
        uploadedBy: userAlpha,
        initialVersion: {
          id: 'ver_1',
          originalFileName: 'guia-cervical.pdf',
          mimeType: 'application/pdf',
          fileSize: 4096,
          checksum: 'a'.repeat(64),
          storageKey: 'tenants/alpha/guia-cervical.pdf',
          uploadedBy: userAlpha,
        },
      });

      docRepo.findById.mockResolvedValueOnce(docInitial).mockResolvedValueOnce(docTightened);

      const preview = await previewUseCase.execute({
        tenantId: tenantAlpha,
        userId: userAlpha,
        conversationId: convId,
        messageId: msgId,
        citationId: citeId,
        userRoles: ['Doctor'],
      });
      expect(preview.preview.canPreview).toBe(true);

      await expect(
        streamUseCase.execute({
          tenantId: tenantAlpha,
          userId: userAlpha,
          conversationId: convId,
          messageId: msgId,
          citationId: citeId,
          userRoles: ['Doctor'],
        }),
      ).rejects.toThrow(DocumentAccessRestrictedError);
    });

    it('resolves visibility scopes consistently via AiResourceAuthorizationPolicy', () => {
      expect(AiResourceAuthorizationPolicy.resolveAllowedVisibilityScopes([])).toEqual([]);
      expect(AiResourceAuthorizationPolicy.resolveAllowedVisibilityScopes(['Unknown'])).toEqual([]);
      expect(AiResourceAuthorizationPolicy.resolveAllowedVisibilityScopes(['Doctor'])).toEqual([
        VisibilityScope.ALL_STAFF,
        VisibilityScope.CLINICAL_STAFF,
      ]);
      expect(AiResourceAuthorizationPolicy.resolveAllowedVisibilityScopes(['Owner'])).toEqual([
        VisibilityScope.ALL_STAFF,
        VisibilityScope.CLINICAL_STAFF,
        VisibilityScope.MANAGEMENT,
      ]);
    });
  });
});
