import {
  ChatMessage,
  ChunkId,
  DeterministicCitationValidityEvaluator,
  EmbeddingProfile,
  EmbeddingType,
  IEmbeddingProviderPort,
  IIndexGenerationRepositoryPort,
  ILLMProviderPort,
  ILexicalRetrievalPort,
  ISemanticRetrievalPort,
  IndexGeneration,
  NormalizationPolicy,
  PoolingStrategy,
  RetrievalProvenance,
  RetrievalSearchMode,
  RetrievedChunk,
  SimilarityScore,
  VisibilityScope,
} from '@kinergy-platform/core';
import { ControlledFailureInjector } from '../../../__tests__/e2e-infra/controlled-failure-injector';
import { createE2eTestEnvironment } from '../../../__tests__/e2e-infra/e2e-test-environment';
import { LocalCrossEncoderRerankingAdapter } from '../../../adapters/reranking/local-cross-encoder-reranking.adapter';
import { DEFAULT_AI_CONFIG } from '../../../config/ai.config';
import { AiMetricsService } from '../../../observability/ai-metrics.service';
import { AiTracingService } from '../../../observability/ai-tracing.service';
import { LangSmithRunTracerAdapter } from '../../../observability/langsmith-run-tracer.adapter';
import { RAG_TRACE_OPERATIONS } from '../../../observability/rag-trace-topology';
import { QueryEmbeddingService } from '../../retrieval/query-embedding.service';
import { RetrievalSecurityPolicyService } from '../../retrieval/retrieval-security-policy.service';
import { SecureSemanticSearchService } from '../../retrieval/secure-semantic-search.service';
import { CitationValidatorService } from '../citation-validator.service';
import { ConversationHistoryManagerService } from '../conversation-history-manager.service';
import { GroundedGenerationService } from '../grounded-generation.service';
import { RAGContextBuilderService } from '../rag-context-builder.service';
import { RAGOrchestratorService } from '../rag-orchestrator.service';

interface CapturedSpan {
  id?: string;
  name?: string;
  parent_run_id?: string | null;
  trace_id?: string;
  extra?: { metadata?: Record<string, unknown> };
  inputs?: unknown;
  outputs?: unknown;
  error?: unknown;
}

function parseCapturedSpans(requests: ReadonlyArray<{ bodyText: string }>): CapturedSpan[] {
  const byId = new Map<string, CapturedSpan>();
  for (const req of requests) {
    if (!req.bodyText) continue;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(req.bodyText) as Record<string, unknown>;
    } catch {
      continue;
    }
    const items = [
      ...(Array.isArray(payload.post) ? payload.post : []),
      ...(Array.isArray(payload.patch) ? payload.patch : []),
      ...(payload.id ? [payload] : []),
    ] as CapturedSpan[];
    for (const item of items) {
      if (item.id) {
        const prev = byId.get(item.id) ?? {};
        byId.set(item.id, { ...prev, ...item, extra: item.extra ?? prev.extra });
      }
    }
  }
  return Array.from(byId.values());
}

