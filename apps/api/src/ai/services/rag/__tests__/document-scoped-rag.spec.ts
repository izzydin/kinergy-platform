import {
  ChunkId,
  IDocumentReferenceResolverPort,
  IGroundedGenerationPort,
  IRAGContextBuilderPort,
  ISemanticSearchUseCase,
  RAGAnswer,
  RetrievalProvenance,
  RetrievalResult,
  RetrievalSearchMode,
  RetrievedChunk,
  SimilarityScore,
  VisibilityScope,
} from '@kinergy-platform/core';
import { RAGOrchestratorService } from '../rag-orchestrator.service';

const authContext = {
  tenantId: 'tenant-1',
  userId: 'user-1',
  roles: ['KINESIOLOGIST'],
  allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
};

function makeChunk(docId = 'doc-03', title = 'Servicios de Kinesiología'): RetrievedChunk {
  return RetrievedChunk.create({
    id: 'chunk-1',
    chunkId: ChunkId.fromString('chunk-1'),
    documentId: docId,
    documentVersionId: 'ver-1',
    indexGenerationId: 'gen-1',
    similarity: SimilarityScore.create(0.54),
    distance: 0.46,
    content: 'Documento ID: KYN-DOC-DEMO-03. Tratamientos de kinesiología y readaptación.',
    tokenCount: 20,
    provenance: RetrievalProvenance.create({
      documentId: docId,
      documentVersionId: 'ver-1',
      documentVersionNumber: 1,
      documentTitle: title,
      chunkSequence: 0,
      originalFileName: '03-kinesiology-services-overview.pdf',
      mimeType: 'application/pdf',
    }),
  });
}

function makeOrchestrator(
  resolver: IDocumentReferenceResolverPort,
  retrievalMock?: jest.Mock,
  generateMock?: jest.Mock,
) {
  const executeRetrieval =
    retrievalMock ??
    jest.fn(
      async (): Promise<RetrievalResult> =>
        ({
          chunks: [makeChunk()],
          totalMatches: 1,
          executionDurationMs: 5,
          activeGenerationId: 'gen-1',
        }) as unknown as RetrievalResult,
    );

  const retrievalUseCase = { execute: executeRetrieval } as unknown as ISemanticSearchUseCase;
  const contextBuilder = {
    buildContext: jest.fn(async () => ({
      promptContextXml: '<context><doc id="doc-03">KYN-DOC-DEMO-03</doc></context>',
      includedChunks: [
        {
          chunkId: 'chunk-1',
          documentId: 'doc-03',
          documentVersionId: 'ver-1',
          documentTitle: 'Servicios de Kinesiología',
          originalFileName: '03-kinesiology-services-overview.pdf',
          versionNumber: 1,
          sequence: 0,
          similarityScore: 0.54,
          tokenCount: 20,
          content: 'Tratamientos de kinesiología',
        },
      ],
      excludedChunks: [],
      totalContextTokens: 20,
      maxTokenBudget: 2000,
      truncated: false,
      contextDurationMs: 1,
    })),
  } as unknown as IRAGContextBuilderPort;

  const generateGroundedAnswer =
    generateMock ??
    jest.fn(async () => ({
      answer: 'Los tratamientos incluyen evaluación funcional y ejercicio terapéutico.',
      citedChunkIds: ['chunk-1'],
      grounded: true,
      abstained: false,
      promptVersion: 'v1',
      modelIdentifier: 'qwen3:4b',
      promptTokens: 100,
      completionTokens: 25,
      generationDurationMs: 50,
    }));

  const groundedGenerator = {
    generateGroundedAnswer,
  } as unknown as IGroundedGenerationPort;

  const orchestrator = new RAGOrchestratorService(
    retrievalUseCase,
    contextBuilder,
    groundedGenerator,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    resolver,
  );

  return { orchestrator, executeRetrieval, generateGroundedAnswer };
}

describe('AI-11.10 Document-Aware Retrieval in RAGOrchestratorService', () => {
  it('scopes retrieval to resolved indexed document with minSimilarity=0 and preserves citations', async () => {
    const resolver: IDocumentReferenceResolverPort = {
      resolveByReference: jest.fn(async (_t, ref) => ({
        reference: ref,
        status: 'INDEXED' as const,
        documentId: 'doc-03',
        activeVersionId: 'ver-1',
        title: 'Servicios de Kinesiología',
        originalFileName: '03-kinesiology-services-overview.pdf',
        visibilityScope: VisibilityScope.ALL_STAFF,
        versionNumber: 1,
        chunkCount: 4,
      })),
    };

    const { orchestrator, executeRetrieval } = makeOrchestrator(resolver);
    const answer: RAGAnswer = await orchestrator.execute({
      query: 'Give the treatments that KYN-DOC-DEMO-03 has in it.',
      authContext,
    });

    expect(executeRetrieval).toHaveBeenCalledWith(
      expect.objectContaining({
        documentIds: ['doc-03'],
        minSimilarity: 0,
        topK: 10,
      }),
    );
    expect(answer.grounded).toBe(true);
    expect(answer.sources[0]?.documentId).toBe('doc-03');
  });

  it('distinguishes NOT_FOUND, NO_CONTENT, PROCESSING, INDEXING_FAILED, and INACCESSIBLE without calling LLM', async () => {
    const statuses = [
      { status: 'NOT_FOUND', expectedSubstr: 'No se encontró' },
      { status: 'NO_CONTENT', expectedSubstr: 'no contiene fragmentos recuperables' },
      { status: 'PROCESSING', expectedSubstr: 'proceso de ingestión' },
      { status: 'INDEXING_FAILED', expectedSubstr: 'indexación falló' },
      { status: 'INACCESSIBLE', expectedSubstr: 'no está disponible bajo los permisos' },
    ] as const;

    for (const tc of statuses) {
      const resolver: IDocumentReferenceResolverPort = {
        resolveByReference: jest.fn(async (_t, ref) => ({
          reference: ref,
          status: tc.status,
        })),
      };
      const retrievalMock = jest.fn();
      const generateMock = jest.fn();
      const { orchestrator } = makeOrchestrator(resolver, retrievalMock, generateMock);

      const ans = await orchestrator.execute({
        query: 'Give the treatments that KYN-DOC-DEMO-99 has in it.',
        authContext,
      });

      expect(ans.grounded).toBe(false);
      expect(ans.answer).toContain(tc.expectedSubstr);
      expect(retrievalMock).not.toHaveBeenCalled();
      expect(generateMock).not.toHaveBeenCalled();
    }
  });

  it('leaves normal RAG queries without explicit identifiers untouched', async () => {
    const resolver: IDocumentReferenceResolverPort = {
      resolveByReference: jest.fn(),
    };
    const { orchestrator, executeRetrieval } = makeOrchestrator(resolver);

    await orchestrator.execute({
      query: 'What kinesiology treatments are offered?',
      authContext,
      searchMode: RetrievalSearchMode.HYBRID,
    });

    expect(resolver.resolveByReference).not.toHaveBeenCalled();
    expect(executeRetrieval).toHaveBeenCalledWith(
      expect.objectContaining({
        documentIds: undefined,
        minSimilarity: 0.6,
        topK: 5,
      }),
    );
  });
});
