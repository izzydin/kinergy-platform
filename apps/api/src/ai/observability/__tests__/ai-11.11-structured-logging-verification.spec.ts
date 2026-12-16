import {
  ChunkId,
  DataClassification,
  EmbeddingProfile,
  EmbeddingProviderUnavailableException,
  EmbeddingType,
  ExecuteConversationTurnUseCase,
  IAiConversationTurnRepositoryPort,
  IEmbeddingProviderPort,
  IIndexGenerationRepositoryPort,
  IKnowledgeDocumentRepositoryPort,
  ILLMProviderPort,
  ISemanticRetrievalPort,
  IndexGeneration,
  InitialKnowledgeCategory,
  KnowledgeApprovalStatus,
  KnowledgeDocument,
  ModelNotFoundException,
  NormalizationPolicy,
  PoolingStrategy,
  ProviderTimeoutException,
  RetrievalAuthContext,
  RetrievalProvenance,
  RetrievalSearchMode,
  RetrievedChunk,
  SimilarityScore,
  TurnStatus,
  VisibilityScope,
} from '@kinergy-platform/core';
import { CorrelationContext } from '../../../platform/audit/correlation-context';
import { ILoggerPort } from '../../../platform/logging/logger-port.interface';
import { OllamaLLMAdapter } from '../../adapters/llm/ollama-llm.adapter';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiHealthService } from '../../services/ai-health.service';
import { AiTurnDispatcherService } from '../../services/generation/ai-turn-dispatcher.service';
import { GroundedGenerationService } from '../../services/rag/grounded-generation.service';
import { RAGContextBuilderService } from '../../services/rag/rag-context-builder.service';
import { RAGOrchestratorService } from '../../services/rag/rag-orchestrator.service';
import { QueryEmbeddingService } from '../../services/retrieval/query-embedding.service';
import { RetrievalObservabilityService } from '../../services/retrieval/retrieval-observability.service';
import { RetrievalSecurityPolicyService } from '../../services/retrieval/retrieval-security-policy.service';
import { SecureSemanticSearchService } from '../../services/retrieval/secure-semantic-search.service';
import { AiMetricsService } from '../ai-metrics.service';
import { AiTracingService } from '../ai-tracing.service';
import { IModelInventoryPort } from '../model-health.types';
import { IProviderHealthCheckerPort } from '../provider-health.types';
import { AiStructuredLogEvent } from '../structured-ai-log-event.types';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';

const TENANT_ID = 'tenant-syn-log-1';
const USER_ID = 'user-syn-log-1';
const DOC_ID = '00000000-0000-4000-8000-000000007771';
const CHUNK_ID = '00000000-0000-4000-8000-000000007772';
const VEC = new Array<number>(1024).fill(0.02);

function createConfig(): AiConfiguration {
  return {
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    llmProvider: 'ollama',
    chatModel: 'qwen3:4b',
    embeddingProvider: 'ollama',
    embeddingModel: 'bge-m3:latest',
    embeddingDimensions: 1024,
    retrievalRerankerEnabled: false,
    healthCheckEnabled: true,
  };
}

function createCapturingLogger(): {
  logger: StructuredAiLoggerService;
  events: AiStructuredLogEvent[];
  rawLines: string[];
} {
  const events: AiStructuredLogEvent[] = [];
  const rawLines: string[] = [];
  const capture = (msg: string) => {
    rawLines.push(msg);
    events.push(JSON.parse(msg) as AiStructuredLogEvent);
  };
  const port: ILoggerPort = {
    log: jest.fn(capture),
    warn: jest.fn(capture),
    error: jest.fn(capture),
    debug: jest.fn(capture),
  };
  return { logger: new StructuredAiLoggerService(port), events, rawLines };
}

