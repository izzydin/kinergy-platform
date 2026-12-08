import {
  DocumentArchivedOrDeletedError,
  DocumentFormat,
  GetCitationDocumentStreamUseCase,
  IndexGeneration,
  IndexGenerationStatus,
  KnowledgeDocument,
  RetrievalProvenance,
  RetrievalSearchMode,
  RetrievedChunk,
  SimilarityScore,
  VisibilityScope,
} from '@kinergy-platform/core';
import { SecureSemanticSearchService } from '../services/retrieval/secure-semantic-search.service';
import { RetrievalSecurityPolicyService } from '../services/retrieval/retrieval-security-policy.service';
import { RAGContextBuilderService } from '../services/rag/rag-context-builder.service';

describe('AI-10.8-07: Retrieval Cache Invalidation and Deleted Data Protection', () => {
  const tenantId = 'tenant-safe-1';
  const otherTenantId = 'tenant-safe-2';
  const userId = 'user-1';
  const adminAuth = {
    userId,
    tenantId,
    roles: ['Owner'],
    permissions: ['ai.knowledge.query'],
    allowedVisibilityScopes: [
      VisibilityScope.ALL_STAFF,
      VisibilityScope.CLINICAL_STAFF,
      VisibilityScope.MANAGEMENT,
    ],
  };

  function makeRetrievedChunk(
    doc: KnowledgeDocument,
    versionId: string,
    content: string,
    versionNumber = 1,
  ) {
    return RetrievedChunk.create({
      id: `emb-${versionId}`,
      chunkId: `chunk-${versionId}`,
      documentId: doc.id.value,
      documentVersionId: versionId,
      indexGenerationId: 'gen-1',
      similarity: SimilarityScore.create(0.92),
      distance: 0.08,
      content,
      tokenCount: 12,
      provenance: RetrievalProvenance.create({
        documentId: doc.id.value,
        documentVersionId: versionId,
        documentTitle: doc.title,
        chunkSequence: 1,
        documentVersionNumber: versionNumber,
        originalFileName: 'doc.pdf',
        mimeType: 'application/pdf',
      }),
    });
  }

  it('retrieves an active document across semantic and lexical modes, then immediately excludes it after deletion (including mid-flight)', async () => {
    const doc = KnowledgeDocument.create({
      title: 'Cervical Protocol',
      tenantId,
      uploadedBy: userId,
      visibilityScope: VisibilityScope.ALL_STAFF,
      initialVersion: {
        originalFileName: 'cervical.pdf',
        mimeType: DocumentFormat.PDF,
        fileSize: 200,
        checksum: 'a'.repeat(64),
        storageKey: `${tenantId}/knowledge_base/cervical.pdf`,
      },
    });
    const v1 = doc.getCurrentVersion()!;
    doc.activateVersion(v1.id);

    const chunk = makeRetrievedChunk(doc, v1.id, 'Cervical spine mobilization protocol');
    const docs = new Map<string, KnowledgeDocument>([[`${tenantId}:${doc.id.value}`, doc]]);

    const docRepo = {
      findById: jest.fn(async (t: string, id: string) => docs.get(`${t}:${id}`) ?? null),
    } as any;

    const securityPolicy = new RetrievalSecurityPolicyService(docRepo);
    const activeGen = {
      id: { value: 'gen-1' },
      tenantId,
      generationNumber: 1,
      status: IndexGenerationStatus.ACTIVE,
      profile: { profileId: 'bge-m3-test', modelName: 'bge-m3:latest' },
    } as unknown as IndexGeneration;

    // Simulate underlying store that only filters when doc is not deleted
    const semanticRepo = {
      search: jest.fn(async () => (doc.isEligibleForRetrieval() ? [chunk] : [])),
      countMatches: jest.fn(async () => (doc.isEligibleForRetrieval() ? 1 : 0)),
    } as any;
    const lexicalRepo = {
      search: jest.fn(async () => (doc.isEligibleForRetrieval() ? [chunk] : [])),
      countMatches: jest.fn(async () => (doc.isEligibleForRetrieval() ? 1 : 0)),
    } as any;

    const searchService = new SecureSemanticSearchService(
      {
        generateQueryEmbedding: jest.fn(async () => ({
          vector: { values: new Array(1024).fill(0.01) },
          modelName: 'bge-m3:latest',
          durationMs: 1,
        })),
      } as any,
      semanticRepo,
      { findActiveByTenantId: jest.fn(async () => activeGen) } as any,
      securityPolicy,
      undefined,
      undefined,
      lexicalRepo,
    );

    // 1. Active retrieval succeeds
    const activeSem = await searchService.execute({
      query: 'cervical spine mobilization',
      searchMode: RetrievalSearchMode.SEMANTIC,
      authContext: adminAuth,
    });
    expect(activeSem.chunks).toHaveLength(1);

    const activeLex = await searchService.execute({
      query: 'mobilization',
      searchMode: RetrievalSearchMode.KEYWORD,
      authContext: adminAuth,
    });
    expect(activeLex.chunks).toHaveLength(1);

    // 2. Delete document -> semantic and lexical queries return 0 results
    doc.softDelete(userId);

    const afterDeleteSem = await searchService.execute({
      query: 'cervical spine mobilization',
      searchMode: RetrievalSearchMode.SEMANTIC,
      authContext: adminAuth,
    });
    expect(afterDeleteSem.chunks).toHaveLength(0);

    const afterDeleteLex = await searchService.execute({
      query: 'mobilization',
      searchMode: RetrievalSearchMode.KEYWORD,
      authContext: adminAuth,
    });
    expect(afterDeleteLex.chunks).toHaveLength(0);

    // 3. Race condition: even if a stale index/reranker returns a chunk while deletion happened mid-flight,
    // filterEligibleChunks drops it before returning RetrievalResult
    semanticRepo.search.mockResolvedValueOnce([chunk]);
    const raceResult = await searchService.execute({
      query: 'cervical spine mobilization',
      searchMode: RetrievalSearchMode.SEMANTIC,
      authContext: adminAuth,
    });
    expect(raceResult.chunks).toHaveLength(0);
  });

  it('prevents deleted, archived, stale-version, or unverifiable chunks from entering LLM context', async () => {
    const activeDoc = KnowledgeDocument.create({
      title: 'Active Doc',
      tenantId,
      uploadedBy: userId,
      initialVersion: {
        originalFileName: 'active.pdf',
        mimeType: DocumentFormat.PDF,
        fileSize: 100,
        checksum: 'b'.repeat(64),
        storageKey: `${tenantId}/knowledge_base/active.pdf`,
      },
    });
    const activeV1 = activeDoc.getCurrentVersion()!;
    const activeV2 = activeDoc.addVersion({
      originalFileName: 'active-v2.pdf',
      mimeType: DocumentFormat.PDF,
      fileSize: 120,
      checksum: 'c'.repeat(64),
      storageKey: `${tenantId}/knowledge_base/active-v2.pdf`,
    });
    activeDoc.activateVersion(activeV2.id);

    const deletedDoc = KnowledgeDocument.create({
      title: 'Deleted Doc',
      tenantId,
      uploadedBy: userId,
      initialVersion: {
        originalFileName: 'deleted.pdf',
        mimeType: DocumentFormat.PDF,
        fileSize: 100,
        checksum: 'd'.repeat(64),
        storageKey: `${tenantId}/knowledge_base/deleted.pdf`,
      },
    });
    const deletedV1 = deletedDoc.getCurrentVersion()!;
    deletedDoc.activateVersion(deletedV1.id);
    deletedDoc.softDelete(userId);

    const archivedDoc = KnowledgeDocument.create({
      title: 'Archived Doc',
      tenantId,
      uploadedBy: userId,
      initialVersion: {
        originalFileName: 'archived.pdf',
        mimeType: DocumentFormat.PDF,
        fileSize: 100,
        checksum: 'e'.repeat(64),
        storageKey: `${tenantId}/knowledge_base/archived.pdf`,
      },
    });
    const archivedV1 = archivedDoc.getCurrentVersion()!;
    archivedDoc.activateVersion(archivedV1.id);
    archivedDoc.archive(userId);

    const docs = new Map<string, KnowledgeDocument>([
      [`${tenantId}:${activeDoc.id.value}`, activeDoc],
      [`${tenantId}:${deletedDoc.id.value}`, deletedDoc],
      [`${tenantId}:${archivedDoc.id.value}`, archivedDoc],
    ]);

    const docRepo = {
      findById: jest.fn(async (t: string, id: string) => {
        if (id === 'unverifiable-doc') throw new Error('DB timeout');
        return docs.get(`${t}:${id}`) ?? null;
      }),
    } as any;

    const contextBuilder = new RAGContextBuilderService(undefined, undefined, docRepo);

    const staleV1Chunk = makeRetrievedChunk(
      activeDoc,
      activeV1.id,
      'OLD v1 content must not leak',
      1,
    );
    const activeV2Chunk = makeRetrievedChunk(activeDoc, activeV2.id, 'CURRENT v2 content', 2);
    const deletedChunk = makeRetrievedChunk(deletedDoc, deletedV1.id, 'DELETED secret content', 1);
    const archivedChunk = makeRetrievedChunk(archivedDoc, archivedV1.id, 'ARCHIVED content', 1);

    const built = await contextBuilder.buildContext({
      query: 'protocol',
      evidenceChunks: [staleV1Chunk, activeV2Chunk, deletedChunk, archivedChunk],
      options: {
        tenantId,
        allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
      },
    });

    expect(built.includedChunks).toHaveLength(1);
    expect(built.includedChunks[0]!.documentVersionNumber).toBe(activeV2.versionNumber);
    expect(built.formattedContext).toContain('CURRENT v2 content');
    expect(built.formattedContext).not.toContain('DELETED secret content');
    expect(built.formattedContext).not.toContain('ARCHIVED content');
    expect(built.formattedContext).not.toContain('OLD v1 content');

    // Cross-tenant query fails closed (0 chunks)
    const crossTenantBuilt = await contextBuilder.buildContext({
      query: 'protocol',
      evidenceChunks: [activeV2Chunk],
      options: {
        tenantId: otherTenantId,
        allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
      },
    });
    expect(crossTenantBuilt.includedChunks).toHaveLength(0);
  });

  it('blocks citation document preview stream once a document is soft-deleted', async () => {
    const doc = KnowledgeDocument.create({
      title: 'Stream Target',
      tenantId,
      uploadedBy: userId,
      initialVersion: {
        originalFileName: 'stream.pdf',
        mimeType: DocumentFormat.PDF,
        fileSize: 100,
        checksum: 'f'.repeat(64),
        storageKey: `${tenantId}/knowledge_base/stream.pdf`,
      },
    });
    doc.softDelete(userId);

    const useCase = new GetCitationDocumentStreamUseCase(
      { findById: jest.fn(async () => ({ tenantId, userId })) } as any,
      { findById: jest.fn(async () => ({ conversationId: { value: 'conv-1' } })) } as any,
      {
        findById: jest.fn(async () => ({
          documentId: doc.id.value,
          documentVersionId: doc.getCurrentVersion()!.id,
        })),
      } as any,
      { findById: jest.fn(async () => doc) } as any,
      { download: jest.fn() } as any,
    );

    await expect(
      useCase.execute({
        tenantId,
        userId,
        conversationId: 'conv-1',
        messageId: 'msg-1',
        citationId: 'cit-1',
        actorRoles: ['Owner'],
      }),
    ).rejects.toThrow(DocumentArchivedOrDeletedError);
  });
});
