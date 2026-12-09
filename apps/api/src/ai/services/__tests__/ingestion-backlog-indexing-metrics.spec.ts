import { Readable } from 'stream';
import {
  ChunkProvenance,
  ChunkingConfig,
  DataClassification,
  DocumentChunk,
  DocumentFormat,
  IDocumentChunkerPort,
  IDocumentNormalizerPort,
  IDocumentParserPort,
  IIngestionJobRepositoryPort,
  IKnowledgeChunkRepositoryPort,
  IKnowledgeDocumentRepositoryPort,
  IngestionBacklogSummary,
  IngestionJob,
  IngestionStatus,
  InitialKnowledgeCategory,
  KnowledgeDocument,
} from '@kinergy-platform/core';
import { PrismaIngestionJobRepository } from '../../../../../../packages/core/src/ai/infrastructure/persistence/prisma/repositories/prisma-ingestion-job.repository';
import { ObjectStoragePort } from '../../../platform/storage/ports/object-storage.port';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AI_METRIC_NAMES, PROHIBITED_METRIC_LABELS } from '../../observability/ai-metrics.types';
import { AiTracingService } from '../../observability/ai-tracing.service';
import { StructuredAiLoggerService } from '../../observability/structured-ai-logger.service';
import { DocumentContentValidatorService } from '../document-content-validator.service';
import { DocumentProcessingPipelineService } from '../document-processing-pipeline.service';
import { IngestionOrchestratorService } from '../ingestion-orchestrator.service';
import { IngestionRecoveryWorker } from '../ingestion-recovery.worker';
import { SecureDocumentUploadService } from '../secure-document-upload.service';

