import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  INestApplication,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuthenticationGuard } from '../../../platform/identity/guards/authentication.guard';
import { AuthorizationGuard } from '../../../platform/identity/authorization/authorization.guard';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { AiMonitoringController } from '../../controllers/ai-monitoring.controller';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { StructuredAiLoggerService } from '../../observability/structured-ai-logger.service';
import { AiHealthService } from '../ai-health.service';
import { AiMonitoringService } from '../ai-monitoring.service';
import { IngestionOperationalReportService } from '../ingestion-operational-report.service';

describe('AI-11.7.3 — Operational Dashboard Data Access and Aggregation', () => {
  it('1. aggregates AI requests, RAG performance, ingestion, health, and recent incidents accurately', async () => {
    const metrics = new AiMetricsService();
    metrics.recordRequestStarted({ operation: 'rag.query', provider: 'ollama', model: 'qwen3:4b' });
    metrics.recordRequestCompleted({
      operation: 'rag.query',
      provider: 'ollama',
      model: 'qwen3:4b',
      status: 'SUCCESS',
      durationMs: 200,
    });
    metrics.recordRequestStarted({ operation: 'rag.query', provider: 'ollama', model: 'qwen3:4b' });
    metrics.recordRequestCompleted({
      operation: 'rag.query',
      provider: 'ollama',
      model: 'qwen3:4b',
      status: 'FAILED',
      durationMs: 400,
    });
    metrics.recordEmbeddingDuration({
      operation: 'query',
      provider: 'ollama',
      model: 'bge-m3:latest',
      status: 'SUCCESS',
      durationMs: 25,
    });
    metrics.recordRetrievalDuration({
      stage: 'total',
      strategy: 'hybrid',
      provider: 'pgvector',
      status: 'SUCCESS',
      durationMs: 40,
    });
    metrics.recordRetrievedChunks({ stage: 'final', strategy: 'hybrid', count: 4 });
    metrics.recordGenerationDuration({
      operation: 'chat',
      provider: 'ollama',
      model: 'qwen3:4b',
      status: 'SUCCESS',
      durationMs: 120,
    });
    metrics.recordTimeToFirstToken({ provider: 'ollama', model: 'qwen3:4b', ttftMs: 45 });
    metrics.recordIngestionJobEvent('ACCEPTED');

    const logger = new StructuredAiLoggerService();
    logger.error({
      event: 'ai.generation.failed',
      component: 'OllamaLLMAdapter',
      operation: 'llm.generate',
      errorCategory: 'PROVIDER_TIMEOUT',
      errorCode: 'PROVIDER_TIMEOUT',
      correlationId: 'corr-1',
    });

    const healthService = {
      getOperationalHealthReport: jest.fn().mockResolvedValue({
        enabled: true,
        overallStatus: 'HEALTHY',
        capabilities: { generation: 'AVAILABLE', embedding: 'AVAILABLE' },
        freshness: {
          lastCheckedAt: new Date().toISOString(),
          lastSuccessfulCheckAt: new Date().toISOString(),
          isStale: false,
          staleAfterMs: 60_000,
          ageMs: 100,
          cached: false,
        },
        infrastructure: {
          overallStatus: 'HEALTHY',
          compute: { gpuStatus: 'UNSUPPORTED' },
        },
      }),
    } as unknown as AiHealthService;

    const ingestionService = {
      getOperationalReport: jest.fn().mockResolvedValue({
        window: '1h',
        windowMinutes: 60,
        generatedAt: new Date().toISOString(),
        scope: 'TENANT',
        jobState: {
          availability: 'AVAILABLE',
          pending: 3,
          retryPending: 1,
          running: 2,
          completed: 12,
          failed: 1,
          cancelled: 0,
        },
        processing: {
          source: 'PROCESS_LOCAL_METRICS',
          historicalAggregationSupported: false,
          completedInWindow: 12,
          totalDuration: null,
          stageDurations: [{ stage: 'PARSING', sampleCount: 10, totalMs: 500, avgMs: 50 }],
          failedVolume: 1,
        },
        retries: {
          source: 'PROCESS_LOCAL_METRICS',
          retryAttempts: 2,
          exhaustedJobs: 1,
          transientFailures: 1,
        },
        indexing: {
          source: 'PROCESS_LOCAL_METRICS',
          indexedDocuments: 12,
          persistedChunks: 120,
          embeddingFailures: 0,
          vectorPersistenceFailures: 0,
        },
        health: {
          telemetryAvailability: 'AVAILABLE',
          persistenceStateAvailable: true,
          processLocalMetricsAvailable: true,
          lastSuccessfulProcessingAt: null,
          lastMetricsRefreshAt: null,
          isStale: false,
          staleAfterMs: 60_000,
        },
      }),
    } as unknown as IngestionOperationalReportService;

    const service = new AiMonitoringService(metrics, healthService, ingestionService, logger);
    const snapshot = await service.getDashboardOverview({
      query: { window: '1h', errorLimit: 10 },
      tenantId: 'tenant-1',
    });

    expect(snapshot.overallAvailability).toBe('AVAILABLE');
    expect(snapshot.aiRequests.totalRequests).toBe(2);
    expect(snapshot.aiRequests.successfulRequests).toBe(1);
    expect(snapshot.aiRequests.failedRequests).toBe(1);
    expect(snapshot.aiRequests.failureRatePercent).toBe(50);
    expect(snapshot.aiRequests.averageDurationMs).toBe(300);
    expect(snapshot.aiRequests.volumeOverTimeSupported).toBe(false);

    expect(snapshot.ragPerformance.embedding.averageDurationMs).toBe(25);
    expect(snapshot.ragPerformance.retrieval.averageDurationMs).toBe(40);
    expect(snapshot.ragPerformance.retrieval.averageChunks).toBe(4);
    expect(snapshot.ragPerformance.generation.averageTtftMs).toBe(45);

    expect(snapshot.ingestion.pendingJobs).toBe(3);
    expect(snapshot.ingestion.activeJobs).toBe(2);
    expect(snapshot.ingestion.throughputPerHour).toBe(12);
    expect(snapshot.ingestion.stageDurationsMs['PARSING']).toEqual({ count: 10, averageMs: 50 });

    // Bounded recent incidents
    expect(snapshot.recentErrors.items).toHaveLength(1);
    expect(snapshot.recentErrors.items[0]?.correlationId).toBe('corr-1');
  });

  it('2. distinguishes empty NO_OBSERVATIONS from UNAVAILABLE metrics without converting missing to zero', async () => {
    const emptyMetrics = new AiMetricsService(undefined, { enabled: true });
    const emptySvc = new AiMonitoringService(emptyMetrics);
    const emptySnap = await emptySvc.getDashboardOverview({ query: { window: '1h' } });

    expect(emptySnap.aiRequests.availability).toBe('NO_OBSERVATIONS');
    expect(emptySnap.aiRequests.totalRequests).toBe(0);
    expect(emptySnap.aiRequests.failureRatePercent).toBeNull();
    expect(emptySnap.aiRequests.averageDurationMs).toBeNull();
    expect(emptySnap.ragPerformance.availability).toBe('NO_OBSERVATIONS');

    const disabledMetrics = new AiMetricsService(undefined, { enabled: false });
    const disabledSvc = new AiMonitoringService(disabledMetrics);
    const disabledSnap = await disabledSvc.getDashboardOverview({ query: { window: '1h' } });

    expect(disabledSnap.aiRequests.availability).toBe('UNAVAILABLE');
    expect(disabledSnap.aiRequests.totalRequests).toBeNull();
    expect(disabledSnap.ragPerformance.availability).toBe('UNAVAILABLE');
    expect(disabledSnap.ragPerformance.embedding.count).toBeNull();
    expect(disabledSnap.overallAvailability).toBe('PARTIAL');
  });

  it('3. handles stale telemetry and partial telemetry failures safely', async () => {
    const metrics = new AiMetricsService();
    const staleHealthService = {
      getOperationalHealthReport: jest.fn().mockResolvedValue({
        enabled: true,
        overallStatus: 'UNKNOWN',
        freshness: { isStale: true, staleAfterMs: 60_000, ageMs: 90_000, cached: false },
      }),
    } as unknown as AiHealthService;

    const staleSvc = new AiMonitoringService(metrics, staleHealthService);
    const staleSnap = await staleSvc.getDashboardOverview({ query: { window: '1h' } });
    expect(staleSnap.overallAvailability).toBe('STALE');

    const failingHealth = {
      getOperationalHealthReport: jest.fn().mockRejectedValue(new Error('Sensitive DB URL leaked')),
    } as unknown as AiHealthService;
    const failingIngestion = {
      getOperationalReport: jest.fn().mockRejectedValue(new Error('DB connection string error')),
    } as unknown as IngestionOperationalReportService;

    const partialSvc = new AiMonitoringService(metrics, failingHealth, failingIngestion);
    const partialSnap = await partialSvc.getDashboardOverview({
      query: { window: '1h' },
      tenantId: 'tenant-1',
    });
    expect(partialSnap.overallAvailability).toBe('PARTIAL');
    expect(partialSnap.partialFailures).toEqual(expect.arrayContaining(['health', 'ingestion']));
    expect(partialSnap.health).toBeNull();
    expect(partialSnap.ingestion.availability).toBe('UNAVAILABLE');
    expect(JSON.stringify(partialSnap)).not.toContain('Sensitive DB URL');
  });

  it('4. validates all presets (15m/1h/24h/7d), intervalMinutes bounds, and rejects 30d/reversed/malformed ranges', () => {
    const svc = new AiMonitoringService();
    const now = Date.parse('2026-12-09T12:00:00.000Z');

    const r15m = svc.resolveTimeRange({ window: '15m' }, now);
    expect(r15m.window).toBe('15m');
    expect(r15m.intervalMinutes).toBe(1);
    expect(r15m.startAt).toBe('2026-12-09T11:45:00.000Z');

    const valid = svc.resolveTimeRange({ window: '24h' }, now);
    expect(valid.timezone).toBe('UTC');
    expect(valid.intervalMinutes).toBe(60);
    expect(valid.startAt).toBe('2026-12-08T12:00:00.000Z');

    const r7d = svc.resolveTimeRange({ window: '7d' }, now);
    expect(r7d.intervalMinutes).toBe(360);
    expect(r7d.startAt).toBe('2026-12-02T12:00:00.000Z');

    expect(() => svc.resolveTimeRange({ window: '30d' as unknown as '7d' }, now)).toThrow(
      BadRequestException,
    );

    expect(() => svc.resolveTimeRange({ window: '1h', intervalMinutes: 0 }, now)).toThrow(
      BadRequestException,
    );

    expect(() =>
      svc.resolveTimeRange(
        { startAt: '2026-12-09T12:00:00.000Z', endAt: '2026-12-09T11:00:00.000Z' },
        now,
      ),
    ).toThrow(BadRequestException);

    expect(() =>
      svc.resolveTimeRange({ startAt: 'not-a-date', endAt: '2026-12-09T12:00:00.000Z' }, now),
    ).toThrow(BadRequestException);

    expect(() =>
      svc.resolveTimeRange(
        { startAt: '2026-12-01T00:00:00.000Z', endAt: '2026-12-09T12:00:00.000Z' },
        now,
      ),
    ).toThrow(BadRequestException);

    expect(() => svc.resolveTimeRange({ startAt: '2026-12-09T10:00:00.000Z' }, now)).toThrow(
      BadRequestException,
    );
  });

  it('5. enforces RBAC on /api/v1/ai/monitoring/overview and ignores trace headers for auth', async () => {
    const monitoringSvc = new AiMonitoringService(new AiMetricsService());

    async function createApp(
      mode: 'unauthenticated' | 'forbidden' | 'owner',
    ): Promise<INestApplication> {
      const authGuard: CanActivate = {
        canActivate(context: ExecutionContext) {
          if (mode === 'unauthenticated') return false;
          const req = context.switchToHttp().getRequest();
          req.user = {
            sub: 'user-1',
            tenantId: 'tenant-1',
            permissions:
              mode === 'owner'
                ? [PERMISSIONS.AI.CONVERSATIONS_AUDIT]
                : [PERMISSIONS.AI.KNOWLEDGE_QUERY],
          };
          return true;
        },
      };

      const moduleRef = await Test.createTestingModule({
        controllers: [AiMonitoringController],
        providers: [{ provide: AiMonitoringService, useValue: monitoringSvc }],
      })
        .overrideGuard(AuthenticationGuard)
        .useValue(authGuard)
        .overrideGuard(AuthorizationGuard)
        .useValue({
          canActivate(context: ExecutionContext) {
            if (mode === 'unauthenticated') return false;
            const req = context.switchToHttp().getRequest();
            return Boolean(req.user?.permissions?.includes(PERMISSIONS.AI.CONVERSATIONS_AUDIT));
          },
        })
        .compile();

      const app = moduleRef.createNestApplication();
      await app.init();
      return app;
    }

    const unauth = await createApp('unauthenticated');
    await request(unauth.getHttpServer())
      .get('/api/v1/ai/monitoring/overview')
      .set('traceparent', '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')
      .expect(403);
    await unauth.close();

    const forbidden = await createApp('forbidden');
    await request(forbidden.getHttpServer())
      .get('/api/v1/ai/monitoring/overview')
      .set('x-correlation-id', 'corr-bypass-attempt')
      .expect(403);
    await forbidden.close();

    const owner = await createApp('owner');
    const res = await request(owner.getHttpServer())
      .get('/api/v1/ai/monitoring/overview?window=1h&errorLimit=500')
      .expect(200);
    expect(res.body.recentErrors.limit).toBe(50);
    expect(res.body.timeRange.window).toBe('1h');
    await owner.close();
  });
});
