import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppController } from '../../../app.controller';
import { AuthorizationGuard } from '../../../platform/identity/authorization/authorization.guard';
import { DefaultAuthorizationEvaluator } from '../../../platform/identity/authorization/default-authorization-evaluator';
import { DefaultPermissionResolver } from '../../../platform/identity/authorization/default-permission-resolver';
import { AuthenticatedUserContext } from '../../../platform/identity/context/authenticated-user-context';
import { AuthenticationGuard } from '../../../platform/identity/guards/authentication.guard';
import { MockEmbeddingAdapter } from '../../adapters/mocks/mock-embedding.adapter';
import { MockLLMAdapter } from '../../adapters/mocks/mock-llm.adapter';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { AiHealthController } from '../../controllers/ai-health.controller';
import { InferenceHealthTrackerService } from '../../observability/inference-health-tracker.service';
import { IModelInventoryPort } from '../../observability/model-health.types';
import { IProviderHealthCheckerPort } from '../../observability/provider-health.types';
import {
  IModelLifecyclePort,
  IResourceTelemetryPort,
} from '../../observability/resource-health.types';
import { AiHealthService } from '../ai-health.service';

function createBaseDeps() {
  const llmProvider = new MockLLMAdapter();
  const embeddingProvider = new MockEmbeddingAdapter();

  const providerHealthChecker: jest.Mocked<IProviderHealthCheckerPort> = {
    checkConnectivity: jest.fn().mockResolvedValue({
      providerId: 'ollama-primary',
      providerType: 'ollama',
      connectivity: 'AVAILABLE',
      providerVersion: '0.5.7',
      lastSuccessfulCheckAt: new Date().toISOString(),
      lastFailedCheckAt: null,
      errorCategory: null,
      errorCode: null,
      failureReason: null,
      checkDurationMs: 10,
      checkedAt: new Date().toISOString(),
      cached: false,
      operationalStatus: 'OPERATIONAL',
    }),
  };

  const modelInventoryPort: jest.Mocked<IModelInventoryPort> = {
    discoverInstalledModels: jest.fn().mockResolvedValue({
      providerId: 'ollama-primary',
      providerType: 'ollama',
      status: 'SUCCESS',
      verifiedAt: new Date().toISOString(),
      errorCategory: null,
      errorCode: null,
      cached: false,
      models: [
        {
          name: 'llama3.1:8b',
          identifier: 'llama3.1:8b',
          tag: '8b',
          digest: 'sha256:llm-1',
          sizeBytes: 4_700_000_000,
          format: 'gguf',
          family: 'llama',
          parameterSize: '8B',
          quantizationLevel: 'Q4_K_M',
          installed: true,
        },
        {
          name: 'nomic-embed-text:latest',
          identifier: 'nomic-embed-text:latest',
          tag: 'latest',
          digest: 'sha256:embed-1',
          sizeBytes: 274_000_000,
          format: 'gguf',
          family: 'nomic-bert',
          parameterSize: '137M',
          quantizationLevel: 'F16',
          installed: true,
        },
      ],
    }),
  };

  const lifecyclePort: IModelLifecyclePort = {
    inspectLoadedModels: jest.fn().mockResolvedValue({
      status: 'SUCCESS',
      loadedModels: [
        {
          name: 'llama3.1:8b',
          model: 'llama3.1:8b',
          digest: 'sha256:llm-1',
          sizeBytes: 4_700_000_000,
          vramBytes: 4_200_000_000,
          expiresAt: '2026-12-09T15:00:00Z',
        },
      ],
      observedAt: new Date().toISOString(),
    }),
  };

  const resourcePort: IResourceTelemetryPort = {
    collectResources: jest.fn().mockResolvedValue({
      status: 'AVAILABLE',
      gpuStatus: 'UNSUPPORTED',
      gpuReason: 'GPU_TELEMETRY_DISABLED',
      gpus: [],
      ollamaVramUsedBytes: 4_200_000_000,
      system: {
        scope: 'CONTAINER',
        hostMemoryTotalBytes: 32_000_000_000,
        hostMemoryAvailableBytes: 16_000_000_000,
        hostMemoryUsedBytes: 16_000_000_000,
        containerMemoryUsedBytes: 512_000_000,
        containerMemoryLimitBytes: 8_000_000_000,
        processRssBytes: 140_000_000,
        cpuLoadAverage1m: 0.35,
        collectedAt: new Date().toISOString(),
      },
      collectedAt: new Date().toISOString(),
      cached: false,
    }),
  };

  const inferenceTracker = new InferenceHealthTrackerService();

  return {
    llmProvider,
    embeddingProvider,
    providerHealthChecker,
    modelInventoryPort,
    lifecyclePort,
    resourcePort,
    inferenceTracker,
  };
}

