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
  RetrievalSearchMode,
  RetrievedChunk,
  SimilarityScore,
  StructuredGenerationResult,
  TurnId,
  TurnStatus,
  UnauthorizedRetrievalException,
  VisibilityScope,
} from '@kinergy-platform/core';
import { MockLLMAdapter } from '../../adapters/mocks/mock-llm.adapter';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiTurnDispatcherService } from '../../services/generation/ai-turn-dispatcher.service';
import { RAGOrchestratorService } from '../../services/rag/rag-orchestrator.service';
import { CorrelationContext } from '../../../platform/audit/correlation-context';
import { ILoggerPort } from '../../../platform/logging/logger-port.interface';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';
import { AiStructuredLogEvent } from '../structured-ai-log-event.types';

interface CapturedLogEntry {
  level: 'log' | 'warn' | 'error' | 'debug';
  message: string;
  event: AiStructuredLogEvent;
}

function createCapturingLogger(): {
  structuredLogger: StructuredAiLoggerService;
  entries: CapturedLogEntry[];
} {
  const entries: CapturedLogEntry[] = [];
  const capture = (level: CapturedLogEntry['level']) => (message: string) => {
    entries.push({
      level,
      message,
      event: JSON.parse(message) as AiStructuredLogEvent,
    });
  };

  const port: ILoggerPort = {
    log: jest.fn(capture('log')),
    warn: jest.fn(capture('warn')),
    error: jest.fn(capture('error')),
    debug: jest.fn(capture('debug')),
  };

  return {
    structuredLogger: new StructuredAiLoggerService(port),
    entries,
  };
}

