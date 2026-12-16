import { Readable } from 'stream';
import {
  ChunkId,
  CorruptDocumentExtractionException,
  DataClassification,
  DocumentFormat,
  EmbeddingProfile,
  EmbeddingProviderUnavailableException,
  EmbeddingType,
  IEmbeddingProviderPort,
  IIndexGenerationRepositoryPort,
  IIngestionJobRepositoryPort,
  IKnowledgeDocumentRepositoryPort,
  ILLMProviderPort,
  ISemanticRetrievalPort,
  IndexGeneration,
  IngestionJob,
  IngestionStatus,
  InitialKnowledgeCategory,
  KnowledgeApprovalStatus,
  KnowledgeDocument,
  NormalizationPolicy,
  PoolingStrategy,
  ProviderTimeoutException,
  RetrievalAuthContext,
  RetrievalProvenance,
  RetrievalSearchMode,
  RetrievedChunk,
  SimilarityScore,
  VisibilityScope,
} from '@kinergy-platform/core';
import { CorrelationContext } from '../../../platform/audit/correlation-context';
import { ObjectStoragePort } from '../../../platform/storage/ports/object-storage.port';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiHealthService } from '../../services/ai-health.service';
import { DocumentContentValidatorService } from '../../services/document-content-validator.service';
import { DocumentProcessingPipelineService } from '../../services/document-processing-pipeline.service';
import { IngestionOrchestratorService } from '../../services/ingestion-orchestrator.service';
import { GroundedGenerationService } from '../../services/rag/grounded-generation.service';
import { RAGContextBuilderService } from '../../services/rag/rag-context-builder.service';
import { RAGOrchestratorService } from '../../services/rag/rag-orchestrator.service';
import { QueryEmbeddingService } from '../../services/retrieval/query-embedding.service';
import { RetrievalObservabilityService } from '../../services/retrieval/retrieval-observability.service';
import { RetrievalSecurityPolicyService } from '../../services/retrieval/retrieval-security-policy.service';
import { SecureSemanticSearchService } from '../../services/retrieval/secure-semantic-search.service';
import { SecureDocumentUploadService } from '../../services/secure-document-upload.service';
import { AiMetricsExporterPort, AiMetricsService } from '../ai-metrics.service';
import { AI_METRIC_NAMES } from '../ai-metrics.types';
import { AiTracingService } from '../ai-tracing.service';
import { AiSpanRecord, AiTraceExporterPort } from '../ai-tracing.types';
import { IProviderHealthCheckerPort } from '../provider-health.types';
import { IResourceTelemetryPort } from '../resource-health.types';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';
import { AiStructuredLogEvent } from '../structured-ai-log-event.types';

const SYNTHETIC_TENANT_A = 'tenant-syn-ops-a';
const SYNTHETIC_TENANT_B = 'tenant-syn-ops-b';
const SYNTHETIC_USER_A = 'user-syn-admin-a';
const SYNTHETIC_DOC_ID = '00000000-0000-4000-8000-000000001111';
const SYNTHETIC_CHUNK_ID = '00000000-0000-4000-8000-000000002222';
const SYNTHETIC_VEC = new Array<number>(1024).fill(0.02);

function createSyntheticConfig(): AiConfiguration {
  return {
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    llmProvider: 'ollama',
    chatModel: 'qwen3:4b',
    embeddingProvider: 'ollama',
    embeddingModel: 'bge-m3:latest',
    embeddingDimensions: 1024,
    retrievalRerankerEnabled: false,
    healthCheckEnabled: false,
  };
}

function createSyntheticAuthContext(tenantId = SYNTHETIC_TENANT_A): RetrievalAuthContext {
  return {
    tenantId,
    userId: SYNTHETIC_USER_A,
    roles: ['admin'],
    allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
  };
}

function createSyntheticChunk(): RetrievedChunk {
  return RetrievedChunk.create({
    id: SYNTHETIC_CHUNK_ID,
    chunkId: ChunkId.fromString(SYNTHETIC_CHUNK_ID),
    documentId: SYNTHETIC_DOC_ID,
    documentVersionId: '00000000-0000-4000-8000-000000003333',
    indexGenerationId: '00000000-0000-4000-8000-000000004444',
    content: 'Synthetic facility policy: reception desk operates 07:00 to 21:00 Monday to Friday.',
    tokenCount: 16,
    similarity: SimilarityScore.create(0.92),
    distance: 0.08,
    provenance: RetrievalProvenance.create({
      documentTitle: 'Synthetic Facility Operating Hours',
      documentVersionNumber: 1,
      originalFileName: 'facility-hours.md',
      mimeType: 'text/markdown',
      chunkSequence: 1,
      pageNumber: 1,
      language: 'en',
    }),
  });
}

