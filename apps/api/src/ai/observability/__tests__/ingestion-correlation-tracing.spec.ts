import { Readable } from 'stream';
import {
  DataClassification,
  IIngestionJobRepositoryPort,
  IKnowledgeDocumentRepositoryPort,
  IngestionJob,
  InitialKnowledgeCategory,
  KnowledgeDocument,
} from '@kinergy-platform/core';
import { CorrelationContext } from '../../../platform/audit/correlation-context';
import { ObjectStoragePort } from '../../../platform/storage/ports/object-storage.port';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { DocumentContentValidatorService } from '../../services/document-content-validator.service';
import { IngestionOrchestratorService } from '../../services/ingestion-orchestrator.service';
import { SecureDocumentUploadService } from '../../services/secure-document-upload.service';
import { AiMetricsService } from '../ai-metrics.service';
import { AiMetricName, PROHIBITED_METRIC_LABELS } from '../ai-metrics.types';
import { AiTracingService } from '../ai-tracing.service';
import { AiSpanRecord } from '../ai-tracing.types';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';
import { parseTraceparent, TraceContext } from '../trace-context';

function createCorrelationHarness(options?: { indexDocumentImpl?: jest.Mock }) {
  const docs = new Map<string, KnowledgeDocument>();
  const jobs = new Map<string, IngestionJob>();
  const storedObjects = new Map<string, Buffer>();
  const exportedSpans: AiSpanRecord[] = [];
  const capturedLogs: Array<Record<string, unknown>> = [];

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
  jest.spyOn(logger, 'info').mockImplementation((input) => {
    const record = {
      ...input,
      correlationId: input.correlationId ?? CorrelationContext.current()?.correlationId,
      traceId: input.traceId ?? TraceContext.current()?.traceId,
      spanId: input.spanId ?? TraceContext.current()?.spanId,
    };
    capturedLogs.push(record);
    return null;
  });
  jest.spyOn(logger, 'warn').mockImplementation((input) => {
    const record = {
      ...input,
      correlationId: input.correlationId ?? CorrelationContext.current()?.correlationId,
      traceId: input.traceId ?? TraceContext.current()?.traceId,
      spanId: input.spanId ?? TraceContext.current()?.spanId,
    };
    capturedLogs.push(record);
    return null;
  });
  jest.spyOn(logger, 'error').mockImplementation((input) => {
    const record = {
      ...input,
      correlationId: input.correlationId ?? CorrelationContext.current()?.correlationId,
      traceId: input.traceId ?? TraceContext.current()?.traceId,
      spanId: input.spanId ?? TraceContext.current()?.spanId,
    };
    capturedLogs.push(record);
    return null;
  });

  const metrics = new AiMetricsService(undefined, { enabled: true });
  const tracing = new AiTracingService(
    {
      exportSpan: (span) => {
        exportedSpans.push(span);
      },
    },
    { enabled: true, sampleRate: 1 },
  );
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

  return {
    exportedSpans,
    capturedLogs,
    metrics,
    tracing,
    uploadService,
    orchestrator,
  };
}

async function uploadWithContext(
  harness: ReturnType<typeof createCorrelationHarness>,
  correlationId: string,
  traceId: string,
  spanId: string,
  fileName = 'confidential-clinic-intake.txt',
) {
  const buffer = Buffer.from('Patient intake protocol and scheduling workflow guidelines.');
  return CorrelationContext.run(
    {
      correlationId,
      requestId: correlationId,
      ipAddress: null,
      userAgent: null,
      sourceChannel: 'API',
    },
    () =>
      TraceContext.run({ traceId, spanId, sampled: true }, () =>
        harness.uploadService.uploadDocument({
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
        }),
      ),
  );
}

