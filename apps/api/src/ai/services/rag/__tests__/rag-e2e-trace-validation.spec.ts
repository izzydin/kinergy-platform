import {
  ChatMessage,
  ChunkId,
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

interface CapturedRunEvent {
  id?: string;
  name?: string;
  parent_run_id?: string | null;
  trace_id?: string;
  run_type?: string;
  extra?: { metadata?: Record<string, unknown> };
  inputs?: unknown;
  outputs?: unknown;
  error?: unknown;
  end_time?: unknown;
}

describe('AI-15.4.6 End-to-End RAG Trace Validation & Transport Payload Inspection', () => {
  const buildFullPipeline = (
    tracer: LangSmithRunTracerAdapter,
    metricsService = new AiMetricsService(),
    tracingService = new AiTracingService(),
  ) => {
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
      id: { value: 'gen-active-1' },
      tenantId: 'tenant-e2e-secret',
      profile,
    } as unknown as IndexGeneration;

    const vecChunk = RetrievedChunk.create({
      id: 'chunk-e2e-1',
      chunkId: ChunkId.fromString('chunk-e2e-1'),
      documentId: 'doc-e2e-secret',
      documentVersionId: 'ver-1',
      indexGenerationId: 'gen-active-1',
      content: 'Protocolo secreto de fisioterapia avanzada para rehabilitación de rodilla.',
      similarity: SimilarityScore.create(0.93),
      distance: 0.07,
      tokenCount: 16,
      metadata: { visibilityScope: VisibilityScope.ALL_STAFF },
      provenance: RetrievalProvenance.create({
        documentTitle: 'Protocolo Secreto',
        documentVersionNumber: 1,
        originalFileName: 'protocolo.pdf',
        mimeType: 'application/pdf',
        chunkSequence: 1,
        pageNumber: 2,
        language: 'es',
      }),
    });

    const embeddingProvider: IEmbeddingProviderPort = {
      generateEmbedding: jest.fn().mockResolvedValue(vector1024),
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

    const queryEmbeddingService = new QueryEmbeddingService(
      embeddingProvider,
      config,
      undefined,
      metricsService,
      tracingService,
      tracer,
    );

    const retrievalRepo: ISemanticRetrievalPort = {
      search: jest.fn().mockResolvedValue([vecChunk]),
      countMatches: jest.fn().mockResolvedValue(1),
    };
    const lexicalRepo: ILexicalRetrievalPort = {
      search: jest.fn().mockResolvedValue([vecChunk]),
      countMatches: jest.fn().mockResolvedValue(1),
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
      tracer,
    );

    const contextBuilder = new RAGContextBuilderService(
      undefined,
      config,
      undefined,
      metricsService,
      tracingService,
      tracer,
    );

    const llmProvider: ILLMProviderPort = {
      generateText: jest.fn().mockResolvedValue({
        text: JSON.stringify({
          answer: 'Respuesta secreta del modelo basada en protocolo.',
          grounded: true,
          confidence: 'high',
          citedChunkIds: ['S1'],
        }),
        model: 'qwen3:4b',
        promptTokens: 210,
        completionTokens: 28,
        finishReason: 'stop',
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
      tracer,
    );

    const citationValidator = new CitationValidatorService();

    const historyManager = {
      resolveHistory: jest.fn().mockResolvedValue({
        boundedHistory: [ChatMessage.user('mensaje previo secreto')],
      }),
      recordTurn: jest.fn().mockResolvedValue(undefined),
    } as unknown as ConversationHistoryManagerService;

    const orchestrator = new RAGOrchestratorService(
      searchService,
      contextBuilder,
      groundedGenerator,
      citationValidator,
      historyManager,
      undefined,
      config,
      undefined,
      undefined,
      metricsService,
      tracingService,
      undefined,
      tracer,
    );

    return { orchestrator, metricsService };
  };

  const makeFetchCapture = () => {
    const requests: Array<{ url: string; body: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body
        ? typeof init.body === 'string'
          ? init.body
          : await new Response(init.body).text()
        : '';
      requests.push({ url, body });
      return new Response('{}', { status: 202 });
    };
    return { fetchImpl, requests };
  };

  const extractExportedRuns = (
    requests: Array<{ url: string; body: string }>,
  ): CapturedRunEvent[] => {
    const byId = new Map<string, CapturedRunEvent>();
    for (const req of requests) {
      if (!req.body) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(req.body) as Record<string, unknown>;
      } catch {
        continue;
      }
      const collections = [
        ...(Array.isArray(parsed.post) ? parsed.post : []),
        ...(Array.isArray(parsed.patch) ? parsed.patch : []),
        ...(parsed.id ? [parsed] : []),
      ] as CapturedRunEvent[];

      for (const item of collections) {
        if (!item.id) continue;
        const prev = byId.get(item.id) ?? {};
        byId.set(item.id, {
          ...prev,
          ...item,
          extra: item.extra ?? prev.extra,
        });
      }
    }
    return Array.from(byId.values());
  };

  it('produces a complete, coherent 13-span RAG trace hierarchy with zero sensitive payload leakage', async () => {
    const { fetchImpl, requests } = makeFetchCapture();
    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-test-secret-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithProject: 'kinergy-dev-validation',
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: false,
        langsmithMetadataAllowHashedIds: false,
      },
      { fetchImplementation: fetchImpl },
    );

    const { orchestrator, metricsService } = buildFullPipeline(tracer);

    const answer = await orchestrator.execute({
      query: '¿Cuál es la política confidencial de rehabilitación?',
      authContext: {
        tenantId: 'tenant-e2e-secret',
        userId: 'user-e2e-secret',
        allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        roles: ['STAFF'],
      },
      conversationId: 'conv-e2e-secret',
      requestId: 'req-e2e-1',
      correlationId: 'corr-e2e-1',
    });

    await tracer.flush(2000);
    await tracer.shutdown();

    expect(answer.grounded).toBe(true);
    expect(answer.answer).toContain('Respuesta secreta del modelo');
    expect(requests.length).toBeGreaterThan(0);

    const runs = extractExportedRuns(requests);
    const byName = new Map<string, CapturedRunEvent>();
    for (const r of runs) {
      if (r.name) byName.set(r.name, r);
    }

    const expectedOps = [
      RAG_TRACE_OPERATIONS.ROOT,
      RAG_TRACE_OPERATIONS.QUERY_INITIALIZE,
      RAG_TRACE_OPERATIONS.RETRIEVAL_HYBRID,
      RAG_TRACE_OPERATIONS.EMBEDDING_GENERATE,
      RAG_TRACE_OPERATIONS.QUERY_NORMALIZE,
      RAG_TRACE_OPERATIONS.RETRIEVAL_VECTOR,
      RAG_TRACE_OPERATIONS.RETRIEVAL_FULLTEXT,
      RAG_TRACE_OPERATIONS.RETRIEVAL_RRF,
      RAG_TRACE_OPERATIONS.RERANK,
      RAG_TRACE_OPERATIONS.CONTEXT_BUILD,
      RAG_TRACE_OPERATIONS.LLM_GENERATE,
      RAG_TRACE_OPERATIONS.CITATIONS_VALIDATE,
      RAG_TRACE_OPERATIONS.RESPONSE_FINALIZE,
    ];

    for (const op of expectedOps) {
      expect(byName.has(op)).toBe(true);
    }
    expect(runs.length).toBe(13);

    const root = byName.get(RAG_TRACE_OPERATIONS.ROOT)!;
    const hybrid = byName.get(RAG_TRACE_OPERATIONS.RETRIEVAL_HYBRID)!;
    const embed = byName.get(RAG_TRACE_OPERATIONS.EMBEDDING_GENERATE)!;

    expect(byName.get(RAG_TRACE_OPERATIONS.QUERY_INITIALIZE)?.parent_run_id).toBe(root.id);
    expect(hybrid.parent_run_id).toBe(root.id);
    expect(embed.parent_run_id).toBe(hybrid.id);
    expect(byName.get(RAG_TRACE_OPERATIONS.QUERY_NORMALIZE)?.parent_run_id).toBe(embed.id);
    expect(byName.get(RAG_TRACE_OPERATIONS.RETRIEVAL_VECTOR)?.parent_run_id).toBe(hybrid.id);
    expect(byName.get(RAG_TRACE_OPERATIONS.RETRIEVAL_FULLTEXT)?.parent_run_id).toBe(hybrid.id);
    expect(byName.get(RAG_TRACE_OPERATIONS.RETRIEVAL_RRF)?.parent_run_id).toBe(hybrid.id);
    expect(byName.get(RAG_TRACE_OPERATIONS.RERANK)?.parent_run_id).toBe(hybrid.id);
    expect(byName.get(RAG_TRACE_OPERATIONS.CONTEXT_BUILD)?.parent_run_id).toBe(root.id);
    expect(byName.get(RAG_TRACE_OPERATIONS.LLM_GENERATE)?.parent_run_id).toBe(root.id);
    expect(byName.get(RAG_TRACE_OPERATIONS.CITATIONS_VALIDATE)?.parent_run_id).toBe(root.id);
    expect(byName.get(RAG_TRACE_OPERATIONS.RESPONSE_FINALIZE)?.parent_run_id).toBe(root.id);

    // Mandatory Security Gate: inspect raw serialized transport payloads
    const allPayloads = requests.map((r) => r.body).join('\n');
    expect(allPayloads).not.toContain('política confidencial de rehabilitación');
    expect(allPayloads).not.toContain('mensaje previo secreto');
    expect(allPayloads).not.toContain('Protocolo secreto de fisioterapia');
    expect(allPayloads).not.toContain('Respuesta secreta del modelo');
    expect(allPayloads).not.toContain('0.03125');
    expect(allPayloads).not.toContain('tenant-e2e-secret');
    expect(allPayloads).not.toContain('user-e2e-secret');
    expect(allPayloads).not.toContain('conv-e2e-secret');
    expect(allPayloads).not.toContain('doc-e2e-secret');
    expect(allPayloads).not.toContain('ls-test-secret-key');
    expect(allPayloads).not.toContain('tenant_id_hash');

    // AI-11 Prometheus metrics remain functional alongside LangSmith
    const metricsOutput = metricsService.renderPrometheusMetrics();
    expect(metricsOutput).toContain('ai_requests_total');
  });

  it('executes normally with zero network calls in disabled mode and isolates exporter failures', async () => {
    const { fetchImpl: disabledFetch, requests: disabledRequests } = makeFetchCapture();
    const disabledTracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: false,
        langsmithInputsEnabled: false,
        langsmithOutputsEnabled: false,
        langsmithMetadataAllowHashedIds: false,
      },
      { fetchImplementation: disabledFetch },
    );
    const { orchestrator: disabledOrchestrator } = buildFullPipeline(disabledTracer);
    const disabledAnswer = await disabledOrchestrator.execute({
      query: 'consulta en modo deshabilitado',
      authContext: {
        tenantId: 'tenant-1',
        userId: 'user-1',
        allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        roles: ['STAFF'],
      },
    });
    expect(disabledAnswer.grounded).toBe(true);
    expect(disabledRequests).toHaveLength(0);

    // Exporter network failure must never fail RAG execution
    const failingFetch: typeof fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const failingTracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'ls-test-secret-key',
        langsmithEndpoint: 'https://mock-ls.local',
        langsmithMaxRetries: 0,
      },
      { fetchImplementation: failingFetch },
    );
    const { orchestrator: resilientOrchestrator } = buildFullPipeline(failingTracer);
    const execStart = performance.now();
    const resilientAnswer = await resilientOrchestrator.execute({
      query: 'consulta con fallo de exportador',
      authContext: {
        tenantId: 'tenant-1',
        userId: 'user-1',
        allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        roles: ['STAFF'],
      },
    });
    const execMs = performance.now() - execStart;
    expect(resilientAnswer.grounded).toBe(true);
    expect(execMs).toBeLessThan(500);
    await failingTracer.flush(500);
    await failingTracer.shutdown();
  }, 15000);
});
