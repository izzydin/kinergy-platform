import {
  ChunkId,
  GenerationCancelledException,
  ICitationValidatorPort,
  IGroundedGenerationPort,
  ILLMProviderPort,
  IRAGContextBuilderPort,
  ISemanticSearchUseCase,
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
import { ConversationHistoryManagerService } from '../conversation-history-manager.service';
import { GroundedGenerationService } from '../grounded-generation.service';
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

describe('AI-15.4.5 Generation, Citation Validation, and Final Response Instrumentation', () => {
  const makeContextAndChunk = () => {
    const chunk = RetrievedChunk.create({
      id: 'chunk-uuid-1',
      chunkId: ChunkId.fromString('chunk-1'),
      documentId: 'secret-doc-1',
      documentVersionId: 'ver-1',
      indexGenerationId: 'gen-active-1',
      content: 'Contenido clínico confidencial de prueba.',
      similarity: SimilarityScore.create(0.92),
      distance: 0.08,
      tokenCount: 14,
      metadata: { visibilityScope: VisibilityScope.ALL_STAFF },
      provenance: RetrievalProvenance.create({
        documentTitle: 'Horarios',
        documentVersionNumber: 1,
        originalFileName: 'horarios.pdf',
        mimeType: 'application/pdf',
        chunkSequence: 1,
        pageNumber: 1,
        language: 'es',
      }),
    });

    const evidenceChunk = RAGEvidenceChunk.fromRetrievedChunk(chunk, 1);
    const constructedContext = RAGConstructedContext.create({
      formattedContext: '<evidence>Contenido clínico confidencial de prueba.</evidence>',
      includedChunks: [evidenceChunk],
      excludedChunks: [],
      totalContextTokens: 350,
      evidenceTokens: 100,
      historyTokens: 0,
      systemPromptTokens: 250,
      budgetRemaining: 3000,
      omittedChunkCount: 0,
    });

    return { chunk, evidenceChunk, constructedContext };
  };

  describe('LLM generation (rag.llm.generate)', () => {
    it('records provider, model, config, trustworthy token usage, and duration without prompt/response leakage', async () => {
      const tracer = new RecordingRunTracer();
      const { constructedContext } = makeContextAndChunk();

      const llmProvider: ILLMProviderPort = {
        generateText: jest.fn().mockResolvedValue({
          text: JSON.stringify({
            answer: 'La respuesta generada secreta.',
            grounded: true,
            confidence: 'high',
            citedChunkIds: ['S1'],
          }),
          model: 'qwen3:4b',
          promptTokens: 120,
          completionTokens: 45,
          finishReason: 'stop',
        }),
        generateStream: jest.fn(),
        getModelIdentifier: () => 'qwen3:4b',
        checkHealth: jest.fn().mockResolvedValue({ isHealthy: true }),
      };

      const service = new GroundedGenerationService(
        llmProvider,
        { ...DEFAULT_AI_CONFIG, llmProvider: 'ollama', chatTemperature: 0.2, chatMaxTokens: 512 },
        undefined,
        new AiTracingService(),
        tracer,
      );

      const res = await service.generateGroundedAnswer({
        query: 'Pregunta secreta del usuario',
        constructedContext,
      });

      expect(res.grounded).toBe(true);
      const genSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.LLM_GENERATE);
      expect(genSpan).toBeDefined();
      expect(genSpan?.ended).toBe(true);
      expect(genSpan?.metadata).toMatchObject({
        provider: 'ollama',
        model: 'qwen3:4b',
        model_config: 'temp_0.2_max_512',
      });
      expect(genSpan?.outputs).toMatchObject({
        operation: RAG_TRACE_OPERATIONS.LLM_GENERATE,
        status: 'SUCCESS',
        outcome: 'SUCCESS',
        grounded: true,
        finish_reason: 'stop',
        prompt_tokens: 120,
        completion_tokens: 45,
        total_tokens: 165,
        timeout_status: false,
        cancelled_status: false,
      });
      expect(typeof genSpan?.outputs?.duration_ms).toBe('number');

      const serialized = JSON.stringify(genSpan);
      expect(serialized).not.toContain('Pregunta secreta del usuario');
      expect(serialized).not.toContain('La respuesta generada secreta');
      expect(serialized).not.toContain('Contenido clínico confidencial');
    });

    it('omits token usage fields when provider does not supply trustworthy token counts', async () => {
      const tracer = new RecordingRunTracer();
      const { constructedContext } = makeContextAndChunk();

      const llmProvider: ILLMProviderPort = {
        generateText: jest.fn().mockResolvedValue({
          text: JSON.stringify({
            answer: 'Respuesta sin conteo.',
            grounded: true,
            confidence: 'high',
            citedChunkIds: ['S1'],
          }),
          model: 'qwen3:4b',
          finishReason: 'stop',
        }),
        generateStream: jest.fn(),
        getModelIdentifier: () => 'qwen3:4b',
        checkHealth: jest.fn().mockResolvedValue({ isHealthy: true }),
      };

      const service = new GroundedGenerationService(
        llmProvider,
        DEFAULT_AI_CONFIG,
        undefined,
        new AiTracingService(),
        tracer,
      );

      await service.generateGroundedAnswer({
        query: 'consulta',
        constructedContext,
      });

      const genSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.LLM_GENERATE);
      expect(genSpan?.outputs?.prompt_tokens).toBeUndefined();
      expect(genSpan?.outputs?.completion_tokens).toBeUndefined();
      expect(genSpan?.outputs?.total_tokens).toBeUndefined();
    });

    it('records FAILED, TIMEOUT, and CANCELLED states accurately without leaving spans open', async () => {
      const { constructedContext } = makeContextAndChunk();

      // 1. Provider failure
      const failTracer = new RecordingRunTracer();
      const failProvider: ILLMProviderPort = {
        generateText: jest.fn().mockRejectedValue(new Error('Ollama 500 error')),
        generateStream: jest.fn(),
        getModelIdentifier: () => 'qwen3:4b',
        checkHealth: jest.fn(),
      };
      const failService = new GroundedGenerationService(
        failProvider,
        DEFAULT_AI_CONFIG,
        undefined,
        new AiTracingService(),
        failTracer,
      );
      await expect(
        failService.generateGroundedAnswer({ query: 'q', constructedContext }),
      ).rejects.toThrow('Ollama 500 error');
      const failSpan = failTracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.LLM_GENERATE);
      expect(failSpan?.ended).toBe(true);
      expect(failSpan?.outputs).toMatchObject({
        status: 'FAILED',
        outcome: 'FAILED',
        timeout_status: false,
        cancelled_status: false,
      });

      // 2. Timeout
      const timeoutTracer = new RecordingRunTracer();
      const timeoutProvider: ILLMProviderPort = {
        generateText: jest.fn().mockRejectedValue(new ProviderTimeoutException('timed out')),
        generateStream: jest.fn(),
        getModelIdentifier: () => 'qwen3:4b',
        checkHealth: jest.fn(),
      };
      const timeoutService = new GroundedGenerationService(
        timeoutProvider,
        DEFAULT_AI_CONFIG,
        undefined,
        new AiTracingService(),
        timeoutTracer,
      );
      await expect(
        timeoutService.generateGroundedAnswer({ query: 'q', constructedContext }),
      ).rejects.toThrow(ProviderTimeoutException);
      const timeoutSpan = timeoutTracer.spans.find(
        (s) => s.name === RAG_TRACE_OPERATIONS.LLM_GENERATE,
      );
      expect(timeoutSpan?.ended).toBe(true);
      expect(timeoutSpan?.outputs).toMatchObject({
        status: 'TIMEOUT',
        outcome: 'TIMEOUT',
        timeout_status: true,
        cancelled_status: false,
      });

      // 3. Cancellation
      const cancelTracer = new RecordingRunTracer();
      const abortController = new AbortController();
      abortController.abort();
      const cancelService = new GroundedGenerationService(
        failProvider,
        DEFAULT_AI_CONFIG,
        undefined,
        new AiTracingService(),
        cancelTracer,
      );
      await expect(
        cancelService.generateGroundedAnswer({
          query: 'q',
          constructedContext,
          signal: abortController.signal,
        }),
      ).rejects.toThrow(GenerationCancelledException);
      const cancelSpan = cancelTracer.spans.find(
        (s) => s.name === RAG_TRACE_OPERATIONS.LLM_GENERATE,
      );
      expect(cancelSpan?.ended).toBe(true);
      expect(cancelSpan?.outputs).toMatchObject({
        status: 'CANCELLED',
        outcome: 'CANCELLED',
        timeout_status: false,
        cancelled_status: true,
      });
    });
  });

  describe('Citation validation (rag.citations.validate) and Final response (rag.response.finalize)', () => {
    const createOrchestrator = (opts: {
      tracer?: IAiRunTracerPort;
      citationValidator?: ICitationValidatorPort;
      recordTurnFn?: jest.Mock;
      citedChunkIds?: string[];
    }) => {
      const { chunk, constructedContext } = makeContextAndChunk();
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

      const contextBuilder: IRAGContextBuilderPort = {
        buildContext: jest.fn().mockResolvedValue(constructedContext),
      };

      const groundedGenerator: IGroundedGenerationPort = {
        generateGroundedAnswer: jest.fn().mockResolvedValue(
          StructuredGenerationResult.create({
            rawText: '{"answer":"Respuesta.","grounded":true,"citedChunkIds":["chunk-1"]}',
            answer: 'Respuesta secreta final.',
            grounded: true,
            citedChunkIds: opts.citedChunkIds ?? ['chunk-1'],
            confidence: 'high',
            modelIdentifier: 'qwen3:4b',
            promptTokens: 50,
            completionTokens: 10,
            promptVersion: 'kinergy-rag-v1.0.0',
            finishReason: 'stop',
          }),
        ),
      };

      const citationValidator: ICitationValidatorPort = opts.citationValidator ?? {
        validateResponse: jest.fn().mockReturnValue({
          isGrounded: true,
          adjustedAnswer: 'Respuesta secreta final.',
          verifiedCitations: [{ chunkId: 'chunk-1', documentTitle: 'Horarios' }],
          unverifiedChunkIds: [],
          inconsistencies: [],
          abstentionReason: null,
        }),
      };

      const historyManager = {
        resolveHistory: jest.fn().mockResolvedValue({ boundedHistory: [] }),
        recordTurn: opts.recordTurnFn ?? jest.fn().mockResolvedValue(undefined),
      } as unknown as ConversationHistoryManagerService;

      return new RAGOrchestratorService(
        retrievalUseCase,
        contextBuilder,
        groundedGenerator,
        citationValidator,
        historyManager,
        undefined,
        { ...DEFAULT_AI_CONFIG, llmProvider: 'mock', chatModel: 'qwen3:4b' },
        undefined,
        undefined,
        new AiMetricsService(),
        new AiTracingService(),
        undefined,
        opts.tracer,
      );
    };

    const authContext = {
      tenantId: 'tenant-secret-1',
      userId: 'user-secret-1',
      allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
      roles: ['STAFF'],
    };

    it('records rag.citations.validate and rag.response.finalize under rag.execute without response text', async () => {
      const tracer = new RecordingRunTracer();
      const orchestrator = createOrchestrator({ tracer });

      const answer = await orchestrator.execute({
        query: '¿Cuál es el horario?',
        authContext,
        requestId: 'req-fin-1',
        correlationId: 'corr-fin-1',
      });

      expect(answer.grounded).toBe(true);
      const rootSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.ROOT);
      const citSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.CITATIONS_VALIDATE);
      const finSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RESPONSE_FINALIZE);

      expect(citSpan?.parentRunId).toBe(rootSpan?.runId);
      expect(finSpan?.parentRunId).toBe(rootSpan?.runId);
      expect(citSpan?.ended).toBe(true);
      expect(finSpan?.ended).toBe(true);

      expect(citSpan?.outputs).toMatchObject({
        operation: RAG_TRACE_OPERATIONS.CITATIONS_VALIDATE,
        status: 'SUCCESS',
        outcome: 'SUCCESS',
        citation_validation_strategy: 'request_scoped_evidence_pool',
        citations_checked_count: 1,
        valid_citations_count: 1,
        invalid_citations_count: 0,
        grounded: true,
      });

      expect(finSpan?.outputs).toMatchObject({
        operation: RAG_TRACE_OPERATIONS.RESPONSE_FINALIZE,
        status: 'SUCCESS',
        outcome: 'SUCCESS',
        grounded: true,
        retrieval_count: 1,
        selected_chunks: 1,
        citation_count: 1,
      });
      expect(typeof finSpan?.outputs?.total_duration_ms).toBe('number');

      const serialized = JSON.stringify(tracer.spans);
      expect(serialized).not.toContain('Respuesta secreta final');
      expect(serialized).not.toContain('Contenido clínico confidencial');
    });

    it('records invalid/missing citations as ABSTAINED and handles citation validation failure', async () => {
      const tracer = new RecordingRunTracer();
      const orchestrator = createOrchestrator({
        tracer,
        citedChunkIds: ['chunk-1', 'chunk-fake'],
        citationValidator: {
          validateResponse: jest.fn().mockReturnValue({
            isGrounded: false,
            adjustedAnswer: 'No verificado.',
            verifiedCitations: [],
            unverifiedChunkIds: ['chunk-fake'],
            inconsistencies: ['fabricated'],
            abstentionReason: 'UNVERIFIED_EVIDENCE',
          }),
        },
      });

      const answer = await orchestrator.execute({ query: 'horario', authContext });
      expect(answer.grounded).toBe(false);

      const citSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.CITATIONS_VALIDATE);
      expect(citSpan?.outputs).toMatchObject({
        status: 'ABSTAINED',
        outcome: 'ABSTAINED',
        citations_checked_count: 2,
        valid_citations_count: 0,
        invalid_citations_count: 1,
        grounded: false,
        abstention_reason: 'UNVERIFIED_EVIDENCE',
      });

      const failTracer = new RecordingRunTracer();
      const failOrchestrator = createOrchestrator({
        tracer: failTracer,
        citationValidator: {
          validateResponse: jest.fn().mockImplementation(() => {
            throw new Error('Citation validator crashed');
          }),
        },
      });

      await expect(failOrchestrator.execute({ query: 'horario', authContext })).rejects.toThrow(
        'Citation validator crashed',
      );
      const failCitSpan = failTracer.spans.find(
        (s) => s.name === RAG_TRACE_OPERATIONS.CITATIONS_VALIDATE,
      );
      expect(failCitSpan?.outputs).toMatchObject({ status: 'FAILED', outcome: 'FAILED' });
      expect(failCitSpan?.ended).toBe(true);
    });

    it('distinguishes citation success from final response construction failure', async () => {
      const tracer = new RecordingRunTracer();
      const orchestrator = createOrchestrator({
        tracer,
        recordTurnFn: jest.fn().mockRejectedValue(new Error('History persistence failed')),
      });

      await expect(
        orchestrator.execute({
          query: 'horario',
          authContext,
          conversationId: 'conv-1',
        }),
      ).rejects.toThrow('History persistence failed');

      const citSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.CITATIONS_VALIDATE);
      const finSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.RESPONSE_FINALIZE);
      const rootSpan = tracer.spans.find((s) => s.name === RAG_TRACE_OPERATIONS.ROOT);

      expect(citSpan?.outputs).toMatchObject({ status: 'SUCCESS' });
      expect(finSpan?.outputs).toMatchObject({ status: 'FAILED', outcome: 'FAILED' });
      expect(finSpan?.ended).toBe(true);
      expect(rootSpan?.ended).toBe(true);
    });

    it('works with NoopRunTracerAdapter when disabled', async () => {
      const noop = new NoopRunTracerAdapter();
      const orchestrator = createOrchestrator({ tracer: noop });
      const answer = await orchestrator.execute({ query: 'horario', authContext });
      expect(answer.grounded).toBe(true);
      expect(noop.isEnabled()).toBe(false);
    });
  });

  describe('LangSmithPayloadSanitizer enforcement for AI-15.4.5 fields', () => {
    it('allows safe generation, citation, and response fields while dropping prompts and answers', () => {
      const sanitizer = new LangSmithPayloadSanitizer({
        inputsEnabled: false,
        outputsEnabled: true,
        allowHashedIds: false,
      });

      const sanitized = sanitizer.sanitizeOutputs({
        operation: RAG_TRACE_OPERATIONS.LLM_GENERATE,
        status: 'SUCCESS',
        outcome: 'SUCCESS',
        model_config: 'temp_0.2_max_512',
        prompt_tokens: 100,
        completion_tokens: 25,
        total_tokens: 125,
        timeout_status: false,
        cancelled_status: false,
        citation_validation_strategy: 'request_scoped_evidence_pool',
        citations_checked_count: 2,
        valid_citations_count: 2,
        invalid_citations_count: 0,
        total_duration_ms: 42,
        duration_ms: 30,
        prompt: 'drop me',
        system_prompt: 'drop me',
        response: 'drop me',
        answer: 'drop me',
        chain_of_thought: 'drop me',
        citation_text: 'drop me',
        document_id: 'doc-1',
        tenant_id: 't-1',
      });

      expect(sanitized).toEqual({
        ok: true,
        value: {
          operation: RAG_TRACE_OPERATIONS.LLM_GENERATE,
          status: 'SUCCESS',
          outcome: 'SUCCESS',
          model_config: 'temp_0.2_max_512',
          prompt_tokens: 100,
          completion_tokens: 25,
          total_tokens: 125,
          timeout_status: false,
          cancelled_status: false,
          citation_validation_strategy: 'request_scoped_evidence_pool',
          citations_checked_count: 2,
          valid_citations_count: 2,
          invalid_citations_count: 0,
          total_duration_ms: 42,
          duration_ms: 30,
        },
      });
    });
  });
});
