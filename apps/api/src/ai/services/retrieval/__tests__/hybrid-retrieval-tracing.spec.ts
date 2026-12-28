import {
  ChunkId,
  EmbeddingProfile,
  EmbeddingType,
  IIndexGenerationRepositoryPort,
  ILexicalRetrievalPort,
  IQueryEmbeddingUseCase,
  ISemanticRetrievalPort,
  IndexGeneration,
  NormalizationPolicy,
  PoolingStrategy,
  RetrievalDatabaseException,
  RetrievalProvenance,
  RetrievalSearchMode,
  RetrievedChunk,
  SimilarityScore,
  VectorValues,
  VisibilityScope,
} from '@kinergy-platform/core';
import { DEFAULT_AI_CONFIG } from '../../../config/ai.config';
import { AiMetricsService } from '../../../observability/ai-metrics.service';
import {
  AiRunContext,
  AiRunContextStore,
  AiRunHandle,
  AiRunMetadataValue,
  AiRunOutcome,
  IAiRunTracerPort,
  StartAiRunOptions,
} from '../../../observability/ai-run-tracer.port';
import { AiTracingService } from '../../../observability/ai-tracing.service';
import { LangSmithPayloadSanitizer } from '../../../observability/langsmith-payload-sanitizer';
import { NoopRunTracerAdapter } from '../../../observability/noop-run-tracer.adapter';
import { RAG_TRACE_OPERATIONS } from '../../../observability/rag-trace-topology';
import { RetrievalSecurityPolicyService } from '../retrieval-security-policy.service';
import { SecureSemanticSearchService } from '../secure-semantic-search.service';

interface RecordedSpan {
  name: string;
  runType: string;
  parentRunId?: string;
  runId: string;
  traceId: string;
  metadata?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  outcome?: AiRunOutcome;
  error?: unknown;
  ended: boolean;
}

class RecordingRunTracer implements IAiRunTracerPort {
  public readonly spans: RecordedSpan[] = [];
  private seq = 0;

  isEnabled(): boolean {
    return true;
  }

  getActiveContext(): AiRunContext | null {
    return AiRunContextStore.current();
  }

  startSpan(options: StartAiRunOptions): AiRunHandle {
    const parent = options.parentContext ?? AiRunContextStore.current();
    const runId = `run-${++this.seq}`;
    const traceId = parent?.traceId ?? runId;
    const record: RecordedSpan = {
      name: options.name,
      runType: options.runType,
      parentRunId: parent?.runId,
      runId,
      traceId,
      metadata: options.metadata ? { ...options.metadata } : undefined,
      ended: false,
    };
    this.spans.push(record);
    return {
      runId,
      traceId,
      isRecording: true,
      setMetadata: (metadata: Readonly<Record<string, AiRunMetadataValue | undefined>>) => {
        record.metadata = { ...(record.metadata ?? {}), ...metadata };
      },
      addTags: () => undefined,
      setInputs: () => undefined,
      setOutputs: (outputs: Readonly<Record<string, unknown>>) => {
        record.outputs = { ...(record.outputs ?? {}), ...outputs };
      },
      setOutcome: (outcome: AiRunOutcome) => {
        record.outcome = outcome;
      },
      recordSafeError: (error: unknown) => {
        record.error = error;
      },
      end: async () => {
        record.ended = true;
      },
    };
  }

  async runInSpan<T>(options: StartAiRunOptions, fn: (run: AiRunHandle) => Promise<T>): Promise<T> {
    const handle = this.startSpan(options);
    const parent = options.parentContext ?? AiRunContextStore.current();
    return AiRunContextStore.run(
      {
        runId: handle.runId,
        traceId: handle.traceId,
        parentRunId: parent?.runId,
        correlationId: options.metadata?.correlation_id as string | undefined,
        sampled: true,
      },
      async () => {
        try {
          return await fn(handle);
        } catch (err) {
          handle.recordSafeError(err);
          throw err;
        } finally {
          await handle.end();
        }
      },
    );
  }

