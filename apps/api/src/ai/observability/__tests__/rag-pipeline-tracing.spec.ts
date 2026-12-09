import {
  ChunkId,
  EmbeddingProfile,
  EmbeddingProviderUnavailableException,
  ICrossEncoderRerankingPort,
  IEmbeddingProviderPort,
  IGroundedGenerationPort,
  IIndexGenerationRepositoryPort,
  ILexicalRetrievalPort,
  IQueryEmbeddingUseCase,
  ISemanticRetrievalPort,
  IndexGeneration,
  RerankedChunk,
  RetrievalAuthContext,
  RetrievalDatabaseException,
  RetrievalProvenance,
  RetrievalSearchMode,
  RetrievedChunk,
  SimilarityScore,
  StructuredGenerationResult,
  VectorValues,
  VisibilityScope,
} from '@kinergy-platform/core';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { RAGContextBuilderService } from '../../services/rag/rag-context-builder.service';
import { RAGOrchestratorService } from '../../services/rag/rag-orchestrator.service';
import { QueryEmbeddingService } from '../../services/retrieval/query-embedding.service';
import { RetrievalObservabilityService } from '../../services/retrieval/retrieval-observability.service';
import { RetrievalSecurityPolicyService } from '../../services/retrieval/retrieval-security-policy.service';
import { SecureSemanticSearchService } from '../../services/retrieval/secure-semantic-search.service';
import {
  AiMetricsService,
  AiSpanRecord,
  AiTraceExporterPort,
  AiTracingService,
  StructuredAiLoggerService,
} from '../index';

const SAMPLE_VEC = new Array<number>(1024).fill(0.01);

function makeChunk(id: string, content = 'SYNTHETIC_CLINICAL_EVIDENCE_SECRET'): RetrievedChunk {
  return RetrievedChunk.create({
    id: `uuid-${id}`,
    chunkId: ChunkId.fromString(id),
    documentId: `doc-secret-${id}`,
    documentVersionId: `ver-${id}`,
    indexGenerationId: 'gen-1',
    content,
    tokenCount: 20,
    similarity: SimilarityScore.create(0.92),
    distance: 0.08,
    provenance: RetrievalProvenance.create({
      documentTitle: 'SYNTHETIC_DOC_TITLE',
      documentVersionNumber: 1,
      originalFileName: 'secret-manual.pdf',
      mimeType: 'application/pdf',
      chunkSequence: 1,
      pageNumber: 1,
      language: 'en',
    }),
  });
}

