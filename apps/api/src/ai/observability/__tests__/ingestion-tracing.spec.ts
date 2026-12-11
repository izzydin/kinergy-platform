import { createHash } from 'crypto';
import { Readable } from 'stream';
import {
  ChunkId,
  ChunkingConfig,
  DataClassification,
  DocumentChunk,
  DocumentFormat,
  DocumentLifecycleStatus,
  EmbeddingProfile,
  EmbeddingType,
  ExtractedDocument,
  IDocumentChunkerPort,
  IDocumentIndexingPort,
  IDocumentNormalizerPort,
  IDocumentParserPort,
  IEmbeddingProviderPort,
  IIndexGenerationRepositoryPort,
  IIngestionJobRepositoryPort,
  IKnowledgeChunkRepositoryPort,
  IKnowledgeDocumentRepositoryPort,
  IVectorIndexingJobRepositoryPort,
  IVectorStorePort,
  IndexGeneration,
  IngestionJob,
  IngestionStatus,
  InitialKnowledgeCategory,
  KnowledgeApprovalStatus,
  KnowledgeDocument,
  NormalizationPolicy,
  NormalizedDocument,
  PoolingStrategy,
  UnauthorizedDocumentAccessException,
  VisibilityScope,
} from '@kinergy-platform/core';
import { CorrelationContext } from '../../../platform/audit/correlation-context';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import { ObjectStoragePort } from '../../../platform/storage/ports/object-storage.port';
import { AiConfiguration } from '../../config/ai.config';
import { DocumentContentValidatorService } from '../../services/document-content-validator.service';
import { DocumentProcessingPipelineService } from '../../services/document-processing-pipeline.service';
import { EmbeddingGenerationPipelineService } from '../../services/embedding-generation-pipeline.service';
import { VectorIndexingOrchestratorService } from '../../services/indexing/vector-indexing-orchestrator.service';
import { IngestionOrchestratorService } from '../../services/ingestion-orchestrator.service';
import { IngestionRecoveryWorker } from '../../services/ingestion-recovery.worker';
import { SecureDocumentUploadService } from '../../services/secure-document-upload.service';
import { AiMetricsService } from '../ai-metrics.service';
import { AiTracingService } from '../ai-tracing.service';
import { AiSpanRecord } from '../ai-tracing.types';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';
import { TraceContext } from '../trace-context';

