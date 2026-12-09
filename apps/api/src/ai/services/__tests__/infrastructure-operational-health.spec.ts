import { CanActivate, ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuthenticationGuard } from '../../../platform/identity/guards/authentication.guard';
import { AuthorizationGuard } from '../../../platform/identity/authorization/authorization.guard';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiHealthController } from '../../controllers/ai-health.controller';
import { AiMetricsExporterPort, AiMetricsService } from '../../observability/ai-metrics.service';
import { ResourcePressureAnalyzerService } from '../../observability/resource-pressure-analyzer.service';
import { StructuredAiLoggerService } from '../../observability/structured-ai-logger.service';
import { AiHealthService } from '../ai-health.service';
import { IngestionOperationalReportService } from '../ingestion-operational-report.service';

describe('AI-11.6.8 — Infrastructure Operational Health Reporting and Observability Integration', () => {
  const nowIso = new Date().toISOString();

  function createService(overrides?: {
    providerConnectivity?: 'AVAILABLE' | 'UNAVAILABLE' | 'UNKNOWN';
    gpuStatus?: 'AVAILABLE' | 'UNAVAILABLE' | 'UNSUPPORTED';
    cpuPct?: number;
    memPct?: number;
    diskPct?: number;
    dockerStatus?: 'AVAILABLE' | 'UNSUPPORTED';
    postgresReachable?: boolean;
    pgvectorAvailable?: boolean;
    exporter?: AiMetricsExporterPort;
    ingestionReportService?: Partial<IngestionOperationalReportService>;
  }) {
    const opts = {
      providerConnectivity: 'AVAILABLE' as const,
      gpuStatus: 'AVAILABLE' as const,
      cpuPct: 22,
      memPct: 40,
      diskPct: 35,
      dockerStatus: 'AVAILABLE' as const,
      postgresReachable: true,
      pgvectorAvailable: true,
      ...overrides,
    };

    const metrics = new AiMetricsService(opts.exporter);
    const logger = new StructuredAiLoggerService();
    const pressureAnalyzer = new ResourcePressureAnalyzerService(logger, metrics);

    const providerHealthChecker = {
      checkConnectivity: jest.fn().mockResolvedValue({
        providerId: 'ollama-primary',
        providerType: 'ollama',
        connectivity: opts.providerConnectivity,
        operationalStatus: opts.providerConnectivity === 'AVAILABLE' ? 'OPERATIONAL' : 'OFFLINE',
        version: '0.5.7',
        checkedAt: nowIso,
        lastSuccessfulCheckAt: opts.providerConnectivity === 'AVAILABLE' ? nowIso : null,
        lastFailedCheckAt: opts.providerConnectivity === 'AVAILABLE' ? null : nowIso,
        failureReason: opts.providerConnectivity === 'AVAILABLE' ? null : 'CONNECTION_REFUSED',
        errorCategory: opts.providerConnectivity === 'AVAILABLE' ? null : 'PROVIDER_UNAVAILABLE',
        durationMs: 5,
      }),
    };

    const modelInventoryPort = {
      discoverInstalledModels: jest.fn().mockResolvedValue({
        providerId: 'ollama-primary',
        providerType: 'ollama',
        status: opts.providerConnectivity === 'AVAILABLE' ? 'SUCCESS' : 'UNAVAILABLE',
        models:
          opts.providerConnectivity === 'AVAILABLE'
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

    const modelLifecyclePort = {
      inspectLoadedModels: jest.fn().mockResolvedValue({
        status: 'SUCCESS',
        loadedModels: [],
        observedAt: nowIso,
      }),
    };

    const resourceTelemetryPort = {
      collectResources: jest.fn().mockResolvedValue({
        status: opts.gpuStatus === 'UNAVAILABLE' ? 'DEGRADED' : 'AVAILABLE',
        gpuStatus: opts.gpuStatus,
        gpuReason: opts.gpuStatus === 'UNSUPPORTED' ? 'TOOLING_UNAVAILABLE' : null,
        gpus:
          opts.gpuStatus === 'AVAILABLE'
            ? [
                {
                  deviceName: 'NVIDIA RTX 4090',
                  utilizationPercent: 25,
                  memoryUsedBytes: 4 * 1024 ** 3,
                  memoryFreeBytes: 20 * 1024 ** 3,
                  memoryTotalBytes: 24 * 1024 ** 3,
                  memoryUtilizationPercent: 16.67,
                },
              ]
            : [],
        ollamaVramUsedBytes: 0,
        system: {
          scope: 'HOST',
          hostMemoryTotalBytes: 32 * 1024 ** 3,
          hostMemoryAvailableBytes: Math.round(((100 - opts.memPct) / 100) * 32 * 1024 ** 3),
          hostMemoryUsedBytes: Math.round((opts.memPct / 100) * 32 * 1024 ** 3),
          hostMemoryUtilizationPercent: opts.memPct,
          containerMemoryUsedBytes: null,
          containerMemoryLimitBytes: null,
          containerMemoryUtilizationPercent: null,
          processRssBytes: 150 * 1024 ** 2,
          cpuLoadAverage1m: 0.8,
          collectedAt: nowIso,
        },
        cpu: {
          scope: 'HOST',
          status: 'AVAILABLE',
          reason: null,
          utilizationPercent: opts.cpuPct,
          processCpuPercent: 5,
          coreCount: 8,
          loadAverage1m: 0.8,
          containerCpuLimitCores: null,
          collectedAt: nowIso,
        },
        disks: [
          {
            mountScope: 'STORAGE_ROOT',
            status: 'AVAILABLE',
            reason: null,
            capacityBytes: 500 * 1024 ** 3,
            usedBytes: Math.round((opts.diskPct / 100) * 500 * 1024 ** 3),
            availableBytes: Math.round(((100 - opts.diskPct) / 100) * 500 * 1024 ** 3),
            utilizationPercent: opts.diskPct,
            writable: true,
            collectedAt: nowIso,
          },
        ],
        collectedAt: nowIso,
        cached: false,
      }),
    };

    const ollamaProcessPort = {
      inspectOllamaProcess: jest.fn().mockResolvedValue({
        status: opts.providerConnectivity === 'AVAILABLE' ? 'RUNNING' : 'STOPPED',
        reason: null,
        processCount: opts.providerConnectivity === 'AVAILABLE' ? 1 : 0,
        memoryBytes: opts.providerConnectivity === 'AVAILABLE' ? 500 * 1024 ** 2 : 0,
        cpuPercent: null,
        restarted: false,
        collectedAt: nowIso,
      }),
    };

    const dockerHealthPort = {
      inspectDockerServices: jest.fn().mockResolvedValue({
        status: opts.dockerStatus,
        daemonAvailable: opts.dockerStatus === 'AVAILABLE' ? true : null,
        runtime: 'DOCKER',
        selfContainerScoped: true,
        reason: opts.dockerStatus === 'UNSUPPORTED' ? 'DOCKER_SOCKET_UNMOUNTED' : null,
        services:
          opts.dockerStatus === 'AVAILABLE'
            ? [
                {
                  service: 'postgres',
                  runningState: 'RUNNING',
                  healthState: 'HEALTHY',
                  restartCount: 0,
                  cpuPercent: 2,
                  memoryUsedBytes: 128 * 1024 ** 2,
                  memoryLimitBytes: 1024 * 1024 ** 2,
                  lastObservedStatus: 'Up 1h (healthy)',
                },
              ]
            : [],
        collectedAt: nowIso,
        cached: false,
      }),
    };

    const databaseHealthPort = {
      checkDatabaseInfrastructure: jest.fn().mockResolvedValue({
        postgres: {
          status: opts.postgresReachable ? 'AVAILABLE' : 'UNAVAILABLE',
          reachable: opts.postgresReachable,
          latencyMs: 4,
          connectionAcquisitionDurationMs: 4,
          activeConnections: 2,
          idleConnections: 5,
          maxConnections: 100,
          configuredPoolLimit: 20,
          poolExhausted: false,
          databaseSizeBytes: 25_000_000,
          failureCategory: opts.postgresReachable ? null : 'CONNECTION_REFUSED',
          reason: opts.postgresReachable ? null : 'CONNECTION_REFUSED',
        },
        pgvector: {
          status: opts.postgresReachable && opts.pgvectorAvailable ? 'AVAILABLE' : 'UNAVAILABLE',
          extensionInstalled: opts.postgresReachable ? opts.pgvectorAvailable : null,
          extensionVersion: opts.postgresReachable && opts.pgvectorAvailable ? '0.7.0' : null,
          schemaCompatible: opts.postgresReachable && opts.pgvectorAvailable ? true : null,
          expectedDimensions: 1024,
          vectorQueryHealthy: opts.postgresReachable && opts.pgvectorAvailable ? true : null,
          vectorQueryLatencyMs: opts.postgresReachable && opts.pgvectorAvailable ? 2 : null,
          failureCategory: !opts.postgresReachable
            ? 'DATABASE_UNAVAILABLE'
            : opts.pgvectorAvailable
              ? null
              : 'VECTOR_EXTENSION_MISSING',
          reason: null,
        },
        collectedAt: nowIso,
        cached: false,
      }),
    };

    const service = new AiHealthService(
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
      modelLifecyclePort,
      resourceTelemetryPort,
      ollamaProcessPort,
      dockerHealthPort,
      databaseHealthPort,
      pressureAnalyzer,
      opts.ingestionReportService as IngestionOperationalReportService | undefined,
    );

    return { service, metrics };
  }

  it('1, 3, 4 & 7. reports HEALTHY when core services are healthy even when GPU or Docker telemetry is unavailable/unsupported', async () => {
    const allHealthy = await createService().service.getOperationalHealthReport();
    expect(allHealthy.infrastructure?.overallStatus).toBe('HEALTHY');
    expect(allHealthy.infrastructure?.aiRuntime.apiStatus).toBe('AVAILABLE');
    expect(allHealthy.infrastructure?.database.pgvectorStatus).toBe('AVAILABLE');

    const gpuUnavailable = await createService({
      gpuStatus: 'UNAVAILABLE',
    }).service.getOperationalHealthReport();
    expect(gpuUnavailable.infrastructure?.compute.gpuStatus).toBe('UNAVAILABLE');
    expect(gpuUnavailable.infrastructure?.overallStatus).toBe('HEALTHY');

    const gpuUnsupported = await createService({
      gpuStatus: 'UNSUPPORTED',
    }).service.getOperationalHealthReport();
    expect(gpuUnsupported.infrastructure?.compute.gpuStatus).toBe('UNSUPPORTED');
    expect(gpuUnsupported.infrastructure?.overallStatus).toBe('HEALTHY');

    const dockerUnsupported = await createService({
      dockerStatus: 'UNSUPPORTED',
    }).service.getOperationalHealthReport();
    expect(dockerUnsupported.infrastructure?.containers.status).toBe('UNSUPPORTED');
    expect(dockerUnsupported.infrastructure?.overallStatus).toBe('HEALTHY');
  });

  it('2, 8, 9 & 14. aggregates UNAVAILABLE for Ollama/PostgreSQL outage and DEGRADED for missing pgvector', async () => {
    const ollamaDown = await createService({
      providerConnectivity: 'UNAVAILABLE',
    }).service.getOperationalHealthReport();
    expect(ollamaDown.infrastructure?.overallStatus).toBe('UNAVAILABLE');

    const pgDown = await createService({
      postgresReachable: false,
    }).service.getOperationalHealthReport();
    expect(pgDown.infrastructure?.database.reachable).toBe(false);
    expect(pgDown.infrastructure?.overallStatus).toBe('UNAVAILABLE');

    const pgvectorDown = await createService({
      pgvectorAvailable: false,
    }).service.getOperationalHealthReport();
    expect(pgvectorDown.infrastructure?.database.reachable).toBe(true);
    expect(pgvectorDown.infrastructure?.database.pgvectorStatus).toBe('UNAVAILABLE');
    expect(pgvectorDown.infrastructure?.overallStatus).toBe('DEGRADED');
  });

  it('5 & 6. reports DEGRADED under CPU, memory, or disk pressure', async () => {
    const cpuMemPressure = await createService({
      cpuPct: 95,
      memPct: 92,
    }).service.getOperationalHealthReport();
    expect(cpuMemPressure.infrastructure?.pressure?.overallPressure).toBe('CRITICAL');
    expect(cpuMemPressure.infrastructure?.overallStatus).toBe('DEGRADED');

    const diskPressure = await createService({ diskPct: 93 }).service.getOperationalHealthReport();
    expect(diskPressure.infrastructure?.pressure?.dimensions.disk.level).toBe('CRITICAL');
    expect(diskPressure.infrastructure?.overallStatus).toBe('DEGRADED');
  });

  it('10 & 11. detects stale telemetry and UNKNOWN health state', async () => {
    const { service } = createService({ providerConnectivity: 'UNKNOWN' });
    const unknownReport = await service.getOperationalHealthReport();
    expect(unknownReport.overallStatus).toBe('UNKNOWN');
    expect(unknownReport.infrastructure?.overallStatus).toBe('UNKNOWN');

    const healthyService = createService().service;
    const futureMs = Date.now() + 120_000;
    const staleReport = await healthyService.getOperationalHealthReport({ nowMs: futureMs });
    expect(staleReport.freshness.isStale).toBe(true);
    expect(staleReport.infrastructure?.compute.freshness.isStale).toBe(true);
    expect(staleReport.infrastructure?.overallStatus).toBe('UNKNOWN');
  });

  it('15 & 16. integrates tenant-scoped AI-11.5 ingestion report and isolates exporter failures', async () => {
    const ingestionMock = {
      getOperationalReport: jest.fn().mockResolvedValue({
        health: {
          telemetryAvailability: 'AVAILABLE',
          persistenceStateAvailable: true,
          isStale: false,
        },
        jobState: { pending: 2, running: 1, failed: 0 },
      }),
    };

    const { service } = createService({
      exporter: {
        onMetricRecorded: () => {
          throw new Error('Exporter down');
        },
      },
      ingestionReportService: ingestionMock,
    });

    const unscoped = await service.getOperationalHealthReport();
    expect(unscoped.infrastructure?.ingestion).toBeNull();
    expect(ingestionMock.getOperationalReport).not.toHaveBeenCalled();

    const scoped = await service.getOperationalHealthReport({ tenantId: 'tenant-123' });
    expect(ingestionMock.getOperationalReport).toHaveBeenCalledWith({
      tenantId: 'tenant-123',
      window: '1h',
    });
    expect(scoped.infrastructure?.ingestion).toEqual({
      telemetryAvailability: 'AVAILABLE',
      persistenceStateAvailable: true,
      pendingJobs: 2,
      runningJobs: 1,
      failedJobs: 0,
      isStale: false,
    });
  });

  describe('12 & 13. API authorization and privacy boundaries', () => {
    async function createApp(
      authMode: 'unauthenticated' | 'forbidden' | 'owner',
    ): Promise<INestApplication> {
      const { service } = createService();
      const authGuard: CanActivate = {
        canActivate(context: ExecutionContext) {
          if (authMode === 'unauthenticated') return false;
          const req = context.switchToHttp().getRequest();
          req.user = {
            sub: 'user-1',
            tenantId: 'tenant-1',
            permissions:
              authMode === 'owner'
                ? [PERMISSIONS.AI.KNOWLEDGE_QUERY, PERMISSIONS.AI.CONVERSATIONS_AUDIT]
                : [PERMISSIONS.AI.KNOWLEDGE_QUERY],
          };
          return true;
        },
      };

      const moduleRef = await Test.createTestingModule({
        controllers: [AiHealthController],
        providers: [{ provide: AiHealthService, useValue: service }],
      })
        .overrideGuard(AuthenticationGuard)
        .useValue(authGuard)
        .overrideGuard(AuthorizationGuard)
        .useValue({
          canActivate(context: ExecutionContext) {
            const req = context.switchToHttp().getRequest();
            if (authMode === 'unauthenticated') return false;
            const path = req.route?.path ?? req.url;
            if (String(path).includes('operational')) {
              return Boolean(req.user?.permissions?.includes(PERMISSIONS.AI.CONVERSATIONS_AUDIT));
            }
            return true;
          },
        })
        .compile();

      const app = moduleRef.createNestApplication();
      await app.init();
      return app;
    }

    it('denies unauthenticated and unauthorized roles on /ai/health/operational even with trace headers', async () => {
      const unauthApp = await createApp('unauthenticated');
      await request(unauthApp.getHttpServer())
        .get('/ai/health/operational')
        .set('traceparent', '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')
        .expect(403);
      await unauthApp.close();

      const forbiddenApp = await createApp('forbidden');
      await request(forbiddenApp.getHttpServer())
        .get('/ai/health/operational')
        .set('x-correlation-id', 'corr-123')
        .expect(403);
      // Basic /ai/health works for standard AI user without exposing detailed infrastructure
      const basicRes = await request(forbiddenApp.getHttpServer()).get('/ai/health').expect(200);
      expect(basicRes.body.infrastructure).toBeUndefined();
      expect(basicRes.body.databaseHealth).toBeUndefined();
      await forbiddenApp.close();
    });

    it('allows Owner with ai.conversations.audit to inspect infrastructure report without leaking internal URLs or credentials', async () => {
      const ownerApp = await createApp('owner');
      const res = await request(ownerApp.getHttpServer()).get('/ai/health/operational').expect(200);

      expect(res.body.infrastructure.overallStatus).toBe('HEALTHY');
      expect(res.body.infrastructure.database.pgvectorStatus).toBe('AVAILABLE');
      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain('127.0.0.1:11434');
      expect(serialized).not.toContain('postgresql://');
      await ownerApp.close();
    });
  });
});
