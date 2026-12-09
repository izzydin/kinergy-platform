import {
  ChunkProvenance,
  ChunkingConfig,
  DocumentChunk,
  DocumentFormat,
  EmbeddingProfile,
  IEmbeddingProviderPort,
  IDocumentChunkerPort,
  IDocumentNormalizerPort,
  IDocumentParserPort,
  IIndexGenerationRepositoryPort,
  IKnowledgeChunkRepositoryPort,
  IVectorIndexingJobRepositoryPort,
  IVectorStorePort,
  IndexGeneration,
  NormalizationPolicy,
  PoolingStrategy,
  VectorIndexingJob,
  VectorIndexingScope,
} from '@kinergy-platform/core';
import { ObjectStoragePort } from '../../../platform/storage/ports/object-storage.port';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import {
  AI_METRIC_DEFINITIONS,
  AI_METRIC_NAMES,
  PROHIBITED_METRIC_LABELS,
} from '../../observability/ai-metrics.types';
import { DocumentProcessingPipelineService } from '../document-processing-pipeline.service';
import { EmbeddingGenerationPipelineService } from '../embedding-generation-pipeline.service';
import { VectorIndexingOrchestratorService } from '../indexing/vector-indexing-orchestrator.service';

describe('AI-11.5.4 — Ingestion Processing Stage Instrumentation', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function createDocumentPipeline(metrics: AiMetricsService) {
    const parser: jest.Mocked<IDocumentParserPort> = {
      parserName: 'test-parser',
      validateCompatibility: jest.fn().mockResolvedValue({ isCompatible: true }),
      parse: jest.fn().mockResolvedValue({
        documentId: 'doc-1',
        documentVersionId: 'ver-1',
        sourceFormat: DocumentFormat.TXT,
        blocks: [{ type: 'paragraph', text: 'Clinic policy text', order: 0 }],
        metadata: { pageCount: 1 },
      }),
    } as unknown as jest.Mocked<IDocumentParserPort>;

    const normalizer: jest.Mocked<IDocumentNormalizerPort> = {
      normalize: jest.fn().mockReturnValue({
        documentId: 'doc-1',
        documentVersionId: 'ver-1',
        sourceFormat: DocumentFormat.TXT,
        blocks: [{ type: 'paragraph', text: 'Clinic policy text', order: 0 }],
        documentLanguage: { language: 'en', confidence: 0.99 },
        normalizationConfig: { version: '1.0' },
      }),
    } as unknown as jest.Mocked<IDocumentNormalizerPort>;

    const provenance = ChunkProvenance.create({
      documentId: 'doc-1',
      documentVersionId: 'ver-1',
      chunkIndex: 0,
      checksum: 'a'.repeat(64),
      configurationVersion: '1.0.0',
    });

    const chunk = DocumentChunk.create({
      documentId: 'doc-1',
      documentVersionId: 'ver-1',
      sequence: 0,
      content: 'Clinic policy text',
      tokenCount: 4,
      language: 'en',
      provenance,
      metadata: {},
    });

    const chunker: jest.Mocked<IDocumentChunkerPort> = {
      chunk: jest.fn().mockReturnValue([chunk]),
    } as unknown as jest.Mocked<IDocumentChunkerPort>;

    const chunkRepo: jest.Mocked<IKnowledgeChunkRepositoryPort> = {
      saveChunks: jest.fn().mockResolvedValue(undefined),
      findByVersionId: jest.fn().mockResolvedValue([chunk]),
      deleteByVersionId: jest.fn().mockResolvedValue(0),
      countByVersionId: jest.fn().mockResolvedValue(1),
    } as unknown as jest.Mocked<IKnowledgeChunkRepositoryPort>;

    const storagePort: jest.Mocked<ObjectStoragePort> = {
      upload: jest.fn().mockResolvedValue({
        key: 'k',
        bucket: 'b',
        size: 10,
        etag: 'e',
        mimeType: 'application/json',
      }),
      download: jest.fn(),
      delete: jest.fn(),
      exists: jest.fn(),
      getSignedUrl: jest.fn(),
    } as unknown as jest.Mocked<ObjectStoragePort>;

    const pipeline = new DocumentProcessingPipelineService(
      parser,
      normalizer,
      chunker,
      chunkRepo,
      storagePort,
      undefined,
      undefined,
      metrics,
    );

    return { pipeline, parser, chunker, chunkRepo, chunk };
  }

  it('1, 2, 12. records independent PARSING, CHUNKING, and PERSISTENCE stage durations and persisted chunk counts with bounded labels', async () => {
    const metrics = new AiMetricsService();
    const { pipeline } = createDocumentPipeline(metrics);

    await pipeline.processDocument({
      tenantId: 'tenant-1',
      documentId: 'doc-1',
      versionId: 'ver-1',
      versionNumber: 1,
      mimeType: 'text/plain',
      buffer: Buffer.from('Clinic policy text', 'utf8'),
      config: ChunkingConfig.default(),
    });

    const stageSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_STAGE_DURATION_MS);
    expect(
      stageSnap?.histogramSeries.find(
        (s) => s.labels.stage === 'PARSING' && s.labels.outcome === 'SUCCESS',
      )?.count,
    ).toBe(1);
    expect(
      stageSnap?.histogramSeries.find(
        (s) => s.labels.stage === 'CHUNKING' && s.labels.outcome === 'SUCCESS',
      )?.count,
    ).toBe(1);
    expect(
      stageSnap?.histogramSeries.find(
        (s) => s.labels.stage === 'PERSISTENCE' && s.labels.outcome === 'SUCCESS',
      )?.count,
    ).toBe(1);

    const chunksSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.CHUNKS_CREATED_TOTAL);
    expect(chunksSnap?.scalarSeries[0]?.value).toBe(1);

    // Bounded labels check across all ingestion stage metrics
    for (const metric of [
      AI_METRIC_NAMES.INGESTION_STAGE_DURATION_MS,
      AI_METRIC_NAMES.CHUNKS_CREATED_TOTAL,
      AI_METRIC_NAMES.EMBEDDING_FAILURES,
      AI_METRIC_NAMES.VECTORS_PERSISTED_TOTAL,
    ]) {
      for (const lbl of AI_METRIC_DEFINITIONS[metric].allowedLabels) {
        expect(PROHIBITED_METRIC_LABELS.has(lbl)).toBe(false);
      }
    }
  });

  it('5, 9. records EMPTY outcome on empty parser output and does not increment persisted chunks', async () => {
    const metrics = new AiMetricsService();
    const { pipeline, parser, chunkRepo } = createDocumentPipeline(metrics);
    parser.parse.mockResolvedValueOnce({
      documentId: 'doc-1',
      documentVersionId: 'ver-1',
      sourceFormat: DocumentFormat.TXT,
      blocks: [],
      metadata: { parserName: 'test-parser', pageCount: 0 },
    } as never);

    await expect(
      pipeline.processDocument({
        tenantId: 'tenant-1',
        documentId: 'doc-1',
        versionId: 'ver-1',
        versionNumber: 1,
        mimeType: 'text/plain',
        buffer: Buffer.from('   ', 'utf8'),
      }),
    ).rejects.toThrow();

    expect(chunkRepo.saveChunks).not.toHaveBeenCalled();
    const stageSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_STAGE_DURATION_MS);
    expect(
      stageSnap?.histogramSeries.find(
        (s) => s.labels.stage === 'PARSING' && s.labels.outcome === 'EMPTY',
      )?.count,
    ).toBe(1);
    const chunksSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.CHUNKS_CREATED_TOTAL);
    expect(chunksSnap?.scalarSeries).toHaveLength(0);
  });

  it('5b. does not count generated in-memory chunks as persisted when chunkRepo.saveChunks fails', async () => {
    const metrics = new AiMetricsService();
    const { pipeline, chunkRepo } = createDocumentPipeline(metrics);
    chunkRepo.saveChunks.mockRejectedValueOnce(new Error('DB write timeout'));

    await expect(
      pipeline.processDocument({
        tenantId: 'tenant-1',
        documentId: 'doc-1',
        versionId: 'ver-1',
        versionNumber: 1,
        mimeType: 'text/plain',
        buffer: Buffer.from('Clinic policy text', 'utf8'),
      }),
    ).rejects.toThrow('DB write timeout');

    const chunksSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.CHUNKS_CREATED_TOTAL);
    expect(chunksSnap?.scalarSeries).toHaveLength(0);
    const stageSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_STAGE_DURATION_MS);
    expect(
      stageSnap?.histogramSeries.find(
        (s) => s.labels.stage === 'PERSISTENCE' && s.labels.outcome === 'FAILED',
      )?.count,
    ).toBe(1);
  });

  it('3. records EMBEDDING stage duration and ai_embedding_failures on fatal embedding failure', async () => {
    const metrics = new AiMetricsService();
    const embeddingProvider: jest.Mocked<IEmbeddingProviderPort> = {
      generateEmbedding: jest.fn(),
      generateBatchEmbeddings: jest.fn().mockRejectedValue(new Error('Provider offline')),
      getModelIdentifier: jest.fn().mockReturnValue('bge-m3:latest'),
      getDimensions: jest.fn().mockReturnValue(1024),
      checkHealth: jest.fn(),
    } as unknown as jest.Mocked<IEmbeddingProviderPort>;

    const service = new EmbeddingGenerationPipelineService(
      embeddingProvider,
      { ...DEFAULT_AI_CONFIG, embeddingProvider: 'ollama', embeddingModel: 'bge-m3:latest' },
      undefined,
      metrics,
    );

    const profile = EmbeddingProfile.create({
      provider: 'ollama',
      modelName: 'bge-m3:latest',
      modelVersion: '1.0',
      modelDigest: 'sha256:test',
      dimensions: 1024,
      tokenizerIdentity: 'bge-m3',
      normalizationPolicy: NormalizationPolicy.UNIT_L2,
      poolingStrategy: PoolingStrategy.CLS,
    });

    const chunk = DocumentChunk.create({
      documentId: 'doc-1',
      documentVersionId: 'ver-1',
      sequence: 0,
      content: 'Sample chunk',
      tokenCount: 3,
      language: 'en',
      provenance: ChunkProvenance.create({
        documentId: 'doc-1',
        documentVersionId: 'ver-1',
        chunkIndex: 0,
        checksum: 'b'.repeat(64),
        configurationVersion: '1.0.0',
      }),
      metadata: {},
    });

    const result = await service.generateEmbeddings({
      tenantId: 'tenant-1',
      documentId: 'doc-1',
      documentVersionId: 'ver-1',
      generationId: 'gen-1',
      profile,
      chunks: [chunk],
      maxRetries: 0,
    });

    expect(result.failedChunks).toHaveLength(1);
    const embedFail = metrics.getMetricSnapshot(AI_METRIC_NAMES.EMBEDDING_FAILURES);
    expect(embedFail?.scalarSeries[0]?.value).toBe(1);

    const stageSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_STAGE_DURATION_MS);
    expect(
      stageSnap?.histogramSeries.find(
        (s) => s.labels.stage === 'EMBEDDING' && s.labels.outcome === 'FAILED',
      )?.count,
    ).toBe(1);
  });

  it('4, 10. records VECTOR_PERSISTENCE duration and ai_vectors_persisted_total only when persistence commits', async () => {
    const metrics = new AiMetricsService();
    const profile = EmbeddingProfile.create({
      provider: 'mock',
      modelName: 'bge-m3:latest',
      modelVersion: '1.0',
      modelDigest: 'sha256:test',
      dimensions: 1024,
      tokenizerIdentity: 'bge-m3',
      normalizationPolicy: NormalizationPolicy.UNIT_L2,
      poolingStrategy: PoolingStrategy.CLS,
    });

    const generation = IndexGeneration.create({
      tenantId: 'tenant-1',
      generationNumber: 1,
      profile,
    });
    generation.startBuilding();
    generation.recordProgress(1);
    generation.startValidation();
    generation.activate();

    const chunk = DocumentChunk.create({
      documentId: 'doc-1',
      documentVersionId: 'ver-1',
      sequence: 0,
      content: 'Sample chunk',
      tokenCount: 3,
      language: 'en',
      provenance: ChunkProvenance.create({
        documentId: 'doc-1',
        documentVersionId: 'ver-1',
        chunkIndex: 0,
        checksum: 'c'.repeat(64),
        configurationVersion: '1.0.0',
      }),
      metadata: {},
    });

    const vectorJob = VectorIndexingJob.create({
      tenantId: 'tenant-1',
      scope: VectorIndexingScope.DOCUMENT_VERSION,
      scopeId: 'ver-1',
      generationId: generation.id.value,
      profileId: profile.profileId,
      totalChunks: 1,
    });

    const generationRepo = {
      findActiveByTenantId: jest.fn().mockResolvedValue(generation),
      save: jest.fn().mockResolvedValue(generation),
    } as unknown as jest.Mocked<IIndexGenerationRepositoryPort>;

    const vectorStore = {
      findChunkFingerprintsByVersion: jest.fn().mockResolvedValue(new Map()),
      findByDocumentVersionId: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<IVectorStorePort>;

    const jobRepo = {
      findActiveByScope: jest.fn().mockResolvedValue(null),
      claimJob: jest.fn().mockResolvedValue(vectorJob),
      create: jest.fn().mockResolvedValue(vectorJob),
      save: jest.fn().mockResolvedValue(vectorJob),
    } as unknown as jest.Mocked<IVectorIndexingJobRepositoryPort>;

    const chunkRepo = {
      findByVersionId: jest.fn().mockResolvedValue([chunk]),
    } as unknown as jest.Mocked<IKnowledgeChunkRepositoryPort>;

    const embeddingProvider = {
      generateBatchEmbeddings: jest.fn().mockResolvedValue([new Array(1024).fill(0.01)]),
      generateEmbedding: jest.fn(),
      getModelIdentifier: jest.fn().mockReturnValue('bge-m3:latest'),
      getDimensions: jest.fn().mockReturnValue(1024),
      checkHealth: jest.fn(),
    } as unknown as jest.Mocked<IEmbeddingProviderPort>;

    const pipelineService = new EmbeddingGenerationPipelineService(
      embeddingProvider,
      { ...DEFAULT_AI_CONFIG, embeddingProvider: 'mock', embeddingModel: 'bge-m3:latest' },
      undefined,
      metrics,
    );

    const prisma = {
      $transaction: jest.fn(async (fn: (tx: unknown) => Promise<void>) =>
        fn({
          $executeRawUnsafe: jest.fn().mockResolvedValue(1),
          vectorIndexingJob: { update: jest.fn().mockResolvedValue({}) },
          indexGeneration: { update: jest.fn().mockResolvedValue({}) },
        }),
      ),
    };

    const orchestrator = new VectorIndexingOrchestratorService(
      generationRepo,
      vectorStore,
      jobRepo,
      chunkRepo,
      pipelineService,
      { ...DEFAULT_AI_CONFIG, embeddingProvider: 'mock', embeddingModel: 'bge-m3:latest' },
      prisma as never,
      undefined,
      undefined,
      undefined,
      metrics,
    );

    // 1) Failed vector persistence does not increment ai_vectors_persisted_total
    prisma.$transaction.mockRejectedValueOnce(new Error('pgvector write failed'));
    await expect(
      orchestrator.indexDocumentVersion({
        tenantId: 'tenant-1',
        documentId: 'doc-1',
        versionId: 'ver-1',
      }),
    ).rejects.toThrow('pgvector write failed');

    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.VECTORS_PERSISTED_TOTAL)?.scalarSeries,
    ).toHaveLength(0);

    // 2) Successful persistence increments ai_vectors_persisted_total and VECTOR_PERSISTENCE duration
    const res = await orchestrator.indexDocumentVersion({
      tenantId: 'tenant-1',
      documentId: 'doc-1',
      versionId: 'ver-1',
    });
    expect(res.indexed).toBe(true);
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.VECTORS_PERSISTED_TOTAL)?.scalarSeries[0]?.value,
    ).toBe(1);
    const stageSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_STAGE_DURATION_MS);
    expect(
      stageSnap?.histogramSeries.find(
        (s) => s.labels.stage === 'VECTOR_PERSISTENCE' && s.labels.outcome === 'SUCCESS',
      )?.count,
    ).toBe(1);
  });

  it('11. isolates telemetry exporter failures so stage execution completes cleanly', async () => {
    const failingMetrics = new AiMetricsService({
      onMetricRecorded: () => {
        throw new Error('Exporter unavailable');
      },
    });
    const { pipeline } = createDocumentPipeline(failingMetrics);

    const res = await pipeline.processDocument({
      tenantId: 'tenant-1',
      documentId: 'doc-1',
      versionId: 'ver-1',
      versionNumber: 1,
      mimeType: 'text/plain',
      buffer: Buffer.from('Clinic policy text', 'utf8'),
    });

    expect(res.chunkCount).toBe(1);
    expect(failingMetrics.getInternalErrorCount()).toBeGreaterThan(0);
  });
});