function createActiveGenRepo(): IIndexGenerationRepositoryPort {
  const profile = EmbeddingProfile.create({
    provider: 'ollama',
    modelName: 'bge-m3',
    modelVersion: 'latest',
    modelDigest: 'sha256:syn-log-bge-m3',
    dimensions: 1024,
    tokenizerIdentity: 'xlm-roberta',
    normalizationPolicy: NormalizationPolicy.UNIT_L2,
    poolingStrategy: PoolingStrategy.CLS,
    embeddingType: EmbeddingType.DENSE,
  });
  const gen = IndexGeneration.create({ tenantId: TENANT_ID, generationNumber: 1, profile });
  gen.startBuilding();
  gen.setTargetChunkCount(1);
  gen.recordProgress(1, 0);
  gen.startValidation();
  gen.activate();
  return {
    findActiveByTenantId: jest.fn().mockResolvedValue(gen),
    findById: jest.fn().mockResolvedValue(gen),
    save: jest.fn().mockResolvedValue(gen),
  } as unknown as IIndexGenerationRepositoryPort;
}

function createDocRepo(): IKnowledgeDocumentRepositoryPort {
  const doc = KnowledgeDocument.create({
    id: DOC_ID,
    tenantId: TENANT_ID,
    title: 'Synthetic Facility Access Policy',
    visibilityScope: VisibilityScope.ALL_STAFF,
    category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
    dataClassification: DataClassification.INTERNAL,
    approvalStatus: KnowledgeApprovalStatus.APPROVED_FOR_RAG,
    uploadedBy: USER_ID,
    initialVersion: {
      originalFileName: 'access-policy.md',
      mimeType: 'text/markdown',
      fileSize: 64,
      checksum: 'b'.repeat(64),
      storageKey: 'syn/access-policy.md',
      uploadedBy: USER_ID,
    },
  });
  return {
    findById: jest.fn().mockResolvedValue(doc),
  } as unknown as IKnowledgeDocumentRepositoryPort;
}

function createChunk(): RetrievedChunk {
  return RetrievedChunk.create({
    id: CHUNK_ID,
    chunkId: ChunkId.fromString(CHUNK_ID),
    documentId: DOC_ID,
    documentVersionId: '00000000-0000-4000-8000-000000007773',
    indexGenerationId: '00000000-0000-4000-8000-000000007774',
    content: 'Synthetic badge access is enabled 06:00 to 22:00.',
    tokenCount: 12,
    similarity: SimilarityScore.create(0.91),
    distance: 0.09,
    provenance: RetrievalProvenance.create({
      documentTitle: 'Synthetic Facility Access Policy',
      documentVersionNumber: 1,
      originalFileName: 'access-policy.md',
      mimeType: 'text/markdown',
      chunkSequence: 1,
      pageNumber: 1,
      language: 'en',
    }),
  });
}

