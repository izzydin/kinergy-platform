import { Readable } from 'stream';
import {
  ChunkId,
  CorruptDocumentExtractionException,
  DataClassification,
  DocumentFormat,
  EmbeddingProfile,
  EmbeddingProviderUnavailableException,
  EmbeddingType,
  ExtractionTimeoutException,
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
import { AI_METRIC_NAMES, AiMetricName, PROHIBITED_METRIC_LABELS } from '../ai-metrics.types';
import { AiTracingService } from '../ai-tracing.service';
import { IProviderHealthCheckerPort } from '../provider-health.types';
import { IResourceTelemetryPort } from '../resource-health.types';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';

const TENANT_ID = 'tenant-syn-met-1';
const USER_ID = 'user-syn-met-1';
const DOC_ID = '00000000-0000-4000-8000-000000008881';
const CHUNK_ID = '00000000-0000-4000-8000-000000008882';
const VEC = new Array<number>(1024).fill(0.03);

function sumScalar(
  metrics: AiMetricsService,
  name: AiMetricName,
  filter?: Record<string, string>,
): number {
  const snap = metrics.getMetricSnapshot(name);
  if (!snap) return 0;
  return snap.scalarSeries
    .filter((s) => !filter || Object.entries(filter).every(([k, v]) => s.labels[k] === v))
    .reduce((acc, s) => acc + s.value, 0);
}

function sumHistCount(
  metrics: AiMetricsService,
  name: AiMetricName,
  filter?: Record<string, string>,
): number {
  const snap = metrics.getMetricSnapshot(name);
  if (!snap) return 0;
  return snap.histogramSeries
    .filter((h) => !filter || Object.entries(filter).every(([k, v]) => h.labels[k] === v))
    .reduce((acc, h) => acc + h.count, 0);
}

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

function createGenRepo(): IIndexGenerationRepositoryPort {
  const profile = EmbeddingProfile.create({
    provider: 'ollama',
    modelName: 'bge-m3',
    modelVersion: 'latest',
    modelDigest: 'sha256:syn-met-bge-m3',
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
    title: 'Synthetic Metrics Policy',
    visibilityScope: VisibilityScope.ALL_STAFF,
    category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
    dataClassification: DataClassification.INTERNAL,
    approvalStatus: KnowledgeApprovalStatus.APPROVED_FOR_RAG,
    uploadedBy: USER_ID,
    initialVersion: {
      originalFileName: 'metrics-policy.md',
      mimeType: 'text/markdown',
      fileSize: 64,
      checksum: 'c'.repeat(64),
      storageKey: 'syn/metrics-policy.md',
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
    documentVersionId: '00000000-0000-4000-8000-000000008883',
    indexGenerationId: '00000000-0000-4000-8000-000000008884',
    content: 'Synthetic facility gym floor closes at 22:00.',
    tokenCount: 10,
    similarity: SimilarityScore.create(0.93),
    distance: 0.07,
    provenance: RetrievalProvenance.create({
      documentTitle: 'Synthetic Metrics Policy',
      documentVersionNumber: 1,
      originalFileName: 'metrics-policy.md',
      mimeType: 'text/markdown',
      chunkSequence: 1,
      pageNumber: 1,
      language: 'en',
    }),
  });
}

describe('AI-11.11.4 — Metrics Collection, Accuracy, and Semantic Verification', () => {
  const authContext: RetrievalAuthContext = {
    tenantId: TENANT_ID,
    userId: USER_ID,
    roles: ['admin'],
    allowedVisibilityScopes: [VisibilityScope.ALL_STAFF],
  };

  function buildOrchestrator(params: {
    metrics: AiMetricsService;
    embeddingProvider: IEmbeddingProviderPort;
    semanticRepo: ISemanticRetrievalPort;
    llmProvider: ILLMProviderPort;
  }): RAGOrchestratorService {
    const config = createConfig();
    const logger = new StructuredAiLoggerService();
    const tracing = new AiTracingService(undefined, { enabled: false });
    const docRepo = createDocRepo();
    const queryEmb = new QueryEmbeddingService(
      params.embeddingProvider,
      config,
      logger,
      params.metrics,
      tracing,
    );
    const search = new SecureSemanticSearchService(
      queryEmb,
      params.semanticRepo,
      createGenRepo(),
      new RetrievalSecurityPolicyService(docRepo),
      config,
      new RetrievalObservabilityService(),
      undefined,
      undefined,
      logger,
      params.metrics,
      tracing,
    );
    const ctxBuilder = new RAGContextBuilderService(
      undefined,
      config,
      docRepo,
      params.metrics,
      tracing,
    );
    const gen = new GroundedGenerationService(params.llmProvider, config, logger, tracing);
    return new RAGOrchestratorService(
      search,
      ctxBuilder,
      gen,
      undefined,
      undefined,
      undefined,
      config,
      undefined,
      logger,
      params.metrics,
      tracing,
    );
  }

  it('Scenarios 1-6: RAG request, empty retrieval, embedding/retrieval failure, and generation timeout update exact before/after metrics', async () => {
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const validJson = JSON.stringify({
      answer: 'The gym floor closes at 22:00.',
      grounded: true,
      citedChunkIds: ['S1'],
      abstentionReason: null,
      confidence: 'high',
    });

    // 1. Successful AI request
    const okOrch = buildOrchestrator({
      metrics,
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
          promptTokens: 20,
          completionTokens: 10,
          modelIdentifier: 'qwen3:4b',
          finishReason: 'stop',
        }),
        streamText: jest.fn(),
        isAvailable: jest.fn().mockResolvedValue(true),
      } as unknown as ILLMProviderPort,
    });

    const beforeOkReq = sumScalar(metrics, AI_METRIC_NAMES.REQUESTS_TOTAL, { status: 'SUCCESS' });
    await okOrch.execute({
      query: 'closing time',
      authContext,
      searchMode: RetrievalSearchMode.SEMANTIC,
    });
    expect(sumScalar(metrics, AI_METRIC_NAMES.REQUESTS_TOTAL, { status: 'SUCCESS' })).toBe(
      beforeOkReq + 1,
    );
    expect(sumHistCount(metrics, AI_METRIC_NAMES.REQUEST_DURATION_MS)).toBe(1);
    expect(
      sumHistCount(metrics, AI_METRIC_NAMES.EMBEDDING_DURATION_MS, { status: 'SUCCESS' }),
    ).toBe(1);
    expect(sumHistCount(metrics, AI_METRIC_NAMES.RETRIEVAL_DURATION_MS)).toBeGreaterThanOrEqual(1);

    // 3. Empty retrieval (not counted as failure)
    const emptyOrch = buildOrchestrator({
      metrics,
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
        isAvailable: jest.fn(),
      } as unknown as ILLMProviderPort,
    });

    const failBeforeEmpty = sumScalar(metrics, AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL);
    await emptyOrch.execute({
      query: 'nonexistent',
      authContext,
      searchMode: RetrievalSearchMode.SEMANTIC,
    });
    expect(sumScalar(metrics, AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL)).toBe(failBeforeEmpty);
    expect(
      sumHistCount(metrics, AI_METRIC_NAMES.RETRIEVED_CHUNKS, { is_empty: 'true' }),
    ).toBeGreaterThanOrEqual(1);

    // 4. Embedding failure
    const embFailOrch = buildOrchestrator({
      metrics,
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
    const failBeforeEmb = sumScalar(metrics, AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL);
    await expect(embFailOrch.execute({ query: 'hours', authContext })).rejects.toThrow();
    expect(sumScalar(metrics, AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL)).toBe(failBeforeEmb + 1);

    // 5. Retrieval failure
    const retFailOrch = buildOrchestrator({
      metrics,
      embeddingProvider: {
        getModelIdentifier: () => 'bge-m3:latest',
        getDimensions: () => 1024,
        generateEmbedding: jest.fn().mockResolvedValue(VEC),
        generateBatchEmbeddings: jest.fn(),
      },
      semanticRepo: {
        search: jest.fn().mockRejectedValue(new Error('DB error')),
        countMatches: jest.fn(),
      } as unknown as ISemanticRetrievalPort,
      llmProvider: {
        getModelIdentifier: () => 'qwen3:4b',
        generateText: jest.fn(),
        streamText: jest.fn(),
        isAvailable: jest.fn(),
      } as unknown as ILLMProviderPort,
    });
    const failBeforeRet = sumScalar(metrics, AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL);
    await expect(retFailOrch.execute({ query: 'hours', authContext })).rejects.toThrow();
    expect(sumScalar(metrics, AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL)).toBe(failBeforeRet + 1);

    // 6. Generation timeout
    const genFailOrch = buildOrchestrator({
      metrics,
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
    const failBeforeGen = sumScalar(metrics, AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL);
    await expect(genFailOrch.execute({ query: 'hours', authContext })).rejects.toThrow();
    expect(sumScalar(metrics, AI_METRIC_NAMES.REQUESTS_FAILED_TOTAL)).toBe(failBeforeGen + 1);

    // Cardinality & prohibited label check across all recorded series
    for (const metricName of metrics.getRegistry().listMetricNames()) {
      const snap = metrics.getMetricSnapshot(metricName as AiMetricName);
      for (const s of snap?.scalarSeries ?? []) {
        for (const k of Object.keys(s.labels)) {
          expect(PROHIBITED_METRIC_LABELS.has(k)).toBe(false);
        }
      }
      for (const h of snap?.histogramSeries ?? []) {
        for (const k of Object.keys(h.labels)) {
          expect(PROHIBITED_METRIC_LABELS.has(k)).toBe(false);
        }
      }
    }
  });

  it('Scenarios 7-9: Ingestion success, retryable failure, and terminal failure emit distinct ingestion metrics', async () => {
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const logger = new StructuredAiLoggerService();
    const tracing = new AiTracingService(undefined, { enabled: false });

    const docs = new Map<string, KnowledgeDocument>();
    const jobs = new Map<string, IngestionJob>();
    const blobs = new Map<string, Buffer>();
    const docRepo: IKnowledgeDocumentRepositoryPort = {
      save: jest.fn(async (d: KnowledgeDocument) => {
        docs.set(d.id.toString(), d);
        return d;
      }),
      findById: jest.fn(async (t: string, id: string) => {
        const d = docs.get(id);
        return d && d.tenantId === t ? d : null;
      }),
      findByChecksum: jest.fn().mockResolvedValue(null),
    } as unknown as IKnowledgeDocumentRepositoryPort;
    const jobRepo: IIngestionJobRepositoryPort = {
      save: jest.fn(async (j: IngestionJob) => {
        jobs.set(j.id, j);
        return j;
      }),
      findById: jest.fn(async (t: string, id: string) => {
        const j = jobs.get(id);
        return j && j.tenantId === t ? j : null;
      }),
      findPendingRetries: jest.fn().mockResolvedValue([]),
      findPendingUploads: jest.fn().mockResolvedValue([]),
    } as unknown as IIngestionJobRepositoryPort;
    const storagePort: ObjectStoragePort = {
      upload: jest.fn(async (_t: string, _b: string, f: string, buf: Buffer) => {
        const k = `syn/${f}`;
        blobs.set(k, buf);
        return { key: k, size: buf.length };
      }),
      exists: jest.fn(async (_t: string, k: string) => blobs.has(k)),
      download: jest.fn(async (_t: string, k: string) => ({
        data: Readable.from(blobs.get(k) ?? Buffer.alloc(0)),
      })),
      delete: jest.fn(async (_t: string, k: string) => {
        blobs.delete(k);
      }),
    } as unknown as ObjectStoragePort;

    const validator = new DocumentContentValidatorService(createConfig());
    const uploadSvc = new SecureDocumentUploadService(
      storagePort,
      docRepo,
      jobRepo,
      validator,
      undefined,
      undefined,
      logger,
      metrics,
      tracing,
    );

    // 7. Ingestion success
    const okUp = await uploadSvc.uploadDocument({
      tenantId: TENANT_ID,
      uploadedBy: USER_ID,
      title: 'Syn OK',
      category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
      dataClassification: DataClassification.INTERNAL,
      file: {
        originalFileName: 'ok.md',
        mimeType: 'text/markdown',
        buffer: Buffer.from('# OK\nContent'),
        size: 12,
      },
    });
    const okOrch = new IngestionOrchestratorService(
      docRepo,
      jobRepo,
      storagePort,
      { indexDocument: jest.fn().mockResolvedValue(undefined) },
      undefined,
      validator,
      undefined,
      undefined,
      undefined,
      logger,
      metrics,
      tracing,
    );
    await okOrch.processJob(okUp.ingestionJobId, TENANT_ID);

    expect(sumScalar(metrics, AI_METRIC_NAMES.INGESTION_JOBS_TOTAL, { outcome: 'ACCEPTED' })).toBe(
      1,
    );
    expect(sumScalar(metrics, AI_METRIC_NAMES.INGESTION_JOBS_TOTAL, { outcome: 'READY' })).toBe(1);
    expect(sumScalar(metrics, AI_METRIC_NAMES.DOCUMENTS_INDEXED_TOTAL, { outcome: 'READY' })).toBe(
      1,
    );
    expect(sumHistCount(metrics, AI_METRIC_NAMES.INGESTION_DURATION_MS, { outcome: 'READY' })).toBe(
      1,
    );

    // 9. Ingestion retry (transient timeout)
    const retryUp = await uploadSvc.uploadDocument({
      tenantId: TENANT_ID,
      uploadedBy: USER_ID,
      title: 'Syn Retry',
      category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
      dataClassification: DataClassification.INTERNAL,
      file: {
        originalFileName: 'retry.md',
        mimeType: 'text/markdown',
        buffer: Buffer.from('# Retry\nContent'),
        size: 15,
      },
    });
    const retryPipe = {
      processDocument: jest
        .fn()
        .mockRejectedValue(new ExtractionTimeoutException(100, DocumentFormat.MARKDOWN)),
    } as unknown as DocumentProcessingPipelineService;
    const retryOrch = new IngestionOrchestratorService(
      docRepo,
      jobRepo,
      storagePort,
      undefined,
      retryPipe,
      validator,
      undefined,
      undefined,
      undefined,
      logger,
      metrics,
      tracing,
    );
    const retried = await retryOrch.processJob(retryUp.ingestionJobId, TENANT_ID);
    expect(retried.status).toBe(IngestionStatus.VALIDATING); // scheduled for retry
    expect(sumScalar(metrics, AI_METRIC_NAMES.INGESTION_RETRIES_TOTAL)).toBe(1);
    expect(sumScalar(metrics, AI_METRIC_NAMES.INGESTION_FAILURES, { is_terminal: 'false' })).toBe(
      1,
    );

    // 8. Ingestion terminal failure
    const failUp = await uploadSvc.uploadDocument({
      tenantId: TENANT_ID,
      uploadedBy: USER_ID,
      title: 'Syn Fail',
      category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
      dataClassification: DataClassification.INTERNAL,
      file: {
        originalFileName: 'fail.md',
        mimeType: 'text/markdown',
        buffer: Buffer.from('# Fail\nContent'),
        size: 14,
      },
    });
    const failPipe = {
      processDocument: jest
        .fn()
        .mockRejectedValue(
          new CorruptDocumentExtractionException(DocumentFormat.MARKDOWN, 'Corrupt'),
        ),
    } as unknown as DocumentProcessingPipelineService;
    const failOrch = new IngestionOrchestratorService(
      docRepo,
      jobRepo,
      storagePort,
      undefined,
      failPipe,
      validator,
      undefined,
      undefined,
      undefined,
      logger,
      metrics,
      tracing,
    );
    const failed = await failOrch.processJob(failUp.ingestionJobId, TENANT_ID);
    expect(failed.status).toBe(IngestionStatus.FAILED);
    expect(sumScalar(metrics, AI_METRIC_NAMES.INGESTION_FAILURES, { is_terminal: 'true' })).toBe(1);
    expect(sumScalar(metrics, AI_METRIC_NAMES.INGESTION_JOBS_TOTAL, { outcome: 'FAILED' })).toBe(1);
  });

  it('Scenarios 10-12 & Exporter Resilience: Provider unavailable -> recovery, unsupported GPU not reported as 0, and exporter recovery', async () => {
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const logger = new StructuredAiLoggerService();
    const tracing = new AiTracingService(undefined, { enabled: false });

    const checkConnectivity = jest
      .fn()
      .mockResolvedValueOnce({
        providerId: 'ollama-primary',
        providerType: 'ollama',
        connectivity: 'UNAVAILABLE',
        providerVersion: null,
        lastSuccessfulCheckAt: null,
        lastFailedCheckAt: new Date().toISOString(),
        errorCategory: 'PROVIDER_UNAVAILABLE',
        errorCode: 'ECONNREFUSED',
        failureReason: 'Down',
        checkDurationMs: 4,
        checkedAt: new Date().toISOString(),
        cached: false,
        operationalStatus: 'OFFLINE',
      })
      .mockResolvedValueOnce({
        providerId: 'ollama-primary',
        providerType: 'ollama',
        connectivity: 'AVAILABLE',
        providerVersion: '0.5.7',
        lastSuccessfulCheckAt: new Date().toISOString(),
        lastFailedCheckAt: null,
        errorCategory: null,
        errorCode: null,
        failureReason: null,
        checkDurationMs: 4,
        checkedAt: new Date().toISOString(),
        cached: false,
        operationalStatus: 'OPERATIONAL',
      });

    const healthSvc = new AiHealthService(
      createConfig(),
      {
        getModelIdentifier: () => 'qwen3:4b',
        generateText: jest.fn(),
        streamText: jest.fn(),
        isAvailable: jest.fn().mockResolvedValue(true),
      } as unknown as ILLMProviderPort,
      {
        getModelIdentifier: () => 'bge-m3:latest',
        getDimensions: () => 1024,
        generateEmbedding: jest.fn(),
        generateBatchEmbeddings: jest.fn(),
      },
      logger,
      metrics,
      tracing,
      { checkConnectivity } as IProviderHealthCheckerPort,
      {
        discoverInstalledModels: jest.fn().mockResolvedValue({
          providerId: 'ollama-primary',
          providerType: 'ollama',
          status: 'SUCCESS',
          verifiedAt: new Date().toISOString(),
          errorCategory: null,
          errorCode: null,
          cached: false,
          models: [
            {
              name: 'qwen3:4b',
              identifier: 'qwen3:4b',
              tag: '4b',
              digest: 'sha256:qwen',
              sizeBytes: 1,
              format: 'gguf',
              family: 'qwen3',
              parameterSize: '4B',
              quantizationLevel: 'Q4',
              installed: true,
            },
            {
              name: 'bge-m3:latest',
              identifier: 'bge-m3:latest',
              tag: 'latest',
              digest: 'sha256:bge',
              sizeBytes: 1,
              format: 'gguf',
              family: 'bert',
              parameterSize: '568M',
              quantizationLevel: 'F16',
              installed: true,
            },
          ],
        }),
      },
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

    // 10. Provider unavailable
    await healthSvc.getHealthReport({ forceRefresh: true });
    expect(sumScalar(metrics, AI_METRIC_NAMES.PROVIDER_AVAILABILITY, { role: 'chat' })).toBe(0);
    // 12. Unsupported GPU must NOT fabricate 0% utilization
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.RESOURCE_GPU_UTILIZATION)?.scalarSeries,
    ).toEqual([]);

    // 11. Provider recovery
    await healthSvc.getHealthReport({ forceRefresh: true });
    expect(sumScalar(metrics, AI_METRIC_NAMES.PROVIDER_AVAILABILITY, { role: 'chat' })).toBe(1);

    // Exporter failure -> recovery
    let shouldFail = true;
    const exported: string[] = [];
    const flakyExporter: AiMetricsExporterPort = {
      onMetricRecorded: (name) => {
        if (shouldFail) throw new Error('Collector unavailable');
        exported.push(name);
      },
    };
    const resilientMetrics = new AiMetricsService(flakyExporter, { enabled: true });
    resilientMetrics.recordRequestCompleted({
      operation: 'rag.query',
      provider: 'mock',
      model: 'mock',
      status: 'SUCCESS',
      durationMs: 5,
    });
    expect(resilientMetrics.getInternalErrorCount()).toBe(1);
    expect(exported).toHaveLength(0);

    shouldFail = false;
    resilientMetrics.recordRequestCompleted({
      operation: 'rag.query',
      provider: 'mock',
      model: 'mock',
      status: 'SUCCESS',
      durationMs: 6,
    });
    expect(exported).toContain(AI_METRIC_NAMES.REQUEST_DURATION_MS);
  });
});
