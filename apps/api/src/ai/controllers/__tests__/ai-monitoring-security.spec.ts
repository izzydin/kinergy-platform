import { CanActivate, ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { SECURITY_AUDIT_SERVICE, SecurityAuditService } from '../../../platform/audit';
import { AuthorizationGuard } from '../../../platform/identity/authorization/authorization.guard';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { AuthenticationGuard } from '../../../platform/identity/guards/authentication.guard';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { StructuredAiLoggerService } from '../../observability/structured-ai-logger.service';
import { AiHealthService } from '../../services/ai-health.service';
import { AiMonitoringService } from '../../services/ai-monitoring.service';
import { IngestionOperationalReportService } from '../../services/ingestion-operational-report.service';
import { AiMonitoringController } from '../ai-monitoring.controller';

describe('AI-11.7.7 — Monitoring Dashboard Authorization and Information Security', () => {
  function buildMonitoringAppDeps() {
    const metrics = new AiMetricsService();
    const logger = new StructuredAiLoggerService();
    // Emit an error with a sensitive URL/token in message (must be redacted and never leaked)
    logger.error({
      event: 'ai.generation.failed',
      component: 'OllamaLLMAdapter',
      operation: 'llm.generate',
      errorCategory: 'PROVIDER_UNAVAILABLE',
      errorCode: 'PROVIDER_CONNECTION_REFUSED',
      correlationId: 'corr-sec-1',
      message: 'Failed connecting to http://127.0.0.1:11434 with Bearer sk-secret-1234567890',
    });

    const healthService = {
      getOperationalHealthReport: jest.fn().mockResolvedValue({
        enabled: true,
        overallStatus: 'HEALTHY',
        capabilities: { generation: 'AVAILABLE', embedding: 'AVAILABLE' },
        provider: {
          providerId: 'ollama-primary',
          providerType: 'ollama',
          connectivity: 'AVAILABLE',
          version: '0.5.7',
        },
        models: {
          llm: {
            configuredIdentifier: 'qwen3:4b',
            availability: 'AVAILABLE',
            loadedState: 'LOADED',
          },
          embedding: {
            configuredIdentifier: 'bge-m3:latest',
            availability: 'AVAILABLE',
            loadedState: 'NOT_LOADED',
          },
        },
        freshness: {
          lastCheckedAt: new Date().toISOString(),
          lastSuccessfulCheckAt: new Date().toISOString(),
          isStale: false,
          staleAfterMs: 60_000,
          ageMs: 50,
          cached: false,
        },
        infrastructure: {
          overallStatus: 'HEALTHY',
          aiRuntime: { ollamaProcessStatus: 'RUNNING', apiStatus: 'AVAILABLE' },
          compute: {
            gpuStatus: 'UNSUPPORTED',
            cpuStatus: 'AVAILABLE',
            cpuUtilizationPercent: 18,
            systemMemoryStatus: 'AVAILABLE',
            systemMemoryUtilizationPercent: 45,
          },
          storage: { status: 'AVAILABLE' },
          containers: { status: 'UNSUPPORTED', reason: 'DOCKER_SOCKET_UNMOUNTED' },
          database: {
            postgresStatus: 'AVAILABLE',
            reachable: true,
            pgvectorStatus: 'AVAILABLE',
            poolExhausted: false,
          },
          pressure: { overallPressure: 'NORMAL', bottlenecks: [] },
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
          pending: 0,
          retryPending: 0,
          running: 0,
          completed: 3,
          failed: 0,
          cancelled: 0,
        },
        processing: {
          source: 'PROCESS_LOCAL_METRICS',
          historicalAggregationSupported: false,
          completedInWindow: 3,
          totalDuration: null,
          stageDurations: [],
          failedVolume: 0,
        },
        retries: {
          source: 'PROCESS_LOCAL_METRICS',
          retryAttempts: 0,
          exhaustedJobs: 0,
          transientFailures: 0,
        },
        indexing: {
          source: 'PROCESS_LOCAL_METRICS',
          indexedDocuments: 3,
          persistedChunks: 20,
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

    const monitoringService = new AiMonitoringService(
      metrics,
      healthService,
      ingestionService,
      logger,
    );

    const auditService = {
      record: jest.fn().mockResolvedValue({ eventId: 'evt-1' }),
    } as unknown as SecurityAuditService;

    return { monitoringService, ingestionService, auditService };
  }

  async function createSecurityApp(
    mode: 'unauthenticated' | 'assistant_user' | 'knowledge_admin' | 'owner',
  ): Promise<{
    app: INestApplication;
    ingestionService: IngestionOperationalReportService;
    auditService: SecurityAuditService;
  }> {
    const { monitoringService, ingestionService, auditService } = buildMonitoringAppDeps();

    const authGuard: CanActivate = {
      canActivate(context: ExecutionContext) {
        if (mode === 'unauthenticated') return false;
        const req = context.switchToHttp().getRequest();
        const permissions =
          mode === 'owner'
            ? [
                PERMISSIONS.AI.KNOWLEDGE_QUERY,
                PERMISSIONS.AI.DOCUMENTS_MANAGE,
                PERMISSIONS.AI.CONVERSATIONS_AUDIT,
              ]
            : mode === 'knowledge_admin'
              ? [PERMISSIONS.AI.KNOWLEDGE_QUERY, PERMISSIONS.AI.DOCUMENTS_MANAGE]
              : [PERMISSIONS.AI.KNOWLEDGE_QUERY];

        req.user = {
          userId: 'user-sec-1',
          tenantId: 'tenant-sec-1',
          roles: [mode.toUpperCase()],
          permissions,
        };
        return true;
      },
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [AiMonitoringController],
      providers: [
        { provide: AiMonitoringService, useValue: monitoringService },
        { provide: SECURITY_AUDIT_SERVICE, useValue: auditService },
      ],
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
    return { app, ingestionService, auditService };
  }

  it('1. denies unauthenticated, ordinary AI Assistant, and non-audit admin roles even with trace/tenant bypass params', async () => {
    for (const mode of ['unauthenticated', 'assistant_user', 'knowledge_admin'] as const) {
      const { app, auditService } = await createSecurityApp(mode);
      await request(app.getHttpServer())
        .get('/api/v1/ai/monitoring/overview?tenantId=other-tenant&window=1h')
        .set('traceparent', '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')
        .set('x-correlation-id', 'corr-bypass')
        .expect(403);
      expect(auditService.record).not.toHaveBeenCalled();
      await app.close();
    }
  });

  it('2. allows authorized operator, enforces tenant boundary, redacts secrets, and writes AI-10.7 audit log', async () => {
    const { app, ingestionService, auditService } = await createSecurityApp('owner');
    const res = await request(app.getHttpServer())
      .get('/api/v1/ai/monitoring/overview?tenantId=spoofed-tenant&window=1h')
      .expect(200);

    // Tenant boundary strictly uses authenticated user.tenantId
    expect(ingestionService.getOperationalReport).toHaveBeenCalledWith({
      tenantId: 'tenant-sec-1',
      window: '1h',
    });

    // Sensitive credentials, internal URLs, and raw error messages are excluded
    const bodyText = JSON.stringify(res.body);
    expect(bodyText).not.toContain('127.0.0.1:11434');
    expect(bodyText).not.toContain('sk-secret-1234567890');
    expect(bodyText).not.toContain('Bearer ');
    expect(bodyText).not.toContain('postgresql://');

    // Authorized correlation reference is preserved safely
    expect(res.body.recentErrors.items[0]?.correlationId).toBe('corr-sec-1');

    // AI-10.7 Security Audit Event recorded
    expect(auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'SECURITY_AUDIT_EVENTS_QUERIED',
        category: 'AUTHORIZATION_ACCESS',
        resourceType: 'AI_OPERATIONAL_TELEMETRY',
        resourceId: 'overview',
        outcome: 'SUCCESS',
        tenantId: 'tenant-sec-1',
      }),
    );

    await app.close();
  });
});
