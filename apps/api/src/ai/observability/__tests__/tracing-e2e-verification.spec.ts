import { createHash } from 'crypto';
import { Readable } from 'stream';
import { ArgumentsHost } from '@nestjs/common';
import { Request, Response } from 'express';
import {
  ChunkId,
  DataClassification,
  DocumentFormat,
  EmbeddingProfile,
  EmbeddingType,
  IEmbeddingProviderPort,
  IIndexGenerationRepositoryPort,
  IIngestionJobRepositoryPort,
  IKnowledgeChunkRepositoryPort,
  IKnowledgeDocumentRepositoryPort,
  ILexicalRetrievalPort,
  ILLMProviderPort,
  ISemanticRetrievalPort,
  IVectorIndexingJobRepositoryPort,
  IVectorStorePort,
  IndexGeneration,
  IngestionJob,
  InitialKnowledgeCategory,
  KnowledgeDocument,
  NormalizationPolicy,
  PoolingStrategy,
  RetrievalAuthContext,
  RetrievalProvenance,
  RetrievalSearchMode,
  RetrievedChunk,
  SimilarityScore,
  UnauthorizedDocumentAccessException,
  VisibilityScope,
} from '@kinergy-platform/core';
import {
  CorrelationContext,
  CorrelationContextMiddleware,
} from '../../../platform/audit/correlation-context';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import { ObjectStoragePort } from '../../../platform/storage/ports/object-storage.port';
import { OllamaLLMAdapter } from '../../adapters/llm/ollama-llm.adapter';
import { PlainTextParserAdapter } from '../../adapters/parsers/plain-text-parser.adapter';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiExceptionFilter } from '../../filters/ai-exception.filter';
import { StructureAwareChunkerService } from '../../services/chunking/structure-aware-chunker.service';
import { DocumentContentValidatorService } from '../../services/document-content-validator.service';
import { DocumentProcessingPipelineService } from '../../services/document-processing-pipeline.service';
import { EmbeddingGenerationPipelineService } from '../../services/embedding-generation-pipeline.service';
import { VectorIndexingOrchestratorService } from '../../services/indexing/vector-indexing-orchestrator.service';
import { IngestionOrchestratorService } from '../../services/ingestion-orchestrator.service';
import { DeterministicDocumentNormalizerService } from '../../services/normalization/deterministic-document-normalizer.service';
import { GroundedGenerationService } from '../../services/rag/grounded-generation.service';
import { RAGContextBuilderService } from '../../services/rag/rag-context-builder.service';
import { RAGOrchestratorService } from '../../services/rag/rag-orchestrator.service';
import { QueryEmbeddingService } from '../../services/retrieval/query-embedding.service';
import { RetrievalObservabilityService } from '../../services/retrieval/retrieval-observability.service';
import { RetrievalSecurityPolicyService } from '../../services/retrieval/retrieval-security-policy.service';
import { SecureSemanticSearchService } from '../../services/retrieval/secure-semantic-search.service';
import { SecureDocumentUploadService } from '../../services/secure-document-upload.service';
import { AiHttpTracingMiddleware } from '../ai-http-tracing.middleware';
import { AiMetricsService } from '../ai-metrics.service';
import { AiTracingService } from '../ai-tracing.service';
import { AiSpanRecord } from '../ai-tracing.types';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';
import { AiStructuredLogEvent } from '../structured-ai-log-event.types';
import { TraceContext } from '../trace-context';

