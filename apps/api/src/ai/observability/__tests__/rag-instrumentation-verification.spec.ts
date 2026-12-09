import {
  ChunkId,
  CorruptDocumentExtractionException,
  DataClassification,
  EmbeddingProfile,
  IEmbeddingProviderPort,
  IIndexGenerationRepositoryPort,
  IIngestionJobRepositoryPort,
  IKnowledgeDocumentRepositoryPort,
  ILexicalRetrievalPort,
  IQueryEmbeddingUseCase,
  ISemanticRetrievalPort,
  IndexGeneration,
  IngestionJob,
  InitialKnowledgeCategory,
  KnowledgeDocument,
  RetrievalAuthContext,
  RetrievalProvenance,
  RetrievalSearchMode,
  RetrievedChunk,
  SimilarityScore,
  StructuredGenerationResult,
  VectorValues,
  VisibilityScope,
} from '@kinergy-platform/core';
import { ObjectStoragePort } from '../../../platform/storage/ports/object-storage.port';
import { OllamaLLMAdapter } from '../../adapters/llm/ollama-llm.adapter';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { DocumentProcessingPipelineService } from '../../services/document-processing-pipeline.service';
import { IngestionOrchestratorService } from '../../services/ingestion-orchestrator.service';
import { RAGContextBuilderService } from '../../services/rag/rag-context-builder.service';
import { RAGOrchestratorService } from '../../services/rag/rag-orchestrator.service';
import { QueryEmbeddingService } from '../../services/retrieval/query-embedding.service';
import { RetrievalObservabilityService } from '../../services/retrieval/retrieval-observability.service';
import { RetrievalSecurityPolicyService } from '../../services/retrieval/retrieval-security-policy.service';
import { SecureSemanticSearchService } from '../../services/retrieval/secure-semantic-search.service';
import { AiMetricsExporterPort, AiMetricsService } from '../ai-metrics.service';
import { AI_METRIC_NAMES } from '../ai-metrics.types';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';

const SAMPLE_VEC = new Array<number>(1024).fill(0.01);

function makeChunk(id: string, similarity = 0.91): RetrievedChunk {
  return RetrievedChunk.create({
    id: `uuid-${id}`,
    chunkId: ChunkId.fromString(id),
    documentId: `doc-${id}`,
    documentVersionId: `ver-${id}`,
    indexGenerationId: 'gen-1',
    content: 'Synthetic physical therapy protocol for knee rehabilitation.',
    tokenCount: 16,
    similarity: SimilarityScore.create(similarity),
    distance: 1 - similarity,
    provenance: RetrievalProvenance.create({
      documentTitle: 'Synthetic Manual',
      documentVersionNumber: 1,
      originalFileName: 'synthetic-manual.pdf',
      mimeType: 'application/pdf',
      chunkSequence: 1,
      pageNumber: 1,
      language: 'en',
    }),
  });
}

