import {
  ChunkId,
  EmbeddingProfile,
  EmbeddingType,
  ICrossEncoderRerankingPort,
  IIndexGenerationRepositoryPort,
  ILexicalRetrievalPort,
  IQueryEmbeddingUseCase,
  ISemanticRetrievalPort,
  ITokenizerPort,
  IndexGeneration,
  NormalizationPolicy,
  PoolingStrategy,
  RerankedChunk,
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
import { RetrievalSecurityPolicyService } from '../../retrieval/retrieval-security-policy.service';
import { SecureSemanticSearchService } from '../../retrieval/secure-semantic-search.service';
import { RAGContextBuilderService } from '../rag-context-builder.service';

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

describe('AI-15.4.4 Reranking and Context Construction Instrumentation', () => {
  const makeChunk = (
    id: string,
    documentId: string,
    content: string,
    similarity: number,
  ): RetrievedChunk =>
    RetrievedChunk.create({
      id,
      chunkId: ChunkId.fromString(`chunk-${id}`),
      documentId,
      documentVersionId: `ver-${id}`,
      indexGenerationId: 'gen-active-1',
      content,
      similarity: SimilarityScore.create(similarity),
      distance: 1 - similarity,
      tokenCount: 15,
      metadata: { visibilityScope: VisibilityScope.ALL_STAFF },
      provenance: RetrievalProvenance.create({
        documentTitle: 'Documento Sintético',
        documentVersionNumber: 1,
        originalFileName: 'sintetico.pdf',
        mimeType: 'application/pdf',
        chunkSequence: 1,
        pageNumber: 1,
        language: 'es',
      }),
    });

  const makeSearchService = (opts: {
    vectorChunks: RetrievedChunk[];
    lexicalChunks: RetrievedChunk[];
    rerankerPort?: ICrossEncoderRerankingPort;
    rerankerProvider?: 'mock' | 'tei' | 'http';
    rerankerModel?: string;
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
        durationMs: 2,
        normalizedQuery: 'consulta de prueba',
      }),
    };

    const retrievalRepo: ISemanticRetrievalPort = {
      search: jest.fn().mockResolvedValue(opts.vectorChunks),
      countMatches: jest.fn().mockResolvedValue(opts.vectorChunks.length),
    };
    const lexicalRepo: ILexicalRetrievalPort = {
      search: jest.fn().mockResolvedValue(opts.lexicalChunks),
      countMatches: jest.fn().mockResolvedValue(opts.lexicalChunks.length),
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

    return new SecureSemanticSearchService(
      queryEmbeddingUseCase,
      retrievalRepo,
      generationRepo,
      securityPolicy,
      {
        ...DEFAULT_AI_CONFIG,
        retrievalSearchMode: RetrievalSearchMode.HYBRID,
        retrievalRerankerEnabled: true,
        retrievalRerankerProvider: opts.rerankerProvider ?? 'mock',
        retrievalRerankerModel: opts.rerankerModel ?? 'BAAI/bge-reranker-m3',
      },
      undefined,
      lexicalRepo,
      opts.rerankerPort,
      undefined,
      new AiMetricsService(),
      new AiTracingService(),
      opts.runTracer,
    );
  };

  const authContext = {
    tenantId: 'tenant-secret-1',
    userId: 'user-secret-1',
    allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
    roles: ['STAFF'],
  };

  describe('Reranking instrumentation (rag.rerank)', () => {
    it('records deterministic simulator metadata and accurate candidate counts without leaking chunk text or IDs', async () => {
      const tracer = new RecordingRunTracer();
      const c1 = makeChunk('c1', 'secret-doc-1', 'Contenido confidencial uno', 0.9);
      const c2 = makeChunk('c2', 'secret-doc-2', 'Contenido confidencial dos', 0.8);

      const rerankerPort: ICrossEncoderRerankingPort = {
        rerank: jest
          .fn()
          .mockResolvedValue([
            RerankedChunk.create({ chunk: c2, rerankerScore: 0.95, originalRank: 2, finalRank: 1 }),
          ]),
      };

      const service = makeSearchService({
        vectorChunks: [c1, c2],
        lexicalChunks: [],
        rerankerPort,
        rerankerProvider: 'mock',
        runTracer: tracer,
      });

      const result = await service.execute({
        query: 'consulta de prueba',
        authContext,
        searchMode: RetrievalSearchMode.HYBRID,
        topK: 1,
      });

      expect(result.chunks).toHaveLength(1);
      const hybridSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RETRIEVAL_HYBRID);
      const rerankSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RERANK);

      expect(rerankSpan).toBeDefined();
      expect(rerankSpan?.parentRunId).toBe(hybridSpan?.runId);
      expect(rerankSpan?.ended).toBe(true);
      expect(rerankSpan?.metadata).toMatchObject({
        provider: 'mock',
        reranking_strategy: 'deterministic_cross_attention_simulator',
      });
      expect(rerankSpan?.outputs).toMatchObject({
        operation: RAG_TRACE_OPERATIONS.RERANK,
        status: 'SUCCESS',
        outcome: 'SUCCESS',
        reranking_strategy: 'deterministic_cross_attention_simulator',
        input_candidate_count: 2,
        output_candidate_count: 1,
      });

      const serialized = JSON.stringify(rerankSpan);
      expect(serialized).not.toContain('Contenido confidencial');
      expect(serialized).not.toContain('secret-doc-');
      expect(serialized).not.toContain('0.95');
    });

    it('records cross_encoder_http strategy for ML/HTTP reranker providers', async () => {
      const tracer = new RecordingRunTracer();
      const c1 = makeChunk('c1', 'doc-1', 'Contenido uno', 0.9);
      const rerankerPort: ICrossEncoderRerankingPort = {
        rerank: jest
          .fn()
          .mockResolvedValue([
            RerankedChunk.create({ chunk: c1, rerankerScore: 0.88, originalRank: 1, finalRank: 1 }),
          ]),
      };

      const service = makeSearchService({
        vectorChunks: [c1],
        lexicalChunks: [],
        rerankerPort,
        rerankerProvider: 'tei',
        rerankerModel: 'BAAI/bge-reranker-m3',
        runTracer: tracer,
      });

      await service.execute({
        query: 'consulta',
        authContext,
        searchMode: RetrievalSearchMode.HYBRID,
      });

      const rerankSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RERANK);
      expect(rerankSpan?.metadata).toMatchObject({
        provider: 'tei',
        model: 'BAAI/bge-reranker-m3',
        reranking_strategy: 'cross_encoder_http',
      });
    });

    it('records FAILED rag.rerank and preserves RRF fallback when reranker fails', async () => {
      const tracer = new RecordingRunTracer();
      const c1 = makeChunk('c1', 'doc-1', 'Contenido uno', 0.9);
      const rerankerPort: ICrossEncoderRerankingPort = {
        rerank: jest.fn().mockRejectedValue(new Error('TEI endpoint unreachable')),
      };

      const service = makeSearchService({
        vectorChunks: [c1],
        lexicalChunks: [],
        rerankerPort,
        rerankerProvider: 'tei',
        runTracer: tracer,
      });

      const result = await service.execute({
        query: 'consulta',
        authContext,
        searchMode: RetrievalSearchMode.HYBRID,
      });

      expect(result.chunks).toHaveLength(1);
      const rerankSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RERANK);
      expect(rerankSpan?.ended).toBe(true);
      expect(rerankSpan?.outputs).toMatchObject({
        status: 'FAILED',
        outcome: 'FAILED',
        input_candidate_count: 1,
        output_candidate_count: 0,
      });
    });

    it('does not emit rag.rerank when fused candidates are empty', async () => {
      const tracer = new RecordingRunTracer();
      const rerankerPort: ICrossEncoderRerankingPort = {
        rerank: jest.fn(),
      };

      const service = makeSearchService({
        vectorChunks: [],
        lexicalChunks: [],
        rerankerPort,
        runTracer: tracer,
      });

      const result = await service.execute({
        query: 'consulta vacía',
        authContext,
        searchMode: RetrievalSearchMode.HYBRID,
      });

      expect(result.chunks).toHaveLength(0);
      expect(rerankerPort.rerank).not.toHaveBeenCalled();
      expect(tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RERANK)).toBeUndefined();
    });
  });

  describe('Context construction instrumentation (rag.context.build)', () => {
    it('records document_count, chunk counts, chars, exact tokens (when BPE tokenizer present), and no truncation', async () => {
      const tracer = new RecordingRunTracer();
      const bpeTokenizer: ITokenizerPort = {
        modelName: 'bpe-test',
        tokenizerVersion: '1.0.0',
        maxContextLimit: 8192,
        countTokens: jest.fn().mockImplementation((text: string) => Math.ceil(text.length / 4)),
        encode: jest.fn(),
        decode: jest.fn(),
        truncateToMaxTokens: jest.fn(),
      };

      const builder = new RAGContextBuilderService(
        bpeTokenizer,
        { ...DEFAULT_AI_CONFIG, chatContextWindow: 4096, chatMaxTokens: 512 },
        undefined,
        new AiMetricsService(),
        new AiTracingService(),
        tracer,
      );

      const c1 = makeChunk('c1', 'secret-doc-1', 'Texto clínico sintético uno.', 0.9);
      const c2 = makeChunk('c2', 'secret-doc-2', 'Texto clínico sintético dos.', 0.85);

      const constructed = await builder.buildContext({
        query: 'pregunta de prueba',
        evidenceChunks: [c1, c2],
      });

      expect(constructed.includedChunks).toHaveLength(2);
      const ctxSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.CONTEXT_BUILD);
      expect(ctxSpan).toBeDefined();
      expect(ctxSpan?.ended).toBe(true);
      expect(ctxSpan?.outputs).toMatchObject({
        operation: RAG_TRACE_OPERATIONS.CONTEXT_BUILD,
        status: 'SUCCESS',
        outcome: 'SUCCESS',
        document_count: 2,
        selected_chunks: 2,
        omitted_chunks: 0,
        context_chars: constructed.formattedContext.length,
        tokenizer_kind: 'bpe_adapter',
        context_tokens: constructed.totalContextTokens,
        evidence_tokens: constructed.evidenceTokens,
        context_limit_tokens: 4096,
        truncated: false,
        truncation_strategy: 'drop_lowest_ranked_chunks',
        context_limit_reached: false,
      });

      const serialized = JSON.stringify(ctxSpan);
      expect(serialized).not.toContain('Texto clínico sintético');
      expect(serialized).not.toContain('secret-doc-');
    });

    it('omits exact context_tokens when only heuristic_estimate tokenizer is available and captures truncation', async () => {
      const tracer = new RecordingRunTracer();
      const builder = new RAGContextBuilderService(
        undefined,
        { ...DEFAULT_AI_CONFIG, chatContextWindow: 4096, chatMaxTokens: 512 },
        undefined,
        new AiMetricsService(),
        new AiTracingService(),
        tracer,
      );

      const c1 = makeChunk('c1', 'doc-1', 'A '.repeat(40), 0.9);
      const c2 = makeChunk('c2', 'doc-2', 'B '.repeat(200), 0.8);

      const constructed = await builder.buildContext({
        query: 'pregunta',
        evidenceChunks: [c1, c2],
        options: {
          maxTotalContextTokens: 600,
          reservedCompletionTokens: 512,
        },
      });

      expect(constructed.omittedChunkCount).toBeGreaterThan(0);
      const ctxSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.CONTEXT_BUILD);
      expect(ctxSpan?.outputs).toMatchObject({
        status: 'TRUNCATED',
        outcome: 'TRUNCATED',
        tokenizer_kind: 'heuristic_estimate',
        truncated: true,
        truncation_strategy: 'drop_lowest_ranked_chunks',
        context_limit_reached: true,
      });
      expect(ctxSpan?.outputs?.context_tokens).toBeUndefined();
      expect(ctxSpan?.outputs?.evidence_tokens).toBeUndefined();
    });

    it('records EMPTY context, FAILED context construction, and works with NoopRunTracerAdapter', async () => {
      const tracer = new RecordingRunTracer();
      const builder = new RAGContextBuilderService(
        undefined,
        DEFAULT_AI_CONFIG,
        undefined,
        new AiMetricsService(),
        new AiTracingService(),
        tracer,
      );

      await builder.buildContext({
        query: 'sin evidencia',
        evidenceChunks: [],
      });

      const emptySpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.CONTEXT_BUILD);
      expect(emptySpan?.outputs).toMatchObject({
        status: 'EMPTY',
        outcome: 'EMPTY',
        document_count: 0,
        selected_chunks: 0,
        omitted_chunks: 0,
        truncated: false,
      });

      const failingTokenizer: ITokenizerPort = {
        modelName: 'failing-bpe',
        tokenizerVersion: '1.0.0',
        maxContextLimit: 8192,
        countTokens: jest.fn().mockImplementation(() => {
          throw new Error('Tokenizer crashed');
        }),
        encode: jest.fn(),
        decode: jest.fn(),
        truncateToMaxTokens: jest.fn(),
      };
      const failTracer = new RecordingRunTracer();
      const failingBuilder = new RAGContextBuilderService(
        failingTokenizer,
        DEFAULT_AI_CONFIG,
        undefined,
        new AiMetricsService(),
        new AiTracingService(),
        failTracer,
      );

      await expect(
        failingBuilder.buildContext({
          query: 'fallo',
          evidenceChunks: [],
        }),
      ).rejects.toThrow('Tokenizer crashed');

      const failSpan = failTracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.CONTEXT_BUILD);
      expect(failSpan?.outputs).toMatchObject({ status: 'FAILED', outcome: 'FAILED' });
      expect(failSpan?.ended).toBe(true);

      const noop = new NoopRunTracerAdapter();
      const noopBuilder = new RAGContextBuilderService(
        undefined,
        DEFAULT_AI_CONFIG,
        undefined,
        new AiMetricsService(),
        new AiTracingService(),
        noop,
      );
      const noopCtx = await noopBuilder.buildContext({
        query: 'noop',
        evidenceChunks: [],
      });
      expect(noopCtx.includedChunks).toHaveLength(0);
      expect(noop.isEnabled()).toBe(false);
    });
  });

  describe('LangSmithPayloadSanitizer enforcement for AI-15.4.4 fields', () => {
    it('allows safe rerank and context fields while dropping document text and raw IDs', () => {
      const sanitizer = new LangSmithPayloadSanitizer({
        inputsEnabled: false,
        outputsEnabled: true,
        allowHashedIds: false,
      });

      const sanitized = sanitizer.sanitizeOutputs({
        operation: RAG_TRACE_OPERATIONS.CONTEXT_BUILD,
        status: 'TRUNCATED',
        outcome: 'TRUNCATED',
        reranking_strategy: 'deterministic_cross_attention_simulator',
        rerank_config: 'topK_5_max_20',
        input_candidate_count: 10,
        output_candidate_count: 5,
        document_count: 3,
        selected_chunks: 4,
        omitted_chunks: 1,
        context_chars: 1200,
        context_tokens: 310,
        evidence_tokens: 240,
        context_limit_tokens: 4096,
        budget_remaining_tokens: 3274,
        tokenizer_kind: 'bpe_adapter',
        truncated: true,
        truncation_strategy: 'drop_lowest_ranked_chunks',
        context_limit_reached: true,
        duration_ms: 2.5,
        context_content: 'drop me',
        document_content: 'drop me',
        document_id: 'doc-1',
        raw_score: 0.99,
        tenant_id: 't-1',
      });

      expect(sanitized).toEqual({
        ok: true,
        value: {
          operation: RAG_TRACE_OPERATIONS.CONTEXT_BUILD,
          status: 'TRUNCATED',
          outcome: 'TRUNCATED',
          reranking_strategy: 'deterministic_cross_attention_simulator',
          rerank_config: 'topK_5_max_20',
          input_candidate_count: 10,
          output_candidate_count: 5,
          document_count: 3,
          selected_chunks: 4,
          omitted_chunks: 1,
          context_chars: 1200,
          context_tokens: 310,
          evidence_tokens: 240,
          context_limit_tokens: 4096,
          budget_remaining_tokens: 3274,
          tokenizer_kind: 'bpe_adapter',
          truncated: true,
          truncation_strategy: 'drop_lowest_ranked_chunks',
          context_limit_reached: true,
          duration_ms: 2.5,
        },
      });
    });
  });
});
