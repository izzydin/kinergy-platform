import { CanActivate, ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiMonitoringController } from '../../controllers/ai-monitoring.controller';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { ResourcePressureAnalyzerService } from '../../observability/resource-pressure-analyzer.service';
import { StructuredAiLoggerService } from '../../observability/structured-ai-logger.service';
import { AiHealthService } from '../ai-health.service';
import { AiMonitoringService } from '../ai-monitoring.service';
import { IngestionOperationalReportService } from '../ingestion-operational-report.service';
import { AuthenticationGuard } from '../../../platform/identity/guards/authentication.guard';
import { AuthorizationGuard } from '../../../platform/identity/authorization/authorization.guard';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { SECURITY_AUDIT_SERVICE, SecurityAuditService } from '../../../platform/audit';

describe('AI-11.7.8 — Monitoring Dashboard End-to-End Verification', () => {
  const nowIso = new Date().toISOString();

  function setupPipeline(options?: {
    providerAvailable?: boolean;
    gpuUnsupported?: boolean;
    postgresAvailable?: boolean;
    ingestionState?: {
      pending: number;
      running: number;
      completed: number;
      failed: number;
      retries: number;
      indexed: number;
    };
  }) {
    const opts = {
      providerAvailable: true,
      gpuUnsupported: false,
      postgresAvailable: true,
      ingestionState: {
        pending: 1,
        running: 1,
        completed: 5,
        failed: 0,
        retries: 0,
        indexed: 5,
      },
      ...options,
    };

    const metrics = new AiMetricsService();
    const logger = new StructuredAiLoggerService();
    const pressureAnalyzer = new ResourcePressureAnalyzerService(logger, metrics);

    const providerHealthChecker = {
      checkConnectivity: jest.fn().mockResolvedValue({
        providerId: 'ollama-primary',
        providerType: 'ollama',
        connectivity: opts.providerAvailable ? 'AVAILABLE' : 'UNAVAILABLE',
        operationalStatus: opts.providerAvailable ? 'OPERATIONAL' : 'OFFLINE',
        version: opts.providerAvailable ? '0.5.7' : null,
        checkedAt: nowIso,
        lastSuccessfulCheckAt: opts.providerAvailable ? nowIso : null,
        lastFailedCheckAt: opts.providerAvailable ? null : nowIso,
        failureReason: opts.providerAvailable ? null : 'CONNECTION_REFUSED',
        errorCategory: opts.providerAvailable ? null : 'PROVIDER_UNAVAILABLE',
        durationMs: 4,
      }),
    };

    const modelInventoryPort = {
      discoverInstalledModels: jest.fn().mockResolvedValue({
        providerId: 'ollama-primary',
        providerType: 'ollama',
        status: opts.providerAvailable ? 'SUCCESS' : 'UNAVAILABLE',
        models: opts.providerAvailable
          ? [
              {
                name: 'qwen3:4b',
                modelIdentifier: 'qwen3:4b',
                tag: '4b',
                digest: 'sha256:llm',
                sizeBytes: 2_500_000_000,
                format: 'gguf',
                family: 'qwen3',
                parameterSize: '4B',
                quantizationLevel: 'Q4_K_M',
                installed: true,
              },
              {
                name: 'bge-m3:latest',
                modelIdentifier: 'bge-m3:latest',
                tag: 'latest',
                digest: 'sha256:emb',
                sizeBytes: 1_200_000_000,
                format: 'gguf',
                family: 'bert',
                parameterSize: '568M',
                quantizationLevel: 'F16',
                installed: true,
              },
            ]
          : [],
        verifiedAt: nowIso,
        errorCategory: null,
        errorCode: null,
        cached: false,
      }),
    };

    const resourceTelemetryPort = {
      collectResources: jest.fn().mockResolvedValue({
        status: 'AVAILABLE',
        gpuStatus: opts.gpuUnsupported ? 'UNSUPPORTED' : 'AVAILABLE',
        gpuReason: opts.gpuUnsupported ? 'TOOLING_UNAVAILABLE' : null,
        gpus: opts.gpuUnsupported
          ? []
          : [
              {
                deviceName: 'NVIDIA GeForce RTX 3060 Ti',
                utilizationPercent: 28,
                memoryUsedBytes: 3 * 1024 ** 3,
                memoryFreeBytes: 5 * 1024 ** 3,
                memoryTotalBytes: 8 * 1024 ** 3,
                memoryUtilizationPercent: 37.5,
              },
            ],
        ollamaVramUsedBytes: 0,
        system: {
          scope: 'HOST',
          hostMemoryTotalBytes: 32 * 1024 ** 3,
          hostMemoryAvailableBytes: 20 * 1024 ** 3,
          hostMemoryUsedBytes: 12 * 1024 ** 3,
          hostMemoryUtilizationPercent: 37.5,
          containerMemoryUsedBytes: null,
          containerMemoryLimitBytes: null,
          containerMemoryUtilizationPercent: null,
          processRssBytes: 140 * 1024 ** 2,
          cpuLoadAverage1m: 0.7,
          collectedAt: nowIso,
        },
        cpu: {
          scope: 'HOST',
          status: 'AVAILABLE',
          reason: null,
          utilizationPercent: 20,
          processCpuPercent: 5,
          coreCount: 8,
          loadAverage1m: 0.7,
          containerCpuLimitCores: null,
          collectedAt: nowIso,
        },
        disks: [],
        collectedAt: nowIso,
        cached: false,
      }),
    };

    const databaseHealthPort = {
      checkDatabaseInfrastructure: jest.fn().mockResolvedValue({
        postgres: {
          status: opts.postgresAvailable ? 'AVAILABLE' : 'UNAVAILABLE',
          reachable: opts.postgresAvailable,
          latencyMs: 3,
          connectionAcquisitionDurationMs: 3,
          activeConnections: 2,
          idleConnections: 6,
          maxConnections: 100,
          configuredPoolLimit: 20,
          poolExhausted: false,
          databaseSizeBytes: 10_000_000,
          failureCategory: null,
          reason: null,
        },
        pgvector: {
          status: opts.postgresAvailable ? 'AVAILABLE' : 'UNAVAILABLE',
          extensionInstalled: opts.postgresAvailable,
          extensionVersion: '0.7.0',
          schemaCompatible: true,
          expectedDimensions: 1024,
          vectorQueryHealthy: true,
          vectorQueryLatencyMs: 2,
          failureCategory: null,
          reason: null,
        },
        collectedAt: nowIso,
        cached: false,
      }),
    };

    const healthService = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        ollamaBaseUrl: 'http://127.0.0.1:11434',
        chatModel: 'qwen3:4b',
        embeddingModel: 'bge-m3:latest',
        healthCheckEnabled: true,
        healthCacheTtlMs: 0,
      },
      {} as never,
      {} as never,
      logger,
      metrics,
      undefined,
      providerHealthChecker,
      modelInventoryPort as never,
      undefined,
      undefined,
      resourceTelemetryPort,
      undefined,
      undefined,
      databaseHealthPort,
      pressureAnalyzer,
    );

    const ingestionService = {
      getOperationalReport: jest
        .fn()
        .mockImplementation(async ({ window }: { window: string }) => ({
          window,
          windowMinutes: window === '24h' ? 1440 : window === '7d' ? 10080 : 60,
          generatedAt: nowIso,
          scope: 'TENANT',
          jobState: {
            availability: 'AVAILABLE',
            pending: opts.ingestionState.pending,
            retryPending: 0,
            running: opts.ingestionState.running,
            completed: opts.ingestionState.completed,
            failed: opts.ingestionState.failed,
            cancelled: 0,
          },
          processing: {
            source: 'PROCESS_LOCAL_METRICS',
            historicalAggregationSupported: false,
            completedInWindow: opts.ingestionState.completed,
            totalDuration: null,
            stageDurations: [{ stage: 'PARSING', sampleCount: 5, totalMs: 250, avgMs: 50 }],
            failedVolume: opts.ingestionState.failed,
          },
          retries: {
            source: 'PROCESS_LOCAL_METRICS',
            retryAttempts: opts.ingestionState.retries,
            exhaustedJobs: opts.ingestionState.failed,
            transientFailures: opts.ingestionState.retries,
          },
          indexing: {
            source: 'PROCESS_LOCAL_METRICS',
            indexedDocuments: opts.ingestionState.indexed,
            persistedChunks: opts.ingestionState.indexed * 10,
            embeddingFailures: 0,
            vectorPersistenceFailures: 0,
          },
          health: {
            telemetryAvailability: 'AVAILABLE',
            persistenceStateAvailable: true,
            processLocalMetricsAvailable: true,
            lastSuccessfulProcessingAt: nowIso,
            lastMetricsRefreshAt: nowIso,
            isStale: false,
            staleAfterMs: 60_000,
          },
        })),
    } as unknown as IngestionOperationalReportService;

    const monitoringService = new AiMonitoringService(
      metrics,
      healthService,
      ingestionService,
      logger,
    );

    return { metrics, logger, monitoringService, ingestionService };
  }

  async function createHttpApp(
    monitoringService: AiMonitoringService,
    authorized = true,
  ): Promise<INestApplication> {
    const authGuard: CanActivate = {
      canActivate(ctx: ExecutionContext) {
        const req = ctx.switchToHttp().getRequest();
        req.user = {
          userId: 'op-1',
          tenantId: 'tenant-e2e',
          roles: [authorized ? 'OWNER' : 'OPERATOR'],
          permissions: authorized
            ? [PERMISSIONS.AI.CONVERSATIONS_AUDIT]
            : [PERMISSIONS.AI.KNOWLEDGE_QUERY],
        };
        return true;
      },
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [AiMonitoringController],
      providers: [
        { provide: AiMonitoringService, useValue: monitoringService },
        {
          provide: SECURITY_AUDIT_SERVICE,
          useValue: { record: jest.fn().mockResolvedValue({}) } as unknown as SecurityAuditService,
        },
      ],
    })
      .overrideGuard(AuthenticationGuard)
      .useValue(authGuard)
      .overrideGuard(AuthorizationGuard)
      .useValue({
        canActivate(ctx: ExecutionContext) {
          return Boolean(
            ctx
              .switchToHttp()
              .getRequest()
              .user?.permissions?.includes(PERMISSIONS.AI.CONVERSATIONS_AUDIT),
          );
        },
      })
      .compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    return app;
  }

  it('Scenario A & G: Normal operation + time-range switches preserve live health vs windowed metrics', async () => {
    const { metrics, monitoringService } = setupPipeline();
    metrics.recordRequestStarted({ operation: 'rag.query', provider: 'ollama', model: 'qwen3:4b' });
    metrics.recordRequestCompleted({
      operation: 'rag.query',
      provider: 'ollama',
      model: 'qwen3:4b',
      status: 'SUCCESS',
      durationMs: 250,
    });
    metrics.recordEmbeddingDuration({
      operation: 'query',
      provider: 'ollama',
      model: 'bge-m3:latest',
      status: 'SUCCESS',
      durationMs: 20,
    });
    metrics.recordRetrievalDuration({
      stage: 'semantic',
      strategy: 'semantic',
      provider: 'pgvector',
      status: 'SUCCESS',
      durationMs: 30,
    });
    metrics.recordRetrievedChunks({ stage: 'final', strategy: 'semantic', count: 5 });
    metrics.recordGenerationDuration({
      operation: 'chat',
      provider: 'ollama',
      model: 'qwen3:4b',
      status: 'SUCCESS',
      durationMs: 180,
    });
    metrics.recordTimeToFirstToken({ provider: 'ollama', model: 'qwen3:4b', ttftMs: 40 });

    const app = await createHttpApp(monitoringService, true);
    const res1h = await request(app.getHttpServer())
      .get('/api/v1/ai/monitoring/overview?window=1h')
      .expect(200);

    expect(res1h.body.aiRequests.totalRequests).toBe(1);
    expect(res1h.body.aiRequests.failureRatePercent).toBe(0);
    expect(res1h.body.aiRequests.averageDurationMs).toBe(250);
    expect(res1h.body.ragPerformance.embedding.averageDurationMs).toBe(20);
    expect(res1h.body.ragPerformance.retrieval.stageBreakdown.semantic.averageDurationMs).toBe(30);
    expect(res1h.body.ragPerformance.generation.averageDurationMs).toBe(180);
    expect(res1h.body.ragPerformance.generation.averageTtftMs).toBe(40);
    expect(res1h.body.health.overallStatus).toBe('HEALTHY');

    const res24h = await request(app.getHttpServer())
      .get('/api/v1/ai/monitoring/overview?window=24h')
      .expect(200);
    expect(res24h.body.timeRange.window).toBe('24h');
    expect(res24h.body.ingestion.window).toBe('24h');
    await app.close();
  });

  it('Scenario B, C & D: Request failures, empty retrieval (not failure), and ingestion retries vs failed docs', async () => {
    const { metrics, logger, monitoringService } = setupPipeline({
      ingestionState: {
        pending: 0,
        running: 0,
        completed: 2,
        failed: 1,
        retries: 3,
        indexed: 2,
      },
    });

    metrics.recordRequestCompleted({
      operation: 'rag.query',
      provider: 'ollama',
      model: 'qwen3:4b',
      status: 'FAILED',
      durationMs: 500,
    });
    logger.error({
      event: 'ai.generation.failed',
      component: 'OllamaLLMAdapter',
      operation: 'llm.generate',
      errorCategory: 'PROVIDER_TIMEOUT',
      errorCode: 'PROVIDER_TIMEOUT',
      correlationId: 'corr-fail-1',
    });

    // Empty retrieval should increment emptyCount without retrieval failureCount
    metrics.recordRetrievedChunks({ stage: 'final', strategy: 'hybrid', count: 0 });

    const snap = await monitoringService.getDashboardOverview({
      query: { window: '1h' },
      tenantId: 'tenant-e2e',
    });

    expect(snap.aiRequests.failedRequests).toBe(1);
    expect(snap.aiRequests.failureRatePercent).toBe(100);
    expect(snap.ragPerformance.retrieval.emptyCount).toBe(1);
    expect(snap.ragPerformance.retrieval.failureCount).toBe(0);
    expect(snap.ingestion.retryAttempts).toBe(3);
    expect(snap.ingestion.failedJobs).toBe(1);
    expect(snap.ingestion.indexedDocuments).toBe(2);
    expect(snap.recentErrors.items[0]?.errorCategory).toBe('PROVIDER_TIMEOUT');
  });

  it('Scenario E, F & H: Provider unavailable keeps PostgreSQL healthy, unsupported GPU is not zero, and unauthorized is 403', async () => {
    const { monitoringService } = setupPipeline({
      providerAvailable: false,
      gpuUnsupported: true,
      postgresAvailable: true,
    });

    const snap = await monitoringService.getDashboardOverview({
      query: { window: '1h' },
      tenantId: 'tenant-e2e',
    });

    expect(snap.health?.provider.connectivity).toBe('UNAVAILABLE');
    expect(snap.health?.infrastructure?.database.postgresStatus).toBe('AVAILABLE');
    expect(snap.health?.infrastructure?.compute.gpuStatus).toBe('UNSUPPORTED');
    expect(snap.health?.infrastructure?.compute.gpus).toEqual([]);

    const unauthApp = await createHttpApp(monitoringService, false);
    await request(unauthApp.getHttpServer()).get('/api/v1/ai/monitoring/overview').expect(403);
    await unauthApp.close();
  });
});