function createActiveGenerationRepo(tenantId = SYNTHETIC_TENANT_A): IIndexGenerationRepositoryPort {
  const profile = EmbeddingProfile.create({
    provider: 'ollama',
    modelName: 'bge-m3',
    modelVersion: 'latest',
    modelDigest: 'sha256:synthetic-bge-m3',
    dimensions: 1024,
    tokenizerIdentity: 'xlm-roberta',
    normalizationPolicy: NormalizationPolicy.UNIT_L2,
    poolingStrategy: PoolingStrategy.CLS,
    embeddingType: EmbeddingType.DENSE,
  });
  const gen = IndexGeneration.create({
    tenantId,
    generationNumber: 1,
    profile,
  });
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

describe('AI-11.11.2 — Controlled Synthetic Observability Verification', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function createObservabilityHarness() {
    const spans: AiSpanRecord[] = [];
    const logs: AiStructuredLogEvent[] = [];
    const exporter: AiTraceExporterPort = {
      exportSpan: (span) => {
        spans.push(span);
      },
    };
    const tracing = new AiTracingService(exporter, {
      enabled: true,
      sampleRate: 1,
      serviceName: 'kinergy-api-verify',
      environment: 'test',
    });
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const logger = new StructuredAiLoggerService();
    const originalEmit = logger.emit.bind(logger);
    jest.spyOn(logger, 'emit').mockImplementation((input) => {
      const ev = originalEmit(input);
      if (ev) logs.push(ev);
      return ev;
    });

    return { spans, logs, tracing, metrics, logger };
  }

  function buildRagStack(params: {
    embeddingProvider: IEmbeddingProviderPort;
    semanticRepo: ISemanticRetrievalPort;
    llmProvider: ILLMProviderPort;
    harness: ReturnType<typeof createObservabilityHarness>;
  }) {
    const config = createSyntheticConfig();
    const { tracing, metrics, logger } = params.harness;
    const queryEmbedding = new QueryEmbeddingService(
      params.embeddingProvider,
      config,
      logger,
      metrics,
      tracing,
    );
    const syntheticDoc = KnowledgeDocument.create({
      id: SYNTHETIC_DOC_ID,
      tenantId: SYNTHETIC_TENANT_A,
      title: 'Synthetic Facility Operating Hours',
      visibilityScope: VisibilityScope.ALL_STAFF,
      category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
      dataClassification: DataClassification.INTERNAL,
      approvalStatus: KnowledgeApprovalStatus.APPROVED_FOR_RAG,
      uploadedBy: SYNTHETIC_USER_A,
      initialVersion: {
        originalFileName: 'facility-hours.md',
        mimeType: 'text/markdown',
        fileSize: 64,
        checksum: 'a'.repeat(64),
        storageKey: 'syn/facility-hours.md',
        uploadedBy: SYNTHETIC_USER_A,
      },
    });
    const mockDocRepo = {
      findById: jest.fn().mockResolvedValue(syntheticDoc),
    } as unknown as IKnowledgeDocumentRepositoryPort;
    const searchService = new SecureSemanticSearchService(
      queryEmbedding,
      params.semanticRepo,
      createActiveGenerationRepo(),
      new RetrievalSecurityPolicyService(mockDocRepo),
      config,
      new RetrievalObservabilityService(),
      undefined,
      undefined,
      logger,
      metrics,
      tracing,
    );
    const contextBuilder = new RAGContextBuilderService(
      undefined,
      config,
      mockDocRepo,
      metrics,
      tracing,
    );
    const groundedGen = new GroundedGenerationService(params.llmProvider, config, logger, tracing);
    const orchestrator = new RAGOrchestratorService(
      searchService,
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
    return { orchestrator };
  }

  it('Scenario 1: Successful AI request emits end-to-end metrics, correlated logs, and parent-child spans', async () => {
    const harness = createObservabilityHarness();
    const validResponse = {
      answer: 'The reception desk operates 07:00 to 21:00 Monday to Friday.',
      grounded: true,
      citedChunkIds: ['S1'],
      abstentionReason: null,
      confidence: 'high',
    };

    const { orchestrator } = buildRagStack({
      harness,
      embeddingProvider: {
        getModelIdentifier: () => 'bge-m3:latest',
        getDimensions: () => 1024,
        generateEmbedding: jest.fn().mockResolvedValue(SYNTHETIC_VEC),
        generateBatchEmbeddings: jest.fn(),
      },
      semanticRepo: {
        search: jest.fn().mockResolvedValue([createSyntheticChunk()]),
        countMatches: jest.fn().mockResolvedValue(1),
      } as unknown as ISemanticRetrievalPort,
      llmProvider: {
        getModelIdentifier: () => 'qwen3:4b',
        generateText: jest.fn().mockResolvedValue({
          text: JSON.stringify(validResponse),
          promptTokens: 20,
          completionTokens: 15,
          modelIdentifier: 'qwen3:4b',
          finishReason: 'stop',
        }),
        streamText: jest.fn(),
        isAvailable: jest.fn().mockResolvedValue(true),
      } as unknown as ILLMProviderPort,
    });

    const result = await CorrelationContext.run(
      {
        correlationId: 'corr-syn-1',
        requestId: 'req-syn-1',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      () =>
        orchestrator.execute({
          query: 'What are the synthetic facility operating hours?',
          authContext: createSyntheticAuthContext(),
          searchMode: RetrievalSearchMode.SEMANTIC,
          topK: 5,
          minSimilarity: 0.6,
        }),
    );

    expect(result.grounded).toBe(true);
    expect(
      harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_TOTAL)?.scalarSeries.length,
    ).toBeGreaterThan(0);
    expect(
      harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.EMBEDDING_DURATION_MS)?.histogramSeries[0]
        ?.count,
    ).toBe(1);
    expect(
      harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.RETRIEVAL_DURATION_MS)?.histogramSeries
        .length,
    ).toBeGreaterThan(0);
    expect(
      harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.CONTEXT_CONSTRUCTION_DURATION_MS)
        ?.histogramSeries[0]?.count,
    ).toBe(1);

    const traceIds = new Set(harness.spans.map((s) => s.traceId));
    expect(traceIds.size).toBe(1);
    expect(harness.logs.every((l) => l.correlationId === 'corr-syn-1')).toBe(true);
    expect(JSON.stringify(harness.logs)).not.toContain('reception desk operates');
  });

  it('Scenario 2: Empty retrieval abstains cleanly without counting as system failure', async () => {
    const harness = createObservabilityHarness();
    const llmMock = jest.fn();
    const { orchestrator } = buildRagStack({
      harness,
      embeddingProvider: {
        getModelIdentifier: () => 'bge-m3:latest',
        getDimensions: () => 1024,
        generateEmbedding: jest.fn().mockResolvedValue(SYNTHETIC_VEC),
        generateBatchEmbeddings: jest.fn(),
      },
      semanticRepo: {
        search: jest.fn().mockResolvedValue([]),
        countMatches: jest.fn().mockResolvedValue(0),
      } as unknown as ISemanticRetrievalPort,
      llmProvider: {
        getModelIdentifier: () => 'qwen3:4b',
        generateText: llmMock,
        streamText: jest.fn(),
        isAvailable: jest.fn().mockResolvedValue(true),
      } as unknown as ILLMProviderPort,
    });

    const result = await orchestrator.execute({
      query: 'nonexistent_facility_locker_code_999',
      authContext: createSyntheticAuthContext(),
      searchMode: RetrievalSearchMode.SEMANTIC,
    });

    expect(result.grounded).toBe(false);
    expect(llmMock).not.toHaveBeenCalled();
    expect(
      harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL)?.scalarSeries,
    ).toEqual([]);
    const retrievedSnap = harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.RETRIEVED_CHUNKS);
    expect(retrievedSnap?.histogramSeries.some((s) => s.labels.is_empty === 'true')).toBe(true);
  });

  it('Scenario 3: Controlled embedding failure records failure metrics, error log, and ERROR span', async () => {
    const harness = createObservabilityHarness();
    const { orchestrator } = buildRagStack({
      harness,
      embeddingProvider: {
        getModelIdentifier: () => 'bge-m3:latest',
        getDimensions: () => 1024,
        generateEmbedding: jest
          .fn()
          .mockRejectedValue(new EmbeddingProviderUnavailableException('Synthetic embedding down')),
        generateBatchEmbeddings: jest.fn(),
      },
      semanticRepo: { search: jest.fn() } as unknown as ISemanticRetrievalPort,
      llmProvider: {
        getModelIdentifier: () => 'qwen3:4b',
        generateText: jest.fn(),
        streamText: jest.fn(),
        isAvailable: jest.fn(),
      } as unknown as ILLMProviderPort,
    });

    await expect(
      orchestrator.execute({
        query: 'facility hours',
        authContext: createSyntheticAuthContext(),
      }),
    ).rejects.toThrow();

    expect(
      harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL)?.scalarSeries.length,
    ).toBeGreaterThan(0);
    expect(harness.logs.some((l) => l.event === 'ai.embedding.failed' && l.level === 'ERROR')).toBe(
      true,
    );
    expect(harness.spans.some((s) => s.name === 'ai.embedding.query' && s.status === 'ERROR')).toBe(
      true,
    );
  });

  it('Scenario 4: Controlled retrieval failure records failure metrics and ERROR span', async () => {
    const harness = createObservabilityHarness();
    const { orchestrator } = buildRagStack({
      harness,
      embeddingProvider: {
        getModelIdentifier: () => 'bge-m3:latest',
        getDimensions: () => 1024,
        generateEmbedding: jest.fn().mockResolvedValue(SYNTHETIC_VEC),
        generateBatchEmbeddings: jest.fn(),
      },
      semanticRepo: {
        search: jest.fn().mockRejectedValue(new Error('Synthetic pgvector query error')),
      } as unknown as ISemanticRetrievalPort,
      llmProvider: {
        getModelIdentifier: () => 'qwen3:4b',
        generateText: jest.fn(),
        streamText: jest.fn(),
        isAvailable: jest.fn(),
      } as unknown as ILLMProviderPort,
    });

    await expect(
      orchestrator.execute({
        query: 'facility hours',
        authContext: createSyntheticAuthContext(),
      }),
    ).rejects.toThrow();

    expect(
      harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL)?.scalarSeries.length,
    ).toBeGreaterThan(0);
    expect(harness.spans.some((s) => s.status === 'ERROR' && s.outcome === 'FAILED')).toBe(true);
  });

  it('Scenario 5: Controlled generation timeout records PROVIDER_TIMEOUT failure telemetry', async () => {
    const harness = createObservabilityHarness();
    const { orchestrator } = buildRagStack({
      harness,
      embeddingProvider: {
        getModelIdentifier: () => 'bge-m3:latest',
        getDimensions: () => 1024,
        generateEmbedding: jest.fn().mockResolvedValue(SYNTHETIC_VEC),
        generateBatchEmbeddings: jest.fn(),
      },
      semanticRepo: {
        search: jest.fn().mockResolvedValue([createSyntheticChunk()]),
        countMatches: jest.fn().mockResolvedValue(1),
      } as unknown as ISemanticRetrievalPort,
      llmProvider: {
        getModelIdentifier: () => 'qwen3:4b',
        generateText: jest
          .fn()
          .mockRejectedValue(new ProviderTimeoutException('Synthetic LLM timeout')),
        streamText: jest.fn(),
        isAvailable: jest.fn().mockResolvedValue(true),
      } as unknown as ILLMProviderPort,
    });

    await expect(
      orchestrator.execute({
        query: 'facility hours',
        authContext: createSyntheticAuthContext(),
      }),
    ).rejects.toThrow();

    expect(
      harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL)?.scalarSeries.length,
    ).toBeGreaterThan(0);
    expect(harness.spans.some((s) => s.outcome === 'TIMEOUT' && s.status === 'ERROR')).toBe(true);
  });

  it('Scenarios 6 & 7: Ingestion success, tenant isolation, and controlled ingestion failure preserve active version invariant', async () => {
    const harness = createObservabilityHarness();
    const docs = new Map<string, KnowledgeDocument>();
    const jobs = new Map<string, IngestionJob>();
    const blobs = new Map<string, Buffer>();

    const docRepo: IKnowledgeDocumentRepositoryPort = {
      save: jest.fn(async (d: KnowledgeDocument) => {
        docs.set(d.id.toString(), d);
        return d;
      }),
      findById: jest.fn(async (tenantId: string, id: string) => {
        const doc = docs.get(id);
        return doc && doc.tenantId === tenantId ? doc : null;
      }),
      findByChecksum: jest.fn().mockResolvedValue(null),
    } as unknown as IKnowledgeDocumentRepositoryPort;

    const jobRepo: IIngestionJobRepositoryPort = {
      save: jest.fn(async (j: IngestionJob) => {
        jobs.set(j.id, j);
        return j;
      }),
      findById: jest.fn(async (tenantId: string, id: string) => {
        const j = jobs.get(id);
        return j && j.tenantId === tenantId ? j : null;
      }),
      findPendingRetries: jest.fn().mockResolvedValue([]),
      findPendingUploads: jest.fn().mockResolvedValue([]),
    } as unknown as IIngestionJobRepositoryPort;

    const storagePort: ObjectStoragePort = {
      upload: jest.fn(async (_t: string, _b: string, file: string, buf: Buffer) => {
        const key = `syn/${file}`;
        blobs.set(key, buf);
        return { key, size: buf.length };
      }),
      exists: jest.fn(async (_t: string, key: string) => blobs.has(key)),
      download: jest.fn(async (_t: string, key: string) => ({
        data: Readable.from(blobs.get(key) ?? Buffer.alloc(0)),
      })),
      delete: jest.fn(async (_t: string, key: string) => {
        blobs.delete(key);
      }),
    } as unknown as ObjectStoragePort;

    const validator = new DocumentContentValidatorService(createSyntheticConfig());
    const uploadSvc = new SecureDocumentUploadService(
      storagePort,
      docRepo,
      jobRepo,
      validator,
      undefined,
      undefined,
      harness.logger,
      harness.metrics,
      harness.tracing,
    );

    const content = Buffer.from('# Synthetic Facility Hours\nReception opens at 07:00.');
    const uploaded = await CorrelationContext.run(
      {
        correlationId: 'corr-upload-syn-6',
        requestId: 'req-upload-syn-6',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      () =>
        uploadSvc.uploadDocument({
          tenantId: SYNTHETIC_TENANT_A,
          uploadedBy: SYNTHETIC_USER_A,
          title: 'Synthetic Facility Policy',
          category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
          dataClassification: DataClassification.INTERNAL,
          file: {
            originalFileName: 'facility-hours.md',
            mimeType: 'text/markdown',
            buffer: content,
            size: content.length,
          },
        }),
    );

    // Tenant isolation check: Tenant B cannot access Tenant A's job
    expect(await jobRepo.findById(SYNTHETIC_TENANT_B, uploaded.ingestionJobId)).toBeNull();

    const okOrchestrator = new IngestionOrchestratorService(
      docRepo,
      jobRepo,
      storagePort,
      { indexDocument: jest.fn().mockResolvedValue(undefined) },
      undefined,
      validator,
      undefined,
      undefined,
      undefined,
      harness.logger,
      harness.metrics,
      harness.tracing,
    );

    const completedJob = await okOrchestrator.processJob(
      uploaded.ingestionJobId,
      SYNTHETIC_TENANT_A,
      'corr-upload-syn-6',
    );
    expect(completedJob.status).toBe(IngestionStatus.READY);
    expect(docs.get(uploaded.documentId)?.activeVersionId).toBe(uploaded.versionId);

    // Scenario 7: Controlled ingestion failure does not promote activeVersionId
    const failContent = Buffer.from('# Corrupt Synthetic Policy\nPayload');
    const uploadedFail = await uploadSvc.uploadDocument({
      tenantId: SYNTHETIC_TENANT_A,
      uploadedBy: SYNTHETIC_USER_A,
      title: 'Synthetic Corrupt Policy',
      category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
      dataClassification: DataClassification.INTERNAL,
      file: {
        originalFileName: 'corrupt-policy.md',
        mimeType: 'text/markdown',
        buffer: failContent,
        size: failContent.length,
      },
    });

    const failingPipeline = {
      processDocument: jest
        .fn()
        .mockRejectedValue(
          new CorruptDocumentExtractionException(
            DocumentFormat.MARKDOWN,
            'Simulated corrupt payload',
          ),
        ),
    } as unknown as DocumentProcessingPipelineService;

    const failOrchestrator = new IngestionOrchestratorService(
      docRepo,
      jobRepo,
      storagePort,
      undefined,
      failingPipeline,
      validator,
      undefined,
      undefined,
      undefined,
      harness.logger,
      harness.metrics,
      harness.tracing,
    );

    const failedJob = await failOrchestrator.processJob(
      uploadedFail.ingestionJobId,
      SYNTHETIC_TENANT_A,
    );
    expect(failedJob.status).toBe(IngestionStatus.FAILED);
    expect(docs.get(uploadedFail.documentId)?.activeVersionId).toBeNull();
    expect(
      harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_FAILURES)?.scalarSeries.length,
    ).toBeGreaterThan(0);
  });

  it('Scenario 8: Infrastructure failure simulation isolates unavailable provider and unsupported GPU', async () => {
    const harness = createObservabilityHarness();
    const healthSvc = new AiHealthService(
      { ...createSyntheticConfig(), healthCheckEnabled: true },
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
      harness.logger,
      harness.metrics,
      harness.tracing,
      {
        checkConnectivity: jest.fn().mockResolvedValue({
          providerId: 'ollama-primary',
          providerType: 'ollama',
          connectivity: 'UNAVAILABLE',
          providerVersion: null,
          lastSuccessfulCheckAt: null,
          lastFailedCheckAt: new Date().toISOString(),
          errorCategory: 'PROVIDER_UNAVAILABLE',
          errorCode: 'ECONNREFUSED',
          failureReason: 'Synthetic Ollama offline',
          checkDurationMs: 5,
          checkedAt: new Date().toISOString(),
          cached: false,
          operationalStatus: 'OFFLINE',
        }),
      } as IProviderHealthCheckerPort,
      undefined,
      undefined,
      undefined,
      {
        collectResources: jest.fn().mockResolvedValue({
          status: 'AVAILABLE',
          gpuStatus: 'UNSUPPORTED',
          gpuReason: 'nvidia-smi not installed',
          gpus: [],
          ollamaVramUsedBytes: null,
          system: null,
          collectedAt: new Date().toISOString(),
          cached: false,
        }),
      } as unknown as IResourceTelemetryPort,
    );

    await healthSvc.getHealthReport({ forceRefresh: true });
    const report = await healthSvc.getOperationalHealthReport({ tenantId: SYNTHETIC_TENANT_A });
    expect(report.provider.connectivity).toBe('UNAVAILABLE');
    expect(report.overallStatus).toBe('UNAVAILABLE');
    expect(report.resources.gpuStatus).toBe('UNSUPPORTED');
    expect(JSON.stringify(report)).not.toContain('127.0.0.1:11434');
  });

  it('Scenario 9: Telemetry exporter failures are isolated and never disrupt business execution', async () => {
    const failingMetricsExporter: AiMetricsExporterPort = {
      onMetricRecorded: () => {
        throw new Error('Simulated metrics exporter outage');
      },
    };
    const failingTraceExporter: AiTraceExporterPort = {
      exportSpan: () => Promise.reject(new Error('Simulated trace exporter outage')),
    };

    const metrics = new AiMetricsService(failingMetricsExporter, { enabled: true });
    const tracing = new AiTracingService(failingTraceExporter, { enabled: true, sampleRate: 1 });

    const businessResult = await tracing.startSpan(
      { name: 'ai.synthetic.operation', kind: 'INTERNAL' },
      async () => {
        metrics.recordRequestCompleted({
          operation: 'synthetic.test',
          provider: 'mock',
          model: 'mock',
          status: 'SUCCESS',
          durationMs: 5,
        });
        return 'OK';
      },
    );

    await new Promise((r) => setTimeout(r, 10));
    expect(businessResult).toBe('OK');
    expect(metrics.getInternalErrorCount()).toBeGreaterThanOrEqual(1);
    expect(tracing.getInternalErrorCount()).toBeGreaterThanOrEqual(1);
  });
});
