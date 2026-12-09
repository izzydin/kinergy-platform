import {
  AiConversationTurn,
  ChunkId,
  ConversationId,
  EmptyRetrievalQueryException,
  ExecuteConversationTurnUseCase,
  IAiConversationTurnRepositoryPort,
  IGroundedGenerationPort,
  IRAGContextBuilderPort,
  ISemanticSearchUseCase,
  ProviderTimeoutException,
  RAGConstructedContext,
  RAGEvidenceChunk,
  RetrievalAuthContext,
  RetrievalCriteria,
  RetrievalDatabaseException,
  RetrievalProvenance,
  RetrievalQuery,
  RetrievalResult,
  RetrievedChunk,
  SimilarityScore,
  StructuredGenerationResult,
  TurnId,
  TurnStatus,
  UnauthorizedRetrievalException,
  VisibilityScope,
} from '@kinergy-platform/core';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiTurnDispatcherService } from '../../services/generation/ai-turn-dispatcher.service';
import { RAGOrchestratorService } from '../../services/rag/rag-orchestrator.service';
import { AiMetricsService } from '../ai-metrics.service';
import { AI_METRIC_NAMES } from '../ai-metrics.types';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';

describe('AI-11.2.03 — AI Request Performance Instrumentation', () => {
  const authContext: RetrievalAuthContext = {
    tenantId: 'tenant-metrics-1',
    userId: 'user-metrics-1',
    roles: ['ROLE_TRAINER'],
    allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
  };

  function makeChunk(id: string): RetrievedChunk {
    return RetrievedChunk.create({
      id: `uuid-${id}`,
      chunkId: ChunkId.fromString(id),
      documentId: `doc-${id}`,
      documentVersionId: `ver-${id}`,
      indexGenerationId: 'gen-1',
      content: 'Contenido clínico de prueba',
      tokenCount: 20,
      similarity: SimilarityScore.create(0.92),
      distance: 0.08,
      provenance: RetrievalProvenance.create({
        documentTitle: 'Manual',
        documentVersionNumber: 1,
        originalFileName: 'manual.pdf',
        mimeType: 'application/pdf',
        chunkSequence: 1,
        pageNumber: 1,
        language: 'es',
      }),
    });
  }

  function makeContext(chunks: RetrievedChunk[]): RAGConstructedContext {
    return RAGConstructedContext.create({
      formattedContext: '<retrieved_evidence>...</retrieved_evidence>',
      includedChunks: chunks.map((c, i) => RAGEvidenceChunk.fromRetrievedChunk(c, i + 1)),
      excludedChunks: [],
      totalContextTokens: 150,
      evidenceTokens: 50,
      historyTokens: 0,
      systemPromptTokens: 100,
      budgetRemaining: 3000,
      omittedChunkCount: 0,
    });
  }

  describe('RAGOrchestratorService request metrics', () => {
    let mockRetrieval: jest.Mocked<ISemanticSearchUseCase>;
    let mockBuilder: jest.Mocked<IRAGContextBuilderPort>;
    let mockGen: jest.Mocked<IGroundedGenerationPort>;
    let metricsService: AiMetricsService;
    let orchestrator: RAGOrchestratorService;

    beforeEach(() => {
      mockRetrieval = { execute: jest.fn() };
      mockBuilder = { buildContext: jest.fn() };
      mockGen = { generateGroundedAnswer: jest.fn() };
      metricsService = new AiMetricsService(undefined, { enabled: true });

      orchestrator = new RAGOrchestratorService(
        mockRetrieval,
        mockBuilder,
        mockGen,
        undefined,
        undefined,
        undefined,
        { ...DEFAULT_AI_CONFIG, llmProvider: 'ollama', chatModel: 'qwen3:4b' },
        undefined,
        new StructuredAiLoggerService(),
        metricsService,
      );
    });

    it('records exactly-once ai_requests_total and ai_request_duration_ms for successful grounded request with bounded labels', async () => {
      const chunk = makeChunk('chk-1');
      mockRetrieval.execute.mockResolvedValueOnce(
        RetrievalResult.create({
          query: RetrievalQuery.create({
            query: 'consulta',
            criteria: RetrievalCriteria.create({ tenantId: authContext.tenantId }),
          }),
          chunks: [chunk],
          totalMatches: 1,
          activeGenerationId: 'gen-1',
          executionDurationMs: 10,
        }),
      );
      mockBuilder.buildContext.mockResolvedValueOnce(makeContext([chunk]));
      mockGen.generateGroundedAnswer.mockResolvedValueOnce(
        StructuredGenerationResult.create({
          rawText: '{"answer":"Ok","grounded":true,"citedChunkIds":["chk-1"]}',
          answer: 'Ok',
          grounded: true,
          citedChunkIds: ['chk-1'],
          confidence: 'high',
          modelIdentifier: 'qwen3:4b',
          promptTokens: 50,
          completionTokens: 10,
          promptVersion: 'v1',
          finishReason: 'stop',
        }),
      );

      await orchestrator.execute({ query: 'consulta', authContext });

      const reqSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_TOTAL);
      expect(reqSnap?.scalarSeries).toHaveLength(1);
      expect(reqSnap?.scalarSeries[0]?.value).toBe(1);
      expect(reqSnap?.scalarSeries[0]?.labels).toEqual({
        operation: 'rag.query',
        provider: 'ollama',
        model: 'qwen3:4b',
        status: 'SUCCESS',
        environment: process.env.NODE_ENV ?? 'development',
      });

      const durSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUEST_DURATION_MS);
      expect(durSnap?.histogramSeries).toHaveLength(1);
      expect(durSnap?.histogramSeries[0]?.count).toBe(1);
      expect(durSnap?.histogramSeries[0]?.sum).toBeGreaterThanOrEqual(0);

      const failSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL);
      expect(failSnap?.scalarSeries).toEqual([]);
    });

    it('treats successful empty retrieval as ABSTAINED without incrementing ai_requests_failed_total', async () => {
      mockRetrieval.execute.mockResolvedValueOnce(
        RetrievalResult.create({
          query: RetrievalQuery.create({
            query: 'sin resultados',
            criteria: RetrievalCriteria.create({ tenantId: authContext.tenantId }),
          }),
          chunks: [],
          totalMatches: 0,
          activeGenerationId: 'gen-1',
          executionDurationMs: 5,
        }),
      );

      const res = await orchestrator.execute({ query: 'sin resultados', authContext });
      expect(res.grounded).toBe(false);

      const reqSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_TOTAL);
      expect(reqSnap?.scalarSeries[0]?.labels.status).toBe('ABSTAINED');
      expect(reqSnap?.scalarSeries[0]?.value).toBe(1);

      const failSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL);
      expect(failSnap?.scalarSeries).toEqual([]);
    });

    it('excludes pre-acceptance validation and authorization rejections from accepted request counts', async () => {
      await expect(
        orchestrator.execute({
          query: '   ',
          authContext,
        }),
      ).rejects.toThrow(EmptyRetrievalQueryException);

      await expect(
        orchestrator.execute({
          query: 'consulta',
          authContext: { ...authContext, tenantId: '' },
        }),
      ).rejects.toThrow(UnauthorizedRetrievalException);

      expect(
        metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_TOTAL)?.scalarSeries,
      ).toEqual([]);
      expect(
        metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL)?.scalarSeries,
      ).toEqual([]);
      expect(
        metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUEST_DURATION_MS)?.histogramSeries,
      ).toEqual([]);
    });

    it('records retrieval failures and provider timeouts in ai_requests_failed_total with distinct terminal status', async () => {
      mockRetrieval.execute.mockRejectedValueOnce(new RetrievalDatabaseException('DB failure'));
      await expect(orchestrator.execute({ query: 'db err', authContext })).rejects.toThrow(
        RetrievalDatabaseException,
      );

      const chunk = makeChunk('chk-2');
      mockRetrieval.execute.mockResolvedValueOnce(
        RetrievalResult.create({
          query: RetrievalQuery.create({
            query: 'timeout',
            criteria: RetrievalCriteria.create({ tenantId: authContext.tenantId }),
          }),
          chunks: [chunk],
          totalMatches: 1,
          activeGenerationId: 'gen-1',
          executionDurationMs: 5,
        }),
      );
      mockBuilder.buildContext.mockResolvedValueOnce(makeContext([chunk]));
      mockGen.generateGroundedAnswer.mockRejectedValueOnce(
        new ProviderTimeoutException('Timed out'),
      );
      await expect(orchestrator.execute({ query: 'timeout', authContext })).rejects.toThrow(
        ProviderTimeoutException,
      );

      const failSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL);
      expect(failSnap?.scalarSeries).toHaveLength(2);
      expect(failSnap?.scalarSeries[0]?.labels.error_category).toBe('PERSISTENCE_FAILED');
      expect(failSnap?.scalarSeries[1]?.labels.error_category).toBe('PROVIDER_TIMEOUT');

      const durSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUEST_DURATION_MS);
      expect(durSnap?.histogramSeries.map((s) => s.labels.status).sort()).toEqual([
        'FAILED',
        'TIMEOUT',
      ]);
    });

    it('records cancellation as CANCELLED without incrementing ai_requests_failed_total', async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        orchestrator.execute({
          query: 'cancelled',
          authContext,
          signal: controller.signal,
        }),
      ).rejects.toThrow();

      const reqSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_TOTAL);
      expect(reqSnap?.scalarSeries[0]?.labels.status).toBe('CANCELLED');
      expect(reqSnap?.scalarSeries[0]?.value).toBe(1);
      expect(
        metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL)?.scalarSeries,
      ).toEqual([]);
    });

    it('does not allow metrics exporter failures to affect AI request execution', async () => {
      const failingMetrics = new AiMetricsService(
        {
          onMetricRecorded: () => {
            throw new Error('Metrics backend down');
          },
        },
        { enabled: true },
      );

      const safeOrchestrator = new RAGOrchestratorService(
        mockRetrieval,
        mockBuilder,
        mockGen,
        undefined,
        undefined,
        undefined,
        { ...DEFAULT_AI_CONFIG },
        undefined,
        new StructuredAiLoggerService(),
        failingMetrics,
      );

      mockRetrieval.execute.mockResolvedValueOnce(
        RetrievalResult.create({
          query: RetrievalQuery.create({
            query: 'ok',
            criteria: RetrievalCriteria.create({ tenantId: authContext.tenantId }),
          }),
          chunks: [],
          totalMatches: 0,
          activeGenerationId: 'gen-1',
          executionDurationMs: 2,
        }),
      );

      const res = await safeOrchestrator.execute({ query: 'ok', authContext });
      expect(res.grounded).toBe(false);
    });
  });

  describe('AiTurnDispatcherService async turn metrics and nested deduplication', () => {
    const TENANT_ID = 'tenant-turn-m';
    const USER_ID = 'user-turn-m';
    const CONV_ID = 'conv-turn-m';
    const TURN_ID = 'turn-turn-m';

    it('records conversation.turn.execute once without double-counting nested RAGOrchestratorService metrics', async () => {
      const metricsService = new AiMetricsService(undefined, { enabled: true });
      const mockRetrieval: jest.Mocked<ISemanticSearchUseCase> = {
        execute: jest.fn().mockResolvedValue(
          RetrievalResult.create({
            query: RetrievalQuery.create({
              query: 'q',
              criteria: RetrievalCriteria.create({ tenantId: TENANT_ID }),
            }),
            chunks: [],
            totalMatches: 0,
            activeGenerationId: 'gen-1',
            executionDurationMs: 1,
          }),
        ),
      };

      const nestedOrchestrator = new RAGOrchestratorService(
        mockRetrieval,
        { buildContext: jest.fn() },
        { generateGroundedAnswer: jest.fn() },
        undefined,
        undefined,
        undefined,
        { ...DEFAULT_AI_CONFIG },
        undefined,
        new StructuredAiLoggerService(),
        metricsService,
      );

      const testTurn = AiConversationTurn.create({
        tenantId: TENANT_ID,
        conversationId: ConversationId.create(CONV_ID),
        id: TurnId.create(TURN_ID),
        turnIndex: 1,
        status: TurnStatus.PENDING,
        clientTurnId: 'c-1',
        idempotencyKey: 'i-1',
        idempotencyPayloadHash: 'h-1',
      });

      const turnRepo = {
        save: jest.fn().mockResolvedValue(testTurn),
        findById: jest.fn().mockResolvedValue(testTurn),
        findByClientTurnId: jest.fn().mockResolvedValue(testTurn),
        findByIdempotencyKey: jest.fn().mockResolvedValue(testTurn),
        findByTurnIndex: jest.fn().mockResolvedValue(testTurn),
        findActiveTurn: jest.fn().mockResolvedValue(testTurn),
        listByConversation: jest.fn().mockResolvedValue([testTurn]),
        updateStatus: jest.fn().mockResolvedValue(testTurn),
        findPendingOrStalledTurns: jest.fn().mockResolvedValue([]),
      } as unknown as jest.Mocked<IAiConversationTurnRepositoryPort>;

      const executeTurnUseCase = {
        execute: jest.fn().mockImplementation(async () => {
          await nestedOrchestrator.execute({ query: 'nested', authContext });
          return {
            conversationId: CONV_ID,
            turnId: TURN_ID,
            turnStatus: TurnStatus.COMPLETED,
            assistantMessageId: 'asst-1',
            content: 'ok',
            isCanonical: true,
            isGrounded: false,
            outcome: 'ABSTAINED',
            sources: [],
            metadata: {},
          };
        }),
      } as unknown as jest.Mocked<ExecuteConversationTurnUseCase>;

      const dispatcher = new AiTurnDispatcherService(
        turnRepo,
        executeTurnUseCase,
        new StructuredAiLoggerService(),
        metricsService,
      );

      await dispatcher.dispatchTurn({
        tenantId: TENANT_ID,
        userId: USER_ID,
        conversationId: CONV_ID,
        turnId: TURN_ID,
        attemptId: 'asst-1',
        attemptNumber: 1,
        actorContext: { roles: ['DOCTOR'], permissions: ['ai:conversation:turn'] },
      });

      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      const reqSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_TOTAL);
      expect(reqSnap?.scalarSeries).toHaveLength(1);
      expect(reqSnap?.scalarSeries[0]?.labels.operation).toBe('conversation.turn.execute');
      expect(reqSnap?.scalarSeries[0]?.value).toBe(1);
    });

    it('records client disconnect / turn cancellation as CANCELLED and not failed', async () => {
      const metricsService = new AiMetricsService(undefined, { enabled: true });
      const testTurn = AiConversationTurn.create({
        tenantId: TENANT_ID,
        conversationId: ConversationId.create(CONV_ID),
        id: TurnId.create(TURN_ID),
        turnIndex: 1,
        status: TurnStatus.PENDING,
        clientTurnId: 'c-2',
        idempotencyKey: 'i-2',
        idempotencyPayloadHash: 'h-2',
      });

      const turnRepo = {
        save: jest.fn().mockResolvedValue(testTurn),
        findById: jest.fn().mockResolvedValue(testTurn),
        findByClientTurnId: jest.fn().mockResolvedValue(testTurn),
        findByIdempotencyKey: jest.fn().mockResolvedValue(testTurn),
        findByTurnIndex: jest.fn().mockResolvedValue(testTurn),
        findActiveTurn: jest.fn().mockResolvedValue(testTurn),
        listByConversation: jest.fn().mockResolvedValue([testTurn]),
        updateStatus: jest.fn().mockResolvedValue(testTurn),
        findPendingOrStalledTurns: jest.fn().mockResolvedValue([]),
      } as unknown as jest.Mocked<IAiConversationTurnRepositoryPort>;

      const executeTurnUseCase = {
        execute: jest.fn().mockImplementation(
          ({ signal }) =>
            new Promise((_, reject) => {
              signal?.addEventListener(
                'abort',
                () => {
                  const err = new Error('Client disconnected');
                  err.name = 'AbortError';
                  reject(err);
                },
                { once: true },
              );
            }),
        ),
      } as unknown as jest.Mocked<ExecuteConversationTurnUseCase>;

      const dispatcher = new AiTurnDispatcherService(
        turnRepo,
        executeTurnUseCase,
        new StructuredAiLoggerService(),
        metricsService,
      );

      await dispatcher.dispatchTurn({
        tenantId: TENANT_ID,
        userId: USER_ID,
        conversationId: CONV_ID,
        turnId: TURN_ID,
        attemptId: 'asst-2',
        attemptNumber: 1,
        actorContext: { roles: ['DOCTOR'], permissions: ['ai:conversation:turn'] },
      });

      await new Promise((resolve) => setImmediate(resolve));
      await dispatcher.cancelTurn(TENANT_ID, CONV_ID, TURN_ID);
      await new Promise((resolve) => setImmediate(resolve));

      const reqSnap = metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_TOTAL);
      expect(reqSnap?.scalarSeries[0]?.labels.status).toBe('CANCELLED');
      expect(reqSnap?.scalarSeries[0]?.value).toBe(1);
      expect(
        metricsService.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL)?.scalarSeries,
      ).toEqual([]);
    });
  });
});