describe('AI-11.11.3 — Structured Logging and AI Request Lifecycle Verification', () => {
  const authContext: RetrievalAuthContext = {
    tenantId: TENANT_ID,
    userId: USER_ID,
    roles: ['admin'],
    allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function buildOrchestrator(params: {
    logger: StructuredAiLoggerService;
    embeddingProvider: IEmbeddingProviderPort;
    semanticRepo: ISemanticRetrievalPort;
    llmProvider: ILLMProviderPort;
  }): RAGOrchestratorService {
    const config = createConfig();
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const tracing = new AiTracingService(undefined, { enabled: true, sampleRate: 1 });
    const docRepo = createDocRepo();
    const queryEmb = new QueryEmbeddingService(
      params.embeddingProvider,
      config,
      params.logger,
      metrics,
      tracing,
    );
    const search = new SecureSemanticSearchService(
      queryEmb,
      params.semanticRepo,
      createActiveGenRepo(),
      new RetrievalSecurityPolicyService(docRepo),
      config,
      new RetrievalObservabilityService(),
      undefined,
      undefined,
      params.logger,
      metrics,
      tracing,
    );
    const ctxBuilder = new RAGContextBuilderService(undefined, config, docRepo, metrics, tracing);
    const gen = new GroundedGenerationService(params.llmProvider, config, params.logger, tracing);
    return new RAGOrchestratorService(
      search,
      ctxBuilder,
      gen,
      undefined,
      undefined,
      undefined,
      config,
      undefined,
      params.logger,
      metrics,
      tracing,
    );
  }

  it('Successful non-streaming request & empty retrieval produce accurate, non-error, privacy-safe logs', async () => {
    const { logger, events, rawLines } = createCapturingLogger();
    const validJson = JSON.stringify({
      answer: 'Badge access is enabled 06:00 to 22:00.',
      grounded: true,
      citedChunkIds: ['S1'],
      abstentionReason: null,
      confidence: 'high',
    });

    const orchestrator = buildOrchestrator({
      logger,
      embeddingProvider: {
        getModelIdentifier: () => 'bge-m3:latest',
        getDimensions: () => 1024,
        generateEmbedding: jest.fn().mockResolvedValue(VEC),
        generateBatchEmbeddings: jest.fn(),
      },
      semanticRepo: {
        search: jest.fn().mockResolvedValue([createChunk()]),
        countMatches: jest.fn().mockResolvedValue(1),
      } as unknown as ISemanticRetrievalPort,
      llmProvider: {
        getModelIdentifier: () => 'qwen3:4b',
        generateText: jest.fn().mockResolvedValue({
          text: validJson,
          promptTokens: 25,
          completionTokens: 12,
          modelIdentifier: 'qwen3:4b',
          finishReason: 'stop',
        }),
        streamText: jest.fn(),
        isAvailable: jest.fn().mockResolvedValue(true),
      } as unknown as ILLMProviderPort,
    });

    await CorrelationContext.run(
      {
        correlationId: 'corr-log-ok-1',
        requestId: 'req-log-ok-1',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      () =>
        orchestrator.execute({
          query: 'SYNTHETIC_SECRET_QUERY_BADGE_HOURS',
          authContext,
          searchMode: RetrievalSearchMode.SEMANTIC,
        }),
    );

    expect(events.map((e) => e.event)).toEqual(
      expect.arrayContaining([
        'ai.request.started',
        'ai.retrieval.started',
        'ai.embedding.started',
        'ai.embedding.completed',
        'ai.retrieval.completed',
        'ai.generation.started',
        'ai.generation.completed',
        'ai.request.completed',
      ]),
    );
    expect(
      events.every((e) => e.correlationId === 'corr-log-ok-1' && e.requestId === 'req-log-ok-1'),
    ).toBe(true);
    expect(events.every((e) => e.durationMs === undefined || e.durationMs >= 0)).toBe(true);
    expect(events.some((e) => e.rerankingEnabled === false)).toBe(true);
    expect(rawLines.join('\n')).not.toContain('SYNTHETIC_SECRET_QUERY_BADGE_HOURS');
    expect(rawLines.join('\n')).not.toContain('Badge access is enabled');

    // Empty retrieval check
    const emptyCap = createCapturingLogger();
    const emptyOrch = buildOrchestrator({
      logger: emptyCap.logger,
      embeddingProvider: {
        getModelIdentifier: () => 'bge-m3:latest',
        getDimensions: () => 1024,
        generateEmbedding: jest.fn().mockResolvedValue(VEC),
        generateBatchEmbeddings: jest.fn(),
      },
      semanticRepo: {
        search: jest.fn().mockResolvedValue([]),
        countMatches: jest.fn().mockResolvedValue(0),
      } as unknown as ISemanticRetrievalPort,
      llmProvider: {
        getModelIdentifier: () => 'qwen3:4b',
        generateText: jest.fn(),
        streamText: jest.fn(),
        isAvailable: jest.fn().mockResolvedValue(true),
      } as unknown as ILLMProviderPort,
    });

    await emptyOrch.execute({
      query: 'unknown locker',
      authContext,
      searchMode: RetrievalSearchMode.SEMANTIC,
    });
    expect(
      emptyCap.events.some(
        (e) => e.event === 'ai.retrieval.completed' && e.isEmpty === true && e.level === 'INFO',
      ),
    ).toBe(true);
    expect(emptyCap.events.some((e) => e.level === 'ERROR')).toBe(false);
    expect(emptyCap.events.some((e) => e.event === 'ai.generation.started')).toBe(false);
  });

  it('Successful streaming & client cancellation emit distinct streamingOutcome and non-infra CANCELLED logs', async () => {
    const { logger, events } = createCapturingLogger();
    const encoder = new TextEncoder();
    const streamBody = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(`${JSON.stringify({ response: 'Hello ', done: false })}\n`),
        );
        controller.enqueue(
          encoder.encode(
            `${JSON.stringify({ response: 'world', done: true, prompt_eval_count: 10, eval_count: 2 })}\n`,
          ),
        );
        controller.close();
      },
    });
    const originalFetch = global.fetch;
    global.fetch = jest
      .fn()
      .mockResolvedValue(new Response(streamBody, { status: 200 })) as unknown as typeof fetch;
    const adapter = new OllamaLLMAdapter(createConfig(), logger);

    const tokens: string[] = [];
    try {
      for await (const chunk of adapter.generateStream('Synthetic prompt')) {
        tokens.push(chunk);
      }
    } finally {
      global.fetch = originalFetch;
    }
    expect(tokens.join('')).toBe('Hello world');
    expect(
      events.some(
        (e) =>
          e.event === 'ai.generation.completed' &&
          e.streamingOutcome === 'COMPLETED' &&
          typeof e.ttftMs === 'number' &&
          e.ttftMs >= 0,
      ),
    ).toBe(true);

    // Client cancellation
    const cancelCap = createCapturingLogger();
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    const cancelAdapter = new OllamaLLMAdapter(createConfig(), cancelCap.logger);
    await expect(async () => {
      for await (const _chunk of cancelAdapter.generateStream('Synthetic prompt', {
        signal: abortCtrl.signal,
      })) {
        void _chunk;
      }
    }).rejects.toThrow();

    expect(
      cancelCap.events.some(
        (e) =>
          e.event === 'ai.generation.cancelled' &&
          e.level === 'WARN' &&
          e.errorCategory === 'CANCELLED' &&
          e.streamingOutcome === 'CANCELLED',
      ),
    ).toBe(true);
    expect(cancelCap.events.some((e) => e.level === 'ERROR')).toBe(false);
  });

  it('Controlled failures (embedding, retrieval, generation timeout, provider/model unavailable, persistence) are classified cleanly', async () => {
    // 1. Embedding failure
    const embCap = createCapturingLogger();
    const embOrch = buildOrchestrator({
      logger: embCap.logger,
      embeddingProvider: {
        getModelIdentifier: () => 'bge-m3:latest',
        getDimensions: () => 1024,
        generateEmbedding: jest
          .fn()
          .mockRejectedValue(new EmbeddingProviderUnavailableException('Emb down')),
        generateBatchEmbeddings: jest.fn(),
      },
      semanticRepo: {
        search: jest.fn(),
        countMatches: jest.fn(),
      } as unknown as ISemanticRetrievalPort,
      llmProvider: {
        getModelIdentifier: () => 'qwen3:4b',
        generateText: jest.fn(),
        streamText: jest.fn(),
        isAvailable: jest.fn(),
      } as unknown as ILLMProviderPort,
    });
    await expect(embOrch.execute({ query: 'hours', authContext })).rejects.toThrow();
    expect(
      embCap.events.some((e) => e.event === 'ai.embedding.failed' && e.level === 'ERROR'),
    ).toBe(true);

    // 2. Retrieval infra failure
    const retCap = createCapturingLogger();
    const retOrch = buildOrchestrator({
      logger: retCap.logger,
      embeddingProvider: {
        getModelIdentifier: () => 'bge-m3:latest',
        getDimensions: () => 1024,
        generateEmbedding: jest.fn().mockResolvedValue(VEC),
        generateBatchEmbeddings: jest.fn(),
      },
      semanticRepo: {
        search: jest.fn().mockRejectedValue(new Error('DB conn lost')),
        countMatches: jest.fn(),
      } as unknown as ISemanticRetrievalPort,
      llmProvider: {
        getModelIdentifier: () => 'qwen3:4b',
        generateText: jest.fn(),
        streamText: jest.fn(),
        isAvailable: jest.fn(),
      } as unknown as ILLMProviderPort,
    });
    await expect(retOrch.execute({ query: 'hours', authContext })).rejects.toThrow();
    expect(
      retCap.events.some((e) => e.event === 'ai.retrieval.failed' && e.level === 'ERROR'),
    ).toBe(true);

    // 3. Generation timeout
    const genCap = createCapturingLogger();
    const genOrch = buildOrchestrator({
      logger: genCap.logger,
      embeddingProvider: {
        getModelIdentifier: () => 'bge-m3:latest',
        getDimensions: () => 1024,
        generateEmbedding: jest.fn().mockResolvedValue(VEC),
        generateBatchEmbeddings: jest.fn(),
      },
      semanticRepo: {
        search: jest.fn().mockResolvedValue([createChunk()]),
        countMatches: jest.fn().mockResolvedValue(1),
      } as unknown as ISemanticRetrievalPort,
      llmProvider: {
        getModelIdentifier: () => 'qwen3:4b',
        generateText: jest.fn().mockRejectedValue(new ProviderTimeoutException('Timeout')),
        streamText: jest.fn(),
        isAvailable: jest.fn(),
      } as unknown as ILLMProviderPort,
    });
    await expect(genOrch.execute({ query: 'hours', authContext })).rejects.toThrow();
    expect(
      genCap.events.some(
        (e) => e.event === 'ai.generation.failed' && e.errorCategory === 'PROVIDER_TIMEOUT',
      ),
    ).toBe(true);

    // 4. Model unavailable (health probe)
    const modCap = createCapturingLogger();
    const healthSvc = new AiHealthService(
      createConfig(),
      {
        getModelIdentifier: () => 'qwen3:4b',
        generateText: jest.fn(),
        streamText: jest.fn(),
        isAvailable: jest.fn().mockResolvedValue(false),
      } as unknown as ILLMProviderPort,
      {
        getModelIdentifier: () => 'bge-m3:latest',
        getDimensions: () => 1024,
        generateEmbedding: jest.fn(),
        generateBatchEmbeddings: jest.fn(),
      },
      modCap.logger,
      new AiMetricsService(undefined, { enabled: true }),
      new AiTracingService(undefined, { enabled: false }),
      {
        checkConnectivity: jest.fn().mockResolvedValue({
          providerId: 'ollama-primary',
          providerType: 'ollama',
          connectivity: 'AVAILABLE',
          providerVersion: '0.5.7',
          lastSuccessfulCheckAt: new Date().toISOString(),
          lastFailedCheckAt: null,
          errorCategory: null,
          errorCode: null,
          failureReason: null,
          checkDurationMs: 5,
          checkedAt: new Date().toISOString(),
          cached: false,
          operationalStatus: 'OPERATIONAL',
        }),
      } as IProviderHealthCheckerPort,
      {
        discoverInstalledModels: jest.fn().mockResolvedValue({
          providerId: 'ollama-primary',
          providerType: 'ollama',
          status: 'SUCCESS',
          verifiedAt: new Date().toISOString(),
          errorCategory: null,
          errorCode: null,
          cached: false,
          models: [],
        }),
      } as IModelInventoryPort,
    );
    await healthSvc.getHealthReport({ forceRefresh: true });
    expect(
      modCap.events.some(
        (e) => e.event === 'ai.model.availability_transition' && e.message?.includes('MISSING'),
      ),
    ).toBe(true);

    // 5. Response persistence failure in AiTurnDispatcherService
    const dispCap = createCapturingLogger();
    const turnRepoMock = {
      findById: jest.fn().mockResolvedValue({
        id: '00000000-0000-4000-8000-000000009991',
        status: TurnStatus.PENDING,
        isTerminal: () => false,
      }),
      save: jest.fn().mockRejectedValue(new Error('Simulated DB persistence failure')),
    } as unknown as IAiConversationTurnRepositoryPort;
    const dispatcher = new AiTurnDispatcherService(
      turnRepoMock,
      {
        execute: jest.fn().mockRejectedValue(new ModelNotFoundException('qwen3:4b')),
      } as unknown as ExecuteConversationTurnUseCase,
      dispCap.logger,
    );
    await dispatcher.dispatchTurn({
      tenantId: TENANT_ID,
      userId: USER_ID,
      conversationId: '00000000-0000-4000-8000-000000009992',
      turnId: '00000000-0000-4000-8000-000000009991',
      attemptId: '00000000-0000-4000-8000-000000009993',
      attemptNumber: 1,
      actorContext: { roles: ['admin'], permissions: [] },
      correlationId: 'corr-disp-fail-1',
      requestId: 'req-disp-fail-1',
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(
      dispCap.events.some(
        (e) => e.event === 'ai.request.failed' && e.correlationId === 'corr-disp-fail-1',
      ),
    ).toBe(true);
  });
});