describe('AI-11.5.7 — Ingestion Correlation and Distributed Trace Integration', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('1, 2, 12. correlates upload -> job creation -> background worker via span links without keeping HTTP span open', async () => {
    const harness = createCorrelationHarness();
    const corrId = 'corr-upload-001';
    const originTraceId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const originSpanId = 'bbbbbbbbbbbbbbbb';

    const uploadRes = await uploadWithContext(harness, corrId, originTraceId, originSpanId);

    const uploadSpan = harness.exportedSpans.find((s) => s.name === 'ai.ingestion.upload');
    const jobCreateSpan = harness.exportedSpans.find((s) => s.name === 'ai.ingestion.job_create');
    expect(uploadSpan).toBeDefined();
    expect(jobCreateSpan).toBeDefined();
    expect(uploadSpan?.endTimeMs).toBeGreaterThanOrEqual(uploadSpan!.startTimeMs);

    // Background worker runs after upload span has already ended
    await harness.orchestrator.processJob(uploadRes.ingestionJobId, 'tenant-1', corrId, {
      traceId: originTraceId,
      spanId: originSpanId,
    });

    const workerSpan = harness.exportedSpans.find((s) => s.name === 'ai.ingestion.job');
    expect(workerSpan).toBeDefined();
    expect(workerSpan?.parentSpanId).toBeUndefined();
    expect(workerSpan?.traceId).not.toBe(originTraceId);
    expect(workerSpan?.links).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          traceId: originTraceId,
          spanId: originSpanId,
          correlationId: corrId,
        }),
      ]),
    );
    expect(workerSpan!.startTimeMs).toBeGreaterThanOrEqual(uploadSpan!.endTimeMs);
  });

  it('3, 5. propagates stage-to-stage trace context and controlled document/revision/job attributes', async () => {
    const harness = createCorrelationHarness();
    const uploadRes = await uploadWithContext(
      harness,
      'corr-stages-002',
      '11111111111111111111111111111111',
      '2222222222222222',
    );

    await harness.orchestrator.processJob(uploadRes.ingestionJobId, 'tenant-1', 'corr-stages-002');

    const workerSpan = harness.exportedSpans.find((s) => s.name === 'ai.ingestion.job')!;
    expect(workerSpan.attributes['ingestion.job_id']).toBe(uploadRes.ingestionJobId);
    expect(workerSpan.attributes['ingestion.document_id']).toBe(uploadRes.documentId);
    expect(workerSpan.attributes['ingestion.version_id']).toBe(uploadRes.versionId);
    expect(workerSpan.attributes['ingestion.attempt_id']).toBe(
      `${uploadRes.ingestionJobId}:attempt:1`,
    );

    for (const childName of [
      'ai.ingestion.validate',
      'ai.ingestion.process',
      'ai.ingestion.index',
    ]) {
      const child = harness.exportedSpans.find((s) => s.name === childName);
      expect(child).toBeDefined();
      expect(child?.traceId).toBe(workerSpan.traceId);
      expect(child?.parentSpanId).toBe(workerSpan.spanId);
    }
  });

  it('4. associates same-process retry executions with origin trace, correlationId, and distinct attemptId', async () => {
    const indexDocumentImpl = jest
      .fn()
      .mockRejectedValueOnce(new Error('Transient timeout'))
      .mockResolvedValueOnce({ indexed: true, chunkCount: 2, embeddingModel: 'bge-m3:latest' });
    const harness = createCorrelationHarness({ indexDocumentImpl });
    const corrId = 'corr-retry-003';
    const originTraceId = '33333333333333333333333333333333';
    const originSpanId = '4444444444444444';

    const uploadRes = await uploadWithContext(harness, corrId, originTraceId, originSpanId);

    // Attempt 1 (passes originTrace explicitly)
    await harness.orchestrator.processJob(uploadRes.ingestionJobId, 'tenant-1', corrId, {
      traceId: originTraceId,
      spanId: originSpanId,
    });
    // Attempt 2 (e.g., delayed recovery poll without passing correlationId/originTrace)
    await harness.orchestrator.processJob(uploadRes.ingestionJobId, 'tenant-1');

    const jobSpans = harness.exportedSpans.filter((s) => s.name === 'ai.ingestion.job');
    expect(jobSpans).toHaveLength(2);
    expect(jobSpans[0]!.attributes['ingestion.attempt_id']).toBe(
      `${uploadRes.ingestionJobId}:attempt:1`,
    );
    expect(jobSpans[1]!.attributes['ingestion.attempt_id']).toBe(
      `${uploadRes.ingestionJobId}:attempt:2`,
    );
    expect(jobSpans[1]!.links).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          traceId: originTraceId,
          spanId: originSpanId,
          correlationId: corrId,
        }),
      ]),
    );

    const retryCompletedLog = harness.capturedLogs.find(
      (l) => l.event === 'ai.ingestion.retry_completed',
    );
    expect(retryCompletedLog?.correlationId).toBe(corrId);
    expect(retryCompletedLog?.attemptId).toBe(`${uploadRes.ingestionJobId}:attempt:2`);
  });

  it('6, 7. handles missing and invalid external trace context safely without failing ingestion', async () => {
    expect(parseTraceparent('invalid-header')).toBeNull();
    expect(parseTraceparent('00-00000000000000000000000000000000-1111111111111111-01')).toBeNull();

    const harness = createCorrelationHarness();
    const buffer = Buffer.from('Valid policy document content');
    const uploadRes = await harness.uploadService.uploadDocument({
      tenantId: 'tenant-1',
      uploadedBy: 'user-1',
      category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
      dataClassification: DataClassification.INTERNAL,
      file: {
        originalFileName: 'no-context.txt',
        mimeType: 'text/plain',
        buffer,
        size: buffer.length,
      },
    });

    // Pass invalid originTrace (all zeros / malformed)
    const job = await harness.orchestrator.processJob(
      uploadRes.ingestionJobId,
      'tenant-1',
      undefined,
      {
        traceId: '00000000000000000000000000000000',
        spanId: 'not-hex',
      },
    );

    expect(job.status).toBe('READY');
    const workerSpan = harness.exportedSpans.find((s) => s.name === 'ai.ingestion.job');
    expect(workerSpan?.links).toEqual([]);
    expect(workerSpan?.traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('8. isolates correlation and trace context across concurrent ingestion jobs', async () => {
    const harness = createCorrelationHarness();
    const u1 = await uploadWithContext(
      harness,
      'corr-concurrent-A',
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      '1111111111111111',
      'a.txt',
    );
    const u2 = await uploadWithContext(
      harness,
      'corr-concurrent-B',
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      '2222222222222222',
      'b.txt',
    );

    await Promise.all([
      harness.orchestrator.processJob(u1.ingestionJobId, 'tenant-1', 'corr-concurrent-A', {
        traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        spanId: '1111111111111111',
      }),
      harness.orchestrator.processJob(u2.ingestionJobId, 'tenant-1', 'corr-concurrent-B', {
        traceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        spanId: '2222222222222222',
      }),
    ]);

    const completedA = harness.capturedLogs.find(
      (l) => l.event === 'ai.ingestion.completed' && l.ingestionJobId === u1.ingestionJobId,
    );
    const completedB = harness.capturedLogs.find(
      (l) => l.event === 'ai.ingestion.completed' && l.ingestionJobId === u2.ingestionJobId,
    );
    expect(completedA?.correlationId).toBe('corr-concurrent-A');
    expect(completedB?.correlationId).toBe('corr-concurrent-B');
    expect(completedA?.traceId).not.toBe(completedB?.traceId);
  });

  it('9, 10, 11. includes correlation & controlled IDs in logs, excludes them from metric labels, and omits sensitive content from traces', async () => {
    const harness = createCorrelationHarness();
    const uploadRes = await uploadWithContext(
      harness,
      'corr-privacy-009',
      '55555555555555555555555555555555',
      '6666666666666666',
      'secret_patient_juan_perez.txt',
    );

    await harness.orchestrator.processJob(uploadRes.ingestionJobId, 'tenant-1', 'corr-privacy-009');

    const completedLog = harness.capturedLogs.find((l) => l.event === 'ai.ingestion.completed');
    expect(completedLog).toMatchObject({
      correlationId: 'corr-privacy-009',
      ingestionJobId: uploadRes.ingestionJobId,
      documentId: uploadRes.documentId,
      documentVersionId: uploadRes.versionId,
      attemptId: `${uploadRes.ingestionJobId}:attempt:1`,
    });
    expect(typeof completedLog?.traceId).toBe('string');
    expect(typeof completedLog?.spanId).toBe('string');

    // No prohibited high-cardinality identifiers in any recorded metric labels
    for (const metricName of harness.metrics.getRegistry().listMetricNames()) {
      const snap = harness.metrics.getMetricSnapshot(metricName as AiMetricName);
      for (const point of snap?.scalarSeries ?? []) {
        for (const labelKey of Object.keys(point.labels)) {
          expect(PROHIBITED_METRIC_LABELS).not.toContain(labelKey);
        }
      }
      for (const point of snap?.histogramSeries ?? []) {
        for (const labelKey of Object.keys(point.labels)) {
          expect(PROHIBITED_METRIC_LABELS).not.toContain(labelKey);
        }
      }
    }

    // No filenames or document body content in exported spans
    const serializedSpans = JSON.stringify(harness.exportedSpans);
    expect(serializedSpans).not.toContain('secret_patient_juan_perez');
    expect(serializedSpans).not.toContain('Patient intake protocol');
  });
});
