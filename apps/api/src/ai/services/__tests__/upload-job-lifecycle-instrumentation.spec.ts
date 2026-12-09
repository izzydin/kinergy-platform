import { Readable } from 'stream';
import {
  DataClassification,
  IIngestionJobRepositoryPort,
  IKnowledgeDocumentRepositoryPort,
  IngestionJob,
  IngestionStatus,
  InitialKnowledgeCategory,
  KnowledgeDocument,
} from '@kinergy-platform/core';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { ObjectStoragePort } from '../../../platform/storage/ports/object-storage.port';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AI_METRIC_NAMES } from '../../observability/ai-metrics.types';
import { AiTracingService } from '../../observability/ai-tracing.service';
import { StructuredAiLoggerService } from '../../observability/structured-ai-logger.service';
import { DocumentContentValidatorService } from '../document-content-validator.service';
import { IngestionOrchestratorService } from '../ingestion-orchestrator.service';
import { SecureDocumentUploadService } from '../secure-document-upload.service';

function createBaseHarness(options?: {
  metrics?: AiMetricsService;
  tracing?: AiTracingService;
  logger?: StructuredAiLoggerService;
}) {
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

  const ingestionJobRepo: jest.Mocked<IIngestionJobRepositoryPort> = {
    save: jest.fn(async (job: IngestionJob) => {
      jobs.set(job.id, job);
      return job;
    }),
    findById: jest.fn(async (tenantId: string, id: string) => {
      const job = jobs.get(id);
      return job && job.tenantId === tenantId ? job : null;
    }),
    findByVersionId: jest.fn().mockResolvedValue([]),
    findByDocumentId: jest.fn().mockResolvedValue([]),
    findAll: jest.fn().mockResolvedValue({ items: [], total: 0 }),
    findActiveJobByVersionId: jest.fn().mockResolvedValue(null),
    findPendingRetries: jest.fn().mockResolvedValue([]),
    findPendingUploads: jest.fn().mockResolvedValue([]),
    findStaleActiveJobs: jest.fn().mockResolvedValue([]),
  };

  const contentValidator = new DocumentContentValidatorService(DEFAULT_AI_CONFIG);
  const logger = options?.logger ?? new StructuredAiLoggerService();
  const metrics = options?.metrics ?? new AiMetricsService();
  const tracing = options?.tracing ?? new AiTracingService(undefined, { enabled: true });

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
    {
      indexDocument: jest.fn().mockResolvedValue({
        indexed: true,
        chunkCount: 2,
        embeddingModel: 'bge-m3:latest',
      }),
    },
    undefined,
    contentValidator,
    undefined,
    undefined,
    undefined,
    logger,
    metrics,
    tracing,
  );

  return {
    docs,
    jobs,
    storedObjects,
    storagePort,
    documentRepo,
    ingestionJobRepo,
    logger,
    metrics,
    tracing,
    uploadService,
    orchestrator,
  };
}

