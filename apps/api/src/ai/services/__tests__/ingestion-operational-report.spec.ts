import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { IIngestionJobRepositoryPort, IngestionBacklogSummary } from '@kinergy-platform/core';
import { PrismaIngestionJobRepository } from '../../../../../../packages/core/src/ai/infrastructure/persistence/prisma/repositories/prisma-ingestion-job.repository';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { AuthenticatedUserPayload } from '../../../platform/identity/decorators/current-user.decorator';
import { AiIngestionController } from '../../controllers/ai-ingestion.controller';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { IngestionObservabilityService } from '../ingestion-observability.service';
import { IngestionOperationalReportService } from '../ingestion-operational-report.service';

function makeSummary(overrides?: Partial<IngestionBacklogSummary>): IngestionBacklogSummary {
  return {
    pendingUploaded: 0,
    retryPending: 0,
    running: 0,
    completed: 0,
    terminalFailed: 0,
    cancelled: 0,
    oldestPendingAgeMs: 0,
    completedInWindow: 0,
    windowMinutes: 60,
    lastCompletedAt: null,
    measuredAt: new Date(),
    ...overrides,
  };
}

function makeRepo(
  summaryOrError: IngestionBacklogSummary | Error | null,
): jest.Mocked<IIngestionJobRepositoryPort> {
  const repo: Partial<jest.Mocked<IIngestionJobRepositoryPort>> = {
    save: jest.fn(),
    findById: jest.fn(),
    findByVersionId: jest.fn(),
    findByDocumentId: jest.fn(),
    findAll: jest.fn(),
    findActiveJobByVersionId: jest.fn(),
    findPendingRetries: jest.fn(),
    findPendingUploads: jest.fn(),
    findStaleActiveJobs: jest.fn(),
  };

  if (summaryOrError instanceof Error) {
    repo.getBacklogSummary = jest.fn().mockRejectedValue(summaryOrError);
  } else if (summaryOrError !== null) {
    repo.getBacklogSummary = jest.fn().mockResolvedValue(summaryOrError);
  }

  return repo as jest.Mocked<IIngestionJobRepositoryPort>;
}