  async flush(): Promise<void> {
    return Promise.resolve();
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

describe('AI-15.4.3 Hybrid Retrieval, Vector, Full-Text, and RRF Instrumentation', () => {
  const makeChunk = (id: string, content: string, similarity: number): RetrievedChunk =>
    RetrievedChunk.create({
      id,
      chunkId: ChunkId.fromString(`chunk-${id}`),
      documentId: `secret-doc-${id}`,
      documentVersionId: `ver-${id}`,
      indexGenerationId: 'gen-active-1',
      content,
      similarity: SimilarityScore.create(similarity),
      distance: 1 - similarity,
      tokenCount: 12,
      metadata: { visibilityScope: VisibilityScope.ALL_STAFF },
      provenance: RetrievalProvenance.create({
        documentTitle: 'Protocolo Interno',
        documentVersionNumber: 1,
        originalFileName: 'protocolo.pdf',
        mimeType: 'application/pdf',
        chunkSequence: 1,
        pageNumber: 1,
        language: 'es',
      }),
    });

  const makeService = (overrides?: {
    vectorSearch?: jest.Mock;
    lexicalSearch?: jest.Mock;
    runTracer?: IAiRunTracerPort;
  }) => {
    const vector1024 = VectorValues.create(new Array(1024).fill(0.03125), 1024);

    const profile = EmbeddingProfile.create({
      provider: 'ollama',
      modelName: 'bge-m3',
      modelVersion: 'latest',
      modelDigest: 'digest-bge-m3',
      dimensions: 1024,
      tokenizerIdentity: 'xlm-roberta',
      normalizationPolicy: NormalizationPolicy.UNIT_L2,
      poolingStrategy: PoolingStrategy.CLS,
      embeddingType: EmbeddingType.DENSE,
    });

    const activeGen = {
      id: { value: 'gen-active-1' },
      tenantId: 'tenant-secret-1',
      profile,
    } as unknown as IndexGeneration;

    const queryEmbeddingUseCase: IQueryEmbeddingUseCase = {
      generateQueryEmbedding: jest.fn().mockResolvedValue({
        vector: vector1024,
        dimensions: 1024,
        modelIdentifier: 'bge-m3:latest',
        profileId: profile.profileId,
        durationMs: 3,
        normalizedQuery: 'consulta secreta de prueba',
      }),
    };

    const retrievalRepo: ISemanticRetrievalPort = {
      search: overrides?.vectorSearch ?? jest.fn().mockResolvedValue([]),
      countMatches: jest.fn().mockResolvedValue(0),
    };

    const lexicalRepo: ILexicalRetrievalPort = {
      search: overrides?.lexicalSearch ?? jest.fn().mockResolvedValue([]),
      countMatches: jest.fn().mockResolvedValue(0),
    };

    const generationRepo: IIndexGenerationRepositoryPort = {
      findActiveByTenantId: jest.fn().mockResolvedValue(activeGen),
      findById: jest.fn(),
      findLatestGenerationNumber: jest.fn(),
      listByTenantId: jest.fn(),
      save: jest.fn(),
      promoteGeneration: jest.fn(),
    };

    const securityPolicy = {
      resolveAllowedVisibilityScopes: jest.fn().mockReturnValue([VisibilityScope.ALL_STAFF]),
      validateAuthorizationContext: jest.fn(),
      validateMetadataFilter: jest.fn().mockReturnValue({}),
      resolveAuthorizedDocumentIds: jest
        .fn()
        .mockResolvedValue({ authorizedDocumentIds: undefined, isDenied: false }),
      filterEligibleChunks: jest
        .fn()
        .mockImplementation(async (_tenantId: string, chunks: RetrievedChunk[]) => chunks),
    } as unknown as RetrievalSecurityPolicyService;

    const service = new SecureSemanticSearchService(
      queryEmbeddingUseCase,
      retrievalRepo,
      generationRepo,
      securityPolicy,
      {
        ...DEFAULT_AI_CONFIG,
        retrievalSearchMode: RetrievalSearchMode.HYBRID,
        retrievalRerankerEnabled: false,
        retrievalRrfConstant: 60,
        retrievalSemanticCandidateLimit: 20,
        retrievalKeywordCandidateLimit: 20,
      },
      undefined,
      lexicalRepo,
      undefined,
      undefined,
      new AiMetricsService(),
      new AiTracingService(),
      overrides?.runTracer,
    );

    return { service, profile };
  };

  const authContext = {
    tenantId: 'tenant-secret-1',
    userId: 'user-secret-1',
    allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
    roles: ['STAFF'],
  };

  it('instruments parallel hybrid, vector, full-text, and RRF spans with accurate counts, hierarchy, and zero sensitive leakage', async () => {
    const tracer = new RecordingRunTracer();
    const vecChunk1 = makeChunk('v1', 'Contenido confidencial vector uno', 0.91);
    const vecChunk2 = makeChunk('v2', 'Contenido confidencial vector dos', 0.85);
    const lexChunk1 = makeChunk('l1', 'Contenido confidencial lexical uno', 0.75);

    const vectorSearch = jest.fn().mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 25));
      return [vecChunk1, vecChunk2];
    });
    const lexicalSearch = jest.fn().mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 25));
      return [lexChunk1];
    });

    const { service, profile } = makeService({
      vectorSearch,
      lexicalSearch,
      runTracer: tracer,
    });

    const result = await service.execute({
      query: 'consulta secreta de prueba',
      authContext,
      searchMode: RetrievalSearchMode.HYBRID,
      topK: 5,
      requestId: 'req-hyb-1',
      correlationId: 'corr-hyb-1',
    });

    expect(result.chunks).toHaveLength(3);

    const hybridSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RETRIEVAL_HYBRID);
    const vectorSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RETRIEVAL_VECTOR);
    const fulltextSpan = tracer.spans.find(
      (s) => s.name === RAG_TRACE_OPERATIONS.RETRIEVAL_FULLTEXT,
    );
    const rrfSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RETRIEVAL_RRF);

    expect(hybridSpan).toBeDefined();
    expect(vectorSpan).toBeDefined();
    expect(fulltextSpan).toBeDefined();
    expect(rrfSpan).toBeDefined();

    // Sibling hierarchy under rag.retrieval.hybrid
    expect(vectorSpan?.parentRunId).toBe(hybridSpan?.runId);
    expect(fulltextSpan?.parentRunId).toBe(hybridSpan?.runId);
    expect(rrfSpan?.parentRunId).toBe(hybridSpan?.runId);
    expect(hybridSpan?.ended).toBe(true);
    expect(vectorSpan?.ended).toBe(true);
    expect(fulltextSpan?.ended).toBe(true);
    expect(rrfSpan?.ended).toBe(true);

    expect(hybridSpan?.outputs).toMatchObject({
      operation: RAG_TRACE_OPERATIONS.RETRIEVAL_HYBRID,
      status: 'SUCCESS',
      outcome: 'SUCCESS',
      search_mode: RetrievalSearchMode.HYBRID,
      retrieval_strategy: RetrievalSearchMode.HYBRID,
      retrieval_methods_count: 2,
      vector_candidate_count: 2,
      fulltext_candidate_count: 1,
      retrieval_count: 3,
      degraded: false,
    });

    expect(vectorSpan?.outputs).toMatchObject({
      operation: RAG_TRACE_OPERATIONS.RETRIEVAL_VECTOR,
      status: 'SUCCESS',
      outcome: 'SUCCESS',
      index_config: profile.profileId,
      top_k: 20,
      candidate_count: 2,
    });

    expect(fulltextSpan?.outputs).toMatchObject({
      operation: RAG_TRACE_OPERATIONS.RETRIEVAL_FULLTEXT,
      status: 'SUCCESS',
      outcome: 'SUCCESS',
      search_config: 'postgresql_tsvector',
      top_k: 20,
      candidate_count: 1,
    });

    expect(rrfSpan?.outputs).toMatchObject({
      operation: RAG_TRACE_OPERATIONS.RETRIEVAL_RRF,
      status: 'SUCCESS',
      outcome: 'SUCCESS',
      fusion_strategy: 'reciprocal_rank_fusion',
      rrf_constant: 60,
      vector_candidate_count: 2,
      fulltext_candidate_count: 1,
      combined_candidate_count: 3,
      ranked_candidate_count: 3,
    });

    // Wall-clock hybrid duration must be >= each arm, and not artificially summed
    const hybridMs = hybridSpan?.outputs?.duration_ms as number;
    const vecMs = vectorSpan?.outputs?.duration_ms as number;
    const lexMs = fulltextSpan?.outputs?.duration_ms as number;
    expect(hybridMs).toBeGreaterThanOrEqual(Math.min(vecMs, lexMs));
    expect(hybridMs).toBeLessThan(vecMs + lexMs + 20);

    // Zero sensitive leakage
    const serialized = JSON.stringify(tracer.spans);
    expect(serialized).not.toContain('consulta secreta de prueba');
    expect(serialized).not.toContain('Contenido confidencial');
    expect(serialized).not.toContain('secret-doc-');
    expect(serialized).not.toContain('tenant-secret-1');
    expect(serialized).not.toContain('user-secret-1');
    expect(serialized).not.toContain('0.03125');
  });

  it('records EMPTY status on empty vector, full-text, and combined RRF results', async () => {
    const tracer = new RecordingRunTracer();
    const { service } = makeService({
      vectorSearch: jest.fn().mockResolvedValue([]),
      lexicalSearch: jest.fn().mockResolvedValue([]),
      runTracer: tracer,
    });

    const result = await service.execute({
      query: 'sin resultados',
      authContext,
      searchMode: RetrievalSearchMode.HYBRID,
      requestId: 'req-empty-1',
      correlationId: 'corr-empty-1',
    });

    expect(result.chunks).toHaveLength(0);
    expect(
      tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RETRIEVAL_VECTOR)?.outputs,
    ).toMatchObject({ status: 'EMPTY', outcome: 'EMPTY', candidate_count: 0 });
    expect(
      tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RETRIEVAL_FULLTEXT)?.outputs,
    ).toMatchObject({ status: 'EMPTY', outcome: 'EMPTY', candidate_count: 0 });
    expect(
      tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RETRIEVAL_RRF)?.outputs,
    ).toMatchObject({
      status: 'EMPTY',
      outcome: 'EMPTY',
      combined_candidate_count: 0,
      ranked_candidate_count: 0,
    });
    expect(
      tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RETRIEVAL_HYBRID)?.outputs,
    ).toMatchObject({ status: 'EMPTY', outcome: 'EMPTY', retrieval_count: 0 });
  });

  it('attributes partial failure when vector fails and full-text succeeds, and fails closed when both fail', async () => {
    const partialTracer = new RecordingRunTracer();
    const lexChunk = makeChunk('l1', 'Solo lexical disponible', 0.8);
    const { service: partialService } = makeService({
      vectorSearch: jest.fn().mockRejectedValue(new Error('pgvector connection refused')),
      lexicalSearch: jest.fn().mockResolvedValue([lexChunk]),
      runTracer: partialTracer,
    });

    const partialResult = await partialService.execute({
      query: 'fallo parcial',
      authContext,
      searchMode: RetrievalSearchMode.HYBRID,
      requestId: 'req-partial-1',
      correlationId: 'corr-partial-1',
    });

    expect(partialResult.chunks).toHaveLength(1);
    expect(
      partialTracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RETRIEVAL_VECTOR)?.outputs,
    ).toMatchObject({ status: 'FAILED', outcome: 'FAILED' });
    expect(
      partialTracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RETRIEVAL_FULLTEXT)?.outputs,
    ).toMatchObject({ status: 'SUCCESS', outcome: 'SUCCESS', candidate_count: 1 });
    expect(
      partialTracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RETRIEVAL_HYBRID)?.outputs,
    ).toMatchObject({
      status: 'SUCCESS',
      degraded: true,
      vector_candidate_count: 0,
      fulltext_candidate_count: 1,
      retrieval_count: 1,
    });

    const bothFailTracer = new RecordingRunTracer();
    const { service: bothFailService } = makeService({
      vectorSearch: jest.fn().mockRejectedValue(new Error('pgvector down')),
      lexicalSearch: jest.fn().mockRejectedValue(new Error('postgres down')),
      runTracer: bothFailTracer,
    });

    await expect(
      bothFailService.execute({
        query: 'fallo total',
        authContext,
        searchMode: RetrievalSearchMode.HYBRID,
        requestId: 'req-fail-both',
        correlationId: 'corr-fail-both',
      }),
    ).rejects.toThrow(RetrievalDatabaseException);

    expect(
      bothFailTracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RETRIEVAL_VECTOR)?.outputs,
    ).toMatchObject({ status: 'FAILED' });
    expect(
      bothFailTracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RETRIEVAL_FULLTEXT)?.outputs,
    ).toMatchObject({ status: 'FAILED' });
    expect(
      bothFailTracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RETRIEVAL_HYBRID)?.outputs,
    ).toMatchObject({ status: 'FAILED', degraded: true });
  });

  it('instruments standalone SEMANTIC and KEYWORD retrieval modes and works with NoopRunTracerAdapter', async () => {
    const tracer = new RecordingRunTracer();
    const vecChunk = makeChunk('v1', 'Vector only', 0.9);
    const lexChunk = makeChunk('l1', 'Lexical only', 0.8);
    const { service } = makeService({
      vectorSearch: jest.fn().mockResolvedValue([vecChunk]),
      lexicalSearch: jest.fn().mockResolvedValue([lexChunk]),
      runTracer: tracer,
    });

    await service.execute({
      query: 'solo vector',
      authContext,
      searchMode: RetrievalSearchMode.SEMANTIC,
    });
    expect(
      tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RETRIEVAL_VECTOR)?.outputs,
    ).toMatchObject({ status: 'SUCCESS', candidate_count: 1 });

    await service.execute({
      query: 'solo lexical',
      authContext,
      searchMode: RetrievalSearchMode.KEYWORD,
    });
    expect(
      tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RETRIEVAL_FULLTEXT)?.outputs,
    ).toMatchObject({ status: 'SUCCESS', candidate_count: 1 });

    const noop = new NoopRunTracerAdapter();
    const { service: noopService } = makeService({
      vectorSearch: jest.fn().mockResolvedValue([vecChunk]),
      lexicalSearch: jest.fn().mockResolvedValue([lexChunk]),
      runTracer: noop,
    });
    const noopResult = await noopService.execute({
      query: 'noop',
      authContext,
      searchMode: RetrievalSearchMode.HYBRID,
    });
    expect(noopResult.chunks).toHaveLength(2);
    expect(noop.isEnabled()).toBe(false);
  });

  it('enforces LangSmithPayloadSanitizer allowlist for AI-15.4.3 retrieval fields', () => {
    const sanitizer = new LangSmithPayloadSanitizer({
      inputsEnabled: false,
      outputsEnabled: true,
      allowHashedIds: false,
    });

    const result = sanitizer.sanitizeOutputs({
      operation: RAG_TRACE_OPERATIONS.RETRIEVAL_RRF,
      status: 'SUCCESS',
      outcome: 'SUCCESS',
      search_mode: 'hybrid',
      retrieval_strategy: 'hybrid',
      retrieval_methods_count: 2,
      index_config: 'bge-m3-1024d',
      search_config: 'postgresql_tsvector',
      candidate_count: 5,
      vector_candidate_count: 3,
      fulltext_candidate_count: 2,
      combined_candidate_count: 5,
      ranked_candidate_count: 4,
      fusion_strategy: 'reciprocal_rank_fusion',
      rrf_constant: 60,
      degraded: false,
      top_k: 20,
      duration_ms: 4.2,
      raw_query: 'drop me',
      embedding_vector: [0.1, 0.2],
      document_content: 'drop me',
      document_id: 'doc-1',
      tenant_id: 't-1',
    });

    expect(result).toEqual({
      ok: true,
      value: {
        operation: RAG_TRACE_OPERATIONS.RETRIEVAL_RRF,
        status: 'SUCCESS',
        outcome: 'SUCCESS',
        search_mode: 'hybrid',
        retrieval_strategy: 'hybrid',
        retrieval_methods_count: 2,
        index_config: 'bge-m3-1024d',
        search_config: 'postgresql_tsvector',
        candidate_count: 5,
        vector_candidate_count: 3,
        fulltext_candidate_count: 2,
        combined_candidate_count: 5,
        ranked_candidate_count: 4,
        fusion_strategy: 'reciprocal_rank_fusion',
        rrf_constant: 60,
        degraded: false,
        top_k: 20,
        duration_ms: 4.2,
      },
    });
  });
});