describe('AI-11.3.05 — RAG Retrieval Pipeline Distributed Tracing', () => {
  const authContext: RetrievalAuthContext = {
    tenantId: 'tenant-trace-secret',
    userId: 'user-trace-secret',
    roles: ['ROLE_TRAINER'],
    allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
  };

  function createSearchService(
    tracing: AiTracingService,
    overrides?: {
      semanticSearch?: jest.Mock;
      lexicalSearch?: jest.Mock;
      rerank?: jest.Mock;
      rerankerEnabled?: boolean;
      embeddingError?: Error;
    },
  ) {
    const queryEmbeddingUseCase: jest.Mocked<IQueryEmbeddingUseCase> = {
      generateQueryEmbedding: overrides?.embeddingError
        ? jest.fn().mockRejectedValue(overrides.embeddingError)
        : jest.fn().mockResolvedValue({
            vector: VectorValues.create(SAMPLE_VEC, 1024),
            dimensions: 1024,
            modelIdentifier: 'bge-m3:latest',
            durationMs: 3,
            normalizedQuery: 'knee rehab',
          }),
    };
    const retrievalRepo: jest.Mocked<ISemanticRetrievalPort> = {
      search: overrides?.semanticSearch ?? jest.fn().mockResolvedValue([makeChunk('s1')]),
      countMatches: jest.fn().mockResolvedValue(1),
    };
    const lexicalRepo: jest.Mocked<ILexicalRetrievalPort> = {
      search: overrides?.lexicalSearch ?? jest.fn().mockResolvedValue([makeChunk('l1')]),
      countMatches: jest.fn().mockResolvedValue(1),
    };
    const activeGen = {
      id: { value: 'gen-active-1' },
      profile: EmbeddingProfile.bgeM3DenseDefault(),
    } as unknown as IndexGeneration;
    const generationRepo = {
      findActiveByTenantId: jest.fn().mockResolvedValue(activeGen),
    } as unknown as IIndexGenerationRepositoryPort;
    const securityPolicy = {
      resolveAllowedVisibilityScopes: jest.fn().mockReturnValue([VisibilityScope.ALL_STAFF]),
      resolveAuthorizedDocumentIds: jest
        .fn()
        .mockResolvedValue({ authorizedDocumentIds: undefined, isDenied: false }),
    } as unknown as RetrievalSecurityPolicyService;
    const rerankerPort: ICrossEncoderRerankingPort | undefined = overrides?.rerankerEnabled
      ? {
          rerank:
            overrides.rerank ??
            jest.fn().mockImplementation(async ({ candidates }) =>
              candidates.map((c: RetrievedChunk, idx: number) =>
                RerankedChunk.create({
                  chunk: c,
                  rerankerScore: 0.9 - idx * 0.1,
                  originalRank: idx + 1,
                  finalRank: idx + 1,
                }),
              ),
            ),
        }
      : undefined;

    return new SecureSemanticSearchService(
      queryEmbeddingUseCase,
      retrievalRepo,
      generationRepo,
      securityPolicy,
      {
        ...DEFAULT_AI_CONFIG,
        retrievalRerankerEnabled: Boolean(overrides?.rerankerEnabled),
      },
      new RetrievalObservabilityService(),
      lexicalRepo,
      rerankerPort,
      new StructuredAiLoggerService(),
      new AiMetricsService(undefined, { enabled: true }),
      tracing,
    );
  }

  it('traces query embedding success and failure with safe attributes', async () => {
    const exported: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (s) => {
          exported.push(s);
        },
      },
      { enabled: true, sampleRate: 1 },
    );

    const okProvider: IEmbeddingProviderPort = {
      getModelIdentifier: () => 'bge-m3:latest',
      getDimensions: () => 1024,
      generateEmbedding: jest.fn().mockResolvedValue(SAMPLE_VEC),
      generateBatchEmbeddings: jest.fn(),
    };
    const svc = new QueryEmbeddingService(
      okProvider,
      { ...DEFAULT_AI_CONFIG, embeddingProvider: 'ollama' },
      new StructuredAiLoggerService(),
      new AiMetricsService(undefined, { enabled: true }),
      tracing,
    );
    await svc.generateQueryEmbedding({ query: 'SYNTHETIC_PATIENT_QUERY' });

    const failProvider: IEmbeddingProviderPort = {
      getModelIdentifier: () => 'bge-m3:latest',
      getDimensions: () => 1024,
      generateEmbedding: jest
        .fn()
        .mockRejectedValue(new EmbeddingProviderUnavailableException('Ollama offline')),
      generateBatchEmbeddings: jest.fn(),
    };
    const failSvc = new QueryEmbeddingService(
      failProvider,
      { ...DEFAULT_AI_CONFIG, embeddingProvider: 'ollama' },
      new StructuredAiLoggerService(),
      new AiMetricsService(undefined, { enabled: true }),
      tracing,
    );
    await expect(
      failSvc.generateQueryEmbedding({ query: 'SYNTHETIC_PATIENT_QUERY', maxRetries: 0 }),
    ).rejects.toThrow();

    expect(exported).toHaveLength(2);
    expect(exported[0]?.name).toBe('ai.embedding.query');
    expect(exported[0]?.status).toBe('OK');
    expect(exported[0]?.attributes['ai.embedding.dimensions']).toBe(1024);
    expect(exported[1]?.status).toBe('ERROR');
    expect(exported[1]?.errorCategory).toBe('PROVIDER_UNAVAILABLE');
    expect(JSON.stringify(exported)).not.toContain('SYNTHETIC_PATIENT_QUERY');
  });

  it('traces semantic, lexical, hybrid (concurrent + fusion + conditional rerank), empty, and partial fallback outcomes', async () => {
    const exported: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (s) => {
          exported.push(s);
        },
      },
      { enabled: true, sampleRate: 1 },
    );

    // 1. Semantic only (no lexical/fusion/rerank spans)
    const semSvc = createSearchService(tracing);
    await semSvc.execute({
      query: 'SYNTHETIC_QUERY',
      authContext,
      searchMode: RetrievalSearchMode.SEMANTIC,
    });
    expect(exported.map((s) => s.name)).toEqual(['ai.retrieval.semantic', 'ai.retrieval']);

    exported.length = 0;
    // 2. Lexical empty -> OK + EMPTY, not ERROR
    const emptyLexSvc = createSearchService(tracing, {
      lexicalSearch: jest.fn().mockResolvedValue([]),
    });
    await emptyLexSvc.execute({
      query: 'SYNTHETIC_QUERY',
      authContext,
      searchMode: RetrievalSearchMode.KEYWORD,
    });
    expect(exported.map((s) => s.name)).toEqual(['ai.retrieval.lexical', 'ai.retrieval']);
    expect(exported.every((s) => s.status === 'OK' && s.outcome === 'EMPTY')).toBe(true);

    exported.length = 0;
    // 3. Hybrid with reranker enabled -> concurrent semantic + lexical -> fusion -> rerank
    const hybSvc = createSearchService(tracing, { rerankerEnabled: true });
    await hybSvc.execute({
      query: 'SYNTHETIC_QUERY',
      authContext,
      searchMode: RetrievalSearchMode.HYBRID,
    });
    const names = exported.map((s) => s.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'ai.retrieval.semantic',
        'ai.retrieval.lexical',
        'ai.retrieval.fusion',
        'ai.retrieval.rerank',
        'ai.retrieval',
      ]),
    );
    const parent = exported.find((s) => s.name === 'ai.retrieval')!;
    const semChild = exported.find((s) => s.name === 'ai.retrieval.semantic')!;
    const lexChild = exported.find((s) => s.name === 'ai.retrieval.lexical')!;
    expect(semChild.parentSpanId).toBe(parent.spanId);
    expect(lexChild.parentSpanId).toBe(parent.spanId);

    exported.length = 0;
    // 4. Partial fallback when semantic arm fails in hybrid
    const fallbackSvc = createSearchService(tracing, {
      semanticSearch: jest.fn().mockRejectedValue(new RetrievalDatabaseException('pgvector down')),
    });
    await fallbackSvc.execute({
      query: 'SYNTHETIC_QUERY',
      authContext,
      searchMode: RetrievalSearchMode.HYBRID,
    });
    const fallbackParent = exported.find((s) => s.name === 'ai.retrieval')!;
    expect(fallbackParent.outcome).toBe('PARTIAL_FALLBACK');
    expect(fallbackParent.status).toBe('OK');
  });

  it('traces RAGOrchestratorService -> SecureSemanticSearchService -> RAGContextBuilderService hierarchy with truncation and privacy protection', async () => {
    const exported: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (s) => {
          exported.push(s);
        },
      },
      { enabled: true, sampleRate: 1 },
    );

    const searchSvc = createSearchService(tracing, {
      semanticSearch: jest
        .fn()
        .mockResolvedValue([
          makeChunk('c1', 'Short evidence.'),
          makeChunk('c2', 'Very long evidence block '.repeat(120)),
        ]),
    });
    const ctxBuilder = new RAGContextBuilderService(
      undefined,
      { ...DEFAULT_AI_CONFIG },
      undefined,
      new AiMetricsService(undefined, { enabled: true }),
      tracing,
    );
    const groundedGen: jest.Mocked<IGroundedGenerationPort> = {
      generateGroundedAnswer: jest.fn().mockResolvedValue(
        StructuredGenerationResult.create({
          rawText: '{"answer":"Ok","grounded":true,"citedChunkIds":["c1"]}',
          answer: 'Ok',
          grounded: true,
          citedChunkIds: ['c1'],
          confidence: 'high',
          modelIdentifier: 'qwen3:4b',
          promptTokens: 60,
          completionTokens: 12,
          promptVersion: 'v1',
          finishReason: 'stop',
        }),
      ),
    };

    const orchestrator = new RAGOrchestratorService(
      searchSvc,
      ctxBuilder,
      groundedGen,
      undefined,
      undefined,
      undefined,
      { ...DEFAULT_AI_CONFIG, llmProvider: 'ollama', chatModel: 'qwen3:4b' },
      undefined,
      new StructuredAiLoggerService(),
      new AiMetricsService(undefined, { enabled: true }),
      tracing,
    );

    const answer = await orchestrator.execute({
      query: 'SYNTHETIC_CLINICAL_QUERY_SECRET',
      authContext,
    });
    expect(answer.answer).toBe('Ok');

    const rootSpan = exported.find((s) => s.name === 'ai.request')!;
    const retSpan = exported.find((s) => s.name === 'ai.retrieval')!;
    const ctxSpan = exported.find((s) => s.name === 'ai.context.build')!;

    expect(retSpan.parentSpanId).toBe(rootSpan.spanId);
    expect(ctxSpan.parentSpanId).toBe(rootSpan.spanId);
    expect(ctxSpan.traceId).toBe(rootSpan.traceId);
    expect(ctxSpan.attributes['ai.context.selected_chunks']).toBe(2);

    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain('SYNTHETIC_CLINICAL_QUERY_SECRET');
    expect(serialized).not.toContain('SYNTHETIC_CLINICAL_EVIDENCE_SECRET');
    expect(serialized).not.toContain('tenant-trace-secret');
    expect(serialized).not.toContain('user-trace-secret');

    // Context truncation span attributes
    exported.length = 0;
    await ctxBuilder.buildContext({
      query: 'short',
      evidenceChunks: [
        makeChunk('t1', 'Short chunk.'),
        makeChunk('t2', 'Very long chunk '.repeat(120)),
      ],
      options: { maxEvidenceTokens: 150 },
    });
    expect(exported[0]?.attributes['ai.context.truncated']).toBe(true);
    expect(exported[0]?.attributes['ai.context.omitted_chunks']).toBe(1);
  });

  it('isolates trace exporter failures during RAG context construction', async () => {
    const failingExporter: AiTraceExporterPort = {
      exportSpan: jest.fn(() => {
        throw new Error('Exporter down');
      }),
    };
    const tracing = new AiTracingService(failingExporter, { enabled: true, sampleRate: 1 });
    const ctxBuilder = new RAGContextBuilderService(
      undefined,
      { ...DEFAULT_AI_CONFIG },
      undefined,
      new AiMetricsService(undefined, { enabled: true }),
      tracing,
    );

    const res = await ctxBuilder.buildContext({
      query: 'safe query',
      evidenceChunks: [makeChunk('ok-1')],
    });
    expect(res.includedChunks).toHaveLength(1);
    expect(tracing.getInternalErrorCount()).toBe(1);
  });
});