function createBacklogHarness(options?: { indexDocumentImpl?: jest.Mock }) {
  const docs = new Map<string, KnowledgeDocument>();
  const jobs = new Map<string, IngestionJob>();
  const storedObjects = new Map<string, Buffer>();

  const storagePort: jest.Mocked<ObjectStoragePort> = {
    upload: jest.fn(async (tenantId, partition, fileName, buffer) => {
      const key = `${tenantId}/${partition}/${fileName}`;
      storedObjects.set(key, Buffer.from(buffer));
      return {
        key,
        bucket: 'kinergy-test',
        size: buffer.length,
        etag: 'etag-1',
        mimeType: 'text/plain',
      };
    }),
    download: jest.fn(async (_tenantId, key) => {
      const buf = storedObjects.get(key);
      if (!buf) throw new Error('Not found');
      return {
        data: Readable.from([buf]),
        mimeType: 'text/plain',
        size: buf.length,
      };
    }),
    delete: jest.fn(async (_tenantId, key) => {
      storedObjects.delete(key);
    }),
    exists: jest.fn(async (_tenantId, key) => storedObjects.has(key)),
    getSignedUrl: jest.fn(),
  } as unknown as jest.Mocked<ObjectStoragePort>;

  const documentRepo: jest.Mocked<IKnowledgeDocumentRepositoryPort> = {
    save: jest.fn(async (doc: KnowledgeDocument) => {
      docs.set(doc.id.toString(), doc);
      return doc;
    }),
    findById: jest.fn(async (tenantId: string, id: string) => {
      const doc = docs.get(id);
      return doc && doc.tenantId === tenantId ? doc : null;
    }),
    findByChecksum: jest.fn(async () => null),
    findAll: jest.fn(async () => []),
    count: jest.fn(async () => 0),
    softDelete: jest.fn(async () => undefined),
  } as unknown as jest.Mocked<IKnowledgeDocumentRepositoryPort>;

  const computeSummaryFromInMemoryJobs = (windowMinutes = 60): IngestionBacklogSummary => {
    const measuredAt = new Date();
    const windowStart = new Date(measuredAt.getTime() - windowMinutes * 60_000);
    let pendingUploaded = 0;
    let retryPending = 0;
    let running = 0;
    let completed = 0;
    let terminalFailed = 0;
    let cancelled = 0;
    let completedInWindow = 0;
    let oldestPendingCreatedAt: Date | null = null;

    for (const j of jobs.values()) {
      switch (j.status) {
        case IngestionStatus.UPLOADED:
          pendingUploaded += 1;
          if (!oldestPendingCreatedAt || j.createdAt < oldestPendingCreatedAt) {
            oldestPendingCreatedAt = j.createdAt;
          }
          break;
        case IngestionStatus.VALIDATING:
        case IngestionStatus.PROCESSING:
        case IngestionStatus.INDEXING:
          running += 1;
          break;
        case IngestionStatus.READY:
          completed += 1;
          if (j.completedAt && j.completedAt >= windowStart) {
            completedInWindow += 1;
          }
          break;
        case IngestionStatus.FAILED:
          if (j.nextRetryAt) {
            retryPending += 1;
          } else {
            terminalFailed += 1;
          }
          break;
        case IngestionStatus.CANCELLED:
          cancelled += 1;
          break;
      }
    }

    return {
      pendingUploaded,
      retryPending,
      running,
      completed,
      terminalFailed,
      cancelled,
      oldestPendingAgeMs: oldestPendingCreatedAt
        ? Math.max(0, measuredAt.getTime() - oldestPendingCreatedAt.getTime())
        : 0,
      completedInWindow,
      windowMinutes,
      lastCompletedAt: null,
      measuredAt,
    };
  };

  const ingestionJobRepo: jest.Mocked<IIngestionJobRepositoryPort> = {
    save: jest.fn(async (job: IngestionJob) => {
      jobs.set(job.id, job);
      return job;
    }),
    findById: jest.fn(async (tenantId: string, id: string) => {
      const job = jobs.get(id);
      return job && job.tenantId === tenantId ? job : null;
    }),
    findByVersionId: jest.fn(async (_tenantId: string, versionId: string) =>
      Array.from(jobs.values()).filter((j) => j.documentVersionId === versionId),
    ),
    findByDocumentId: jest.fn().mockResolvedValue([]),
    findAll: jest.fn().mockResolvedValue({ items: [], total: 0 }),
    findActiveJobByVersionId: jest.fn().mockResolvedValue(null),
    findPendingRetries: jest.fn().mockResolvedValue([]),
    findPendingUploads: jest.fn().mockResolvedValue([]),
    findStaleActiveJobs: jest.fn().mockResolvedValue([]),
    getBacklogSummary: jest.fn(async (windowMinutes = 60) =>
      computeSummaryFromInMemoryJobs(windowMinutes),
    ),
  };

  const logger = new StructuredAiLoggerService();
  const metrics = new AiMetricsService(undefined, { enabled: true });
  const tracing = new AiTracingService(undefined, { enabled: true });
  const contentValidator = new DocumentContentValidatorService(DEFAULT_AI_CONFIG);

  const indexDocument =
    options?.indexDocumentImpl ??
    jest.fn().mockResolvedValue({
      indexed: true,
      chunkCount: 2,
      embeddingModel: 'bge-m3:latest',
    });

  const uploadService = new SecureDocumentUploadService(
    storagePort,
    documentRepo,
    ingestionJobRepo,
    contentValidator,
    undefined,
    undefined,
    logger,
    metrics,
    tracing,
  );

  const orchestrator = new IngestionOrchestratorService(
    documentRepo,
    ingestionJobRepo,
    storagePort,
    { indexDocument },
    undefined,
    contentValidator,
    undefined,
    undefined,
    undefined,
    logger,
    metrics,
    tracing,
  );

  const recoveryWorker = new IngestionRecoveryWorker(
    ingestionJobRepo,
    orchestrator,
    { enabled: false, staleThresholdMs: 300_000, batchSize: 10 },
    logger,
    metrics,
  );

  return {
    docs,
    jobs,
    metrics,
    storagePort,
    documentRepo,
    ingestionJobRepo,
    uploadService,
    orchestrator,
    recoveryWorker,
  };
}

