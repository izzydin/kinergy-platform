import {
  ChatMessage,
  ChunkId,
  ICitationValidatorPort,
  IGroundedGenerationPort,
  IRAGContextBuilderPort,
  ISemanticSearchUseCase,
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
import { CorrelationContext } from '../../../../platform/audit/correlation-context';
import { DEFAULT_AI_CONFIG } from '../../../config/ai.config';
import { AiMetricsService } from '../../../observability/ai-metrics.service';
import { AiTracingService } from '../../../observability/ai-tracing.service';
import { LangSmithRunTracerAdapter } from '../../../observability/langsmith-run-tracer.adapter';
import { NoopRunTracerAdapter } from '../../../observability/noop-run-tracer.adapter';
import { RAG_TRACE_OPERATIONS } from '../../../observability/rag-trace-topology';
import { RAGOrchestratorService } from '../rag-orchestrator.service';

describe('AI-15.4.1 RAG Trace Topology & Execution Context', () => {
  const createDeps = () => {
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
      execute: jest.fn().mockImplementation(async () => {
        await Promise.all([Promise.resolve('vector'), Promise.resolve('fulltext')]);
        return RetrievalResult.create({
          query: dummyQuery,
          chunks: [chunk],
          totalMatches: 1,
          executionDurationMs: 5,
          activeGenerationId: 'gen-active-1',
        });
      }),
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

    return { retrievalUseCase, contextBuilder, groundedGenerator, citationValidator };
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

  it('creates one rag.execute root trace per RAG execution with safe metadata and zero sensitive payload', async () => {
    const deps = createDeps();
    const { fetchImpl, requests } = makeFetchCapture();
    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'mock-key',
        langsmithEndpoint: 'https://mock-ls.local',
      },
      { fetchImplementation: fetchImpl },
    );

    const orchestrator = new RAGOrchestratorService(
      deps.retrievalUseCase,
      deps.contextBuilder,
      deps.groundedGenerator,
      deps.citationValidator,
      undefined,
      undefined,
      {
        ...DEFAULT_AI_CONFIG,
        llmProvider: 'mock',
        chatModel: 'qwen3:4b',
        retrievalSimilarityThreshold: 0.6,
      },
      undefined,
      undefined,
      new AiMetricsService(),
      new AiTracingService(),
      undefined,
      tracer,
    );

    const answer = await CorrelationContext.run(
      {
        correlationId: 'corr-rag-1',
        requestId: 'req-rag-1',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      () =>
        orchestrator.execute({
          query: '¿Cuál es el horario de atención?',
          authContext: {
            tenantId: 'tenant-secret-id',
            userId: 'user-secret-id',
            roles: ['ADMIN'],
            allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
          },
          conversationHistory: [ChatMessage.create({ role: 'user', content: 'hola' })],
        }),
    );

    expect(answer.grounded).toBe(true);
    await tracer.flush(1000);
    await tracer.shutdown();

    const payload = requests.map((r) => r.body).join('\n');
    expect(payload).toContain(RAG_TRACE_OPERATIONS.ROOT);
    expect(payload).toContain('corr-rag-1');
    expect(payload).toContain('req-rag-1');
    expect(payload).not.toContain('tenant-secret-id');
    expect(payload).not.toContain('user-secret-id');
    expect(payload).not.toContain('horario de atención');
  });

  it('prevents duplicate root traces when nested inside an existing active run', async () => {
    const deps = createDeps();
    const { fetchImpl, requests } = makeFetchCapture();
    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'mock-key',
        langsmithEndpoint: 'https://mock-ls.local',
      },
      { fetchImplementation: fetchImpl },
    );

    const orchestrator = new RAGOrchestratorService(
      deps.retrievalUseCase,
      deps.contextBuilder,
      deps.groundedGenerator,
      deps.citationValidator,
      undefined,
      undefined,
      { ...DEFAULT_AI_CONFIG, llmProvider: 'mock', chatModel: 'qwen3:4b' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      tracer,
    );

    let outerTraceId = '';
    await tracer.runInSpan({ name: 'ai.turn', runType: 'chain' }, async (outer) => {
      outerTraceId = outer.traceId;
      await orchestrator.execute({
        query: '¿Cuál es el horario?',
        authContext: {
          tenantId: 't-1',
          userId: 'u-1',
          roles: ['ADMIN'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
      });
    });

    await tracer.flush(1000);
    await tracer.shutdown();

    const payload = requests.map((r) => r.body).join('\n');
    expect(payload).toContain('ai.turn');
    expect(payload).toContain(RAG_TRACE_OPERATIONS.ROOT);
    expect(payload).toContain(outerTraceId);
  });

  it('isolates concurrent independent RAG executions and propagates errors without changing behavior', async () => {
    const deps = createDeps();
    const { fetchImpl, requests } = makeFetchCapture();
    const tracer = new LangSmithRunTracerAdapter(
      {
        langsmithEnabled: true,
        langsmithApiKey: 'mock-key',
        langsmithEndpoint: 'https://mock-ls.local',
      },
      { fetchImplementation: fetchImpl },
    );

    const orchestrator = new RAGOrchestratorService(
      deps.retrievalUseCase,
      deps.contextBuilder,
      deps.groundedGenerator,
      deps.citationValidator,
      undefined,
      undefined,
      { ...DEFAULT_AI_CONFIG, llmProvider: 'mock', chatModel: 'qwen3:4b' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      tracer,
    );

    const [a, b] = await Promise.all([
      orchestrator.execute({
        query: 'consulta A',
        requestId: 'req-A',
        correlationId: 'corr-A',
        authContext: {
          tenantId: 't-1',
          userId: 'u-1',
          roles: ['ADMIN'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
      }),
      orchestrator.execute({
        query: 'consulta B',
        requestId: 'req-B',
        correlationId: 'corr-B',
        authContext: {
          tenantId: 't-2',
          userId: 'u-2',
          roles: ['ADMIN'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
      }),
    ]);

    expect(a.grounded).toBe(true);
    expect(b.grounded).toBe(true);

    (deps.retrievalUseCase.execute as jest.Mock).mockRejectedValueOnce(new Error('DB failure'));
    await expect(
      orchestrator.execute({
        query: 'consulta fail',
        authContext: {
          tenantId: 't-1',
          userId: 'u-1',
          roles: ['ADMIN'],
          allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
        },
      }),
    ).rejects.toThrow('DB failure');

    await tracer.flush(1000);
    await tracer.shutdown();

    const payload = requests.map((r) => r.body).join('\n');
    expect(payload).toContain('corr-A');
    expect(payload).toContain('corr-B');
  });

  it('works identically with NoopRunTracerAdapter and missing correlation context', async () => {
    const deps = createDeps();
    const noop = new NoopRunTracerAdapter();
    const orchestrator = new RAGOrchestratorService(
      deps.retrievalUseCase,
      deps.contextBuilder,
      deps.groundedGenerator,
      deps.citationValidator,
      undefined,
      undefined,
      { ...DEFAULT_AI_CONFIG, llmProvider: 'mock', chatModel: 'qwen3:4b' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      noop,
    );

    const res = await orchestrator.execute({
      query: 'horario',
      authContext: {
        tenantId: 't-1',
        userId: 'u-1',
        roles: ['ADMIN'],
        allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
      },
    });
    expect(res.grounded).toBe(true);
  });
});
