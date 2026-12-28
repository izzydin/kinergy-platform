import {
  ChatMessage,
  ChunkId,
  EmptyRetrievalQueryException,
  ICitationValidatorPort,
  IEmbeddingProviderPort,
  IGroundedGenerationPort,
  IRAGContextBuilderPort,
  ISemanticSearchUseCase,
  InvalidRetrievalQueryException,
  ProviderTimeoutException,
  RAGConstructedContext,
  RAGEvidenceChunk,
  RetrievalCriteria,
  RetrievalProvenance,
  RetrievalQuery,
  RetrievalResult,
  RetrievedChunk,
  SimilarityScore,
  StructuredGenerationResult,
  UnauthorizedRetrievalException,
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
import { QueryEmbeddingService } from '../../retrieval/query-embedding.service';
import { RAGOrchestratorService } from '../rag-orchestrator.service';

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

describe('AI-15.4.2 RAG Query, Normalization, and Embedding Instrumentation', () => {
  const createRagDeps = (runTracer?: IAiRunTracerPort) => {
    const provenance = RetrievalProvenance.create({
      documentTitle: 'Horarios',
      documentVersionNumber: 1,
      originalFileName: 'horarios.pdf',
      mimeType: 'application/pdf',
      chunkSequence: 1,
      pageNumber: 1,
      language: 'es',
    });

    const chunk = RetrievedChunk.create({
      id: 'chunk-uuid-1',
      chunkId: ChunkId.fromString('chunk-1'),
      documentId: 'doc-1',
      documentVersionId: 'ver-1',
      indexGenerationId: 'gen-active-1',
      content: 'Horario de atención: Lunes a Viernes de 08:00 a 20:00.',
      similarity: SimilarityScore.create(0.92),
      distance: 0.08,
      tokenCount: 14,
      metadata: { visibilityScope: VisibilityScope.ALL_STAFF },
      provenance,
    });

    const dummyQuery = RetrievalQuery.create({
      query: 'horario',
      criteria: RetrievalCriteria.create({ tenantId: 't-1' }),
    });

    const retrievalUseCase: ISemanticSearchUseCase = {
      execute: jest.fn().mockResolvedValue(
        RetrievalResult.create({
          query: dummyQuery,
          chunks: [chunk],
          totalMatches: 1,
          executionDurationMs: 5,
          activeGenerationId: 'gen-active-1',
        }),
      ),
    };

    const evidenceChunk = RAGEvidenceChunk.fromRetrievedChunk(chunk, 1);

    const contextBuilder: IRAGContextBuilderPort = {
      buildContext: jest.fn().mockResolvedValue(
        RAGConstructedContext.create({
          formattedContext: '<evidence>Horario...</evidence>',
          includedChunks: [evidenceChunk],
          excludedChunks: [],
          totalContextTokens: 350,
          evidenceTokens: 100,
          historyTokens: 0,
          systemPromptTokens: 450,
          budgetRemaining: 3000,
          omittedChunkCount: 0,
        }),
      ),
    };

    const groundedGenerator: IGroundedGenerationPort = {
      generateGroundedAnswer: jest.fn().mockResolvedValue(
        StructuredGenerationResult.create({
          rawText:
            '{"answer":"Atendemos de lunes a viernes.","grounded":true,"citedChunkIds":["chunk-1"]}',
          answer: 'Atendemos de lunes a viernes.',
          grounded: true,
          citedChunkIds: ['chunk-1'],
          confidence: 'high',
          modelIdentifier: 'qwen3:4b',
          promptTokens: 50,
          completionTokens: 10,
          promptVersion: 'kinergy-rag-v1.0.0',
          finishReason: 'stop',
        }),
      ),
    };

    const citationValidator: ICitationValidatorPort = {
      validateResponse: jest.fn().mockImplementation(({ generationResult }) => ({
        isGrounded: true,
        adjustedAnswer: generationResult.answer,
        verifiedCitations: [],
        unverifiedChunkIds: [],
        inconsistencies: [],
        abstentionReason: null,
      })),
    };

    const orchestrator = new RAGOrchestratorService(
      retrievalUseCase,
      contextBuilder,
      groundedGenerator,
      citationValidator,
      undefined,
      undefined,
      { ...DEFAULT_AI_CONFIG, llmProvider: 'mock', chatModel: 'qwen3:4b' },
      undefined,
      undefined,
      new AiMetricsService(),
      new AiTracingService(),
      undefined,
      runTracer,
    );

    return { orchestrator };
  };

  const createEmbeddingService = (
    generateFn: jest.Mock,
    runTracer?: IAiRunTracerPort,
  ): QueryEmbeddingService => {
    const embeddingProvider: IEmbeddingProviderPort = {
      generateEmbedding: generateFn,
      generateBatchEmbeddings: jest.fn(),
      getModelIdentifier: () => 'bge-m3:latest',
      getDimensions: () => 4,
      resolveProfile: jest.fn(),
      checkHealth: jest.fn().mockResolvedValue({ isHealthy: true, model: 'bge-m3', latencyMs: 5 }),
    };

    return new QueryEmbeddingService(
      embeddingProvider,
      {
        ...DEFAULT_AI_CONFIG,
        embeddingProvider: 'ollama',
        embeddingDimensions: 4,
        requestTimeoutMs: 500,
      },
      undefined,
      new AiMetricsService(),
      new AiTracingService(),
      runTracer,
    );
  };

  describe('Query initialization (rag.query.initialize)', () => {
    it('records safe initialization metadata and duration as child of rag.execute without raw query', async () => {
      const tracer = new RecordingRunTracer();
      const { orchestrator } = createRagDeps(tracer);
      const rawSecretQuery = '  ¿Cuál es el horario de la clínica?  ';

      await orchestrator.execute({
        query: rawSecretQuery,
        authContext: {
          tenantId: 'tenant-secret-1',
          userId: 'user-secret-1',
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
          roles: ['STAFF'],
        },
        conversationHistory: [ChatMessage.user('hola')],
        requestId: 'req-init-1',
        correlationId: 'corr-init-1',
      });

      const rootSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.ROOT);
      const initSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.QUERY_INITIALIZE);

      expect(rootSpan).toBeDefined();
      expect(initSpan).toBeDefined();
      expect(initSpan?.parentRunId).toBe(rootSpan?.runId);
      expect(initSpan?.ended).toBe(true);
      expect(initSpan?.outputs).toMatchObject({
        operation: RAG_TRACE_OPERATIONS.QUERY_INITIALIZE,
        status: 'SUCCESS',
        outcome: 'SUCCESS',
        query_length: rawSecretQuery.trim().length,
        privacy_classification: 'OPERATIONAL_SAFE',
      });
      expect(typeof initSpan?.outputs?.duration_ms).toBe('number');
      expect((initSpan?.outputs?.duration_ms as number) >= 0).toBe(true);

      const serialized = JSON.stringify(initSpan);
      expect(serialized).not.toContain('horario de la clínica');
      expect(serialized).not.toContain('tenant-secret-1');
      expect(serialized).not.toContain('user-secret-1');
    });

    it('records ABSTAINED status when prompt privacy boundary blocks PHI', async () => {
      const tracer = new RecordingRunTracer();
      const { orchestrator } = createRagDeps(tracer);

      const answer = await orchestrator.execute({
        query: 'Analiza la historia clínica de este paciente',
        authContext: {
          tenantId: 'tenant-1',
          userId: 'user-1',
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
          roles: ['STAFF'],
        },
        requestId: 'req-phi-1',
        correlationId: 'corr-phi-1',
      });

      expect(answer.grounded).toBe(false);
      const initSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.QUERY_INITIALIZE);
      expect(initSpan?.outputs).toMatchObject({
        status: 'ABSTAINED',
        outcome: 'ABSTAINED',
        privacy_classification: 'PROHIBITED_CLINICAL_OR_PHI',
      });
      expect(JSON.stringify(initSpan)).not.toContain('historia clínica');
    });

    it('records FAILED initialization and rethrows EmptyRetrievalQueryException and UnauthorizedRetrievalException', async () => {
      const tracer = new RecordingRunTracer();
      const { orchestrator } = createRagDeps(tracer);

      await expect(
        orchestrator.execute({
          query: '   ',
          authContext: {
            tenantId: 'tenant-1',
            userId: 'user-1',
            allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
            roles: ['STAFF'],
          },
          requestId: 'req-fail-init',
          correlationId: 'corr-fail-init',
        }),
      ).rejects.toThrow(EmptyRetrievalQueryException);

      const initSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.QUERY_INITIALIZE);
      expect(initSpan?.ended).toBe(true);
      expect(initSpan?.error).toBeInstanceOf(EmptyRetrievalQueryException);
      expect(initSpan?.outputs).toMatchObject({
        status: 'FAILED',
        outcome: 'FAILED',
      });
      expect(typeof initSpan?.outputs?.duration_ms).toBe('number');

      await expect(
        orchestrator.execute({
          query: 'horario',
          authContext: {
            tenantId: '   ',
            userId: 'user-1',
            allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
            roles: ['STAFF'],
          },
          requestId: 'req-fail-tenant',
          correlationId: 'corr-fail-tenant',
        }),
      ).rejects.toThrow(UnauthorizedRetrievalException);
    });
  });

  describe('Query normalization and embedding generation (rag.query.normalize & rag.embedding.generate)', () => {
    it('records normalization and embedding spans without raw query or embedding vectors', async () => {
      const tracer = new RecordingRunTracer();
      const vector = [0.12, -0.34, 0.56, 0.78];
      const generateMock = jest.fn().mockResolvedValue(vector);
      const service = createEmbeddingService(generateMock, tracer);

      const result = await service.generateQueryEmbedding({
        query: '  ﬁsioterapia   deportiva  ',
        expectedDimensions: 4,
      });

      expect(result.dimensions).toBe(4);
      expect(result.normalizedQuery).toBe('fisioterapia   deportiva');

      const embedSpan = tracer.spans.find(
        (s) => s.name === RAG_TRACE_OPERATIONS.EMBEDDING_GENERATE,
      );
      const normSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.QUERY_NORMALIZE);

      expect(embedSpan).toBeDefined();
      expect(normSpan).toBeDefined();
      expect(normSpan?.parentRunId).toBe(embedSpan?.runId);
      expect(normSpan?.ended).toBe(true);
      expect(embedSpan?.ended).toBe(true);

      expect(normSpan?.outputs).toMatchObject({
        operation: RAG_TRACE_OPERATIONS.QUERY_NORMALIZE,
        status: 'SUCCESS',
        outcome: 'SUCCESS',
        normalization_strategy: 'trim_nfkc',
        normalization_config: 'nfkc_max_1000',
        query_length: 'fisioterapia   deportiva'.length,
      });

      expect(embedSpan?.metadata).toMatchObject({
        provider: 'ollama',
        model: 'bge-m3:latest',
      });
      expect(embedSpan?.outputs).toMatchObject({
        operation: RAG_TRACE_OPERATIONS.EMBEDDING_GENERATE,
        status: 'SUCCESS',
        outcome: 'SUCCESS',
        embedding_dimensions: 4,
        retry_count: 0,
      });
      expect(typeof embedSpan?.outputs?.duration_ms).toBe('number');
      expect(typeof normSpan?.outputs?.duration_ms).toBe('number');

      const serialized = JSON.stringify(tracer.spans);
      expect(serialized).not.toContain('fisioterapia');
      expect(serialized).not.toContain('0.12');
      expect(serialized).not.toContain('-0.34');
    });

    it('records failed normalization when query exceeds MAX_QUERY_LENGTH', async () => {
      const tracer = new RecordingRunTracer();
      const generateMock = jest.fn();
      const service = createEmbeddingService(generateMock, tracer);

      await expect(
        service.generateQueryEmbedding({
          query: 'a'.repeat(QueryEmbeddingService.MAX_QUERY_LENGTH + 1),
          expectedDimensions: 4,
        }),
      ).rejects.toThrow(InvalidRetrievalQueryException);

      expect(generateMock).not.toHaveBeenCalled();
      const normSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.QUERY_NORMALIZE);
      const embedSpan = tracer.spans.find(
        (s) => s.name === RAG_TRACE_OPERATIONS.EMBEDDING_GENERATE,
      );
      expect(normSpan?.outputs).toMatchObject({ status: 'FAILED', outcome: 'FAILED' });
      expect(embedSpan?.outputs).toMatchObject({ status: 'FAILED', outcome: 'FAILED' });
      expect(normSpan?.ended).toBe(true);
      expect(embedSpan?.ended).toBe(true);
    });

    it('records retry_count on transient embedding provider error and TIMEOUT on ProviderTimeoutException', async () => {
      const tracer = new RecordingRunTracer();
      const generateMock = jest
        .fn()
        .mockRejectedValueOnce(new Error('transient socket reset'))
        .mockResolvedValueOnce([0.1, 0.2, 0.3, 0.4]);
      const service = createEmbeddingService(generateMock, tracer);

      const result = await service.generateQueryEmbedding({
        query: 'rehabilitación',
        expectedDimensions: 4,
        maxRetries: 1,
      });

      expect(result.dimensions).toBe(4);
      const embedSpan = tracer.spans.find(
        (s) => s.name === RAG_TRACE_OPERATIONS.EMBEDDING_GENERATE,
      );
      expect(embedSpan?.outputs).toMatchObject({
        status: 'SUCCESS',
        retry_count: 1,
        embedding_dimensions: 4,
      });

      const timeoutTracer = new RecordingRunTracer();
      const timeoutMock = jest
        .fn()
        .mockRejectedValue(new ProviderTimeoutException('ollama timed out'));
      const timeoutService = createEmbeddingService(timeoutMock, timeoutTracer);

      await expect(
        timeoutService.generateQueryEmbedding({
          query: 'rehabilitación',
          expectedDimensions: 4,
          maxRetries: 0,
        }),
      ).rejects.toThrow(ProviderTimeoutException);

      const timeoutSpan = timeoutTracer.spans.find(
        (s) => s.name === RAG_TRACE_OPERATIONS.EMBEDDING_GENERATE,
      );
      expect(timeoutSpan?.outputs).toMatchObject({
        status: 'TIMEOUT',
        outcome: 'TIMEOUT',
        retry_count: 0,
      });
      expect(timeoutSpan?.ended).toBe(true);
    });

    it('executes cleanly with NoopRunTracerAdapter when LangSmith is disabled', async () => {
      const noopTracer = new NoopRunTracerAdapter();
      const generateMock = jest.fn().mockResolvedValue([0.1, 0.2, 0.3, 0.4]);
      const service = createEmbeddingService(generateMock, noopTracer);

      const result = await service.generateQueryEmbedding({
        query: 'consulta general',
        expectedDimensions: 4,
      });

      expect(result.dimensions).toBe(4);
      expect(noopTracer.isEnabled()).toBe(false);
    });
  });

  describe('LangSmithPayloadSanitizer enforcement for AI-15.4.2 fields', () => {
    it('allows safe AI-15.4.2 operational keys and drops raw query/vector/tenant keys', () => {
      const sanitizer = new LangSmithPayloadSanitizer({
        inputsEnabled: false,
        outputsEnabled: true,
        allowHashedIds: false,
      });

      const sanitizedOutputs = sanitizer.sanitizeOutputs({
        operation: RAG_TRACE_OPERATIONS.EMBEDDING_GENERATE,
        status: 'SUCCESS',
        outcome: 'SUCCESS',
        query_length: 24,
        privacy_classification: 'OPERATIONAL_SAFE',
        normalization_strategy: 'trim_nfkc',
        normalization_config: 'nfkc_max_1000',
        embedding_dimensions: 1024,
        retry_count: 1,
        duration_ms: 14.5,
        raw_query: 'should be dropped',
        normalized_query: 'should be dropped',
        embedding_vector: [0.1, 0.2],
        tenant_id: 't-1',
      });

      expect(sanitizedOutputs).toEqual({
        ok: true,
        value: {
          operation: RAG_TRACE_OPERATIONS.EMBEDDING_GENERATE,
          status: 'SUCCESS',
          outcome: 'SUCCESS',
          query_length: 24,
          privacy_classification: 'OPERATIONAL_SAFE',
          normalization_strategy: 'trim_nfkc',
          normalization_config: 'nfkc_max_1000',
          embedding_dimensions: 1024,
          retry_count: 1,
          duration_ms: 14.5,
        },
      });
    });
  });
});