describe('AI-11.4.7 — AI Operational Health Reporting & Security', () => {
  it('1. reports HEALTHY when provider, models, inference, and resources are healthy', async () => {
    const deps = createBaseDeps();
    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        chatModel: 'llama3.1:8b',
        embeddingModel: 'nomic-embed-text:latest',
      },
      deps.llmProvider,
      deps.embeddingProvider,
      undefined,
      undefined,
      undefined,
      deps.providerHealthChecker,
      deps.modelInventoryPort,
      deps.inferenceTracker,
      deps.lifecyclePort,
      deps.resourcePort,
    );

    const op = await service.getOperationalHealthReport({ forceRefresh: true });

    expect(op.overallStatus).toBe('HEALTHY');
    expect(op.capabilities).toEqual({ generation: 'AVAILABLE', embedding: 'AVAILABLE' });
    expect(op.provider.connectivity).toBe('AVAILABLE');
    expect(op.provider.version).toBe('0.5.7');
    expect(op.models.llm.availability).toBe('AVAILABLE');
    expect(op.models.llm.loadedState).toBe('LOADED');
    expect(op.models.embedding.availability).toBe('AVAILABLE');
    expect(op.resources.status).toBe('AVAILABLE');
    expect(op.freshness.isStale).toBe(false);
  });

  it('2. reports UNAVAILABLE when provider is unreachable', async () => {
    const deps = createBaseDeps();
    deps.providerHealthChecker.checkConnectivity.mockResolvedValue({
      providerId: 'ollama-primary',
      providerType: 'ollama',
      connectivity: 'UNAVAILABLE',
      providerVersion: null,
      lastSuccessfulCheckAt: null,
      lastFailedCheckAt: new Date().toISOString(),
      errorCategory: 'PROVIDER_UNAVAILABLE',
      errorCode: 'PROVIDER_CONNECTION_REFUSED',
      failureReason: 'CONNECTION_REFUSED',
      checkDurationMs: 5,
      checkedAt: new Date().toISOString(),
      cached: false,
      operationalStatus: 'OFFLINE',
    });

    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        chatModel: 'llama3.1:8b',
        embeddingModel: 'nomic-embed-text:latest',
      },
      deps.llmProvider,
      deps.embeddingProvider,
      undefined,
      undefined,
      undefined,
      deps.providerHealthChecker,
      deps.modelInventoryPort,
      deps.inferenceTracker,
      deps.lifecyclePort,
      deps.resourcePort,
    );

    const op = await service.getOperationalHealthReport({ forceRefresh: true });

    expect(op.overallStatus).toBe('UNAVAILABLE');
    expect(op.capabilities).toEqual({ generation: 'UNAVAILABLE', embedding: 'UNAVAILABLE' });
    expect(op.provider.connectivity).toBe('UNAVAILABLE');
    expect(op.provider.lastFailureCategory).toBe('PROVIDER_UNAVAILABLE');
  });

  it('3. reports DEGRADED with generation UNAVAILABLE when LLM model is missing', async () => {
    const deps = createBaseDeps();
    deps.modelInventoryPort.discoverInstalledModels.mockResolvedValue({
      providerId: 'ollama-primary',
      providerType: 'ollama',
      status: 'SUCCESS',
      verifiedAt: new Date().toISOString(),
      errorCategory: null,
      errorCode: null,
      cached: false,
      models: [
        {
          name: 'nomic-embed-text:latest',
          identifier: 'nomic-embed-text:latest',
          tag: 'latest',
          digest: 'sha256:embed-1',
          sizeBytes: 274_000_000,
          format: 'gguf',
          family: 'nomic-bert',
          parameterSize: '137M',
          quantizationLevel: 'F16',
          installed: true,
        },
      ],
    });

    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        chatModel: 'llama3.1:8b',
        embeddingModel: 'nomic-embed-text:latest',
      },
      deps.llmProvider,
      deps.embeddingProvider,
      undefined,
      undefined,
      undefined,
      deps.providerHealthChecker,
      deps.modelInventoryPort,
      deps.inferenceTracker,
      deps.lifecyclePort,
      deps.resourcePort,
    );

    const op = await service.getOperationalHealthReport({ forceRefresh: true });

    expect(op.overallStatus).toBe('DEGRADED');
    expect(op.capabilities).toEqual({ generation: 'UNAVAILABLE', embedding: 'AVAILABLE' });
    expect(op.models.llm.availability).toBe('MISSING');
    expect(op.models.embedding.availability).toBe('AVAILABLE');
  });

  it('4. reports DEGRADED with embedding UNAVAILABLE when embedding model is missing', async () => {
    const deps = createBaseDeps();
    deps.modelInventoryPort.discoverInstalledModels.mockResolvedValue({
      providerId: 'ollama-primary',
      providerType: 'ollama',
      status: 'SUCCESS',
      verifiedAt: new Date().toISOString(),
      errorCategory: null,
      errorCode: null,
      cached: false,
      models: [
        {
          name: 'llama3.1:8b',
          identifier: 'llama3.1:8b',
          tag: '8b',
          digest: 'sha256:llm-1',
          sizeBytes: 4_700_000_000,
          format: 'gguf',
          family: 'llama',
          parameterSize: '8B',
          quantizationLevel: 'Q4_K_M',
          installed: true,
        },
      ],
    });

    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        chatModel: 'llama3.1:8b',
        embeddingModel: 'nomic-embed-text:latest',
      },
      deps.llmProvider,
      deps.embeddingProvider,
      undefined,
      undefined,
      undefined,
      deps.providerHealthChecker,
      deps.modelInventoryPort,
      deps.inferenceTracker,
      deps.lifecyclePort,
      deps.resourcePort,
    );

    const op = await service.getOperationalHealthReport({ forceRefresh: true });

    expect(op.overallStatus).toBe('DEGRADED');
    expect(op.capabilities).toEqual({ generation: 'AVAILABLE', embedding: 'UNAVAILABLE' });
    expect(op.models.embedding.availability).toBe('MISSING');
  });

  it('5. reports DEGRADED when inference fails while provider is reachable', async () => {
    const deps = createBaseDeps();
    deps.inferenceTracker.recordExecution({
      provider: 'ollama',
      model: 'llama3.1:8b',
      role: 'LLM',
      operation: 'llm.generate',
      startedAt: new Date(Date.now() - 500).toISOString(),
      endedAt: new Date().toISOString(),
      durationMs: 500,
      outcome: 'TIMEOUT',
      errorCategory: 'INFERENCE_TIMEOUT',
    });

    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        chatModel: 'llama3.1:8b',
        embeddingModel: 'nomic-embed-text:latest',
      },
      deps.llmProvider,
      deps.embeddingProvider,
      undefined,
      undefined,
      undefined,
      deps.providerHealthChecker,
      deps.modelInventoryPort,
      deps.inferenceTracker,
      deps.lifecyclePort,
      deps.resourcePort,
    );

    const op = await service.getOperationalHealthReport({ forceRefresh: true });

    expect(op.provider.connectivity).toBe('AVAILABLE');
    expect(op.overallStatus).toBe('DEGRADED');
    expect(op.capabilities.generation).toBe('DEGRADED');
    expect(op.capabilities.embedding).toBe('AVAILABLE');
    expect(op.inference.llm.status).toBe('TIMEOUT');
    expect(op.inference.llm.lastErrorCategory).toBe('INFERENCE_TIMEOUT');
  });

  it('6. preserves HEALTHY AI status when resource telemetry is unavailable', async () => {
    const deps = createBaseDeps();
    (deps.resourcePort.collectResources as jest.Mock).mockResolvedValue({
      status: 'UNAVAILABLE',
      gpuStatus: 'UNAVAILABLE',
      gpuReason: 'GPU_TELEMETRY_ERROR',
      gpus: [],
      ollamaVramUsedBytes: null,
      system: null,
      collectedAt: new Date().toISOString(),
      cached: false,
    });

    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        chatModel: 'llama3.1:8b',
        embeddingModel: 'nomic-embed-text:latest',
      },
      deps.llmProvider,
      deps.embeddingProvider,
      undefined,
      undefined,
      undefined,
      deps.providerHealthChecker,
      deps.modelInventoryPort,
      deps.inferenceTracker,
      deps.lifecyclePort,
      deps.resourcePort,
    );

    const op = await service.getOperationalHealthReport({ forceRefresh: true });

    expect(op.overallStatus).toBe('HEALTHY');
    expect(op.resources.status).toBe('UNAVAILABLE');
  });

  it('7. reports DISABLED without probing Ollama when AI is disabled', async () => {
    const deps = createBaseDeps();
    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: false,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
      },
      deps.llmProvider,
      deps.embeddingProvider,
      undefined,
      undefined,
      undefined,
      deps.providerHealthChecker,
      deps.modelInventoryPort,
      deps.inferenceTracker,
      deps.lifecyclePort,
      deps.resourcePort,
    );

    const op = await service.getOperationalHealthReport({ forceRefresh: true });

    expect(op.enabled).toBe(false);
    expect(op.overallStatus).toBe('DISABLED');
    expect(op.capabilities).toEqual({ generation: 'DISABLED', embedding: 'DISABLED' });
    expect(deps.providerHealthChecker.checkConnectivity).not.toHaveBeenCalled();
  });

  it('8. reports mock provider accurately without claiming Ollama', async () => {
    const deps = createBaseDeps();
    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'mock',
        embeddingProvider: 'mock',
      },
      deps.llmProvider,
      deps.embeddingProvider,
      undefined,
      undefined,
      undefined,
      deps.providerHealthChecker,
      deps.modelInventoryPort,
      deps.inferenceTracker,
      deps.lifecyclePort,
      deps.resourcePort,
    );

    const op = await service.getOperationalHealthReport({ forceRefresh: true });

    expect(op.overallStatus).toBe('HEALTHY');
    expect(op.provider.providerType).toBe('mock');
    expect(op.provider.providerId).toBe('mock-local');
    expect(deps.providerHealthChecker.checkConnectivity).not.toHaveBeenCalled();
  });

  it('9. marks report stale and UNKNOWN when freshness TTL has expired', async () => {
    const deps = createBaseDeps();
    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        chatModel: 'llama3.1:8b',
        embeddingModel: 'nomic-embed-text:latest',
      },
      deps.llmProvider,
      deps.embeddingProvider,
      undefined,
      undefined,
      undefined,
      deps.providerHealthChecker,
      deps.modelInventoryPort,
      deps.inferenceTracker,
      deps.lifecyclePort,
      deps.resourcePort,
    );

    const futureNowMs = Date.now() + 120_000;
    const op = await service.getOperationalHealthReport({ nowMs: futureNowMs });

    expect(op.freshness.isStale).toBe(true);
    expect(op.overallStatus).toBe('UNKNOWN');
    expect(op.capabilities).toEqual({ generation: 'UNKNOWN', embedding: 'UNKNOWN' });
  });

  it('10. reports UNKNOWN when provider connectivity state is UNKNOWN', async () => {
    const deps = createBaseDeps();
    deps.providerHealthChecker.checkConnectivity.mockResolvedValue({
      providerId: 'ollama-primary',
      providerType: 'ollama',
      connectivity: 'UNKNOWN',
      providerVersion: null,
      lastSuccessfulCheckAt: null,
      lastFailedCheckAt: null,
      errorCategory: null,
      errorCode: null,
      failureReason: 'NONE',
      checkDurationMs: 0,
      checkedAt: new Date().toISOString(),
      cached: false,
      operationalStatus: 'OFFLINE',
    });

    const service = new AiHealthService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        llmProvider: 'ollama',
        embeddingProvider: 'ollama',
        chatModel: 'llama3.1:8b',
        embeddingModel: 'nomic-embed-text:latest',
      },
      deps.llmProvider,
      deps.embeddingProvider,
      undefined,
      undefined,
      undefined,
      deps.providerHealthChecker,
      deps.modelInventoryPort,
      deps.inferenceTracker,
      deps.lifecyclePort,
      deps.resourcePort,
    );

    const op = await service.getOperationalHealthReport({ forceRefresh: true });

    expect(op.overallStatus).toBe('UNKNOWN');
    expect(op.provider.connectivity).toBe('UNKNOWN');
  });

  describe('HTTP Endpoint Authorization & Readiness Separation (11-13)', () => {
    async function createTestApp(aiHealthService: AiHealthService) {
      const moduleRef = await Test.createTestingModule({
        controllers: [AiHealthController, AppController],
        providers: [{ provide: AiHealthService, useValue: aiHealthService }],
      })
        .overrideGuard(AuthorizationGuard)
        .useValue(
          new AuthorizationGuard(
            new Reflector(),
            new DefaultAuthorizationEvaluator(new DefaultPermissionResolver()),
          ),
        )
        .overrideGuard(AuthenticationGuard)
        .useValue({
          canActivate: (ctx: ExecutionContext) => {
            const req = ctx.switchToHttp().getRequest<{
              headers: Record<string, string | undefined>;
              user?: AuthenticatedUserContext;
            }>();
            const roleHeader = req.headers['x-test-role'];
            if (!roleHeader) {
              throw new UnauthorizedException('Authentication required');
            }
            req.user = new AuthenticatedUserContext({
              userId: 'user-1',
              email: 'test@kinergy.local',
              status: 'ACTIVE',
              roles: [roleHeader],
              permissions: [],
              tenantId: 'tenant-1',
            });
            return true;
          },
        })
        .compile();

      const app = moduleRef.createNestApplication();
      await app.init();
      return app;
    }

    it('11. rejects unauthenticated (401) and non-admin roles (403) on /ai/health/operational even with trace headers', async () => {
      const deps = createBaseDeps();
      const service = new AiHealthService(
        {
          ...DEFAULT_AI_CONFIG,
          enabled: true,
          llmProvider: 'ollama',
          embeddingProvider: 'ollama',
          ollamaBaseUrl: 'http://secret-internal-ollama:11434',
        },
        deps.llmProvider,
        deps.embeddingProvider,
        undefined,
        undefined,
        undefined,
        deps.providerHealthChecker,
        deps.modelInventoryPort,
        deps.inferenceTracker,
        deps.lifecyclePort,
        deps.resourcePort,
      );

      const app = await createTestApp(service);
      try {
        await request(app.getHttpServer())
          .get('/ai/health/operational')
          .set('traceparent', '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')
          .expect(401);

        await request(app.getHttpServer())
          .get('/ai/health/operational')
          .set('x-test-role', 'Trainer')
          .set('traceparent', '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')
          .expect(403);
      } finally {
        await app.close();
      }
    });

    it('12. allows Owner with ai.conversations.audit to inspect /ai/health/operational without exposing internal URLs', async () => {
      const deps = createBaseDeps();
      const service = new AiHealthService(
        {
          ...DEFAULT_AI_CONFIG,
          enabled: true,
          llmProvider: 'ollama',
          embeddingProvider: 'ollama',
          chatModel: 'llama3.1:8b',
          embeddingModel: 'nomic-embed-text:latest',
          ollamaBaseUrl: 'http://secret-internal-ollama:11434',
        },
        deps.llmProvider,
        deps.embeddingProvider,
        undefined,
        undefined,
        undefined,
        deps.providerHealthChecker,
        deps.modelInventoryPort,
        deps.inferenceTracker,
        deps.lifecyclePort,
        deps.resourcePort,
      );

      const app = await createTestApp(service);
      try {
        const res = await request(app.getHttpServer())
          .get('/ai/health/operational')
          .set('x-test-role', 'Owner')
          .expect(200);

        expect(res.body.overallStatus).toBe('HEALTHY');
        expect(res.body.provider.providerId).toBe('ollama-primary');
        expect(JSON.stringify(res.body)).not.toContain('secret-internal-ollama');
      } finally {
        await app.close();
      }
    });

    it('13. keeps /health/liveness and /health/readiness healthy even when AI provider is UNAVAILABLE', async () => {
      const deps = createBaseDeps();
      deps.providerHealthChecker.checkConnectivity.mockResolvedValue({
        providerId: 'ollama-primary',
        providerType: 'ollama',
        connectivity: 'UNAVAILABLE',
        providerVersion: null,
        lastSuccessfulCheckAt: null,
        lastFailedCheckAt: new Date().toISOString(),
        errorCategory: 'PROVIDER_UNAVAILABLE',
        errorCode: 'PROVIDER_CONNECTION_REFUSED',
        failureReason: 'CONNECTION_REFUSED',
        checkDurationMs: 5,
        checkedAt: new Date().toISOString(),
        cached: false,
        operationalStatus: 'OFFLINE',
      });

      const service = new AiHealthService(
        {
          ...DEFAULT_AI_CONFIG,
          enabled: true,
          llmProvider: 'ollama',
          embeddingProvider: 'ollama',
        },
        deps.llmProvider,
        deps.embeddingProvider,
        undefined,
        undefined,
        undefined,
        deps.providerHealthChecker,
        deps.modelInventoryPort,
        deps.inferenceTracker,
        deps.lifecyclePort,
        deps.resourcePort,
      );

      const op = await service.getOperationalHealthReport({ forceRefresh: true });
      expect(op.overallStatus).toBe('UNAVAILABLE');

      const app = await createTestApp(service);
      try {
        const liveness = await request(app.getHttpServer()).get('/health/liveness').expect(200);
        expect(liveness.body.status).toBe('ok');

        const readiness = await request(app.getHttpServer()).get('/health/readiness').expect(200);
        expect(readiness.body.status).toBe('ok');
      } finally {
        await app.close();
      }
    });
  });
});