describe('AI Request Lifecycle Structured Logging (AI-11.1.05)', () => {
  const authContext: RetrievalAuthContext = {
    tenantId: 'tenant-clinica-1',
    userId: 'user-kinesiologo-42',
    roles: ['ROLE_TRAINER'],
    allowedVisibilityScopes: [VisibilityScope.ALL_STAFF, VisibilityScope.CLINICAL_STAFF],
  };

  const createRetrievedChunk = (id: string, content: string, similarity = 0.92): RetrievedChunk => {
    const provenance = RetrievalProvenance.create({
      documentTitle: 'Manual de Vendaje',
      documentVersionNumber: 1,
      originalFileName: 'manual.pdf',
      mimeType: 'application/pdf',
      chunkSequence: 1,
      pageNumber: 5,
      language: 'es',
    });

    return RetrievedChunk.create({
      id: `chunk-uuid-${id}`,
      chunkId: ChunkId.fromString(id),
      documentId: `doc-${id}`,
      documentVersionId: `ver-${id}`,
      indexGenerationId: 'gen-active-1',
      content,
      tokenCount: 20,
      similarity: SimilarityScore.create(similarity),
      distance: 1 - similarity,
      provenance,
    });
  };

  const createConstructedContext = (chunks: RetrievedChunk[]): RAGConstructedContext => {
    const evidenceChunks = chunks.map((c, i) => RAGEvidenceChunk.fromRetrievedChunk(c, i + 1));
    return RAGConstructedContext.create({
      formattedContext: '<retrieved_evidence>...</retrieved_evidence>',
      includedChunks: evidenceChunks,
      excludedChunks: [],
      totalContextTokens: 200,
      evidenceTokens: 80,
      historyTokens: 0,
      systemPromptTokens: 120,
      budgetRemaining: 3000,
      omittedChunkCount: 0,
    });
  };

  describe('RAGOrchestratorService synchronous request lifecycle', () => {
    let mockRetrievalUseCase: jest.Mocked<ISemanticSearchUseCase>;
    let mockContextBuilder: jest.Mocked<IRAGContextBuilderPort>;
    let mockGroundedGenerator: jest.Mocked<IGroundedGenerationPort>;
    let orchestrator: RAGOrchestratorService;
    let entries: CapturedLogEntry[];

    beforeEach(() => {
      mockRetrievalUseCase = { execute: jest.fn() };
      mockContextBuilder = { buildContext: jest.fn() };
      mockGroundedGenerator = { generateGroundedAnswer: jest.fn() };

      const captured = createCapturingLogger();
      entries = captured.entries;

      orchestrator = new RAGOrchestratorService(
        mockRetrievalUseCase,
        mockContextBuilder,
        mockGroundedGenerator,
        undefined,
        undefined,
        undefined,
        {
          ...DEFAULT_AI_CONFIG,
          llmProvider: 'ollama',
          llmModel: 'qwen3:4b',
          retrievalSimilarityThreshold: 0.6,
          retrievalDefaultTopK: 5,
          retrievalSearchMode: 'HYBRID',
        },
        undefined,
        captured.structuredLogger,
      );
    });

    it('emits ai.request.started and a single ai.request.completed for a grounded query without leaking user content', async () => {
      const sensitivePrompt = 'Paciente Juan Perez tiene dolor lumbar severo secreto-clinical-99';
      const sensitiveChunkContent = 'Contenido clinico confidencial del manual interno xyz-88';
      const chunk = createRetrievedChunk('chk-1', sensitiveChunkContent, 0.94);

      mockRetrievalUseCase.execute.mockResolvedValueOnce(
        RetrievalResult.create({
          query: RetrievalQuery.create({
            query: sensitivePrompt,
            criteria: RetrievalCriteria.create({ tenantId: authContext.tenantId }),
          }),
          chunks: [chunk],
          totalMatches: 1,
          activeGenerationId: 'gen-1',
          executionDurationMs: 12,
        }),
      );
      mockContextBuilder.buildContext.mockResolvedValueOnce(createConstructedContext([chunk]));
      mockGroundedGenerator.generateGroundedAnswer.mockResolvedValueOnce(
        StructuredGenerationResult.create({
          rawText: '{"answer":"Respuesta grounded","grounded":true,"citedChunkIds":["chk-1"]}',
          answer: 'Respuesta grounded',
          grounded: true,
          citedChunkIds: ['chk-1'],
          confidence: 'high',
          modelIdentifier: 'qwen3:4b',
          promptTokens: 120,
          completionTokens: 30,
          promptVersion: 'kinergy-rag-v1.0.0',
          finishReason: 'stop',
        }),
      );

      await CorrelationContext.run(
        {
          correlationId: 'corr-rag-success-1',
          requestId: 'req-rag-success-1',
          ipAddress: null,
          userAgent: null,
          sourceChannel: 'API',
        },
        () =>
          orchestrator.execute({
            query: sensitivePrompt,
            authContext,
            searchMode: RetrievalSearchMode.HYBRID,
          }),
      );

      const events = entries.map((e) => e.event);
      expect(events.map((e) => e.event)).toEqual(['ai.request.started', 'ai.request.completed']);

      const started = events[0]!;
      const completed = events[1]!;

      expect(started.correlationId).toBe('corr-rag-success-1');
      expect(started.requestId).toBe('req-rag-success-1');
      expect(started.operation).toBe('rag.query');
      expect(started.provider).toBe('ollama');
      expect(started.model).toBe('qwen3:4b');

      expect(completed.correlationId).toBe('corr-rag-success-1');
      expect(completed.requestId).toBe('req-rag-success-1');
      expect(completed.operation).toBe('rag.query');
      expect(completed.status).toBe('SUCCESS');
      expect(completed.provider).toBe('ollama');
      expect(completed.model).toBe('qwen3:4b');
      expect(completed.durationMs).toBeGreaterThanOrEqual(0);

      const serialized = entries.map((e) => e.message).join('\n');
      expect(serialized).not.toContain(sensitivePrompt);
      expect(serialized).not.toContain('Juan Perez');
      expect(serialized).not.toContain('secreto-clinical-99');
      expect(serialized).not.toContain(sensitiveChunkContent);
      expect(serialized).not.toContain('Respuesta grounded');
    });

    it('emits ai.request.completed with status ABSTAINED when retrieval returns no chunks', async () => {
      mockRetrievalUseCase.execute.mockResolvedValueOnce(
        RetrievalResult.create({
          query: RetrievalQuery.create({
            query: 'Consulta sin evidencia',
            criteria: RetrievalCriteria.create({ tenantId: authContext.tenantId }),
          }),
          chunks: [],
          totalMatches: 0,
          activeGenerationId: 'gen-1',
          executionDurationMs: 5,
        }),
      );

      const result = await orchestrator.execute({
        query: 'Consulta sin evidencia',
        authContext,
      });

      expect(result.grounded).toBe(false);
      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.request.started',
        'ai.request.completed',
      ]);
      expect(entries[1]?.event.status).toBe('ABSTAINED');
      expect(entries[1]?.event.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('emits a single ai.request.failed with VALIDATION category on EmptyRetrievalQueryException', async () => {
      mockRetrievalUseCase.execute.mockRejectedValueOnce(new EmptyRetrievalQueryException());

      await expect(
        orchestrator.execute({
          query: '   ',
          authContext,
        }),
      ).rejects.toThrow(EmptyRetrievalQueryException);

      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.request.started',
        'ai.request.failed',
      ]);
      expect(entries[1]?.event.status).toBe('FAILED');
      expect(entries[1]?.event.errorCategory).toBe('VALIDATION');
      expect(entries[1]?.event.errorCode).toBeTruthy();
      expect(entries[1]?.event.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('emits a single ai.request.failed with AUTHORIZATION category on UnauthorizedRetrievalException', async () => {
      mockRetrievalUseCase.execute.mockRejectedValueOnce(
        new UnauthorizedRetrievalException('Scope denied'),
      );

      await expect(
        orchestrator.execute({
          query: 'Consulta denegada',
          authContext,
        }),
      ).rejects.toThrow(UnauthorizedRetrievalException);

      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.request.started',
        'ai.request.failed',
      ]);
      expect(entries[1]?.event.errorCategory).toBe('AUTHORIZATION');
      expect(entries[1]?.event.errorCode).toBe('RETRIEVAL_UNAUTHORIZED');
    });

    it('emits a single ai.request.failed with PROVIDER_TIMEOUT on ProviderTimeoutException', async () => {
      const chunk = createRetrievedChunk('chk-1', 'Texto clínico', 0.9);
      mockRetrievalUseCase.execute.mockResolvedValueOnce(
        RetrievalResult.create({
          query: RetrievalQuery.create({
            query: 'Consulta timeout',
            criteria: RetrievalCriteria.create({ tenantId: authContext.tenantId }),
          }),
          chunks: [chunk],
          totalMatches: 1,
          activeGenerationId: 'gen-1',
          executionDurationMs: 10,
        }),
      );
      mockContextBuilder.buildContext.mockResolvedValueOnce(createConstructedContext([chunk]));
      mockGroundedGenerator.generateGroundedAnswer.mockRejectedValueOnce(
        new ProviderTimeoutException('Ollama timed out after 30000ms'),
      );

      await expect(
        orchestrator.execute({
          query: 'Consulta timeout',
          authContext,
        }),
      ).rejects.toThrow(ProviderTimeoutException);

      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.request.started',
        'ai.request.failed',
      ]);
      expect(entries[1]?.event.errorCategory).toBe('PROVIDER_TIMEOUT');
      expect(entries[1]?.event.errorCode).toBe('PROVIDER_TIMEOUT');
      expect(entries[1]?.event.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('emits a single ai.request.failed with PERSISTENCE_FAILED on RetrievalDatabaseException', async () => {
      mockRetrievalUseCase.execute.mockRejectedValueOnce(
        new RetrievalDatabaseException('pgvector connection refused'),
      );

      await expect(
        orchestrator.execute({
          query: 'Consulta DB error',
          authContext,
        }),
      ).rejects.toThrow(RetrievalDatabaseException);

      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.request.started',
        'ai.request.failed',
      ]);
      expect(entries[1]?.event.errorCategory).toBe('PERSISTENCE_FAILED');
      expect(entries[1]?.event.errorCode).toBe('RETRIEVAL_PERSISTENCE_ERROR');
    });

    it('emits a single ai.request.cancelled when execution aborts via AbortError', async () => {
      const abortError = new Error('The operation was aborted');
      abortError.name = 'AbortError';
      mockRetrievalUseCase.execute.mockRejectedValueOnce(abortError);

      await expect(
        orchestrator.execute({
          query: 'Consulta cancelada',
          authContext,
        }),
      ).rejects.toThrow('The operation was aborted');

      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.request.started',
        'ai.request.cancelled',
      ]);
      expect(entries[1]?.event.status).toBe('CANCELLED');
      expect(entries[1]?.event.errorCategory).toBe('CANCELLED');
      expect(entries[1]?.event.durationMs).toBeGreaterThanOrEqual(0);
    });
  });

  describe('AiTurnDispatcherService asynchronous dispatch and worker lifecycle', () => {
    const TENANT_ID = 'tenant-dispatch-obs';
    const USER_ID = 'user-dispatch-obs';
    const CONV_ID = 'conv-dispatch-obs';
    const TURN_ID = 'turn-dispatch-obs';

    let turnRepo: jest.Mocked<IAiConversationTurnRepositoryPort>;
    let executeTurnUseCase: jest.Mocked<ExecuteConversationTurnUseCase>;
    let dispatcher: AiTurnDispatcherService;
    let entries: CapturedLogEntry[];

    beforeEach(() => {
      const testTurn = AiConversationTurn.create({
        tenantId: TENANT_ID,
        conversationId: ConversationId.create(CONV_ID),
        id: TurnId.create(TURN_ID),
        turnIndex: 1,
        status: TurnStatus.PENDING,
        clientTurnId: 'client-turn-1',
        idempotencyKey: 'idemp-turn-1',
        idempotencyPayloadHash: 'hash-turn-1',
      });

      turnRepo = {
        save: jest.fn().mockResolvedValue(testTurn),
        findById: jest.fn().mockResolvedValue(testTurn),
        findByClientTurnId: jest.fn().mockResolvedValue(testTurn),
        findByIdempotencyKey: jest.fn().mockResolvedValue(testTurn),
        findByTurnIndex: jest.fn().mockResolvedValue(testTurn),
        findActiveTurn: jest.fn().mockResolvedValue(testTurn),
        listByConversation: jest.fn().mockResolvedValue([testTurn]),
        updateStatus: jest.fn().mockResolvedValue(testTurn),
        findPendingOrStalledTurns: jest.fn().mockResolvedValue([]),
      };

      executeTurnUseCase = {
        execute: jest.fn(),
      } as unknown as jest.Mocked<ExecuteConversationTurnUseCase>;

      const captured = createCapturingLogger();
      entries = captured.entries;

      dispatcher = new AiTurnDispatcherService(
        turnRepo,
        executeTurnUseCase,
        captured.structuredLogger,
      );
    });

    it('emits ai.request.accepted on dispatch and ai.request.started + ai.request.completed in detached execution', async () => {
      executeTurnUseCase.execute.mockResolvedValueOnce({
        conversationId: CONV_ID,
        turnId: TURN_ID,
        turnStatus: TurnStatus.COMPLETED,
        assistantMessageId: 'msg-asst-1',
        content: 'Confidencial answer that must never be logged',
        isCanonical: true,
        isGrounded: true,
        outcome: 'SUCCESS',
        sources: [],
        metadata: {},
      });

      await CorrelationContext.run(
        {
          correlationId: 'corr-turn-123',
          requestId: 'req-turn-123',
          ipAddress: null,
          userAgent: null,
          sourceChannel: 'API',
        },
        async () => {
          const dispatchResult = await dispatcher.dispatchTurn({
            tenantId: TENANT_ID,
            userId: USER_ID,
            conversationId: CONV_ID,
            turnId: TURN_ID,
            attemptId: 'msg-asst-1',
            attemptNumber: 1,
            actorContext: { roles: ['DOCTOR'], permissions: ['ai:conversation:turn'] },
          });
          expect(dispatchResult.dispatched).toBe(true);
        },
      );

      // Immediately after dispatchTurn resolves (before setImmediate runs), only ai.request.accepted is emitted
      expect(entries.map((e) => e.event.event)).toEqual(['ai.request.accepted']);
      expect(entries[0]?.event.operation).toBe('conversation.turn.dispatch');
      expect(entries[0]?.event.status).toBe('SUCCESS');
      expect(entries[0]?.event.correlationId).toBe('corr-turn-123');
      expect(entries[0]?.event.requestId).toBe('req-turn-123');

      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.request.accepted',
        'ai.request.started',
        'ai.request.completed',
      ]);

      expect(entries[1]?.event.operation).toBe('conversation.turn.execute');
      expect(entries[1]?.event.correlationId).toBe('corr-turn-123');
      expect(entries[1]?.event.requestId).toBe('req-turn-123');

      expect(entries[2]?.event.operation).toBe('conversation.turn.execute');
      expect(entries[2]?.event.status).toBe('SUCCESS');
      expect(entries[2]?.event.durationMs).toBeGreaterThanOrEqual(0);
      expect(entries[2]?.event.correlationId).toBe('corr-turn-123');

      const serialized = entries.map((e) => e.message).join('\n');
      expect(serialized).not.toContain('Confidencial answer that must never be logged');
    });

    it('emits ai.request.failed once when detached turn execution throws a provider error', async () => {
      executeTurnUseCase.execute.mockRejectedValueOnce(
        new ProviderTimeoutException('Upstream generation timed out'),
      );

      await dispatcher.dispatchTurn({
        tenantId: TENANT_ID,
        userId: USER_ID,
        conversationId: CONV_ID,
        turnId: TURN_ID,
        attemptId: 'msg-asst-2',
        attemptNumber: 1,
        actorContext: { roles: ['DOCTOR'], permissions: ['ai:conversation:turn'] },
      });

      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.request.accepted',
        'ai.request.started',
        'ai.request.failed',
      ]);
      expect(entries[2]?.event.status).toBe('FAILED');
      expect(entries[2]?.event.errorCategory).toBe('PROVIDER_TIMEOUT');
      expect(entries[2]?.event.errorCode).toBe('PROVIDER_TIMEOUT');
    });

    it('emits ai.request.cancelled once when active turn is cancelled via cancelTurn', async () => {
      executeTurnUseCase.execute.mockImplementationOnce(
        async ({ signal }) =>
          new Promise((_, reject) => {
            signal?.addEventListener(
              'abort',
              () => {
                const err = new Error('Turn execution aborted');
                err.name = 'AbortError';
                reject(err);
              },
              { once: true },
            );
          }),
      );

      await dispatcher.dispatchTurn({
        tenantId: TENANT_ID,
        userId: USER_ID,
        conversationId: CONV_ID,
        turnId: TURN_ID,
        attemptId: 'msg-asst-3',
        attemptNumber: 1,
        actorContext: { roles: ['DOCTOR'], permissions: ['ai:conversation:turn'] },
      });

      await new Promise((resolve) => setImmediate(resolve));
      const cancelled = await dispatcher.cancelTurn(TENANT_ID, CONV_ID, TURN_ID);
      expect(cancelled).toBe(true);

      await new Promise((resolve) => setImmediate(resolve));

      expect(entries.map((e) => e.event.event)).toEqual([
        'ai.request.accepted',
        'ai.request.started',
        'ai.request.cancelled',
      ]);
      expect(entries[2]?.event.status).toBe('CANCELLED');
      expect(entries[2]?.event.errorCategory).toBe('CANCELLED');
      expect(entries[2]?.event.durationMs).toBeGreaterThanOrEqual(0);
    });
  });

  describe('Adapter streaming boundary verification', () => {
    it('supports full completion and early client break on MockLLMAdapter.generateStream without HTTP SSE endpoint', async () => {
      const adapter = new MockLLMAdapter();
      const tokens: string[] = [];

      for await (const token of adapter.generateStream('Ping')) {
        tokens.push(token);
      }
      expect(tokens.length).toBeGreaterThan(0);

      const partial: string[] = [];
      for await (const token of adapter.generateStream('Ping')) {
        partial.push(token);
        break;
      }
      expect(partial).toHaveLength(1);
    });
  });
});