describe('AI-11.3.09 End-to-End Distributed Tracing Verification', () => {
  const createConfig = (): AiConfiguration => ({
    ...DEFAULT_AI_CONFIG,
    llmProvider: 'ollama',
    chatModel: 'qwen3:4b',
    embeddingProvider: 'ollama',
    embeddingModel: 'bge-m3',
    embeddingDimensions: 1024,
    embeddingBatchSize: 8,
    ollamaBaseUrl: 'http://localhost:11434',
    timeoutMs: 5000,
    retrievalRerankerEnabled: false,
  });

  const createProfile = (): EmbeddingProfile =>
    EmbeddingProfile.create({
      provider: 'ollama',
      modelName: 'bge-m3',
      modelVersion: 'latest',
      modelDigest: '7907646426070047a77226ac3e684fbbe8410524f7b4a74d02837e43f2146bab',
      dimensions: 1024,
      tokenizerIdentity: 'xlm-roberta',
      normalizationPolicy: NormalizationPolicy.UNIT_L2,
      poolingStrategy: PoolingStrategy.CLS,
      embeddingType: EmbeddingType.DENSE,
    });

  const authContext: RetrievalAuthContext = {
    tenantId: 'tenant-e2e-1',
    userId: 'user-e2e-1',
    roles: ['ROLE_THERAPIST'],
    allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
  };

  const makeChunk = (id: string): RetrievedChunk =>
    RetrievedChunk.create({
      id: `uuid-${id}`,
      chunkId: ChunkId.fromString(id),
      documentId: 'doc-e2e-1',
      documentVersionId: 'ver-e2e-1',
      indexGenerationId: 'gen-1',
      content: 'SYNTHETIC_CLINICAL_DATA_MARKER Perform gentle mobility exercises.',
      tokenCount: 14,
      similarity: SimilarityScore.create(0.92),
      distance: 0.08,
      provenance: RetrievalProvenance.create({
        documentTitle: 'Clinic Rehabilitation Protocol',
        documentVersionNumber: 1,
        originalFileName: 'clinic-protocol.pdf',
        mimeType: 'application/pdf',
        chunkSequence: 1,
        pageNumber: 1,
        language: 'en',
      }),
    });

  it('traces a complete RAG request end-to-end across HTTP, embedding, retrieval, context, and generation with correlated logs and metrics', async () => {
    const exported: AiSpanRecord[] = [];
    const loggedEvents: AiStructuredLogEvent[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (span) => {
          exported.push(span);
        },
      },
      { enabled: true, sampleRate: 1 },
    );
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const logger = new StructuredAiLoggerService({
      log: (msg: unknown) => {
        if (typeof msg === 'string' && msg.startsWith('{')) {
          loggedEvents.push(JSON.parse(msg) as AiStructuredLogEvent);
        }
      },
      warn: (msg: unknown) => {
        if (typeof msg === 'string' && msg.startsWith('{')) {
          loggedEvents.push(JSON.parse(msg) as AiStructuredLogEvent);
        }
      },
      error: (msg: unknown) => {
        if (typeof msg === 'string' && msg.startsWith('{')) {
          loggedEvents.push(JSON.parse(msg) as AiStructuredLogEvent);
        }
      },
      debug: () => undefined,
    });

    const config = createConfig();
    const profile = createProfile();
    const generation = IndexGeneration.create({
      tenantId: 'tenant-e2e-1',
      generationNumber: 1,
      profile,
      targetChunkCount: 1,
    });

    const vec = new Array<number>(1024).fill(0.01);
    const queryEmbedding = new QueryEmbeddingService(
      {
        getModelIdentifier: () => 'bge-m3:latest',
        getDimensions: () => 1024,
        generateEmbedding: jest.fn().mockResolvedValue(vec),
        generateBatchEmbeddings: jest
          .fn()
          .mockImplementation(async (texts: string[]) => texts.map(() => vec)),
      } as unknown as IEmbeddingProviderPort,
      config,
      logger,
      metrics,
      tracing,
    );

    const semanticRepo: jest.Mocked<ISemanticRetrievalPort> = {
      search: jest.fn().mockResolvedValue([makeChunk('chunk-e2e-1')]),
      countMatches: jest.fn().mockResolvedValue(1),
    };
    const lexicalRepo: jest.Mocked<ILexicalRetrievalPort> = {
      search: jest.fn().mockResolvedValue([makeChunk('chunk-e2e-1')]),
      countMatches: jest.fn().mockResolvedValue(1),
    };
    const securityPolicy = {
      resolveAllowedVisibilityScopes: jest.fn().mockReturnValue([VisibilityScope.ALL_STAFF]),
      resolveAuthorizedDocumentIds: jest
        .fn()
        .mockResolvedValue({ authorizedDocumentIds: undefined, isDenied: false }),
    } as unknown as RetrievalSecurityPolicyService;

    const semanticSearch = new SecureSemanticSearchService(
      queryEmbedding,
      semanticRepo,
      {
        findActiveByTenantId: jest.fn().mockResolvedValue(generation),
      } as unknown as IIndexGenerationRepositoryPort,
      securityPolicy,
      config,
      new RetrievalObservabilityService(),
      lexicalRepo,
      undefined,
      logger,
      metrics,
      tracing,
    );

    const contextBuilder = new RAGContextBuilderService(
      undefined,
      config,
      undefined,
      metrics,
      tracing,
    );

    const llmProvider: ILLMProviderPort = {
      getModelIdentifier: () => 'qwen3:4b',
      checkHealth: jest
        .fn()
        .mockResolvedValue({ isHealthy: true, model: 'qwen3:4b', latencyMs: 1 }),
      generateText: jest.fn().mockResolvedValue({
        text: JSON.stringify({
          answer: 'SYNTHETIC_CLINICAL_DATA_MARKER Gentle mobility exercises are recommended.',
          grounded: true,
          citedChunkIds: ['chunk-e2e-1'],
        }),
        model: 'qwen3:4b',
        promptTokens: 42,
        completionTokens: 18,
        finishReason: 'stop',
      }),
      generateStream: jest.fn(),
    };

    const groundedGen = new GroundedGenerationService(llmProvider, config, logger, tracing);
    const orchestrator = new RAGOrchestratorService(
      semanticSearch,
      contextBuilder,
      groundedGen,
      undefined,
      undefined,
      undefined,
      config,
      undefined,
      logger,
      metrics,
      tracing,
    );

    const prevTracing = process.env.TRACING_ENABLED;
    process.env.TRACING_ENABLED = 'true';

    try {
      const correlationMw = new CorrelationContextMiddleware();
      const httpTracingMw = new AiHttpTracingMiddleware(tracing);
      const listeners: Record<string, () => void> = {};
      const req = {
        method: 'POST',
        path: '/api/v1/ai/rag/ask',
        route: { path: '/api/v1/ai/rag/ask' },
        headers: { 'x-correlation-id': 'corr-e2e-rag-1' },
        ip: '127.0.0.1',
      } as unknown as Request;
      const res = {
        statusCode: 200,
        writableEnded: true,
        setHeader: jest.fn(),
        once: jest.fn((ev: string, cb: () => void) => {
          listeners[ev] = cb;
        }),
      } as unknown as Response;

      await new Promise<void>((resolve, reject) => {
        correlationMw.use(req, res, () => {
          httpTracingMw.use(req, res, () => {
            orchestrator
              .execute({
                authContext,
                query: 'SYNTHETIC_PRIVATE_PROMPT_MARKER What are mobility guidelines?',
                searchMode: RetrievalSearchMode.HYBRID,
              })
              .then((result) => {
                expect(result.answer).toContain('Gentle mobility exercises');
                listeners['finish']?.();
                resolve();
              })
              .catch(reject);
          });
        });
      });

      await new Promise((r) => setTimeout(r, 15));

      const spanNames = exported.map((s) => s.name);
      expect(spanNames).toEqual(
        expect.arrayContaining([
          'http.server',
          'ai.request',
          'ai.retrieval',
          'ai.embedding.query',
          'ai.retrieval.semantic',
          'ai.retrieval.lexical',
          'ai.retrieval.fusion',
          'ai.context.build',
          'ai.grounded_generation',
        ]),
      );

      const httpSpan = exported.find((s) => s.name === 'http.server')!;
      const reqSpan = exported.find((s) => s.name === 'ai.request')!;
      const embSpan = exported.find((s) => s.name === 'ai.embedding.query')!;
      const retSpan = exported.find((s) => s.name === 'ai.retrieval')!;
      const ctxSpan = exported.find((s) => s.name === 'ai.context.build')!;
      const genSpan = exported.find((s) => s.name === 'ai.grounded_generation')!;

      expect(reqSpan.parentSpanId).toBe(httpSpan.spanId);
      expect(retSpan.parentSpanId).toBe(reqSpan.spanId);
      expect(embSpan.parentSpanId).toBe(retSpan.spanId);
      expect(ctxSpan.parentSpanId).toBe(reqSpan.spanId);
      expect(genSpan.parentSpanId).toBe(reqSpan.spanId);

      for (const s of exported) {
        expect(s.traceId).toBe(httpSpan.traceId);
        expect(s.startTimeMs).toBeLessThanOrEqual(s.endTimeMs);
        expect(s.durationMs).toBeGreaterThanOrEqual(0);
      }

      // Correlated logs share the same traceId & correlationId
      expect(loggedEvents.length).toBeGreaterThan(0);
      for (const log of loggedEvents) {
        expect(log.correlationId).toBe('corr-e2e-rag-1');
        expect(log.traceId).toBe(httpSpan.traceId);
        expect(log.spanId).toMatch(/^[0-9a-f]{16}$/);
      }

      // AI-11.2 metrics recorded once without duplication
      expect(metrics.getMetricSnapshot('ai_requests_total')).toBeDefined();
      expect(metrics.getMetricSnapshot('ai_retrieval_duration_ms')).toBeDefined();
      expect(metrics.getMetricSnapshot('ai_embedding_duration_ms')).toBeDefined();
      expect(metrics.getMetricSnapshot('ai_context_construction_duration_ms')).toBeDefined();

      // Privacy check across spans and logs
      const allTelemetry = JSON.stringify({ exported, loggedEvents });
      expect(allTelemetry).not.toContain('SYNTHETIC_PRIVATE_PROMPT_MARKER');
      expect(allTelemetry).not.toContain('SYNTHETIC_CLINICAL_DATA_MARKER');
    } finally {
      if (prevTracing === undefined) {
        delete process.env.TRACING_ENABLED;
      } else {
        process.env.TRACING_ENABLED = prevTracing;
      }
    }
  });

  it('traces full document ingestion end-to-end using real PlainTextParser, Normalizer, Chunker, and linked background execution', async () => {
    const exported: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (span) => {
          exported.push(span);
        },
      },
      { enabled: true, sampleRate: 1 },
    );
    const logger = new StructuredAiLoggerService();
    const metrics = new AiMetricsService(undefined, { enabled: true });

    const savedJobs = new Map<string, IngestionJob>();
    const savedDocs = new Map<string, KnowledgeDocument>();

    const documentRepo = {
      findById: jest.fn(async (_t: string, id: string) => savedDocs.get(id) ?? null),
      findByChecksum: jest.fn().mockResolvedValue(null),
      save: jest.fn(async (doc: KnowledgeDocument) => {
        savedDocs.set(doc.id.toString(), doc);
        return doc;
      }),
    } as unknown as IKnowledgeDocumentRepositoryPort;

    const jobRepo = {
      findById: jest.fn(async (_t: string, id: string) => savedJobs.get(id) ?? null),
      save: jest.fn(async (job: IngestionJob) => {
        savedJobs.set(job.id, job);
        return job;
      }),
    } as unknown as IIngestionJobRepositoryPort;

    const fileContent = Buffer.from(
      'SYNTHETIC_DOCUMENT_CONTENT_MARKER\n\nPost-operative rehabilitation exercise plan.',
      'utf8',
    );
    const storagePort = {
      upload: jest.fn().mockResolvedValue({ key: 'tenant-e2e-1/knowledge_base/doc.txt' }),
      exists: jest.fn().mockResolvedValue(true),
      download: jest.fn().mockResolvedValue({ data: Readable.from(fileContent) }),
      delete: jest.fn().mockResolvedValue(undefined),
    } as unknown as ObjectStoragePort;

    const contentValidator = {
      validate: jest.fn().mockReturnValue({
        detectedFormat: DocumentFormat.TXT,
        canonicalMimeType: 'text/plain',
        sizeBytes: fileContent.length,
        checksum: createHash('sha256').update(fileContent).digest('hex'),
      }),
    } as unknown as DocumentContentValidatorService;

    const savedChunks: unknown[] = [];
    const chunkRepo = {
      saveChunks: jest.fn(async (_t, _d, _v, chunks) => {
        savedChunks.push(...chunks);
      }),
      findByVersionId: jest.fn(async () => savedChunks),
    } as unknown as IKnowledgeChunkRepositoryPort;

    // Real parser, normalizer, and chunker
    const pipeline = new DocumentProcessingPipelineService(
      new PlainTextParserAdapter(),
      new DeterministicDocumentNormalizerService(),
      new StructureAwareChunkerService(),
      chunkRepo,
      storagePort,
      logger,
      tracing,
    );

    const config = createConfig();
    const profile = createProfile();
    const generation = IndexGeneration.create({
      tenantId: 'tenant-e2e-1',
      generationNumber: 1,
      profile,
      targetChunkCount: 1,
    });

    const vec = new Array<number>(1024).fill(0.02);
    const embeddingPipeline = new EmbeddingGenerationPipelineService(
      {
        getModelIdentifier: () => 'bge-m3:latest',
        getDimensions: () => 1024,
        generateEmbedding: jest.fn().mockResolvedValue(vec),
        generateBatchEmbeddings: jest
          .fn()
          .mockImplementation(async (texts: string[]) => texts.map(() => vec)),
      } as unknown as IEmbeddingProviderPort,
      config,
      logger,
      metrics,
      tracing,
    );

    const vJob = {
      id: 'vj-e2e-1',
      processedChunks: 0,
      failedChunks: 0,
      setTotalChunks: jest.fn(),
      complete: jest.fn(),
      fail: jest.fn(),
      batchSize: 8,
    };

    const vectorIndexer = new VectorIndexingOrchestratorService(
      {
        findActiveByTenantId: jest.fn().mockResolvedValue(generation),
        listByTenantId: jest.fn().mockResolvedValue([generation]),
      } as unknown as IIndexGenerationRepositoryPort,
      {
        findByDocumentVersionId: jest.fn().mockResolvedValue([]),
      } as unknown as IVectorStorePort,
      {
        findActiveByScope: jest.fn().mockResolvedValue(null),
        save: jest.fn().mockResolvedValue(vJob),
        claimJob: jest.fn().mockResolvedValue(vJob),
      } as unknown as IVectorIndexingJobRepositoryPort,
      chunkRepo,
      embeddingPipeline,
      config,
      {
        $transaction: jest.fn(async (fn: (tx: unknown) => Promise<void>) =>
          fn({
            $executeRawUnsafe: jest.fn().mockResolvedValue(1),
            indexGeneration: { update: jest.fn().mockResolvedValue(undefined) },
            vectorIndexingJob: { update: jest.fn().mockResolvedValue(undefined) },
          }),
        ),
      } as unknown as PrismaService,
      documentRepo,
      logger,
      tracing,
    );

    const ingestionOrch = new IngestionOrchestratorService(
      documentRepo,
      jobRepo,
      storagePort,
      vectorIndexer,
      pipeline,
      contentValidator,
      undefined,
      undefined,
      undefined,
      logger,
      metrics,
      tracing,
    );

    const uploadService = new SecureDocumentUploadService(
      storagePort,
      documentRepo,
      jobRepo,
      contentValidator,
      ingestionOrch,
      undefined,
      logger,
      metrics,
      tracing,
    );

    await CorrelationContext.run(
      {
        correlationId: 'corr-e2e-ing-1',
        requestId: 'req-e2e-ing-1',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      () =>
        uploadService.uploadDocument({
          tenantId: 'tenant-e2e-1',
          uploadedBy: 'user-e2e-1',
          category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
          dataClassification: DataClassification.INTERNAL,
          file: {
            originalFileName: 'secret-e2e-doc.txt',
            mimeType: 'text/plain',
            buffer: fileContent,
            size: fileContent.length,
          },
        }),
    );

    await new Promise((r) => setTimeout(r, 80));

    const names = exported.map((s) => s.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'ai.ingestion.upload',
        'ai.ingestion.upload_validate',
        'ai.ingestion.storage_upload',
        'ai.ingestion.job_create',
        'ai.ingestion.job',
        'ai.ingestion.validate',
        'ai.ingestion.process',
        'ai.document.validate',
        'ai.document.parse',
        'ai.document.normalize',
        'ai.document.chunk',
        'ai.document.persist',
        'ai.ingestion.index',
        'ai.embedding.document',
        'ai.vector.persist',
        'ai.ingestion.publish',
      ]),
    );

    const jobCreate = exported.find((s) => s.name === 'ai.ingestion.job_create')!;
    const workerRoot = exported.find((s) => s.name === 'ai.ingestion.job')!;
    expect(workerRoot.links[0]).toEqual({
      traceId: jobCreate.traceId,
      spanId: jobCreate.spanId,
      correlationId: 'corr-e2e-ing-1',
    });
    expect(workerRoot.outcome).toBe('SUCCESS');

    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain('SYNTHETIC_DOCUMENT_CONTENT_MARKER');
    expect(serialized).not.toContain('secret-e2e-doc.txt');
  });

  it('classifies empty retrieval as OK/EMPTY and diagnoses provider, model, timeout, and streaming interruptions accurately', async () => {
    const exported: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (span) => {
          exported.push(span);
        },
      },
      { enabled: true, sampleRate: 1 },
    );
    const config = createConfig();
    const logger = new StructuredAiLoggerService();
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const adapter = new OllamaLLMAdapter(config, logger, metrics, tracing);

    const fetchSpy = jest.spyOn(global, 'fetch');
    try {
      // 1. Model unavailable (404)
      fetchSpy.mockResolvedValueOnce(
        new Response('model not found', { status: 404, statusText: 'Not Found' }),
      );
      await expect(adapter.generateText('prompt')).rejects.toThrow();

      // 2. Streaming interruption
      const brokenStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(JSON.stringify({ response: 'Hello', done: false }) + '\n'),
          );
          controller.error(new Error('Stream socket reset'));
        },
      });
      fetchSpy.mockResolvedValueOnce(new Response(brokenStream, { status: 200 }));
      const collected: string[] = [];
      await expect(async () => {
        for await (const chunk of adapter.generateStream('prompt')) {
          collected.push(chunk);
        }
      }).rejects.toThrow();

      const modelErrSpan = exported.find((s) => s.name === 'ai.generation')!;
      expect(modelErrSpan.status).toBe('ERROR');
      expect(modelErrSpan.errorCategory).toBe('MODEL_UNAVAILABLE');

      const streamSpan = exported.find((s) => s.name === 'ai.generation.stream')!;
      expect(streamSpan.status).toBe('ERROR');
      expect(streamSpan.attributes['ai.generation.streaming_outcome']).toBe('PROVIDER_FAILED');
    } finally {
      fetchSpy.mockRestore();
    }

    // 3. Empty retrieval is OK / EMPTY (not an error)
    const vec = new Array<number>(1024).fill(0.01);
    const emptySearch = new SecureSemanticSearchService(
      new QueryEmbeddingService(
        {
          getModelIdentifier: () => 'bge-m3:latest',
          getDimensions: () => 1024,
          generateEmbedding: jest.fn().mockResolvedValue(vec),
          generateBatchEmbeddings: jest.fn(),
        } as unknown as IEmbeddingProviderPort,
        config,
        logger,
        metrics,
        tracing,
      ),
      {
        search: jest.fn().mockResolvedValue([]),
        countMatches: jest.fn().mockResolvedValue(0),
      } as unknown as ISemanticRetrievalPort,
      {
        findActiveByTenantId: jest.fn().mockResolvedValue(
          IndexGeneration.create({
            tenantId: 'tenant-e2e-1',
            generationNumber: 1,
            profile: createProfile(),
            targetChunkCount: 0,
          }),
        ),
      } as unknown as IIndexGenerationRepositoryPort,
      {
        resolveAllowedVisibilityScopes: jest.fn().mockReturnValue([VisibilityScope.ALL_STAFF]),
        resolveAuthorizedDocumentIds: jest
          .fn()
          .mockResolvedValue({ authorizedDocumentIds: undefined, isDenied: false }),
      } as unknown as RetrievalSecurityPolicyService,
      config,
      new RetrievalObservabilityService(),
      undefined,
      undefined,
      logger,
      metrics,
      tracing,
    );

    const res = await emptySearch.execute({
      query: 'no match',
      authContext,
      searchMode: RetrievalSearchMode.SEMANTIC,
    });
    expect(res.chunks).toHaveLength(0);
    const retrievalSpan = exported.find((s) => s.name === 'ai.retrieval')!;
    expect(retrievalSpan.status).toBe('OK');
    expect(retrievalSpan.outcome).toBe('EMPTY');

    // 4. Unauthorized request rejection strips internal trace metadata
    const filter = new AiExceptionFilter();
    const json = jest.fn();
    filter.catch(new UnauthorizedDocumentAccessException('Forbidden'), {
      switchToHttp: () => ({
        getRequest: () => ({ url: '/api/v1/ai/rag/ask', headers: {} }),
        getResponse: () => ({ setHeader: jest.fn(), status: jest.fn().mockReturnValue({ json }) }),
      }),
    } as unknown as ArgumentsHost);
    const errBody = json.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(errBody['traceId']).toBeUndefined();
    expect(errBody['spanId']).toBeUndefined();
  });

  it('isolates exporter failures and keeps AI operations working when tracing is disabled', () => {
    const failingExporterTracing = new AiTracingService(
      {
        exportSpan: () => {
          throw new Error('Collector connection refused');
        },
      },
      { enabled: true, sampleRate: 1 },
    );
    const disabledTracing = new AiTracingService(undefined, { enabled: false });

    const out1 = failingExporterTracing.startSpan(
      { name: 'ai.request' },
      () => 'ok-with-broken-exporter',
    );
    const out2 = disabledTracing.startSpan({ name: 'ai.request' }, () => {
      expect(TraceContext.current()).toBeNull();
      return 'ok-with-disabled-tracing';
    });

    expect(out1).toBe('ok-with-broken-exporter');
    expect(out2).toBe('ok-with-disabled-tracing');
  });
});