describe('AI-11.5.3 — Upload and Ingestion Job Lifecycle Instrumentation', () => {
  const validBuffer = Buffer.from('Clinic onboarding policy and scheduling guidelines.', 'utf8');

  it('1, 5, 7, 12. records upload acceptance, job creation, UPLOADED state, and tenant/document association without starting processing', async () => {
    const logger = new StructuredAiLoggerService();
    const infoSpy = jest.spyOn(logger, 'info');
    const metrics = new AiMetricsService();
    const { uploadService, documentRepo, ingestionJobRepo } = createBaseHarness({
      logger,
      metrics,
    });

    const result = await uploadService.uploadDocument({
      tenantId: 'tenant-1',
      uploadedBy: 'user-1',
      category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
      dataClassification: DataClassification.INTERNAL,
      file: {
        originalFileName: 'policy.txt',
        mimeType: 'text/plain',
        buffer: validBuffer,
        size: validBuffer.length,
      },
    });

    expect(result.ingestionStatus).toBe(IngestionStatus.UPLOADED);
    expect(documentRepo.save).toHaveBeenCalledTimes(1);
    expect(ingestionJobRepo.save).toHaveBeenCalledTimes(1);

    const infoEvents = infoSpy.mock.calls.map((c) => c[0].event);
    expect(infoEvents).toContain('ai.upload.accepted');
    expect(infoEvents).toContain('ai.ingestion.accepted');
    expect(infoEvents).not.toContain('ai.ingestion.started');

    const jobsSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_JOBS_TOTAL);
    const accepted = jobsSnap?.scalarSeries.find((s) => s.labels.outcome === 'ACCEPTED');
    expect(accepted?.value).toBe(1);

    const savedJob = await ingestionJobRepo.findById('tenant-1', result.ingestionJobId);
    expect(savedJob?.documentId).toBe(result.documentId);
    expect(savedJob?.documentVersionId).toBe(result.versionId);
  });

  it('2. records upload rejection and validation rejection metric when content validation fails', async () => {
    const logger = new StructuredAiLoggerService();
    const warnSpy = jest.spyOn(logger, 'warn');
    const metrics = new AiMetricsService();
    const { uploadService, ingestionJobRepo } = createBaseHarness({ logger, metrics });

    await expect(
      uploadService.uploadDocument({
        tenantId: 'tenant-1',
        uploadedBy: 'user-1',
        file: {
          originalFileName: 'empty.txt',
          mimeType: 'text/plain',
          buffer: Buffer.alloc(0),
          size: 0,
        },
      }),
    ).rejects.toThrow();

    expect(ingestionJobRepo.save).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'ai.upload.rejected',
        stage: 'UPLOAD_VALIDATION',
        status: 'REJECTED',
      }),
    );
    const rej = metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_VALIDATION_REJECTIONS);
    expect(rej?.scalarSeries.reduce((s, x) => s + x.value, 0)).toBe(1);
  });

  it('3. records storage failure distinctly and skips job creation', async () => {
    const logger = new StructuredAiLoggerService();
    const errorSpy = jest.spyOn(logger, 'error');
    const metrics = new AiMetricsService();
    const { uploadService, storagePort, ingestionJobRepo } = createBaseHarness({ logger, metrics });
    storagePort.upload.mockRejectedValueOnce(new Error('Object storage unreachable'));

    await expect(
      uploadService.uploadDocument({
        tenantId: 'tenant-1',
        uploadedBy: 'user-1',
        file: {
          originalFileName: 'policy.txt',
          mimeType: 'text/plain',
          buffer: validBuffer,
          size: validBuffer.length,
        },
      }),
    ).rejects.toThrow('Object storage unreachable');

    expect(ingestionJobRepo.save).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'ai.upload.rejected',
        stage: 'STORAGE_UPLOAD',
        status: 'FAILED',
      }),
    );
    const failures = metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_FAILURES);
    expect(failures?.scalarSeries[0]?.labels.stage).toBe('STORAGE_UPLOAD');
  });

  it('4. records document persistence failure and triggers compensating storage cleanup', async () => {
    const logger = new StructuredAiLoggerService();
    const errorSpy = jest.spyOn(logger, 'error');
    const metrics = new AiMetricsService();
    const { uploadService, documentRepo, storagePort } = createBaseHarness({ logger, metrics });
    documentRepo.save.mockRejectedValueOnce(new Error('DB connection lost'));

    await expect(
      uploadService.uploadDocument({
        tenantId: 'tenant-1',
        uploadedBy: 'user-1',
        file: {
          originalFileName: 'policy.txt',
          mimeType: 'text/plain',
          buffer: validBuffer,
          size: validBuffer.length,
        },
      }),
    ).rejects.toThrow('DB connection lost');

    expect(storagePort.delete).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'ai.ingestion.failed',
        stage: 'DOCUMENT_PERSISTENCE',
      }),
    );
  });

  it('6. records job creation failure distinctly without emitting ai.ingestion.accepted', async () => {
    const logger = new StructuredAiLoggerService();
    const infoSpy = jest.spyOn(logger, 'info');
    const errorSpy = jest.spyOn(logger, 'error');
    const metrics = new AiMetricsService();
    const { uploadService, ingestionJobRepo, storagePort } = createBaseHarness({ logger, metrics });
    ingestionJobRepo.save.mockRejectedValueOnce(new Error('IngestionJob insert timeout'));

    await expect(
      uploadService.uploadDocument({
        tenantId: 'tenant-1',
        uploadedBy: 'user-1',
        file: {
          originalFileName: 'policy.txt',
          mimeType: 'text/plain',
          buffer: validBuffer,
          size: validBuffer.length,
        },
      }),
    ).rejects.toThrow('IngestionJob insert timeout');

    expect(storagePort.delete).toHaveBeenCalledTimes(1);
    expect(infoSpy.mock.calls.map((c) => c[0].event)).not.toContain('ai.ingestion.accepted');
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'ai.ingestion.failed',
        stage: 'JOB_CREATION',
      }),
    );
  });

  it('8, 9, 11. instruments processing start, terminal READY completion, and prevents duplicate counting on re-invocation', async () => {
    const logger = new StructuredAiLoggerService();
    const infoSpy = jest.spyOn(logger, 'info');
    const metrics = new AiMetricsService();
    const { uploadService, orchestrator } = createBaseHarness({ logger, metrics });

    const uploaded = await uploadService.uploadDocument({
      tenantId: 'tenant-1',
      uploadedBy: 'user-1',
      category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
      dataClassification: DataClassification.INTERNAL,
      file: {
        originalFileName: 'policy.txt',
        mimeType: 'text/plain',
        buffer: validBuffer,
        size: validBuffer.length,
      },
    });

    const completed = await orchestrator.processJob(uploaded.ingestionJobId, 'tenant-1');
    expect(completed.status).toBe(IngestionStatus.READY);

    // Re-invocation on READY job must be idempotent and not double-count
    await orchestrator.processJob(uploaded.ingestionJobId, 'tenant-1');

    const events = infoSpy.mock.calls.map((c) => c[0].event);
    expect(events).toContain('ai.ingestion.started');
    expect(events).toContain('ai.ingestion.completed');

    const jobsSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_JOBS_TOTAL);
    expect(jobsSnap?.scalarSeries.find((s) => s.labels.outcome === 'READY')?.value).toBe(1);

    const indexedSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.DOCUMENTS_INDEXED_TOTAL);
    expect(indexedSnap?.scalarSeries.find((s) => s.labels.outcome === 'READY')?.value).toBe(1);

    const durationSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_DURATION_MS);
    expect(durationSnap?.histogramSeries.find((s) => s.labels.outcome === 'READY')?.count).toBe(1);

    const waitSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_QUEUE_WAIT_DURATION_MS);
    expect(
      waitSnap?.histogramSeries.find((s) => s.labels.dispatch_mode === 'IMMEDIATE')?.count,
    ).toBe(1);
  });

  it('10. instruments terminal failure when non-retryable error occurs during processing', async () => {
    const logger = new StructuredAiLoggerService();
    const errorSpy = jest.spyOn(logger, 'error');
    const metrics = new AiMetricsService();
    const { uploadService, orchestrator, docs } = createBaseHarness({ logger, metrics });

    const uploaded = await uploadService.uploadDocument({
      tenantId: 'tenant-1',
      uploadedBy: 'user-1',
      file: {
        originalFileName: 'policy.txt',
        mimeType: 'text/plain',
        buffer: validBuffer,
        size: validBuffer.length,
      },
    });

    // Soft-delete document before worker runs -> non-retryable failure
    const doc = docs.get(uploaded.documentId)!;
    doc.softDelete('user-1');

    const failedJob = await orchestrator.processJob(uploaded.ingestionJobId, 'tenant-1');
    expect(failedJob.status).toBe(IngestionStatus.FAILED);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'ai.ingestion.failed',
        isTerminal: true,
      }),
    );

    const jobsSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_JOBS_TOTAL);
    expect(jobsSnap?.scalarSeries.find((s) => s.labels.outcome === 'FAILED')?.value).toBe(1);
  });

  it('13. isolates telemetry exporter failures so upload and job creation still succeed', async () => {
    const failingMetrics = new AiMetricsService({
      onMetricRecorded: () => {
        throw new Error('Metrics exporter down');
      },
    });
    const failingTracing = new AiTracingService(
      {
        exportSpan: () => {
          throw new Error('Trace exporter down');
        },
      },
      { enabled: true },
    );

    const { uploadService } = createBaseHarness({
      metrics: failingMetrics,
      tracing: failingTracing,
    });

    const result = await uploadService.uploadDocument({
      tenantId: 'tenant-1',
      uploadedBy: 'user-1',
      file: {
        originalFileName: 'policy.txt',
        mimeType: 'text/plain',
        buffer: validBuffer,
        size: validBuffer.length,
      },
    });

    expect(result.ingestionStatus).toBe(IngestionStatus.UPLOADED);
    expect(failingMetrics.getInternalErrorCount()).toBeGreaterThan(0);
  });
});
