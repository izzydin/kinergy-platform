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
import { ObjectStoragePort } from '../../../platform/storage/ports/object-storage.port';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AI_METRIC_NAMES, PROHIBITED_METRIC_LABELS } from '../../observability/ai-metrics.types';
import { AiTracingService } from '../../observability/ai-tracing.service';
import { StructuredAiLoggerService } from '../../observability/structured-ai-logger.service';
import { DocumentContentValidatorService } from '../document-content-validator.service';
import { IngestionOrchestratorService } from '../ingestion-orchestrator.service';
import { IngestionRecoveryWorker } from '../ingestion-recovery.worker';
import {
  DEFAULT_RETRY_POLICY,
  IngestionErrorCode,
  IngestionRetryPolicy,
} from '../ingestion-retry.policy';
import { SecureDocumentUploadService } from '../secure-document-upload.service';

interface CapturedLogCall {
  level: 'info' | 'warn' | 'error';
  payload: Record<string, unknown>;
}

function createHarness(options?: { indexDocumentImpl?: jest.Mock }) {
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
    findByVersionId: jest.fn(async (_tenantId: string, versionId: string) =>
      Array.from(jobs.values()).filter((j) => j.documentVersionId === versionId),
    ),
    findByDocumentId: jest.fn().mockResolvedValue([]),
    findAll: jest.fn().mockResolvedValue({ items: [], total: 0 }),
    findActiveJobByVersionId: jest.fn().mockResolvedValue(null),
    findPendingRetries: jest.fn().mockResolvedValue([]),
    findPendingUploads: jest.fn().mockResolvedValue([]),
    findStaleActiveJobs: jest.fn().mockResolvedValue([]),
  };

  const logger = new StructuredAiLoggerService();
  const capturedLogs: CapturedLogCall[] = [];
  jest.spyOn(logger, 'info').mockImplementation((input) => {
    capturedLogs.push({ level: 'info', payload: input as unknown as Record<string, unknown> });
    return null;
  });
  jest.spyOn(logger, 'warn').mockImplementation((input) => {
    capturedLogs.push({ level: 'warn', payload: input as unknown as Record<string, unknown> });
    return null;
  });
  jest.spyOn(logger, 'error').mockImplementation((input) => {
    capturedLogs.push({ level: 'error', payload: input as unknown as Record<string, unknown> });
    return null;
  });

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
    capturedLogs,
    logger,
    metrics,
    tracing,
    storagePort,
    documentRepo,
    ingestionJobRepo,
    indexDocument,
    uploadService,
    orchestrator,
    recoveryWorker,
  };
}

