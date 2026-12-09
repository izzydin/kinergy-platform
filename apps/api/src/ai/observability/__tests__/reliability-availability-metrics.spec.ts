import {
  CorruptDocumentExtractionException,
  DataClassification,
  EmbeddingProviderUnavailableException,
  IEmbeddingProviderPort,
  IIngestionJobRepositoryPort,
  IKnowledgeDocumentRepositoryPort,
  ILLMProviderPort,
  IngestionJob,
  InitialKnowledgeCategory,
  KnowledgeDocument,
  VisibilityScope,
} from '@kinergy-platform/core';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { ObjectStoragePort } from '../../../platform/storage/ports/object-storage.port';
import { AiHealthService } from '../../services/ai-health.service';
import { DocumentContentValidatorService } from '../../services/document-content-validator.service';
import { DocumentProcessingPipelineService } from '../../services/document-processing-pipeline.service';
import { IngestionOrchestratorService } from '../../services/ingestion-orchestrator.service';
import { SecureDocumentUploadService } from '../../services/secure-document-upload.service';
import { AiMetricsExporterPort, AiMetricsService } from '../ai-metrics.service';
import { AI_METRIC_NAMES } from '../ai-metrics.types';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';

describe('AI-11.2.07 — Ingestion Reliability and Provider Availability Metrics', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  function createDocAndJob(maxAttempts = 3) {
    const doc = KnowledgeDocument.create({
      id: 'doc-1',
      tenantId: 'tenant-1',
      title: 'SYNTHETIC_DOC_TITLE',
      visibilityScope: VisibilityScope.ALL_STAFF,
      category: InitialKnowledgeCategory.BUSINESS_PROCEDURES,
      dataClassification: DataClassification.INTERNAL,
      uploadedBy: 'user-1',
      initialVersion: {
        id: 'ver-1',
        originalFileName: 'secret-file.txt',
        mimeType: 'text/plain',
        fileSize: 120,
        checksum: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
        storageKey: 'tenant-1/doc-1/v1',
        uploadedBy: 'user-1',
      },
    });
    const job = IngestionJob.create({
      tenantId: 'tenant-1',
      documentId: 'doc-1',
      documentVersionId: 'ver-1',
      maxAttempts,
    });
    return { doc, job };
  }

  function createStorageMock(): jest.Mocked<ObjectStoragePort> {
    return {
      upload: jest.fn().mockResolvedValue({
        key: 'tenant-1/doc-1/v1',
        sizeBytes: 100,
        mimeType: 'text/plain',
      }),
      download: jest.fn().mockResolvedValue({
        data: Buffer.from('hello world'),
        metadata: { mimeType: 'text/plain', sizeBytes: 11 },
      }),
      delete: jest.fn().mockResolvedValue(undefined),
      exists: jest.fn().mockResolvedValue(true),
      getMetadata: jest.fn(),
      createPresignedDownloadUrl: jest.fn(),
      createPresignedUploadUrl: jest.fn(),
    } as unknown as jest.Mocked<ObjectStoragePort>;
  }

  function createUploadDeps(metrics: AiMetricsService) {
    const storagePort = createStorageMock();
    const documentRepo = {
      findById: jest.fn().mockResolvedValue(null),
      findByChecksum: jest.fn().mockResolvedValue(null),
      save: jest.fn().mockImplementation(async (d: KnowledgeDocument) => d),
    } as unknown as IKnowledgeDocumentRepositoryPort;
    const ingestionJobRepo = {
      findById: jest.fn(),
      save: jest.fn().mockImplementation(async (j: IngestionJob) => j),
    } as unknown as IIngestionJobRepositoryPort;
    const contentValidator = new DocumentContentValidatorService(DEFAULT_AI_CONFIG);
    const logger = new StructuredAiLoggerService();
    const service = new SecureDocumentUploadService(
      storagePort,
      documentRepo,
      ingestionJobRepo,
      contentValidator,
      undefined,
      undefined,
      logger,
      metrics,
    );
    return { service, storagePort, documentRepo, ingestionJobRepo };
  }

  it('does not record ingestion failures on successful ingestion and isolates validation rejections', async () => {
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const { service } = createUploadDeps(metrics);
    const validBuf = Buffer.from('Valid clinical procedure document text.');

    await service.uploadDocument({
      tenantId: 'tenant-1',
      uploadedBy: 'user-1',
      file: {
        buffer: validBuf,
        size: validBuf.length,
        originalFileName: 'procedure.txt',
        mimeType: 'text/plain',
      },
    });

    expect(metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_FAILURES)?.scalarSeries).toEqual([]);
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_VALIDATION_REJECTIONS)?.scalarSeries,
    ).toEqual([]);

    // Trigger expected validation rejection (disallowed category)
    const badBuf = Buffer.from('Some text');
    await expect(
      service.uploadDocument({
        tenantId: 'tenant-1',
        uploadedBy: 'user-1',
        category: 'PROHIBITED_CATEGORY' as InitialKnowledgeCategory,
        file: {
          buffer: badBuf,
          size: badBuf.length,
          originalFileName: 'bad.txt',
          mimeType: 'text/plain',
        },
      }),
    ).rejects.toThrow();

    expect(metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_FAILURES)?.scalarSeries).toEqual([]);
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_VALIDATION_REJECTIONS)?.scalarSeries,
    ).toHaveLength(1);
  });

  it('records parsing, embedding retryable vs terminal, and persistence failures without double-counting or content leakage', async () => {
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const logger = new StructuredAiLoggerService();

    // 1. Parsing failure (non-retryable)
    const { doc: doc1, job: job1 } = createDocAndJob(3);
    const pipeline = {
      processDocument: jest
        .fn()
        .mockRejectedValue(new CorruptDocumentExtractionException('Corrupt PDF stream')),
    } as unknown as DocumentProcessingPipelineService;
    const orchestrator1 = new IngestionOrchestratorService(
      {
        findById: jest.fn().mockResolvedValue(doc1),
        save: jest.fn().mockResolvedValue(doc1),
      } as unknown as IKnowledgeDocumentRepositoryPort,
      {
        findById: jest.fn().mockResolvedValue(job1),
        save: jest.fn().mockImplementation(async (j: IngestionJob) => j),
      } as unknown as IIngestionJobRepositoryPort,
      createStorageMock(),
      undefined,
      pipeline,
      undefined,
      undefined,
      undefined,
      undefined,
      logger,
      metrics,
    );

    await orchestrator1.processJob(job1.id, 'tenant-1');

    // 2. Retryable embedding failure (attempt 1 < max 3)
    const { doc: doc2, job: job2 } = createDocAndJob(3);
    const orchestrator2 = new IngestionOrchestratorService(
      {
        findById: jest.fn().mockResolvedValue(doc2),
        save: jest.fn().mockResolvedValue(doc2),
      } as unknown as IKnowledgeDocumentRepositoryPort,
      {
        findById: jest.fn().mockResolvedValue(job2),
        save: jest.fn().mockImplementation(async (j: IngestionJob) => j),
      } as unknown as IIngestionJobRepositoryPort,
      createStorageMock(),
      {
        indexDocument: jest
          .fn()
          .mockRejectedValue(
            new EmbeddingProviderUnavailableException('Embedding connection timed out (ETIMEDOUT)'),
          ),
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      logger,
      metrics,
    );
    await orchestrator2.processJob(job2.id, 'tenant-1');

    // 3. Terminal embedding failure (maxAttempts=1 -> attempt 1 >= max 1 -> terminal)
    const { doc: doc3, job: job3 } = createDocAndJob(1);
    const orchestrator3 = new IngestionOrchestratorService(
      {
        findById: jest.fn().mockResolvedValue(doc3),
        save: jest.fn().mockResolvedValue(doc3),
      } as unknown as IKnowledgeDocumentRepositoryPort,
      {
        findById: jest.fn().mockResolvedValue(job3),
        save: jest.fn().mockImplementation(async (j: IngestionJob) => j),
      } as unknown as IIngestionJobRepositoryPort,
      createStorageMock(),
      {
        indexDocument: jest
          .fn()
          .mockRejectedValue(new EmbeddingProviderUnavailableException('Ollama still down')),
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      logger,
      metrics,
    );
    await orchestrator3.processJob(job3.id, 'tenant-1');

    // 4. Persistence failure during upload
    const { service: uploadSvc, documentRepo } = createUploadDeps(metrics);
    (documentRepo.save as jest.Mock).mockRejectedValue(new Error('DB connection lost'));
    const persistBuf = Buffer.from('Valid upload payload');
    await expect(
      uploadSvc.uploadDocument({
        tenantId: 'tenant-1',
        uploadedBy: 'user-1',
        file: {
          buffer: persistBuf,
          size: persistBuf.length,
          originalFileName: 'secret-name.txt',
          mimeType: 'text/plain',
        },
      }),
    ).rejects.toThrow('DB connection lost');

    const failSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.INGESTION_FAILURES);
    expect(failSnap?.scalarSeries).toHaveLength(4);
    expect(failSnap?.scalarSeries.some((s) => s.labels.stage === 'PARSING' && s.value === 1)).toBe(
      true,
    );
    expect(
      failSnap?.scalarSeries.some(
        (s) => s.labels.stage === 'EMBEDDING' && s.labels.is_terminal === 'false' && s.value === 1,
      ),
    ).toBe(true);
    expect(
      failSnap?.scalarSeries.some(
        (s) => s.labels.stage === 'EMBEDDING' && s.labels.is_terminal === 'true' && s.value === 1,
      ),
    ).toBe(true);
    expect(
      failSnap?.scalarSeries.some(
        (s) =>
          s.labels.stage === 'DOCUMENT_PERSISTENCE' &&
          s.labels.is_terminal === 'true' &&
          s.value === 1,
      ),
    ).toBe(true);

    const prom = metrics.renderPrometheusMetrics();
    expect(prom).not.toContain('tenant-1');
    expect(prom).not.toContain('secret-file.txt');
    expect(prom).not.toContain('secret-name.txt');
    expect(prom).not.toContain('Corrupt PDF stream');
  });

  it('tracks provider availability startup (0), available (1), model unavailable, unreachable (0), stale expiry (0), and recovery (1)', async () => {
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const logger = new StructuredAiLoggerService();
    const healthSvc = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        healthCheckEnabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        chatModel: 'qwen3:4b',
        embeddingModel: 'bge-m3',
      },
      {} as ILLMProviderPort,
      {} as IEmbeddingProviderPort,
      logger,
      metrics,
    );

    // 1. Startup conservative state = 0
    const startupSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.PROVIDER_AVAILABILITY);
    expect(startupSnap?.scalarSeries.every((s) => s.value === 0)).toBe(true);

    // 2. Both models installed -> 1
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        models: [
          { name: 'qwen3:4b', model: 'qwen3:4b', size: 1, digest: 'd1' },
          { name: 'bge-m3', model: 'bge-m3', size: 1, digest: 'd2' },
        ],
      }),
    } as unknown as Response);

    const okReport = await healthSvc.getHealthReport();
    expect(okReport.overallStatus).toBe('OPERATIONAL');
    let snap = metrics.getMetricSnapshot(AI_METRIC_NAMES.PROVIDER_AVAILABILITY);
    expect(snap?.scalarSeries.find((s) => s.labels.role === 'chat')?.value).toBe(1);
    expect(snap?.scalarSeries.find((s) => s.labels.role === 'embedding')?.value).toBe(1);

    // 3. Stale availability expires back to 0 rather than reporting stale 1
    const staleResult = healthSvc.refreshStaleAvailability(Date.now() + 65_000);
    expect(staleResult.isStale).toBe(true);
    snap = metrics.getMetricSnapshot(AI_METRIC_NAMES.PROVIDER_AVAILABILITY);
    expect(snap?.scalarSeries.every((s) => s.value === 0)).toBe(true);

    // 4. Model unavailable (only embedding model installed)
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        models: [{ name: 'bge-m3', model: 'bge-m3', size: 1, digest: 'd2' }],
      }),
    } as unknown as Response);
    const degradedReport = await healthSvc.getHealthReport();
    expect(degradedReport.overallStatus).toBe('DEGRADED');
    snap = metrics.getMetricSnapshot(AI_METRIC_NAMES.PROVIDER_AVAILABILITY);
    expect(snap?.scalarSeries.find((s) => s.labels.role === 'chat')?.value).toBe(0);
    expect(snap?.scalarSeries.find((s) => s.labels.role === 'embedding')?.value).toBe(1);

    // 5. Provider unreachable -> both 0
    global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const offlineReport = await healthSvc.getHealthReport();
    expect(offlineReport.overallStatus).toBe('OFFLINE');
    snap = metrics.getMetricSnapshot(AI_METRIC_NAMES.PROVIDER_AVAILABILITY);
    expect(snap?.scalarSeries.every((s) => s.value === 0)).toBe(true);

    // 6. Recovery -> back to 1
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        models: [
          { name: 'qwen3:4b', model: 'qwen3:4b', size: 1, digest: 'd1' },
          { name: 'bge-m3', model: 'bge-m3', size: 1, digest: 'd2' },
        ],
      }),
    } as unknown as Response);
    const recoveredReport = await healthSvc.getHealthReport();
    expect(recoveredReport.overallStatus).toBe('OPERATIONAL');
    snap = metrics.getMetricSnapshot(AI_METRIC_NAMES.PROVIDER_AVAILABILITY);
    expect(snap?.scalarSeries.every((s) => s.value === 1)).toBe(true);
  });

  it('isolates metrics exporter failures during health check and ingestion reporting', async () => {
    const failingExporter: AiMetricsExporterPort = {
      onMetricRecorded: jest.fn(() => {
        throw new Error('Exporter failure');
      }),
    };
    const metrics = new AiMetricsService(failingExporter, { enabled: true });
    const logger = new StructuredAiLoggerService();
    const healthSvc = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        healthCheckEnabled: true,
        llmProvider: 'mock',
        embeddingProvider: 'mock',
      },
      {
        getModelIdentifier: () => 'mock-llm',
        checkHealth: async () => ({ isHealthy: true, model: 'mock-llm', latencyMs: 1 }),
        generateText: jest.fn(),
        generateStream: jest.fn(),
      },
      {
        getModelIdentifier: () => 'mock-embed',
        getDimensions: () => 1024,
        checkHealth: async () => ({ isHealthy: true, model: 'mock-embed', latencyMs: 1 }),
      } as unknown as IEmbeddingProviderPort,
      logger,
      metrics,
    );

    const report = await healthSvc.getHealthReport();
    expect(report.overallStatus).toBe('OPERATIONAL');
    expect(metrics.getInternalErrorCount()).toBeGreaterThan(0);
  });
});