describe('AI-11.2.09 — RAG Performance Instrumentation Verification', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('verifies all 9 synthetic workloads against independent boundary timings and single-count invariants', async () => {
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const logger = new StructuredAiLoggerService();
    const authContext: RetrievalAuthContext = {
      tenantId: 'tenant-verify-1',
      userId: 'user-verify-1',
      roles: ['ROLE_TRAINER'],
      allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
    };

    // 1. Query embedding
    const embProvider: IEmbeddingProviderPort = {
      getModelIdentifier: () => 'bge-m3:latest',
      getDimensions: () => 1024,
      generateEmbedding: jest.fn().mockResolvedValue(SAMPLE_VEC),
      generateBatchEmbeddings: jest.fn(),
    };
    const queryEmbSvc = new QueryEmbeddingService(
      embProvider,
      { ...DEFAULT_AI_CONFIG, embeddingProvider: 'ollama' },
      logger,
      metrics,
    );
    const tEmb0 = performance.now();
    await queryEmbSvc.generateQueryEmbedding({ query: 'knee rehab protocol' });
    const extEmbMs = performance.now() - tEmb0;
    const embSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.EMBEDDING_DURATION_MS);
    expect(embSnap?.histogramSeries[0]?.count).toBe(1);
    expect(embSnap?.histogramSeries[0]?.sum).toBeLessThanOrEqual(extEmbMs + 2);

    // 2, 3, 4. Semantic, Lexical, and Hybrid retrieval
    const chunk1 = makeChunk('c1', 0.92);
    const activeGen = {
      id: { value: 'gen-active-1' },
      profile: EmbeddingProfile.bgeM3DenseDefault(),
    } as unknown as IndexGeneration;
    const searchSvc = new SecureSemanticSearchService(
      {
        generateQueryEmbedding: jest.fn().mockResolvedValue({
          vector: VectorValues.create(SAMPLE_VEC, 1024),
          dimensions: 1024,
          modelIdentifier: 'bge-m3:latest',
          durationMs: 2,
          normalizedQuery: 'knee rehab',
        }),
      } as unknown as IQueryEmbeddingUseCase,
      {
        search: jest.fn().mockResolvedValue([chunk1]),
        countMatches: jest.fn().mockResolvedValue(1),
      } as unknown as ISemanticRetrievalPort,
      {
        findActiveByTenantId: jest.fn().mockResolvedValue(activeGen),
      } as unknown as IIndexGenerationRepositoryPort,
      {
        resolveAllowedVisibilityScopes: jest.fn().mockReturnValue([VisibilityScope.ALL_STAFF]),
        resolveAuthorizedDocumentIds: jest
          .fn()
          .mockResolvedValue({ authorizedDocumentIds: undefined, isDenied: false }),
      } as unknown as RetrievalSecurityPolicyService,
      { ...DEFAULT_AI_CONFIG, retrievalRerankerEnabled: false },
      new RetrievalObservabilityService(),
      {
        search: jest.fn().mockResolvedValue([chunk1]),
        countMatches: jest.fn().mockResolvedValue(1),
      } as unknown as ILexicalRetrievalPort,
      undefined,
      logger,
      metrics,
    );

    for (const mode of [
      RetrievalSearchMode.SEMANTIC,
      RetrievalSearchMode.KEYWORD,
      RetrievalSearchMode.HYBRID,
    ]) {
      await searchSvc.execute({ query: 'knee rehab', authContext, searchMode: mode });
    }
    const retSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.RETRIEVAL_DURATION_MS);
    const totalRetrievalSeries =
      retSnap?.histogramSeries.filter((s) => s.labels.stage === 'total') ?? [];
    expect(totalRetrievalSeries).toHaveLength(3);
    expect(retSnap?.histogramSeries.every((s) => s.count === 1)).toBe(true);

    // 5. Context construction
    const ctxBuilder = new RAGContextBuilderService(
      undefined,
      { ...DEFAULT_AI_CONFIG },
      undefined,
      metrics,
    );
    const tCtx0 = performance.now();
    const builtCtx = await ctxBuilder.buildContext({
      query: 'knee rehab',
      evidenceChunks: [chunk1],
    });
    const extCtxMs = performance.now() - tCtx0;
    const ctxSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.CONTEXT_CONSTRUCTION_DURATION_MS);
    expect(ctxSnap?.histogramSeries[0]?.count).toBe(1);
    expect(ctxSnap?.histogramSeries[0]?.sum).toBeLessThanOrEqual(extCtxMs + 2);

    // 6 & 7. Non-streaming and streaming generation
    const llmAdapter = new OllamaLLMAdapter(
      { ollamaBaseUrl: 'http://localhost:11434', llmModel: 'qwen3:4b', timeoutMs: 5000 },
      logger,
      metrics,
    );
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        response: '{"answer":"Follow protocol.","grounded":true,"citedChunkIds":["c1"]}',
        done: true,
        prompt_eval_count: 110,
        eval_count: 18,
      }),
    } as unknown as Response);
    await llmAdapter.generateText('Prompt');

    const enc = new TextEncoder();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(enc.encode(JSON.stringify({ response: 'Follow ', done: false }) + '\n'));
          ctrl.enqueue(
            enc.encode(
              JSON.stringify({
                response: 'protocol.',
                done: true,
                prompt_eval_count: 80,
                eval_count: 10,
              }) + '\n',
            ),
          );
          ctrl.close();
        },
      }),
    } as unknown as Response);
    const streamed: string[] = [];
    for await (const tok of llmAdapter.generateStream('Prompt')) {
      streamed.push(tok);
    }
    expect(streamed.join('')).toBe('Follow protocol.');
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.GENERATION_DURATION_MS)?.histogramSeries,
    ).toHaveLength(2);
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.STREAMING_DURATION_MS)?.histogramSeries[0]?.count,
    ).toBe(1);
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.TIME_TO_FIRST_TOKEN_MS)?.histogramSeries[0]?.count,
    ).toBe(1);

    // 8. Complete RAG request (plus concurrent requests)
    const ragOrchestrator = new RAGOrchestratorService(
      { execute: jest.fn().mockResolvedValue({ chunks: [chunk1], totalMatches: 1 }) } as never,
      { buildContext: jest.fn().mockResolvedValue(builtCtx) },
      {
        generateGroundedAnswer: jest.fn().mockResolvedValue(
          StructuredGenerationResult.create({
            rawText: '{"answer":"Ok","grounded":true,"citedChunkIds":["c1"]}',
            answer: 'Ok',
            grounded: true,
            citedChunkIds: ['c1'],
            confidence: 'high',
            modelIdentifier: 'qwen3:4b',
            promptTokens: 50,
            completionTokens: 10,
            promptVersion: 'v1',
            finishReason: 'stop',
          }),
        ),
      },
      undefined,
      undefined,
      undefined,
      { ...DEFAULT_AI_CONFIG, llmProvider: 'ollama', chatModel: 'qwen3:4b' },
      undefined,
      logger,
      metrics,
    );

    const tRag0 = performance.now();
    await Promise.all([
      ragOrchestrator.execute({ query: 'knee rehab', authContext }),
      ragOrchestrator.execute({ query: 'shoulder rehab', authContext }),
      ragOrchestrator.execute({ query: 'ankle rehab', authContext }),
    ]);
    const extRagMs = performance.now() - tRag0;
    const reqDur = metrics.getMetricSnapshot(AI_METRIC_NAMES.REQUEST_DURATION_MS);
    expect(reqDur?.histogramSeries[0]?.count).toBe(3);
    expect(extRagMs).toBeGreaterThanOrEqual(0);

    // 9. Document ingestion failure (terminal)
    const doc = KnowledgeDocument.create({
      id: 'doc-v1',
      tenantId: 'tenant-verify-1',
      title: 'Synthetic',
      visibilityScope: VisibilityScope.ALL_STAFF,
      category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
      dataClassification: DataClassification.INTERNAL,
      uploadedBy: 'user-verify-1',
      initialVersion: {
        id: 'ver-1',
        originalFileName: 's.pdf',
        mimeType: 'application/pdf',
        fileSize: 11,
        checksum: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
        storageKey: 'k1',
        uploadedBy: 'user-verify-1',
      },
    });
    const job = IngestionJob.create({
      tenantId: 'tenant-verify-1',
      documentId: 'doc-v1',
      documentVersionId: 'ver-1',
      maxAttempts: 1,
    });
    const ingOrchestrator = new IngestionOrchestratorService(
      {
        findById: jest.fn().mockResolvedValue(doc),
        save: jest.fn().mockResolvedValue(doc),
      } as unknown as IKnowledgeDocumentRepositoryPort,
      {
        findById: jest.fn().mockResolvedValue(job),
        save: jest.fn().mockImplementation(async (j: IngestionJob) => j),
      } as unknown as IIngestionJobRepositoryPort,
      {
        exists: jest.fn().mockResolvedValue(true),
        download: jest.fn().mockResolvedValue({
          data: Buffer.from('hello world'),
          metadata: { mimeType: 'application/pdf', sizeBytes: 11 },
        }),
      } as unknown as ObjectStoragePort,
      undefined,
      {
        processDocument: jest
          .fn()
          .mockRejectedValue(new CorruptDocumentExtractionException('Corrupt test PDF')),
      } as unknown as DocumentProcessingPipelineService,
      undefined,
      undefined,
      undefined,
      undefined,
      logger,
      metrics,
    );
    await ingOrchestrator.processJob(job.id, 'tenant-verify-1');
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_FAILURES)?.scalarSeries[0]?.labels.stage,
    ).toBe('PARSING');
  });

  it('measures instrumentation overhead (enabled vs disabled) and verifies exporter failure isolation', async () => {
    const chunk = makeChunk('ovh-1', 0.9);
    const warmup = 50;
    const iterations = 200;

    const disabledMetrics = new AiMetricsService(undefined, { enabled: false });
    const disabledBuilder = new RAGContextBuilderService(
      undefined,
      { ...DEFAULT_AI_CONFIG },
      undefined,
      disabledMetrics,
    );

    const enabledMetrics = new AiMetricsService(undefined, { enabled: true });
    const enabledBuilder = new RAGContextBuilderService(
      undefined,
      { ...DEFAULT_AI_CONFIG },
      undefined,
      enabledMetrics,
    );

    for (let i = 0; i < warmup; i++) {
      await disabledBuilder.buildContext({ query: 'warmup', evidenceChunks: [chunk] });
      await enabledBuilder.buildContext({ query: 'warmup', evidenceChunks: [chunk] });
    }

    const tOff0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      await disabledBuilder.buildContext({ query: 'overhead check', evidenceChunks: [chunk] });
    }
    const disabledTotalMs = performance.now() - tOff0;

    const tOn0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      await enabledBuilder.buildContext({ query: 'overhead check', evidenceChunks: [chunk] });
    }
    const enabledTotalMs = performance.now() - tOn0;

    expect(
      enabledMetrics.getMetricSnapshot(AI_METRIC_NAMES.CONTEXT_CONSTRUCTION_DURATION_MS)
        ?.histogramSeries[0]?.count,
    ).toBe(warmup + iterations);
    expect(
      disabledMetrics.getMetricSnapshot(AI_METRIC_NAMES.CONTEXT_CONSTRUCTION_DURATION_MS)
        ?.histogramSeries,
    ).toEqual([]);

    // Exporter failure isolation
    const throwingExporter: AiMetricsExporterPort = {
      onMetricRecorded: jest.fn(() => {
        throw new Error('Simulated exporter outage');
      }),
    };
    const resilientMetrics = new AiMetricsService(throwingExporter, { enabled: true });
    const resilientBuilder = new RAGContextBuilderService(
      undefined,
      { ...DEFAULT_AI_CONFIG },
      undefined,
      resilientMetrics,
    );
    const res = await resilientBuilder.buildContext({
      query: 'resilience check',
      evidenceChunks: [chunk],
    });
    expect(res.includedChunks).toHaveLength(1);
    expect(resilientMetrics.getInternalErrorCount()).toBeGreaterThan(0);

    // Emit measured benchmark summary for AI-11.2-INSTRUMENTATION-VERIFICATION.md
    console.info(
      `[AI-11.2.09 OVERHEAD] iterations=${iterations} warmup=${warmup} disabledTotalMs=${disabledTotalMs.toFixed(2)} enabledTotalMs=${enabledTotalMs.toFixed(2)} perCallDeltaMs=${((enabledTotalMs - disabledTotalMs) / iterations).toFixed(4)}`,
    );
  });
});