async function seedUpload(
  harness: ReturnType<typeof createHarness>,
  fileName = 'clinic-guide.txt',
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

describe('AI-11.5.5 — Ingestion Failure Classification and Retry Observability', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('1. classifies parsing failures as non-retryable terminal failures', async () => {
    const harness = createHarness();
    const { ingestionJobId } = await seedUpload(harness);
    harness.storagePort.download.mockRejectedValueOnce(
      new Error('Unsupported format in PDF stream'),
    );

    const finalJob = await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');
    expect(finalJob.status).toBe(IngestionStatus.FAILED);
    expect(finalJob.lastErrorCode).toBe(IngestionErrorCode.MALFORMED_CONTENT);

    const failLog = harness.capturedLogs.find((c) => c.payload.event === 'ai.ingestion.failed');
    expect(failLog).toBeDefined();
    expect(failLog?.payload.errorCode).toBe(IngestionErrorCode.MALFORMED_CONTENT);
    expect(failLog?.payload.isTerminal).toBe(true);
  });

  it('2. classifies embedding provider timeout failures as retryable', async () => {
    const indexDocumentImpl = jest
      .fn()
      .mockRejectedValue(new Error('Ollama embedding provider timeout during embed call'));
    const harness = createHarness({ indexDocumentImpl });
    const { ingestionJobId } = await seedUpload(harness);

    const jobAfterFailure = await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');
    expect(jobAfterFailure.status).toBe(IngestionStatus.VALIDATING);
    expect(jobAfterFailure.nextRetryAt).not.toBeNull();
    expect(jobAfterFailure.attemptCount).toBe(2);

    const retryLog = harness.capturedLogs.find(
      (c) => c.payload.event === 'ai.ingestion.retry_scheduled',
    );
    expect(retryLog).toBeDefined();
    expect(retryLog?.payload.status).toBe('RETRY_SCHEDULED');
    expect(retryLog?.payload.errorCode).toBe(IngestionErrorCode.STORAGE_TIMEOUT);
  });

  it('3. classifies vector persistence failures as retryable database/persistence errors', async () => {
    const indexDocumentImpl = jest
      .fn()
      .mockRejectedValue(
        new Error('PostgreSQL database connection pool exhausted during pgvector upsert'),
      );
    const harness = createHarness({ indexDocumentImpl });
    const { ingestionJobId } = await seedUpload(harness);

    const jobAfterFailure = await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');
    expect(jobAfterFailure.status).toBe(IngestionStatus.VALIDATING);
    expect(jobAfterFailure.nextRetryAt).not.toBeNull();

    const retryLog = harness.capturedLogs.find(
      (c) => c.payload.event === 'ai.ingestion.retry_scheduled',
    );
    expect(retryLog).toBeDefined();
    expect(retryLog?.payload.errorCode).toBe(IngestionErrorCode.DATABASE_TRANSIENT_ERROR);
  });

  it('4. distinguishes retryable errors from non-retryable validation errors', () => {
    const retryable = IngestionRetryPolicy.classifyError(
      new Error('Request timeout after 30000ms'),
    );
    const nonRetryable = IngestionRetryPolicy.classifyError(
      new Error('Unsupported format detected'),
    );

    expect(retryable.isRetryable).toBe(true);
    expect(retryable.code).toBe(IngestionErrorCode.STORAGE_TIMEOUT);
    expect(nonRetryable.isRetryable).toBe(false);
    expect(nonRetryable.code).toBe(IngestionErrorCode.MALFORMED_CONTENT);
  });

  it('5. records retry scheduled events and bounded retry/failure metrics on transient errors', async () => {
    const indexDocumentImpl = jest.fn().mockRejectedValueOnce(new Error('Transient timeout'));
    const harness = createHarness({ indexDocumentImpl });
    const { ingestionJobId } = await seedUpload(harness);

    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');

    const retryScheduled = harness.capturedLogs.find(
      (c) => c.payload.event === 'ai.ingestion.retry_scheduled',
    );
    expect(retryScheduled).toBeDefined();
    expect(retryScheduled?.payload.attempt).toBe(2);

    const retriesSnap = harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_RETRIES_TOTAL);
    expect(retriesSnap?.scalarSeries.reduce((s, p) => s + p.value, 0)).toBe(1);

    const stageFailuresSnap = harness.metrics.getMetricSnapshot(
      AI_METRIC_NAMES.INGESTION_STAGE_FAILURES_TOTAL,
    );
    expect(stageFailuresSnap?.scalarSeries.reduce((s, p) => s + p.value, 0)).toBe(1);

    const failuresSnap = harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_FAILURES);
    expect(failuresSnap?.scalarSeries.find((p) => p.labels.is_terminal === 'false')?.value).toBe(1);
  });

  it('6. emits ai.ingestion.retry_started only when attemptCount > 1', async () => {
    const indexDocumentImpl = jest
      .fn()
      .mockRejectedValueOnce(new Error('Transient network reset'))
      .mockResolvedValueOnce({ indexed: true, chunkCount: 2, embeddingModel: 'bge-m3:latest' });
    const harness = createHarness({ indexDocumentImpl });
    const { ingestionJobId } = await seedUpload(harness);

    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');
    expect(harness.capturedLogs.some((c) => c.payload.event === 'ai.ingestion.retry_started')).toBe(
      false,
    );

    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');
    const retryStarted = harness.capturedLogs.find(
      (c) => c.payload.event === 'ai.ingestion.retry_started',
    );
    expect(retryStarted).toBeDefined();
    expect(retryStarted?.payload.attempt).toBe(2);
  });

  it('7. emits ai.ingestion.retry_completed when a retry attempt succeeds', async () => {
    const indexDocumentImpl = jest
      .fn()
      .mockRejectedValueOnce(new Error('Temporary provider timeout'))
      .mockResolvedValueOnce({ indexed: true, chunkCount: 3, embeddingModel: 'bge-m3:latest' });
    const harness = createHarness({ indexDocumentImpl });
    const { ingestionJobId } = await seedUpload(harness);

    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');
    const completedJob = await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');

    expect(completedJob.status).toBe(IngestionStatus.READY);
    const retryCompleted = harness.capturedLogs.find(
      (c) => c.payload.event === 'ai.ingestion.retry_completed',
    );
    expect(retryCompleted).toBeDefined();
    expect(retryCompleted?.payload.attempt).toBe(2);
    expect(retryCompleted?.payload.status).toBe('SUCCESS');
    expect(harness.capturedLogs.some((c) => c.payload.event === 'ai.ingestion.completed')).toBe(
      true,
    );
  });

  it('8. increments stage failure and retry counters when a retry fails without marking job FAILED', async () => {
    const indexDocumentImpl = jest.fn().mockRejectedValue(new Error('Transient provider timeout'));
    const harness = createHarness({ indexDocumentImpl });
    const { ingestionJobId } = await seedUpload(harness);

    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');
    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');

    const jobsSnap = harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_JOBS_TOTAL);
    const failedJobCount = jobsSnap?.scalarSeries
      .filter((p) => p.labels.outcome === 'FAILED')
      .reduce((s, p) => s + p.value, 0);
    expect(failedJobCount ?? 0).toBe(0);

    const retriesSnap = harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_RETRIES_TOTAL);
    expect(retriesSnap?.scalarSeries.reduce((s, p) => s + p.value, 0)).toBe(2);
  });

  it('9. emits ai.ingestion.retry_exhausted and ai.ingestion.failed when maxAttempts is reached', async () => {
    const indexDocumentImpl = jest.fn().mockRejectedValue(new Error('Persistent provider timeout'));
    const harness = createHarness({ indexDocumentImpl });
    const { ingestionJobId } = await seedUpload(harness);

    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');
    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');
    const exhaustedJob = await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');

    expect(exhaustedJob.status).toBe(IngestionStatus.FAILED);
    expect(exhaustedJob.attemptCount).toBe(3);

    const exhaustedLog = harness.capturedLogs.find(
      (c) => c.payload.event === 'ai.ingestion.retry_exhausted',
    );
    expect(exhaustedLog).toBeDefined();
    expect(exhaustedLog?.payload.attempt).toBe(3);

    const failedLog = harness.capturedLogs.find((c) => c.payload.event === 'ai.ingestion.failed');
    expect(failedLog).toBeDefined();
  });

  it('10. records terminal job failure in ai_ingestion_jobs_total and ai_ingestion_failures', async () => {
    const indexDocumentImpl = jest.fn().mockRejectedValue(new Error('Malformed content payload'));
    const harness = createHarness({ indexDocumentImpl });
    const { ingestionJobId } = await seedUpload(harness);

    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');

    const jobsSnap = harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_JOBS_TOTAL);
    expect(jobsSnap?.scalarSeries.find((p) => p.labels.outcome === 'FAILED')?.value).toBe(1);

    const failuresSnap = harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_FAILURES);
    expect(failuresSnap?.scalarSeries.find((p) => p.labels.is_terminal === 'true')?.value).toBe(1);
  });

  it('11. distinguishes retry (same job attemptCount++) from document reprocessing (new job attemptCount === 1)', async () => {
    const indexDocumentImpl = jest
      .fn()
      .mockRejectedValueOnce(new Error('Temporary timeout'))
      .mockResolvedValue({ indexed: true, chunkCount: 2, embeddingModel: 'bge-m3:latest' });
    const harness = createHarness({ indexDocumentImpl });

    const upload1 = await seedUpload(harness, 'policy-v1.txt');
    await harness.orchestrator.processJob(upload1.ingestionJobId, 'tenant-1');
    const retriedJob = await harness.orchestrator.processJob(upload1.ingestionJobId, 'tenant-1');
    expect(retriedJob.id).toBe(upload1.ingestionJobId);
    expect(retriedJob.attemptCount).toBe(2);

    const upload2 = await seedUpload(harness, 'policy-v2.txt');
    const reprocessedJob = await harness.orchestrator.processJob(
      upload2.ingestionJobId,
      'tenant-1',
    );
    expect(reprocessedJob.id).not.toBe(upload1.ingestionJobId);
    expect(reprocessedJob.attemptCount).toBe(1);
  });

  it('12. avoids double-counting jobs across retry attempts', async () => {
    const indexDocumentImpl = jest
      .fn()
      .mockRejectedValueOnce(new Error('Timeout 1'))
      .mockRejectedValueOnce(new Error('Timeout 2'))
      .mockResolvedValueOnce({ indexed: true, chunkCount: 2, embeddingModel: 'bge-m3:latest' });
    const harness = createHarness({ indexDocumentImpl });
    const { ingestionJobId } = await seedUpload(harness);

    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');
    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');
    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');

    const jobsSnap = harness.metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_JOBS_TOTAL);
    const created = jobsSnap?.scalarSeries.find((p) => p.labels.outcome === 'ACCEPTED')?.value;
    const ready = jobsSnap?.scalarSeries.find((p) => p.labels.outcome === 'READY')?.value;
    const failed = jobsSnap?.scalarSeries.find((p) => p.labels.outcome === 'FAILED')?.value;

    expect(created).toBe(1);
    expect(ready).toBe(1);
    expect(failed).toBeUndefined();
  });

  it('13. enforces bounded labels on retry and stage failure metrics', async () => {
    const indexDocumentImpl = jest.fn().mockRejectedValue(new Error('Timeout on embedding'));
    const harness = createHarness({ indexDocumentImpl });
    const { ingestionJobId } = await seedUpload(harness);

    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');

    for (const metricName of [
      AI_METRIC_NAMES.INGESTION_RETRIES_TOTAL,
      AI_METRIC_NAMES.INGESTION_STAGE_FAILURES_TOTAL,
      AI_METRIC_NAMES.INGESTION_FAILURES,
    ]) {
      const snap = harness.metrics.getMetricSnapshot(metricName);
      expect(snap).toBeDefined();
      for (const point of snap!.scalarSeries) {
        for (const labelKey of Object.keys(point.labels)) {
          expect(PROHIBITED_METRIC_LABELS).not.toContain(labelKey);
        }
      }
    }
  });

  it('14. redacts sensitive content, filenames, and filesystem paths from failure logs', async () => {
    const secretError = new Error(
      'Failed parsing /var/lib/kinergy/patients/juan_perez_ssn_123-45-6789.pdf: Authorization: Bearer secret-token-xyz',
    );
    const indexDocumentImpl = jest.fn().mockRejectedValue(secretError);
    const harness = createHarness({ indexDocumentImpl });
    const { ingestionJobId } = await seedUpload(harness, 'juan_perez_medical_history.txt');

    await harness.orchestrator.processJob(ingestionJobId, 'tenant-1');

    const serializedLogs = JSON.stringify(harness.capturedLogs);
    expect(serializedLogs).not.toContain('juan_perez');
    expect(serializedLogs).not.toContain('secret-token-xyz');
    expect(serializedLogs).not.toContain('Clinic operating policy');
  });

  it('15. instruments IngestionRecoveryWorker stale job retry scheduling and exhaustion', async () => {
    const harness = createHarness();
    const { ingestionJobId } = await seedUpload(harness);
    const ingestionJob = (await harness.ingestionJobRepo.findById('tenant-1', ingestionJobId))!;

    // Simulate stalled job at attempt 1 (< maxAttempts)
    ingestionJob.startValidation();
    ingestionJob.startProcessing();
    await harness.ingestionJobRepo.save(ingestionJob);
    harness.ingestionJobRepo.findStaleActiveJobs.mockResolvedValueOnce([ingestionJob]);

    const recoveredCount = await (
      harness.recoveryWorker as unknown as { recoverStaleActiveJobs: () => Promise<number> }
    ).recoverStaleActiveJobs();
    expect(recoveredCount).toBe(1);
    expect(ingestionJob.status).toBe(IngestionStatus.VALIDATING);
    expect(ingestionJob.nextRetryAt).not.toBeNull();
    expect(
      harness.capturedLogs.some(
        (c) =>
          c.payload.event === 'ai.ingestion.retry_scheduled' &&
          c.payload.operation === 'ingestion_recovery_worker' &&
          c.payload.stage === 'PROCESSING',
      ),
    ).toBe(true);

    // Simulate stalled job at attempt 3 (== maxAttempts) using reconstitute
    const stalledExhaustedJob = IngestionJob.reconstitute({
      id: ingestionJob.id,
      version: ingestionJob.version,
      documentId: ingestionJob.documentId,
      documentVersionId: ingestionJob.documentVersionId,
      tenantId: ingestionJob.tenantId,
      status: IngestionStatus.INDEXING,
      attemptCount: 3,
      maxAttempts: 3,
      lastErrorCode: null,
      lastErrorMessage: null,
      createdAt: ingestionJob.createdAt,
      startedAt: new Date(),
      completedAt: null,
      nextRetryAt: null,
      cancelledAt: null,
      cancellationReason: null,
    });
    harness.ingestionJobRepo.findStaleActiveJobs.mockResolvedValueOnce([stalledExhaustedJob]);

    await (
      harness.recoveryWorker as unknown as { recoverStaleActiveJobs: () => Promise<number> }
    ).recoverStaleActiveJobs();
    expect(
      harness.capturedLogs.some(
        (c) =>
          c.payload.event === 'ai.ingestion.retry_exhausted' &&
          c.payload.operation === 'ingestion_recovery_worker',
      ),
    ).toBe(true);
    expect(
      harness.capturedLogs.some(
        (c) =>
          c.payload.event === 'ai.ingestion.failed' &&
          c.payload.operation === 'ingestion_recovery_worker',
      ),
    ).toBe(true);
  });

  it('16. preserves existing retry policy limits and backoff bounds without redesign', () => {
    expect(DEFAULT_RETRY_POLICY.maxAttempts).toBe(3);
    expect(DEFAULT_RETRY_POLICY.baseDelayMs).toBe(5_000);
    expect(DEFAULT_RETRY_POLICY.maxDelayMs).toBe(300_000);
    expect(DEFAULT_RETRY_POLICY.jitterFactor).toBe(0.2);

    const delayAttempt1 = IngestionRetryPolicy.computeNextRetryAt(1).getTime() - Date.now();
    expect(delayAttempt1).toBeGreaterThanOrEqual(3_500);
    expect(delayAttempt1).toBeLessThanOrEqual(6_500);
  });
});