describe('AI-11.5.8 — Ingestion Operational Reporting and Telemetry Integration', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('1. reports an empty queue as explicit 0 when authoritative data confirms it', async () => {
    const repo = makeRepo(makeSummary());
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const service = new IngestionOperationalReportService(repo, metrics);

    const report = await service.getOperationalReport({ tenantId: 'tenant-1' });

    expect(report.jobState.availability).toBe('AVAILABLE');
    expect(report.jobState.pending).toBe(0);
    expect(report.backlog.availability).toBe('AVAILABLE');
    expect(report.backlog.pendingCount).toBe(0);
    expect(report.backlog.oldestPendingAgeMs).toBe(0);
    expect(report.health.telemetryAvailability).toBe('AVAILABLE');
  });

  it('2. reports unavailable queue data as null + UNAVAILABLE instead of fabricated zeros', async () => {
    const repo = makeRepo(new Error('Database connection refused'));
    const metrics = new AiMetricsService(undefined, { enabled: false });
    const service = new IngestionOperationalReportService(repo, metrics);

    const report = await service.getOperationalReport({ tenantId: 'tenant-1' });

    expect(report.jobState.availability).toBe('UNAVAILABLE');
    expect(report.jobState.pending).toBeNull();
    expect(report.jobState.running).toBeNull();
    expect(report.jobState.failed).toBeNull();
    expect(report.backlog.availability).toBe('UNAVAILABLE');
    expect(report.backlog.pendingCount).toBeNull();
    expect(report.backlog.oldestPendingAgeMs).toBeNull();
    expect(report.health.telemetryAvailability).toBe('UNAVAILABLE');
    expect(report.health.isStale).toBe(true);
  });

  it('3. reports pending, retryPending, running, completed, failed, and cancelled counts accurately', async () => {
    const repo = makeRepo(
      makeSummary({
        pendingUploaded: 4,
        retryPending: 2,
        running: 3,
        completed: 15,
        terminalFailed: 1,
        cancelled: 1,
        oldestPendingAgeMs: 12_500,
        completedInWindow: 7,
        lastCompletedAt: new Date('2026-12-09T15:00:00.000Z'),
      }),
    );
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const service = new IngestionOperationalReportService(repo, metrics);

    const report = await service.getOperationalReport({ tenantId: 'tenant-1' });

    expect(report.jobState).toEqual({
      availability: 'AVAILABLE',
      pending: 4,
      retryPending: 2,
      running: 3,
      completed: 15,
      failed: 1,
      cancelled: 1,
    });
    expect(report.backlog.pendingCount).toBe(6);
    expect(report.backlog.oldestPendingAgeMs).toBe(12_500);
    expect(report.processing.completedInWindow).toBe(7);
    expect(report.health.lastSuccessfulProcessingAt).toBe('2026-12-09T15:00:00.000Z');
  });

  it('4. supports 1h, 24h, and 7d reporting windows and summarizes process-local durations accurately', async () => {
    const repo = makeRepo(makeSummary({ completedInWindow: 12, windowMinutes: 10080 }));
    const metrics = new AiMetricsService(undefined, { enabled: true });
    metrics.recordIngestionQueueWait('IMMEDIATE', 120);
    metrics.recordIngestionJobEvent('READY', 450);
    metrics.recordIngestionStageDuration({ stage: 'PARSING', outcome: 'SUCCESS', durationMs: 110 });
    metrics.recordIngestionStageDuration({
      stage: 'INDEXING',
      outcome: 'SUCCESS',
      durationMs: 300,
    });

    const service = new IngestionOperationalReportService(repo, metrics);
    const report = await service.getOperationalReport({ tenantId: 'tenant-1', window: '7d' });

    expect(repo.getBacklogSummary).toHaveBeenCalledWith(10080, 'tenant-1');
    expect(report.window).toBe('7d');
    expect(report.windowMinutes).toBe(10080);
    expect(report.processing.historicalAggregationSupported).toBe(false);
    expect(report.processing.source).toBe('PROCESS_LOCAL_METRICS');
    expect(report.processing.totalDuration).toEqual({
      sampleCount: 1,
      totalMs: 450,
      avgMs: 450,
    });
    expect(report.backlog.queueWaitDuration).toEqual({
      sampleCount: 1,
      totalMs: 120,
      avgMs: 120,
    });
    expect(report.processing.stageDurations).toEqual(
      expect.arrayContaining([
        { stage: 'PARSING', sampleCount: 1, totalMs: 110, avgMs: 110 },
        { stage: 'INDEXING', sampleCount: 1, totalMs: 300, avgMs: 300 },
      ]),
    );
  });

  it('5, 6. reports retry statistics and indexing counts matching recorded backend events', async () => {
    const repo = makeRepo(makeSummary());
    const metrics = new AiMetricsService(undefined, { enabled: true });

    metrics.recordIngestionRetry({ stage: 'INDEXING', errorCategory: 'TIMEOUT' });
    metrics.recordIngestionFailure({
      stage: 'INDEXING',
      errorCategory: 'TIMEOUT',
      errorCode: 'STORAGE_TIMEOUT',
      isTerminal: false,
    });
    metrics.recordIngestionFailure({
      stage: 'INDEXING',
      errorCategory: 'TIMEOUT',
      errorCode: 'MAX_ATTEMPTS_EXCEEDED',
      isTerminal: true,
    });
    metrics.recordDocumentIndexed('READY');
    metrics.recordChunksPersisted({ format: 'text/plain', count: 5 });
    metrics.recordEmbeddingFailure({ provider: 'ollama', errorCategory: 'PROVIDER_UNAVAILABLE' });
    metrics.recordIngestionStageFailure({
      stage: 'VECTOR_PERSISTENCE',
      errorCategory: 'PERSISTENCE',
    });

    const service = new IngestionOperationalReportService(repo, metrics);
    const report = await service.getOperationalReport({ tenantId: 'tenant-1' });

    expect(report.retries).toEqual({
      source: 'PROCESS_LOCAL_METRICS',
      retryAttempts: 1,
      exhaustedJobs: 1,
      transientFailures: 1,
    });
    expect(report.indexing).toEqual({
      source: 'PROCESS_LOCAL_METRICS',
      indexedDocuments: 1,
      persistedChunks: 5,
      embeddingFailures: 1,
      vectorPersistenceFailures: 1,
    });
    expect(report.processing.failedVolume).toBe(1);
  });

  it('7. identifies stale telemetry when refresh timestamp exceeds staleAfterMs', async () => {
    const repo = makeRepo(makeSummary());
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const service = new IngestionOperationalReportService(repo, metrics);

    const staleRefresh = new Date(Date.now() - 180_000);
    const report = await service.getOperationalReport({
      tenantId: 'tenant-1',
      lastMetricsRefreshAt: staleRefresh,
      staleAfterMs: 60_000,
    });

    expect(report.health.isStale).toBe(true);
    expect(report.health.telemetryAvailability).toBe('DEGRADED');
  });

  it('8. rejects unauthenticated and unauthorized users on AiIngestionController.getOperationalReport', async () => {
    const repo = makeRepo(makeSummary());
    const reportService = new IngestionOperationalReportService(repo);
    const controller = new AiIngestionController(
      {} as IngestionObservabilityService,
      repo,
      reportService,
    );

    await expect(controller.getOperationalReport('1h', null)).rejects.toThrow(
      UnauthorizedException,
    );

    const noTenantUser = {
      id: 'user-1',
      roles: ['owner'],
      permissions: [PERMISSIONS.AI.DOCUMENTS_MANAGE],
    } as unknown as AuthenticatedUserPayload;
    await expect(controller.getOperationalReport('1h', noTenantUser)).rejects.toThrow(
      ForbiddenException,
    );

    const unprivilegedUser = {
      id: 'user-2',
      tenantId: 'tenant-1',
      roles: ['member'],
      permissions: [PERMISSIONS.AI.KNOWLEDGE_QUERY],
    } as unknown as AuthenticatedUserPayload;
    await expect(controller.getOperationalReport('1h', unprivilegedUser)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('9. preserves tenant isolation across controller and PrismaIngestionJobRepository.getBacklogSummary', async () => {
    const mockPrisma = {
      ingestionJob: {
        groupBy: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        aggregate: jest
          .fn()
          .mockResolvedValue({ _min: { createdAt: null }, _max: { completedAt: null } }),
      },
    };
    const prismaRepo = new PrismaIngestionJobRepository(mockPrisma as never);
    const reportService = new IngestionOperationalReportService(prismaRepo);
    const controller = new AiIngestionController(
      {} as IngestionObservabilityService,
      prismaRepo,
      reportService,
    );

    const adminUser = {
      id: 'admin-1',
      tenantId: 'tenant-isolated-99',
      roles: ['owner'],
      permissions: [PERMISSIONS.AI.DOCUMENTS_MANAGE],
    } as unknown as AuthenticatedUserPayload;

    const report = await controller.getOperationalReport('24h', adminUser);
    expect(report.window).toBe('24h');
    expect(mockPrisma.ingestionJob.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: 'tenant-isolated-99' },
      }),
    );
  });

  it('10, 11. exposes no sensitive document/job metadata and does not mutate or block repository writes', async () => {
    const repo = makeRepo(makeSummary({ pendingUploaded: 2, completed: 5 }));
    const service = new IngestionOperationalReportService(repo);

    const report = await service.getOperationalReport({ tenantId: 'tenant-1' });
    const serialized = JSON.stringify(report);

    expect(serialized).not.toContain('documentId');
    expect(serialized).not.toContain('ingestionJobId');
    expect(serialized).not.toContain('originalFileName');
    expect(serialized).not.toContain('tenant-1');
    expect(repo.save).not.toHaveBeenCalled();
  });
});