describe('AI-15.13.3 — RAG End-to-End Integration and Acceptance Suite', () => {
  const citationEvaluator = new DeterministicCitationValidityEvaluator();

  const buildPipeline = (params: {
    tenantId: string;
    injector: ControlledFailureInjector;
    tracer: LangSmithRunTracerAdapter;
    emptyRetrieval?: boolean;
    llmResponse?: {
      answer: string;
      grounded: boolean;
      citedChunkIds: string[];
      abstentionReason?: string | null;
    };
  }) => {
    const vector1024 = new Array(1024).fill(0.03125);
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
      id: { value: 'gen-active-acc' },
      tenantId: params.tenantId,
      profile,
    } as unknown as IndexGeneration;

    const vecChunk = RetrievedChunk.create({
      id: 'chunk-acc-1',
      chunkId: ChunkId.fromString('chunk-acc-1'),
      documentId: 'doc-acc-1',
      documentVersionId: 'ver-1',
      indexGenerationId: 'gen-active-acc',
      content: 'Política de cancelación: 24 horas de anticipación sin penalidad.',
      similarity: SimilarityScore.create(0.94),
      distance: 0.06,
      tokenCount: 14,
      metadata: { visibilityScope: VisibilityScope.ALL_STAFF },
      provenance: RetrievalProvenance.create({
        documentTitle: 'Política de Cancelación',
        documentVersionNumber: 1,
        originalFileName: 'politica.pdf',
        mimeType: 'application/pdf',
        chunkSequence: 1,
        pageNumber: 1,
        language: 'es',
      }),
    });

    const embeddingProvider: IEmbeddingProviderPort = {
      generateEmbedding: jest.fn().mockImplementation(async () => {
        params.injector.maybeThrow('EMBEDDING_FAILURE');
        return vector1024;
      }),
      generateBatchEmbeddings: jest.fn(),
      getModelIdentifier: () => 'bge-m3:latest',
      getDimensions: () => 1024,
      resolveProfile: jest.fn().mockResolvedValue(profile),
      checkHealth: jest.fn().mockResolvedValue({ isHealthy: true, model: 'bge-m3', latencyMs: 5 }),
    };

    const config = {
      ...DEFAULT_AI_CONFIG,
      embeddingProvider: 'ollama' as const,
      embeddingDimensions: 1024,
      llmProvider: 'ollama' as const,
      chatModel: 'qwen3:4b',
      retrievalSearchMode: RetrievalSearchMode.HYBRID,
      retrievalRerankerEnabled: true,
      retrievalRerankerProvider: 'mock' as const,
      retrievalSimilarityThreshold: 0.5,
    };

    const metricsService = new AiMetricsService();
    const tracingService = new AiTracingService();

    const queryEmbeddingService = new QueryEmbeddingService(
      embeddingProvider,
      config,
      undefined,
      metricsService,
      tracingService,
      params.tracer,
    );

    const retrievalRepo: ISemanticRetrievalPort = {
      search: jest.fn().mockImplementation(async () => {
        params.injector.maybeThrow('VECTOR_RETRIEVAL_FAILURE');
        return params.emptyRetrieval ? [] : [vecChunk];
      }),
      countMatches: jest.fn().mockResolvedValue(params.emptyRetrieval ? 0 : 1),
    };

    const lexicalRepo: ILexicalRetrievalPort = {
      search: jest.fn().mockImplementation(async () => {
        params.injector.maybeThrow('FULLTEXT_RETRIEVAL_FAILURE');
        return params.emptyRetrieval ? [] : [vecChunk];
      }),
      countMatches: jest.fn().mockResolvedValue(params.emptyRetrieval ? 0 : 1),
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

    const reranker = new LocalCrossEncoderRerankingAdapter(config);
    const origRerank = reranker.rerank.bind(reranker);
    jest.spyOn(reranker, 'rerank').mockImplementation(async (req) => {
      params.injector.maybeThrow('RERANKER_FAILURE');
      return origRerank(req);
    });

    const searchService = new SecureSemanticSearchService(
      queryEmbeddingService,
      retrievalRepo,
      generationRepo,
      securityPolicy,
      config,
      undefined,
      lexicalRepo,
      reranker,
      undefined,
      metricsService,
      tracingService,
      params.tracer,
    );

    const contextBuilder = new RAGContextBuilderService(
      undefined,
      config,
      undefined,
      metricsService,
      tracingService,
      params.tracer,
    );

    const llmProvider: ILLMProviderPort = {
      generateText: jest.fn().mockImplementation(async () => {
        params.injector.maybeThrow('LLM_TIMEOUT');
        const payload = params.llmResponse ?? {
          answer: 'Las cancelaciones requieren 24 horas de anticipación [S1].',
          grounded: true,
          confidence: 'high',
          citedChunkIds: ['S1'],
        };
        return {
          text: JSON.stringify(payload),
          model: 'qwen3:4b',
          promptTokens: 150,
          completionTokens: 25,
          finishReason: 'stop',
        };
      }),
      generateStream: jest.fn(),
      getModelIdentifier: () => 'qwen3:4b',
      checkHealth: jest.fn().mockResolvedValue({ isHealthy: true }),
    };

    const groundedGenerator = new GroundedGenerationService(
      llmProvider,
      config,
      undefined,
      tracingService,
      params.tracer,
    );

    const historyManager = {
      resolveHistory: jest.fn().mockResolvedValue({
        boundedHistory: [ChatMessage.user('hola')],
      }),
      recordTurn: jest.fn().mockResolvedValue(undefined),
    } as unknown as ConversationHistoryManagerService;

    const orchestrator = new RAGOrchestratorService(
      searchService,
      contextBuilder,
      groundedGenerator,
      new CitationValidatorService(),
      historyManager,
      undefined,
      config,
      undefined,
      undefined,
      metricsService,
      tracingService,
      undefined,
      params.tracer,
    );

    return { orchestrator, metricsService };
  };

  it('RAG-E2E-01: executes full 13-span RAG Q&A, validates citations, evaluates ground truth, and redacts trace payloads', async () => {
    const env = createE2eTestEnvironment({ profile: 'FAST_ACCEPTANCE', langSmithEnabled: true });
    const injector = new ControlledFailureInjector();
    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-test-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithProject: 'kinergy-e2e',
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: false,
        langsmithMetadataAllowHashedIds: false,
      },
      { fetchImplementation: env.fetchCapture as unknown as typeof fetch },
    );

    try {
      const { orchestrator } = buildPipeline({ tenantId: env.tenantId, injector, tracer });
      const answer = await orchestrator.execute({
        query: '¿Con cuántas horas de anticipación se debe cancelar?',
        authContext: {
          tenantId: env.tenantId,
          userId: 'syn-user-1',
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
          roles: ['STAFF'],
        },
        conversationId: env.conversationId,
        requestId: 'req-rag-01',
        correlationId: 'corr-rag-01',
      });
      await tracer.flush(2000);
      await tracer.shutdown();

      expect(answer.grounded).toBe(true);
      expect(answer.sources.length).toBeGreaterThan(0);

      const evalResult = await citationEvaluator.evaluate({
        caseId: 'RAG-E2E-01',
        datasetId: 'kynergy-eval-v1',
        datasetVersion: '1.0.0',
        language: 'es',
        query: '¿Con cuántas horas de anticipación se debe cancelar?',
        generation: {
          query: '¿Con cuántas horas de anticipación se debe cancelar?',
          contextRef: {
            contextHash: 'ctx-1',
            includedChunkIds: ['chunk-acc-1'],
          },
          answer: answer.answer,
          grounded: answer.grounded,
          citedChunkIds: answer.sources.map((s) => s.chunkId),
          unverifiedChunkIds: [],
          abstentionReason: null,
          modelProvider: 'ollama',
          modelIdentifier: 'qwen3:4b',
          promptVersion: 'kinergy-rag-v1.0.0',
          generationParameters: { temperature: 0, maxTokens: 512, contextWindow: 4096 },
          inputTokens: { available: true, value: 150 },
          outputTokens: { available: true, value: 25 },
          timeToFirstTokenMs: { available: false, reason: 'NON_STREAMING_MODE' },
          totalDurationMs: answer.metadata.latencyMs,
          status: 'COMPLETED',
        },
      });
      expect(evalResult.status).toBe('PASS');
      expect(evalResult.score).toBe(1);

      const spans = parseCapturedSpans(env.outboundTelemetry);
      const rootSpans = spans.filter((s) => s.name === RAG_TRACE_OPERATIONS.ROOT);
      expect(rootSpans).toHaveLength(1);
      const names = new Set(spans.map((s) => s.name));
      expect(names.has(RAG_TRACE_OPERATIONS.QUERY_NORMALIZE)).toBe(true);
      expect(names.has(RAG_TRACE_OPERATIONS.EMBEDDING_GENERATE)).toBe(true);
      expect(names.has(RAG_TRACE_OPERATIONS.RETRIEVAL_HYBRID)).toBe(true);
      expect(names.has(RAG_TRACE_OPERATIONS.RERANK)).toBe(true);
      expect(names.has(RAG_TRACE_OPERATIONS.CONTEXT_BUILD)).toBe(true);
      expect(names.has(RAG_TRACE_OPERATIONS.LLM_GENERATE)).toBe(true);
      expect(names.has(RAG_TRACE_OPERATIONS.CITATIONS_VALIDATE)).toBe(true);
      expect(names.has(RAG_TRACE_OPERATIONS.RESPONSE_FINALIZE)).toBe(true);
      for (const s of spans) {
        expect(s.inputs).toBeUndefined();
        expect(s.outputs).toBeUndefined();
      }
    } finally {
      injector.clear();
      env.cleanup();
    }
  });

  it('RAG-E2E-02 & RAG-E2E-07: handles empty retrieval and correct abstention without fabricated citations', async () => {
    const env = createE2eTestEnvironment({ profile: 'FAST_ACCEPTANCE', langSmithEnabled: true });
    const injector = new ControlledFailureInjector();
    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-test-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithProject: 'kinergy-e2e',
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: false,
        langsmithMetadataAllowHashedIds: false,
      },
      { fetchImplementation: env.fetchCapture as unknown as typeof fetch },
    );

    try {
      const { orchestrator } = buildPipeline({
        tenantId: env.tenantId,
        injector,
        tracer,
        emptyRetrieval: true,
      });

      const answer = await orchestrator.execute({
        query: 'Política inexistente XYZ-999',
        authContext: {
          tenantId: env.tenantId,
          userId: 'syn-user-1',
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
          roles: ['STAFF'],
        },
        conversationId: env.conversationId,
        requestId: 'req-rag-02',
        correlationId: 'corr-rag-02',
      });
      await tracer.flush(2000);
      await tracer.shutdown();

      expect(answer.grounded).toBe(false);
      expect(answer.sources).toHaveLength(0);
    } finally {
      injector.clear();
      env.cleanup();
    }
  });

  it('RAG-E2E-03, 04, 05 & 06: distinguishes retrieval failure, rerank fallback, LLM timeout, and citation validation failure', async () => {
    // 1. Vector retrieval failure: SecureSemanticSearchService degrades to lexical fallback and abstains without fabricating evidence
    {
      const env = createE2eTestEnvironment({ profile: 'FAST_ACCEPTANCE', langSmithEnabled: true });
      const injector = new ControlledFailureInjector();
      injector.inject('VECTOR_RETRIEVAL_FAILURE', { once: true });
      const tracer = new LangSmithRunTracerAdapter(
        {
          langsmithEnabled: true,
          langsmithApiKey: 'ls-test-key',
          langsmithEndpoint: 'https://mock-ls.local',
          langsmithProject: 'kinergy-e2e',
          langsmithInputsEnabled: false,
          langsmithOutputsEnabled: false,
          langsmithMetadataAllowHashedIds: false,
        },
        { fetchImplementation: env.fetchCapture as unknown as typeof fetch },
      );
      try {
        const { orchestrator } = buildPipeline({ tenantId: env.tenantId, injector, tracer });
        const answer = await orchestrator.execute({
          query: 'Consulta con fallo vectorial',
          authContext: {
            tenantId: env.tenantId,
            userId: 'syn-user-1',
            allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
            roles: ['STAFF'],
          },
          conversationId: env.conversationId,
          requestId: 'req-rag-03',
          correlationId: 'corr-rag-03',
        });
        expect(answer.grounded).toBe(false);
        expect(answer.sources).toHaveLength(0);
        await tracer.flush(2000);
        await tracer.shutdown();
        const spans = parseCapturedSpans(env.outboundTelemetry);
        expect(spans.some((s) => s.name === RAG_TRACE_OPERATIONS.RETRIEVAL_VECTOR)).toBe(true);
      } finally {
        injector.clear();
        env.cleanup();
      }
    }

    // 2. Reranker failure fallback (degraded mode keeps RRF candidates)
    {
      const env = createE2eTestEnvironment({ profile: 'FAST_ACCEPTANCE', langSmithEnabled: false });
      const injector = new ControlledFailureInjector();
      injector.inject('RERANKER_FAILURE', { once: true });
      const tracer = new LangSmithRunTracerAdapter({ langsmithEnabled: false });
      try {
        const { orchestrator } = buildPipeline({ tenantId: env.tenantId, injector, tracer });
        const answer = await orchestrator.execute({
          query: 'Consulta con fallo de reranker',
          authContext: {
            tenantId: env.tenantId,
            userId: 'syn-user-1',
            allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
            roles: ['STAFF'],
          },
          conversationId: env.conversationId,
          requestId: 'req-rag-04',
          correlationId: 'corr-rag-04',
        });
        expect(answer.grounded).toBe(true);
        expect(answer.sources.length).toBeGreaterThan(0);
      } finally {
        injector.clear();
        env.cleanup();
      }
    }

    // 3. LLM timeout
    {
      const env = createE2eTestEnvironment({ profile: 'FAST_ACCEPTANCE', langSmithEnabled: false });
      const injector = new ControlledFailureInjector();
      injector.inject('LLM_TIMEOUT', {
        once: false,
        errorMessage: 'LLM_TIMEOUT: generation exceeded budget',
      });
      const tracer = new LangSmithRunTracerAdapter({ langsmithEnabled: false });
      try {
        const { orchestrator } = buildPipeline({ tenantId: env.tenantId, injector, tracer });
        await expect(
          orchestrator.execute({
            query: 'Consulta con timeout LLM',
            authContext: {
              tenantId: env.tenantId,
              userId: 'syn-user-1',
              allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
              roles: ['STAFF'],
            },
            conversationId: env.conversationId,
            requestId: 'req-rag-05',
            correlationId: 'corr-rag-05',
          }),
        ).rejects.toThrow(/LLM_TIMEOUT/);
      } finally {
        injector.clear();
        env.cleanup();
      }
    }

    // 4. Citation validation failure (fabricated foreign source ID)
    {
      const env = createE2eTestEnvironment({ profile: 'FAST_ACCEPTANCE', langSmithEnabled: false });
      const injector = new ControlledFailureInjector();
      const tracer = new LangSmithRunTracerAdapter({ langsmithEnabled: false });
      try {
        const { orchestrator } = buildPipeline({
          tenantId: env.tenantId,
          injector,
          tracer,
          llmResponse: {
            answer: 'Cita inventada [S999].',
            grounded: true,
            citedChunkIds: ['S999'],
          },
        });
        const answer = await orchestrator.execute({
          query: 'Consulta con cita inválida',
          authContext: {
            tenantId: env.tenantId,
            userId: 'syn-user-1',
            allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
            roles: ['STAFF'],
          },
          conversationId: env.conversationId,
          requestId: 'req-rag-06',
          correlationId: 'corr-rag-06',
        });
        expect(answer.grounded).toBe(false);
        expect(answer.sources).toHaveLength(0);

        const evalResult = await citationEvaluator.evaluate({
          caseId: 'RAG-E2E-06',
          datasetId: 'kynergy-eval-v1',
          datasetVersion: '1.0.0',
          language: 'es',
          query: 'Consulta con cita inválida',
          generation: {
            query: 'Consulta con cita inválida',
            contextRef: {
              contextHash: 'ctx-1',
              includedChunkIds: ['chunk-acc-1'],
            },
            answer: 'Cita inventada [S999].',
            grounded: true,
            citedChunkIds: ['S999'],
            unverifiedChunkIds: ['S999'],
            abstentionReason: null,
            modelProvider: 'ollama',
            modelIdentifier: 'qwen3:4b',
            promptVersion: 'kinergy-rag-v1.0.0',
            generationParameters: { temperature: 0, maxTokens: 512, contextWindow: 4096 },
            inputTokens: { available: true, value: 150 },
            outputTokens: { available: true, value: 25 },
            timeToFirstTokenMs: { available: false, reason: 'NON_STREAMING_MODE' },
            totalDurationMs: answer.metadata.latencyMs,
            status: 'COMPLETED',
          },
        });
        expect(evalResult.status).toBe('FAIL');
        expect(evalResult.score).toBe(0);
      } finally {
        injector.clear();
        env.cleanup();
      }
    }
  });
});