async function seedUpload(
  harness: ReturnType<typeof createBacklogHarness>,
  fileName = 'guide.txt',
) {
  const buffer = Buffer.from('Clinic operating policy and scheduling guidelines.');
  return harness.uploadService.uploadDocument({
    tenantId: 'tenant-1',
    uploadedBy: 'user-1',
    category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
    dataClassification: DataClassification.INTERNAL,
    file: {
      originalFileName: fileName,
      mimeType: 'text/plain',
      buffer,
      size: buffer.length,
    },
  });
}

describe('AI-11.5.6 — Ingestion Backlog, Throughput, and Indexing Metrics', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('1. counts pending UPLOADED and RETRY_PENDING jobs in ai_ingestion_queue_depth', async () => {
    const harness = createBacklogHarness();
    await seedUpload(harness, 'doc-1.txt');
    const second = await seedUpload(harness, 'doc-2.txt');

    // Move second job into RETRY_PENDING (FAILED + nextRetryAt != null)
    const secondJob = (await harness.ingestionJobRepo.findById('tenant-1', second.ingestionJobId))!;
    secondJob.startValidation();
    secondJob.fail('STORAGE_TIMEOUT', 'Transient timeout');
    (secondJob as unknown as { _nextRetryAt: Date | null })._nextRetryAt = new Date(
      Date.now() + 5_000,
    );
    await harness.ingestionJobRepo.save(secondJob);

    await harness.recoveryWorker.refreshBacklogMetrics();

    const queueDepth = harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_QUEUE_DEPTH);
    expect(queueDepth?.scalarSeries.find((p) => p.labels.status === 'UPLOADED')?.value).toBe(1);
    expect(queueDepth?.scalarSeries.find((p) => p.labels.status === 'RETRY_PENDING')?.value).toBe(
      1,
    );
  });

  it('2. excludes running jobs from pending queue depth and tracks them in ai_ingestion_jobs_state', async () => {
    const harness = createBacklogHarness();
    const { ingestionJobId } = await seedUpload(harness);
    const job = (await harness.ingestionJobRepo.findById('tenant-1', ingestionJobId))!;
    job.startValidation();
    job.startProcessing();
    await harness.ingestionJobRepo.save(job);

    await harness.recoveryWorker.refreshBacklogMetrics();

    const queueDepth = harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_QUEUE_DEPTH);
    expect(queueDepth?.scalarSeries.find((p) => p.labels.status === 'UPLOADED')?.value).toBe(0);
    expect(queueDepth?.scalarSeries.find((p) => p.labels.status === 'RETRY_PENDING')?.value).toBe(
      0,
    );

    const jobsState = harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_JOBS_STATE);
    expect(jobsState?.scalarSeries.find((p) => p.labels.state === 'RUNNING')?.value).toBe(1);
    expect(jobsState?.scalarSeries.find((p) => p.labels.state === 'PENDING')?.value).toBe(0);
  });

  it('3. counts permanently failed jobs separately from retry-pending jobs', async () => {
    const harness = createBacklogHarness();
    const { ingestionJobId } = await seedUpload(harness);
    const job = (await harness.ingestionJobRepo.findById('tenant-1', ingestionJobId))!;
    job.startValidation();
    job.fail('MALFORMED_CONTENT', 'Permanent validation failure');
    await harness.ingestionJobRepo.save(job);

    await harness.recoveryWorker.refreshBacklogMetrics();

    const jobsState = harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_JOBS_STATE);
    expect(jobsState?.scalarSeries.find((p) => p.labels.state === 'FAILED')?.value).toBe(1);
    expect(jobsState?.scalarSeries.find((p) => p.labels.state === 'RETRY_PENDING')?.value).toBe(0);
  });

  it('4. clears pending counts when jobs complete and tracks COMPLETED + trailing window', async () => {
    const harness = createBacklogHarness();
    const { ingestionJobId } = await seedUpload(harness);

    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');
    await harness.recoveryWorker.refreshBacklogMetrics();

    const queueDepth = harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_QUEUE_DEPTH);
    expect(queueDepth?.scalarSeries.find((p) => p.labels.status === 'UPLOADED')?.value).toBe(0);

    const jobsState = harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_JOBS_STATE);
    expect(jobsState?.scalarSeries.find((p) => p.labels.state === 'COMPLETED')?.value).toBe(1);

    const windowCompleted = harness.metrics.getMetricSnapshot(
      AI_METRIC_NAMES.INGESTION_COMPLETED_WINDOW,
    );
    expect(windowCompleted?.scalarSeries[0]?.value).toBe(1);
  });

  it('5. computes oldest pending age from MIN(createdAt) of UPLOADED jobs and resets to 0 when empty', async () => {
    const harness = createBacklogHarness();
    const { ingestionJobId } = await seedUpload(harness);
    const job = (await harness.ingestionJobRepo.findById('tenant-1', ingestionJobId))!;
    // Backdate createdAt by 30 seconds
    (job as unknown as { _createdAt: Date })._createdAt = new Date(Date.now() - 30_000);
    await harness.ingestionJobRepo.save(job);

    await harness.recoveryWorker.refreshBacklogMetrics();
    const ageSnap = harness.metrics.getMetricSnapshot(
      AI_METRIC_NAMES.INGESTION_OLDEST_PENDING_AGE_MS,
    );
    expect(ageSnap?.scalarSeries[0]?.value).toBeGreaterThanOrEqual(29_000);

    // Complete job -> oldest pending age resets to 0
    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');
    await harness.recoveryWorker.refreshBacklogMetrics();
    const clearedAgeSnap = harness.metrics.getMetricSnapshot(
      AI_METRIC_NAMES.INGESTION_OLDEST_PENDING_AGE_MS,
    );
    expect(clearedAgeSnap?.scalarSeries[0]?.value).toBe(0);
  });

  it('6. ensures retries do not create extra logical jobs in ai_ingestion_jobs_total', async () => {
    const indexDocumentImpl = jest
      .fn()
      .mockRejectedValueOnce(new Error('Transient timeout'))
      .mockResolvedValueOnce({ indexed: true, chunkCount: 2, embeddingModel: 'bge-m3:latest' });
    const harness = createBacklogHarness({ indexDocumentImpl });
    const { ingestionJobId } = await seedUpload(harness);

    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');
    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');

    const jobsTotal = harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_JOBS_TOTAL);
    expect(jobsTotal?.scalarSeries.find((p) => p.labels.outcome === 'ACCEPTED')?.value).toBe(1);
    expect(jobsTotal?.scalarSeries.find((p) => p.labels.outcome === 'READY')?.value).toBe(1);
  });

  it('7. increments ai_documents_indexed_total once per READY transition and ignores repeated processJob calls', async () => {
    const harness = createBacklogHarness();
    const { ingestionJobId } = await seedUpload(harness);

    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');
    // Re-invoking processJob on already READY job is idempotent
    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');

    const indexedSnap = harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.DOCUMENTS_INDEXED_TOTAL);
    expect(indexedSnap?.scalarSeries.find((p) => p.labels.outcome === 'READY')?.value).toBe(1);
  });

  it('8. does not increment ai_documents_indexed_total when indexing fails or only uploaded', async () => {
    const indexDocumentImpl = jest.fn().mockRejectedValue(new Error('Malformed content'));
    const harness = createBacklogHarness({ indexDocumentImpl });
    const { ingestionJobId } = await seedUpload(harness);

    // Upload only -> 0 indexed
    expect(
      harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.DOCUMENTS_INDEXED_TOTAL)?.scalarSeries,
    ).toEqual([]);

    // Failed indexing -> still 0 indexed
    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');
    expect(
      harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.DOCUMENTS_INDEXED_TOTAL)?.scalarSeries,
    ).toEqual([]);
  });

  it('9. counts only persisted chunks in ai_chunks_created_total (never failed saveChunks)', async () => {
    const metrics = new AiMetricsService(undefined, { enabled: true });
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
      content: 'Persisted chunk text',
      tokenCount: 4,
      language: 'en',
      provenance,
      metadata: {},
    });

    const parser = {
      parserName: 'test-parser',
      validateCompatibility: jest.fn().mockResolvedValue({ isCompatible: true }),
      parse: jest.fn().mockResolvedValue({
        documentId: 'doc-1',
        documentVersionId: 'ver-1',
        sourceFormat: DocumentFormat.TXT,
        blocks: [{ type: 'paragraph', text: 'Persisted chunk text', order: 0 }],
        metadata: { pageCount: 1 },
      }),
    } as unknown as jest.Mocked<IDocumentParserPort>;

    const normalizer = {
      normalize: jest.fn().mockReturnValue({
        documentId: 'doc-1',
        documentVersionId: 'ver-1',
        sourceFormat: DocumentFormat.TXT,
        blocks: [{ type: 'paragraph', text: 'Persisted chunk text', order: 0 }],
        documentLanguage: { language: 'en', confidence: 0.99 },
        normalizationConfig: { version: '1.0' },
      }),
    } as unknown as jest.Mocked<IDocumentNormalizerPort>;

    const chunker = {
      chunk: jest.fn().mockReturnValue([chunk]),
    } as unknown as jest.Mocked<IDocumentChunkerPort>;

    const chunkRepo: jest.Mocked<IKnowledgeChunkRepositoryPort> = {
      saveChunks: jest
        .fn()
        .mockRejectedValueOnce(new Error('DB write error'))
        .mockResolvedValueOnce(undefined),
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

    // Failed persistence does not increment ai_chunks_created_total
    await expect(
      pipeline.processDocument({
        tenantId: 'tenant-1',
        documentId: 'doc-1',
        versionId: 'ver-1',
        versionNumber: 1,
        mimeType: 'text/plain',
        buffer: Buffer.from('Persisted chunk text', 'utf8'),
        config: ChunkingConfig.default(),
      }),
    ).rejects.toThrow('DB write error');
    expect(metrics.getMetricSnapshot(AI_METRIC_NAMES.CHUNKS_CREATED_TOTAL)?.scalarSeries).toEqual(
      [],
    );

    // Successful persistence increments by saved chunk count (1)
    await pipeline.processDocument({
      tenantId: 'tenant-1',
      documentId: 'doc-1',
      versionId: 'ver-1',
      versionNumber: 1,
      mimeType: 'text/plain',
      buffer: Buffer.from('Persisted chunk text', 'utf8'),
      config: ChunkingConfig.default(),
    });
    const chunksSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.CHUNKS_CREATED_TOTAL);
    expect(chunksSnap?.scalarSeries.reduce((s, p) => s + p.value, 0)).toBe(1);
  });

  it('10. counts each reprocessed document revision once in ai_documents_indexed_total', async () => {
    const harness = createBacklogHarness();
    const v1 = await seedUpload(harness, 'policy-v1.txt');
    const v2 = await seedUpload(harness, 'policy-v2.txt');

    await harness.orchestrator.processJob(v1.ingestionJobId, 'tenant-1');
    await harness.orchestrator.processJob(v2.ingestionJobId, 'tenant-1');

    const indexedSnap = harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.DOCUMENTS_INDEXED_TOTAL);
    expect(indexedSnap?.scalarSeries.find((p) => p.labels.outcome === 'READY')?.value).toBe(2);
  });

  it('11. reconciles metric gauges cleanly across poll cycles after state transitions', async () => {
    const harness = createBacklogHarness();
    const { ingestionJobId } = await seedUpload(harness);

    await harness.recoveryWorker.poll();
    expect(
      harness.metrics
        .getMetricSnapshot(AI_METRIC_NAMES.INGESTION_QUEUE_DEPTH)
        ?.scalarSeries.find((p) => p.labels.status === 'UPLOADED')?.value,
    ).toBe(1);

    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');
    await harness.recoveryWorker.poll();
    expect(
      harness.metrics
        .getMetricSnapshot(AI_METRIC_NAMES.INGESTION_QUEUE_DEPTH)
        ?.scalarSeries.find((p) => p.labels.status === 'UPLOADED')?.value,
    ).toBe(0);
    expect(
      harness.metrics
        .getMetricSnapshot(AI_METRIC_NAMES.INGESTION_JOBS_STATE)
        ?.scalarSeries.find((p) => p.labels.state === 'COMPLETED')?.value,
    ).toBe(1);
  });

  it('12. executes bounded aggregate queries in PrismaIngestionJobRepository.getBacklogSummary() with bounded metric labels', async () => {
    const now = Date.now();
    const mockPrisma = {
      ingestionJob: {
        groupBy: jest.fn().mockResolvedValue([
          { status: IngestionStatus.UPLOADED, _count: { _all: 3 } },
          { status: IngestionStatus.PROCESSING, _count: { _all: 2 } },
          { status: IngestionStatus.READY, _count: { _all: 10 } },
          { status: IngestionStatus.FAILED, _count: { _all: 4 } },
          { status: IngestionStatus.CANCELLED, _count: { _all: 1 } },
        ]),
        count: jest
          .fn()
          .mockResolvedValueOnce(1) // retryPending
          .mockResolvedValueOnce(5), // completedInWindow
        aggregate: jest
          .fn()
          .mockResolvedValueOnce({
            _min: { createdAt: new Date(now - 12_000) },
          })
          .mockResolvedValueOnce({
            _max: { completedAt: new Date(now - 5_000) },
          }),
        findMany: jest.fn(),
      },
    };

    const repo = new PrismaIngestionJobRepository(mockPrisma as never);
    const summary = await repo.getBacklogSummary(20000); // clamped to 10080 min (7d)

    expect(mockPrisma.ingestionJob.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.ingestionJob.groupBy).toHaveBeenCalledTimes(1);
    expect(mockPrisma.ingestionJob.aggregate).toHaveBeenCalledTimes(2);
    expect(summary.pendingUploaded).toBe(3);
    expect(summary.retryPending).toBe(1);
    expect(summary.running).toBe(2);
    expect(summary.completed).toBe(10);
    expect(summary.terminalFailed).toBe(3);
    expect(summary.cancelled).toBe(1);
    expect(summary.completedInWindow).toBe(5);
    expect(summary.windowMinutes).toBe(10080);
    expect(summary.oldestPendingAgeMs).toBeGreaterThanOrEqual(11_000);

    const metrics = new AiMetricsService(undefined, { enabled: true });
    metrics.recordIngestionBacklog(summary);
    for (const metricName of [
      AI_METRIC_NAMES.INGESTION_QUEUE_DEPTH,
      AI_METRIC_NAMES.INGESTION_OLDEST_PENDING_AGE_MS,
      AI_METRIC_NAMES.INGESTION_JOBS_STATE,
      AI_METRIC_NAMES.INGESTION_COMPLETED_WINDOW,
    ]) {
      const snap = metrics.getMetricSnapshot(metricName);
      expect(snap).toBeDefined();
      for (const point of snap!.scalarSeries) {
        for (const labelKey of Object.keys(point.labels)) {
          expect(PROHIBITED_METRIC_LABELS).not.toContain(labelKey);
        }
      }
    }
  });
});