describe('AI-11.3.07 Asynchronous Document Ingestion Distributed Tracing', () => {
  const createTracing = () => {
    const exported: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      {
        exportSpan: (span) => {
          exported.push(span);
        },
      },
      { enabled: true, sampleRate: 1 },
    );
    return { exported, tracing };
  };

  const makeMockDocument = (
    tenantId = 'tenant-1',
    docId = 'doc-1',
    versionId = 'ver-1',
    checksum = '',
  ): KnowledgeDocument => {
    return {
      id: { toString: () => docId },
      tenantId,
      title: 'Clinic Policy',
      category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
      dataClassification: DataClassification.INTERNAL,
      visibilityScope: VisibilityScope.ALL_STAFF,
      lifecycleStatus: DocumentLifecycleStatus.ACTIVE,
      approvalStatus: KnowledgeApprovalStatus.APPROVED_FOR_RAG,
      activeVersionId: null,
      isDeleted: () => false,
      isEligibleForRetrieval: () => true,
      activateVersion: jest.fn(),
      getVersionById: jest.fn().mockReturnValue({
        id: versionId,
        versionNumber: 1,
        originalFileName: 'secret-patient-intake.pdf',
        mimeType: 'text/plain',
        storageKey: `${tenantId}/knowledge_base/opaque.txt`,
        checksum,
      }),
      getAllVersions: jest.fn().mockReturnValue([]),
      approveForRag: jest.fn(),
      quarantine: jest.fn(),
      softDelete: jest.fn(),
    } as unknown as KnowledgeDocument;
  };

  it('creates upload spans, closes upload trace immediately, and links async background worker trace with correlationId', async () => {
    const { exported, tracing } = createTracing();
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
      findPendingUploads: jest.fn().mockResolvedValue([]),
      findPendingRetries: jest.fn().mockResolvedValue([]),
    } as unknown as IIngestionJobRepositoryPort;

    const fileContent = Buffer.from(
      'SYNTHETIC_DOCUMENT_CONTENT_MARKER clinic intake guidelines',
      'utf8',
    );
    const storagePort = {
      upload: jest.fn().mockResolvedValue({ key: 'tenant-1/knowledge_base/synthetic.txt' }),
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

    const parser = {
      parserName: 'plain-text',
      validateCompatibility: jest.fn().mockResolvedValue({ isCompatible: true }),
      parse: jest.fn().mockResolvedValue({
        blocks: [{ text: 'SYNTHETIC_DOCUMENT_CONTENT_MARKER clinic intake guidelines' }],
        metadata: { pageCount: 1 },
      } as unknown as ExtractedDocument),
    } as unknown as IDocumentParserPort;

    const normalizer = {
      normalize: jest.fn().mockResolvedValue({
        blocks: [{ text: 'SYNTHETIC_DOCUMENT_CONTENT_MARKER clinic intake guidelines' }],
        normalizationConfig: { version: '1.0' },
        documentLanguage: { language: 'en' },
      } as unknown as NormalizedDocument),
    } as unknown as IDocumentNormalizerPort;

    let observedPipelineCtxTraceId: string | undefined;
    const chunker = {
      chunk: jest.fn((_doc: NormalizedDocument, _cfg: ChunkingConfig) => {
        observedPipelineCtxTraceId = TraceContext.current()?.traceId;
        return [
          {
            id: { value: 'chunk-1' },
            documentId: '',
            documentVersionId: '',
            sequence: 1,
            checksum: 'c1',
            tokenCount: 12,
            content: 'SYNTHETIC_DOCUMENT_CONTENT_MARKER clinic intake guidelines',
          },
        ] as unknown as DocumentChunk[];
      }),
    } as unknown as IDocumentChunkerPort;

    // Make chunker populate matching doc/version IDs dynamically via chunkRepo spy or orchestrator
    const chunkRepo = {
      saveChunks: jest.fn().mockResolvedValue(undefined),
      findByVersionId: jest.fn().mockResolvedValue([]),
    } as unknown as IKnowledgeChunkRepositoryPort;

    const pipeline = new DocumentProcessingPipelineService(
      parser,
      normalizer,
      chunker,
      chunkRepo,
      storagePort,
      logger,
      tracing,
    );

    const indexingPort: IDocumentIndexingPort = {
      indexDocument: jest.fn().mockResolvedValue({
        indexed: true,
        chunkCount: 1,
        embeddingModel: 'bge-m3',
      }),
    };

    const orchestrator = new IngestionOrchestratorService(
      documentRepo,
      jobRepo,
      storagePort,
      indexingPort,
      pipeline,
      contentValidator,
      undefined,
      undefined,
      undefined,
      logger,
      metrics,
      tracing,
    );

    // Override chunker to match created document/version IDs
    (chunker.chunk as jest.Mock).mockImplementation((_doc: NormalizedDocument) => {
      observedPipelineCtxTraceId = TraceContext.current()?.traceId;
      const createdDoc = Array.from(savedDocs.values())[0]!;
      const ver = createdDoc.getCurrentVersion()!;
      return [
        {
          id: { value: 'chunk-1' },
          documentId: createdDoc.id.toString(),
          documentVersionId: ver.id,
          sequence: 1,
          checksum: 'c1',
          tokenCount: 12,
          content: 'SYNTHETIC_DOCUMENT_CONTENT_MARKER clinic intake guidelines',
        },
      ] as unknown as DocumentChunk[];
    });

    const uploadService = new SecureDocumentUploadService(
      storagePort,
      documentRepo,
      jobRepo,
      contentValidator,
      orchestrator,
      undefined,
      logger,
      metrics,
      tracing,
    );

    let workerCorrelationId: string | undefined;
    const originalProcessJob = orchestrator.processJob.bind(orchestrator);
    jest.spyOn(orchestrator, 'processJob').mockImplementation(async (jId, tId, corr, origin) => {
      const res = await originalProcessJob(jId, tId, corr, origin);
      workerCorrelationId = corr;
      return res;
    });

    await CorrelationContext.run(
      {
        correlationId: 'corr-upload-trace-1',
        requestId: 'req-upload-1',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'API',
      },
      () =>
        uploadService.uploadDocument({
          tenantId: 'tenant-1',
          uploadedBy: 'user-1',
          file: {
            originalFileName: 'secret-patient-intake.pdf',
            mimeType: 'text/plain',
            buffer: fileContent,
            size: fileContent.length,
          },
        }),
    );

    // Upload spans must already be exported before background job finishes
    const uploadSpanBeforeBg = exported.find((s) => s.name === 'ai.ingestion.upload');
    expect(uploadSpanBeforeBg).toBeDefined();

    await new Promise((r) => setTimeout(r, 40));

    const jobCreateSpan = exported.find((s) => s.name === 'ai.ingestion.job_create');
    const workerSpan = exported.find((s) => s.name === 'ai.ingestion.job');

    expect(workerSpan).toBeDefined();
    expect(workerSpan!.parentSpanId).toBeUndefined();
    expect(workerSpan!.traceId).not.toBe(uploadSpanBeforeBg!.traceId);
    expect(workerSpan!.links).toEqual([
      {
        traceId: jobCreateSpan!.traceId,
        spanId: jobCreateSpan!.spanId,
        correlationId: 'corr-upload-trace-1',
      },
    ]);
    expect(workerCorrelationId).toBe('corr-upload-trace-1');
    expect(observedPipelineCtxTraceId).toBe(workerSpan!.traceId);

    const spanNames = exported.map((s) => s.name);
    expect(spanNames).toEqual(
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
        'ai.ingestion.publish',
      ]),
    );

    // Privacy check: no filenames, document text, or tenant/user IDs in any span
    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain('secret-patient-intake.pdf');
    expect(serialized).not.toContain('SYNTHETIC_DOCUMENT_CONTENT_MARKER');
    expect(serialized).not.toContain('tenant-1');
    expect(serialized).not.toContain('user-1');
  });

  it('instruments document embedding and vector persistence spans under VectorIndexingOrchestratorService', async () => {
    const { exported, tracing } = createTracing();
    const logger = new StructuredAiLoggerService();
    const metrics = new AiMetricsService(undefined, { enabled: true });

    const profile = EmbeddingProfile.create({
      provider: 'ollama',
      modelName: 'bge-m3',
      modelVersion: 'latest',
      modelDigest: '7907646426070047a77226ac3e684fbbe8410524f7b4a74d02837e43f2146bab',
      dimensions: 3,
      tokenizerIdentity: 'xlm-roberta',
      normalizationPolicy: NormalizationPolicy.UNIT_L2,
      poolingStrategy: PoolingStrategy.CLS,
      embeddingType: EmbeddingType.DENSE,
    });
    const generation = IndexGeneration.create({
      tenantId: 'tenant-1',
      generationNumber: 1,
      profile,
      targetChunkCount: 1,
    });

    const embeddingProvider = {
      generateEmbedding: jest.fn().mockResolvedValue([0.1, 0.2, 0.3]),
    } as unknown as IEmbeddingProviderPort;

    const config = {
      embeddingProvider: 'ollama',
      embeddingBatchSize: 8,
      timeoutMs: 5000,
    } as unknown as AiConfiguration;

    const embeddingPipeline = new EmbeddingGenerationPipelineService(
      embeddingProvider,
      config,
      logger,
      metrics,
      tracing,
    );

    const vectorStore = {
      findByDocumentVersionId: jest.fn().mockResolvedValue([]),
      upsertBatch: jest.fn().mockResolvedValue(undefined),
    } as unknown as IVectorStorePort;

    const vJob = {
      id: 'vj-1',
      processedChunks: 0,
      failedChunks: 0,
      setTotalChunks: jest.fn(),
      complete: jest.fn(),
      fail: jest.fn(),
      batchSize: 8,
      incrementProcessed: jest.fn(),
    };

    const vectorIndexer = new VectorIndexingOrchestratorService(
      {
        findActiveByTenantId: jest.fn().mockResolvedValue(generation),
        listByTenantId: jest.fn().mockResolvedValue([generation]),
      } as unknown as IIndexGenerationRepositoryPort,
      vectorStore,
      {
        findActiveByScope: jest.fn().mockResolvedValue(null),
        findByVersionAndGeneration: jest.fn().mockResolvedValue(null),
        save: jest.fn().mockResolvedValue(vJob),
        claimJob: jest.fn().mockResolvedValue(vJob),
      } as unknown as IVectorIndexingJobRepositoryPort,
      {
        findByVersionId: jest.fn().mockResolvedValue([
          {
            id: ChunkId.fromString('c-1'),
            documentId: 'doc-1',
            documentVersionId: 'ver-1',
            sequence: 1,
            checksum: 'abc',
            provenance: { checksum: 'abc' },
            tokenCount: 10,
            content: 'SYNTHETIC_DOCUMENT_CONTENT_MARKER chunk',
          },
        ]),
      } as unknown as IKnowledgeChunkRepositoryPort,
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
      {
        findById: jest.fn().mockResolvedValue(makeMockDocument('tenant-1', 'doc-1', 'ver-1')),
      } as unknown as IKnowledgeDocumentRepositoryPort,
      logger,
      tracing,
    );

    await vectorIndexer.indexDocument({
      tenantId: 'tenant-1',
      documentId: 'doc-1',
      versionId: 'ver-1',
      versionNumber: 1,
      mimeType: 'text/plain',
      storageKey: 'k1',
    });

    const embSpan = exported.find((s) => s.name === 'ai.embedding.document');
    const persistSpan = exported.find((s) => s.name === 'ai.vector.persist');
    expect(embSpan).toBeDefined();
    expect(embSpan!.attributes['ai.provider']).toBe('ollama');
    expect(embSpan!.attributes['ai.model']).toBe('bge-m3');
    expect(persistSpan).toBeDefined();
    expect(persistSpan!.outcome).toBe('SUCCESS');
    expect(JSON.stringify(exported)).not.toContain('SYNTHETIC_DOCUMENT_CONTENT_MARKER');
  });

  it('creates separate attempt spans for retryable failure and subsequent recovery, and marks terminal failure', async () => {
    const { exported, tracing } = createTracing();
    const logger = new StructuredAiLoggerService();
    const metrics = new AiMetricsService(undefined, { enabled: true });

    const job = IngestionJob.create({
      tenantId: 'tenant-1',
      documentId: 'doc-1',
      documentVersionId: 'ver-1',
      maxAttempts: 2,
    });

    const content = Buffer.from('hello world', 'utf8');
    const checksum = createHash('sha256').update(content).digest('hex');
    const doc = makeMockDocument('tenant-1', 'doc-1', 'ver-1', checksum);

    const jobRepo = {
      findById: jest.fn().mockResolvedValue(job),
      save: jest.fn(async (j: IngestionJob) => j),
      findPendingUploads: jest.fn().mockResolvedValue([]),
      findPendingRetries: jest.fn().mockResolvedValue([job]),
      findStaleActiveJobs: jest.fn().mockResolvedValue([]),
    } as unknown as IIngestionJobRepositoryPort;

    const indexingPort: IDocumentIndexingPort = {
      indexDocument: jest
        .fn()
        .mockRejectedValueOnce(new Error('ETIMEDOUT vector store temporary timeout'))
        .mockResolvedValueOnce({ indexed: true, chunkCount: 1, embeddingModel: 'bge-m3' }),
    };

    const orchestrator = new IngestionOrchestratorService(
      {
        findById: jest.fn().mockResolvedValue(doc),
        save: jest.fn().mockResolvedValue(doc),
      } as unknown as IKnowledgeDocumentRepositoryPort,
      jobRepo,
      {
        exists: jest.fn().mockResolvedValue(true),
        download: jest.fn().mockImplementation(async () => ({ data: Readable.from(content) })),
      } as unknown as ObjectStoragePort,
      indexingPort,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      logger,
      metrics,
      tracing,
    );

    // Attempt 1 -> transient retry scheduled
    await orchestrator.processJob(job.id, 'tenant-1', 'corr-retry-1');
    expect(job.status).toBe(IngestionStatus.VALIDATING);

    // Attempt 2 -> recovery via IngestionRecoveryWorker without originTrace
    const worker = new IngestionRecoveryWorker(jobRepo, orchestrator, { enabled: false });
    await worker.poll();
    await new Promise((r) => setTimeout(r, 30));

    const jobSpans = exported.filter((s) => s.name === 'ai.ingestion.job');
    expect(jobSpans.length).toBe(2);
    expect(jobSpans[0]!.traceId).not.toBe(jobSpans[1]!.traceId);
    expect(jobSpans[0]!.status).toBe('ERROR');
    expect(jobSpans[0]!.attributes['ingestion.is_terminal']).toBe(false);
    expect(jobSpans[1]!.status).toBe('OK');
    expect(jobSpans[1]!.outcome).toBe('SUCCESS');
    expect(jobSpans[1]!.attributes['ingestion.is_terminal']).toBe(true);
  });

  it('marks terminal failure and cooperative cancellation accurately and enforces tenant authorization independently of tracing', async () => {
    const { exported, tracing } = createTracing();
    const logger = new StructuredAiLoggerService();
    const metrics = new AiMetricsService(undefined, { enabled: true });

    const job = IngestionJob.create({
      tenantId: 'tenant-1',
      documentId: 'doc-1',
      documentVersionId: 'ver-1',
      maxAttempts: 1,
    });

    const orchestrator = new IngestionOrchestratorService(
      {
        findById: jest.fn().mockResolvedValue(null),
      } as unknown as IKnowledgeDocumentRepositoryPort,
      {
        findById: jest.fn().mockResolvedValue(job),
        save: jest.fn(async (j: IngestionJob) => j),
      } as unknown as IIngestionJobRepositoryPort,
      {} as unknown as ObjectStoragePort,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      logger,
      metrics,
      tracing,
    );

    // Cross-tenant rejection ignores valid trace context and enforces tenant isolation
    await expect(
      orchestrator.processJob(job.id, 'tenant-attacker', 'corr-auth-1', {
        traceId: '11111111111111111111111111111111',
        spanId: '2222222222222222',
      }),
    ).rejects.toThrow(UnauthorizedDocumentAccessException);

    // Terminal failure on missing document (maxAttempts=1)
    await orchestrator.processJob(job.id, 'tenant-1', 'corr-term-1');
    const terminalSpan = exported.find(
      (s) => s.name === 'ai.ingestion.job' && s.attributes['ingestion.is_terminal'] === true,
    );
    expect(terminalSpan).toBeDefined();
    expect(terminalSpan!.status).toBe('ERROR');

    // Cooperative cancellation
    const cancelledJob = IngestionJob.create({
      tenantId: 'tenant-1',
      documentId: 'doc-2',
      documentVersionId: 'ver-2',
      maxAttempts: 3,
    });
    cancelledJob.startValidation();
    cancelledJob.cancel();
    const cancelOrch = new IngestionOrchestratorService(
      {} as unknown as IKnowledgeDocumentRepositoryPort,
      {
        findById: jest.fn().mockResolvedValue(cancelledJob),
        save: jest.fn(async (j: IngestionJob) => j),
      } as unknown as IIngestionJobRepositoryPort,
      {} as unknown as ObjectStoragePort,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      logger,
      metrics,
      tracing,
    );
    await cancelOrch.processJob(cancelledJob.id, 'tenant-1', 'corr-cancel-1');
    const lastSpan = exported[exported.length - 1]!;
    expect(lastSpan.name).toBe('ai.ingestion.job');
    expect(lastSpan.status).toBe('OK');
  });

  it('isolates concurrent jobs so trace and correlation contexts never leak across jobs', async () => {
    const { exported, tracing } = createTracing();
    const logger = new StructuredAiLoggerService();
    const metrics = new AiMetricsService(undefined, { enabled: true });

    const jobA = IngestionJob.create({
      tenantId: 'tenant-a',
      documentId: 'doc-a',
      documentVersionId: 'ver-a',
    });
    const jobB = IngestionJob.create({
      tenantId: 'tenant-b',
      documentId: 'doc-b',
      documentVersionId: 'ver-b',
    });

    const content = Buffer.from('concurrent content', 'utf8');
    const checksum = createHash('sha256').update(content).digest('hex');

    const orchestrator = new IngestionOrchestratorService(
      {
        findById: jest.fn(async (t: string, d: string) =>
          makeMockDocument(t, d, d.replace('doc', 'ver'), checksum),
        ),
        save: jest.fn(async (d: KnowledgeDocument) => d),
      } as unknown as IKnowledgeDocumentRepositoryPort,
      {
        findById: jest.fn(async (_t: string, id: string) => (id === jobA.id ? jobA : jobB)),
        save: jest.fn(async (j: IngestionJob) => j),
      } as unknown as IIngestionJobRepositoryPort,
      {
        exists: jest.fn().mockResolvedValue(true),
        download: jest.fn().mockImplementation(async () => ({ data: Readable.from(content) })),
      } as unknown as ObjectStoragePort,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      logger,
      metrics,
      tracing,
    );

    await Promise.all([
      orchestrator.processJob(jobA.id, 'tenant-a', 'corr-a'),
      orchestrator.processJob(jobB.id, 'tenant-b', 'corr-b'),
    ]);

    const workerSpans = exported.filter((s) => s.name === 'ai.ingestion.job');
    expect(workerSpans.length).toBe(2);
    expect(workerSpans[0]!.traceId).not.toBe(workerSpans[1]!.traceId);
  });
});
