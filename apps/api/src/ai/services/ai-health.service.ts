import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ILLMProviderPort, IEmbeddingProviderPort } from '@kinergy-platform/core';
import { AI_LLM_PROVIDER_TOKEN, AI_EMBEDDING_PROVIDER_TOKEN, AI_CONFIG_TOKEN } from '../ai.tokens';
import { OllamaProviderHealthAdapter } from '../adapters/health/ollama-provider-health.adapter';
import { OllamaModelLifecycleAdapter } from '../adapters/health/ollama-model-lifecycle.adapter';
import {
  OllamaModelInventoryAdapter,
  matchOllamaModelIdentifier,
  parseOllamaModelIdentifier,
} from '../adapters/health/ollama-model-inventory.adapter';
import { AiConfiguration } from '../config/ai.config';
import { AI_METRICS_SERVICE, AiMetricsService } from '../observability/ai-metrics.service';
import { AI_TRACING_SERVICE, AiTracingService } from '../observability/ai-tracing.service';
import {
  IModelInventoryPort,
  MODEL_INVENTORY_PORT,
  ModelAvailabilityStatus,
  ModelHealthSnapshot,
  ModelInventoryEntry,
  ModelRole,
} from '../observability/model-health.types';
import {
  INFERENCE_HEALTH_TRACKER,
  InferenceHealthSnapshot,
} from '../observability/inference-health.types';
import { InferenceHealthTrackerService } from '../observability/inference-health-tracker.service';
import {
  IProviderHealthCheckerPort,
  PROVIDER_HEALTH_CHECKER_PORT,
  ProviderConnectivityStatus,
  ProviderHealthSnapshot,
} from '../observability/provider-health.types';
import {
  DATABASE_INFRASTRUCTURE_HEALTH_PORT,
  DOCKER_HEALTH_PORT,
  DatabaseInfrastructureSnapshot,
  DockerInfrastructureSnapshot,
  IDatabaseInfrastructureHealthPort,
  IDockerHealthPort,
  IModelLifecyclePort,
  IOllamaProcessPort,
  IResourceTelemetryPort,
  MODEL_LIFECYCLE_PORT,
  ModelLifecycleInventory,
  ModelLifecycleSnapshot,
  ModelLifecycleState,
  OLLAMA_PROCESS_PORT,
  OllamaProcessSnapshot,
  RESOURCE_TELEMETRY_PORT,
  ResourceHealthSnapshot,
  RuntimeLoadedModelEntry,
} from '../observability/resource-health.types';
import { ResourcePressureAssessment } from '../observability/resource-pressure.types';
import { ResourcePressureAnalyzerService } from '../observability/resource-pressure-analyzer.service';
import {
  AiCapabilityOperationalStatus,
  AiOperationalHealthReport,
  InfrastructureHealthReport,
  OperationalHealthStatus,
  OperationalInferenceReport,
  OperationalModelReport,
  SectionFreshnessReport,
} from '../observability/operational-health.types';
import {
  INGESTION_OPERATIONAL_REPORT_SERVICE,
  IngestionOperationalReportService,
} from './ingestion-operational-report.service';
import {
  STRUCTURED_AI_LOGGER,
  StructuredAiLoggerService,
} from '../observability/structured-ai-logger.service';

export interface ModelReadinessReport {
  name: string;
  isInstalled: boolean;
  isLoaded: boolean; // Resident in VRAM
  isCapable: boolean;
  latencyMs: number;
}

export interface ProviderHealthReport {
  isHealthy: boolean;
  model: string;
  latencyMs: number;
}

export interface AiSubsystemHealth {
  enabled: boolean;
  overallStatus: 'OPERATIONAL' | 'DEGRADED' | 'DISABLED' | 'OFFLINE';
  provider: 'ollama' | 'mock';
  runtimeReachable: boolean;
  models: {
    chat: ModelReadinessReport;
    embedding: ModelReadinessReport & { dimensions: number };
  };
  llm: ProviderHealthReport;
  embedding: ProviderHealthReport;
  providerHealth?: ProviderHealthSnapshot;
  modelHealth?: {
    llm: ModelHealthSnapshot;
    embedding: ModelHealthSnapshot;
  };
  inferenceHealth?: {
    llm: InferenceHealthSnapshot;
    embedding: InferenceHealthSnapshot;
  };
  lifecycleHealth?: {
    llm: ModelLifecycleSnapshot;
    embedding: ModelLifecycleSnapshot;
  };
  resourceHealth?: ResourceHealthSnapshot;
  ollamaProcess?: OllamaProcessSnapshot;
  dockerHealth?: DockerInfrastructureSnapshot;
  databaseHealth?: DatabaseInfrastructureSnapshot;
  pressureAssessment?: ResourcePressureAssessment;
  timestamp: string;
}

@Injectable()
export class AiHealthService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AiHealthService.name);
  private readonly structuredLogger: StructuredAiLoggerService;
  private readonly metricsService: AiMetricsService;
  private readonly tracingService: AiTracingService;
  private readonly providerHealthChecker: IProviderHealthCheckerPort;
  private readonly modelInventoryPort?: IModelInventoryPort;
  private readonly inferenceTracker?: InferenceHealthTrackerService;
  private readonly modelLifecyclePort: IModelLifecyclePort;
  private readonly resourceTelemetryPort?: IResourceTelemetryPort;
  private readonly ollamaProcessPort?: IOllamaProcessPort;
  private readonly dockerHealthPort?: IDockerHealthPort;
  private readonly databaseHealthPort?: IDatabaseInfrastructureHealthPort;
  private readonly pressureAnalyzer?: ResourcePressureAnalyzerService;
  private readonly ingestionReportService?: IngestionOperationalReportService;
  private readonly availabilityTtlMs = 60_000;
  private lastCheckedAtMs?: number;
  private lastSuccessfulCheckAtMs?: number;
  private lastSuccessfulModelVerificationAt: Record<ModelRole, string | null> = {
    LLM: null,
    EMBEDDING: null,
  };
  private lastKnownModelDigest: Record<ModelRole, string | null> = {
    LLM: null,
    EMBEDDING: null,
  };
  private cachedReport?: AiSubsystemHealth;
  private inFlightProbe: Promise<AiSubsystemHealth> | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private shutdownController = new AbortController();
  private previousConnectivity: ProviderConnectivityStatus = 'UNKNOWN';
  private previousOverallStatus: 'OPERATIONAL' | 'DEGRADED' | 'DISABLED' | 'OFFLINE' | 'UNKNOWN' =
    'UNKNOWN';
  private previousModelAvailability: Record<ModelRole, ModelAvailabilityStatus> = {
    LLM: 'UNKNOWN',
    EMBEDDING: 'UNKNOWN',
  };
  private previousModelLifecycle: Record<ModelRole, ModelLifecycleState> = {
    LLM: 'UNKNOWN',
    EMBEDDING: 'UNKNOWN',
  };
  private previousGpuStatus: string = 'UNKNOWN';

  constructor(
    @Inject(AI_CONFIG_TOKEN) private readonly config: AiConfiguration,
    @Inject(AI_LLM_PROVIDER_TOKEN) private readonly llmProvider: ILLMProviderPort,
    @Inject(AI_EMBEDDING_PROVIDER_TOKEN) private readonly embeddingProvider: IEmbeddingProviderPort,
    @Optional()
    @Inject(STRUCTURED_AI_LOGGER)
    structuredLogger?: StructuredAiLoggerService,
    @Optional()
    @Inject(AI_METRICS_SERVICE)
    metricsService?: AiMetricsService,
    @Optional()
    @Inject(AI_TRACING_SERVICE)
    tracingService?: AiTracingService,
    @Optional()
    @Inject(PROVIDER_HEALTH_CHECKER_PORT)
    providerHealthChecker?: IProviderHealthCheckerPort,
    @Optional()
    @Inject(MODEL_INVENTORY_PORT)
    modelInventoryPort?: IModelInventoryPort,
    @Optional()
    @Inject(INFERENCE_HEALTH_TRACKER)
    inferenceTracker?: InferenceHealthTrackerService,
    @Optional()
    @Inject(MODEL_LIFECYCLE_PORT)
    modelLifecyclePort?: IModelLifecyclePort,
    @Optional()
    @Inject(RESOURCE_TELEMETRY_PORT)
    resourceTelemetryPort?: IResourceTelemetryPort,
    @Optional()
    @Inject(OLLAMA_PROCESS_PORT)
    ollamaProcessPort?: IOllamaProcessPort,
    @Optional()
    @Inject(DOCKER_HEALTH_PORT)
    dockerHealthPort?: IDockerHealthPort,
    @Optional()
    @Inject(DATABASE_INFRASTRUCTURE_HEALTH_PORT)
    databaseHealthPort?: IDatabaseInfrastructureHealthPort,
    @Optional()
    pressureAnalyzer?: ResourcePressureAnalyzerService,
    @Optional()
    @Inject(INGESTION_OPERATIONAL_REPORT_SERVICE)
    ingestionReportService?: IngestionOperationalReportService,
  ) {
    this.structuredLogger = structuredLogger ?? new StructuredAiLoggerService();
    this.metricsService = metricsService ?? new AiMetricsService();
    this.tracingService = tracingService ?? new AiTracingService();
    this.providerHealthChecker = providerHealthChecker ?? new OllamaProviderHealthAdapter(config);
    this.modelInventoryPort = modelInventoryPort;
    this.inferenceTracker = inferenceTracker;
    this.modelLifecyclePort = modelLifecyclePort ?? new OllamaModelLifecycleAdapter(config);
    this.resourceTelemetryPort = resourceTelemetryPort;
    this.ollamaProcessPort = ollamaProcessPort;
    this.dockerHealthPort = dockerHealthPort;
    this.databaseHealthPort = databaseHealthPort;
    this.pressureAnalyzer = pressureAnalyzer;
    this.ingestionReportService = ingestionReportService;
    // Conservative startup state: unavailable (0) until an actual check succeeds.
    this.updateAvailabilityGauges(false, false);
  }

  public onModuleInit(): void {
    const intervalMs = this.config.healthPollIntervalMs ?? 0;
    if (!this.config.enabled || !this.config.healthCheckEnabled || intervalMs <= 0) {
      return;
    }
    this.pollTimer = setInterval(() => {
      if (this.inFlightProbe) return;
      this.getHealthReport({ forceRefresh: true }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'Unknown probe error';
        this.logger.warn(`Scheduled AI health check failed safely: ${msg}`);
      });
    }, intervalMs);
    if (this.pollTimer.unref) {
      this.pollTimer.unref();
    }
  }

  public onModuleDestroy(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.shutdownController.abort();
  }

  public async getHealthReport(options?: { forceRefresh?: boolean }): Promise<AiSubsystemHealth> {
    const cacheTtlMs = this.config.healthCacheTtlMs ?? 0;
    if (
      !options?.forceRefresh &&
      cacheTtlMs > 0 &&
      this.cachedReport &&
      this.lastCheckedAtMs !== undefined &&
      Date.now() - this.lastCheckedAtMs < cacheTtlMs
    ) {
      return {
        ...this.cachedReport,
        ...(this.cachedReport.providerHealth
          ? { providerHealth: { ...this.cachedReport.providerHealth, cached: true } }
          : {}),
      };
    }

    if (this.inFlightProbe) {
      return this.inFlightProbe;
    }

    this.inFlightProbe = this.tracingService
      .startSpan(
        {
          name: 'ai.provider.availability_check',
          kind: 'CLIENT',
          attributes: {
            component: AiHealthService.name,
            operation: 'health.check',
            'ai.provider': this.config.llmProvider,
            'ai.model': this.config.chatModel,
          },
        },
        async (span) => {
          const report = await this.executeGetHealthReport();
          this.cachedReport = report;
          if (report.overallStatus === 'DISABLED') {
            span.setOutcome('SKIPPED');
          } else if (report.overallStatus === 'DEGRADED') {
            span.setOutcome('PARTIAL_FALLBACK');
          } else if (report.overallStatus === 'OFFLINE') {
            span.setOutcome('FAILED');
          } else {
            span.setOutcome('SUCCESS');
          }
          return report;
        },
      )
      .finally(() => {
        this.inFlightProbe = null;
      });

    return this.inFlightProbe;
  }

  private async executeGetHealthReport(): Promise<AiSubsystemHealth> {
    const timestamp = new Date().toISOString();

    if (!this.config.enabled || !this.config.healthCheckEnabled) {
      this.updateAvailabilityGauges(false, false);
      this.structuredLogger.info({
        event: 'ai.provider.availability_check.completed',
        component: AiHealthService.name,
        operation: 'health.check',
        provider: this.config.llmProvider,
        model: this.config.chatModel,
        status: 'EMPTY',
        durationMs: 0,
      });

      return {
        enabled: this.config.enabled && this.config.healthCheckEnabled,
        overallStatus: 'DISABLED',
        provider: this.config.llmProvider,
        runtimeReachable: false,
        models: {
          chat: {
            name: this.config.chatModel,
            isInstalled: false,
            isLoaded: false,
            isCapable: false,
            latencyMs: 0,
          },
          embedding: {
            name: this.config.embeddingModel,
            dimensions: this.config.embeddingDimensions,
            isInstalled: false,
            isLoaded: false,
            isCapable: false,
            latencyMs: 0,
          },
        },
        llm: { isHealthy: false, model: this.config.chatModel, latencyMs: 0 },
        embedding: { isHealthy: false, model: this.config.embeddingModel, latencyMs: 0 },
        providerHealth: {
          providerId: this.config.llmProvider === 'ollama' ? 'ollama-primary' : 'mock-local',
          providerType: this.config.llmProvider,
          connectivity: 'UNKNOWN',
          providerVersion: null,
          lastSuccessfulCheckAt: null,
          lastFailedCheckAt: null,
          errorCategory: null,
          errorCode: null,
          failureReason: 'PROVIDER_DISABLED',
          checkDurationMs: 0,
          checkedAt: timestamp,
          operationalStatus: 'DISABLED',
          cached: false,
        },
        timestamp,
      };
    }

    if (this.config.llmProvider === 'mock') {
      const [llmHealth, embeddingHealth] = await Promise.all([
        this.llmProvider.checkHealth(),
        this.embeddingProvider.checkHealth
          ? this.embeddingProvider.checkHealth()
          : Promise.resolve({
              isHealthy: true,
              model: this.embeddingProvider.getModelIdentifier(),
              latencyMs: 1,
            }),
      ]);

      let overallStatus: 'OPERATIONAL' | 'DEGRADED' | 'DISABLED' | 'OFFLINE';
      if (llmHealth.isHealthy && embeddingHealth.isHealthy) {
        overallStatus = 'OPERATIONAL';
      } else if (llmHealth.isHealthy || embeddingHealth.isHealthy) {
        overallStatus = 'DEGRADED';
      } else {
        overallStatus = 'OFFLINE';
      }

      this.lastCheckedAtMs = Date.now();
      if (llmHealth.isHealthy || embeddingHealth.isHealthy) {
        this.lastSuccessfulCheckAtMs = this.lastCheckedAtMs;
      }
      this.updateAvailabilityGauges(llmHealth.isHealthy, embeddingHealth.isHealthy);

      this.structuredLogger.emit({
        level: overallStatus === 'OPERATIONAL' ? 'INFO' : 'WARN',
        event: 'ai.provider.availability_check.completed',
        component: AiHealthService.name,
        operation: 'health.check',
        provider: 'mock',
        model: llmHealth.model,
        status: overallStatus === 'OPERATIONAL' ? 'SUCCESS' : 'FAILED',
        durationMs: llmHealth.latencyMs,
        degraded: overallStatus === 'DEGRADED' ? true : undefined,
      });

      return {
        enabled: true,
        overallStatus,
        provider: 'mock',
        runtimeReachable: true,
        models: {
          chat: {
            name: llmHealth.model,
            isInstalled: llmHealth.isHealthy,
            isLoaded: llmHealth.isHealthy,
            isCapable: llmHealth.isHealthy,
            latencyMs: llmHealth.latencyMs,
          },
          embedding: {
            name: embeddingHealth.model,
            dimensions: this.config.embeddingDimensions,
            isInstalled: embeddingHealth.isHealthy,
            isLoaded: embeddingHealth.isHealthy,
            isCapable: embeddingHealth.isHealthy,
            latencyMs: embeddingHealth.latencyMs,
          },
        },
        llm: llmHealth,
        embedding: embeddingHealth,
        providerHealth: {
          providerId: 'mock-local',
          providerType: 'mock',
          connectivity: overallStatus === 'OFFLINE' ? 'UNAVAILABLE' : 'AVAILABLE',
          providerVersion: null,
          lastSuccessfulCheckAt:
            overallStatus === 'OFFLINE' ? null : new Date(this.lastCheckedAtMs).toISOString(),
          lastFailedCheckAt:
            overallStatus === 'OFFLINE' ? new Date(this.lastCheckedAtMs).toISOString() : null,
          errorCategory: overallStatus === 'OFFLINE' ? 'PROVIDER_UNAVAILABLE' : null,
          errorCode: overallStatus === 'OFFLINE' ? 'PROVIDER_ENDPOINT_UNREACHABLE' : null,
          failureReason: overallStatus === 'OFFLINE' ? 'PROVIDER_UNAVAILABLE' : 'NONE',
          checkDurationMs: llmHealth.latencyMs,
          checkedAt: timestamp,
          operationalStatus: overallStatus,
          cached: false,
        },
        timestamp,
      };
    }

    // Live Ollama connectivity verification + non-invasive model inspection
    const t0 = Date.now();
    const providerHealth = await this.providerHealthChecker.checkConnectivity(
      this.shutdownController.signal,
    );
    let runtimeReachable = providerHealth.connectivity === 'AVAILABLE';
    let inventoryFailed = false;
    let inventoryEntries: ModelInventoryEntry[] = [];
    let loadedModels: RuntimeLoadedModelEntry[] = [];
    let lifecycleStatus: ModelLifecycleInventory['status'] = 'UNAVAILABLE';

    if (runtimeReachable) {
      try {
        const [invResult, psResult] = await Promise.all([
          this.modelInventoryPort
            ? this.tracingService.startSpan(
                {
                  name: 'ai.provider.model_inventory',
                  kind: 'CLIENT',
                  attributes: {
                    component: AiHealthService.name,
                    operation: 'health.model_inventory',
                    'ai.provider': 'ollama',
                  },
                },
                () =>
                  this.modelInventoryPort!.discoverInstalledModels(this.shutdownController.signal),
              )
            : providerHealth.discoveredModels
              ? Promise.resolve({
                  status: 'SUCCESS' as const,
                  models: providerHealth.discoveredModels.map((m) => {
                    const parsed = parseOllamaModelIdentifier(m.name || m.model);
                    return {
                      name: m.name || m.model,
                      identifier: m.model || m.name,
                      tag: parsed.tag,
                      digest: m.digest ?? null,
                      sizeBytes: m.sizeBytes ?? null,
                      format: m.format ?? null,
                      family: m.family ?? null,
                      parameterSize: null,
                      quantizationLevel: null,
                      installed: true as const,
                    };
                  }),
                })
              : this.tracingService.startSpan(
                  {
                    name: 'ai.provider.model_inventory',
                    kind: 'CLIENT',
                    attributes: {
                      component: AiHealthService.name,
                      operation: 'health.model_inventory',
                      'ai.provider': 'ollama',
                    },
                  },
                  () =>
                    new OllamaModelInventoryAdapter(this.config).discoverInstalledModels(
                      this.shutdownController.signal,
                    ),
                ),
          this.modelLifecyclePort.inspectLoadedModels(this.shutdownController.signal),
        ]);

        if (invResult.status === 'SUCCESS') {
          inventoryEntries = [...invResult.models];
        } else {
          inventoryFailed = true;
        }

        lifecycleStatus = psResult.status;
        loadedModels = [...psResult.loadedModels];
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Connection failed';
        this.logger.debug(`Ollama health check unreachable: ${msg}`);
        runtimeReachable = false;
      }
    }

    const latencyMs =
      providerHealth.checkDurationMs > 0 ? providerHealth.checkDurationMs : Date.now() - t0;

    const findInstalledModel = (target: string): ModelInventoryEntry | undefined =>
      inventoryEntries.find((m) => matchOllamaModelIdentifier(target, m));

    const findLoadedModel = (target: string): RuntimeLoadedModelEntry | undefined =>
      loadedModels.find((m) =>
        matchOllamaModelIdentifier(target, { name: m.name, identifier: m.model }),
      );

    const chatMatch =
      runtimeReachable && !inventoryFailed ? findInstalledModel(this.config.chatModel) : undefined;
    const chatInstalled = Boolean(chatMatch);
    const chatLoadedEntry = runtimeReachable ? findLoadedModel(this.config.chatModel) : undefined;
    const chatLoaded = Boolean(chatLoadedEntry);
    const chatCapable = runtimeReachable && !inventoryFailed && chatInstalled;

    const embedMatch =
      runtimeReachable && !inventoryFailed
        ? findInstalledModel(this.config.embeddingModel)
        : undefined;
    const embedInstalled = Boolean(embedMatch);
    const embedLoadedEntry = runtimeReachable
      ? findLoadedModel(this.config.embeddingModel)
      : undefined;
    const embedLoaded = Boolean(embedLoadedEntry);
    const embedCapable = runtimeReachable && !inventoryFailed && embedInstalled;

    const llmLifecycle = this.buildModelLifecycleSnapshot({
      role: 'LLM',
      configuredIdentifier: this.config.chatModel,
      installed: chatInstalled,
      loadedEntry: chatLoadedEntry,
      runtimeReachable,
      lifecycleStatus,
      observedAt: timestamp,
    });
    const embeddingLifecycle = this.buildModelLifecycleSnapshot({
      role: 'EMBEDDING',
      configuredIdentifier: this.config.embeddingModel,
      installed: embedInstalled,
      loadedEntry: embedLoadedEntry,
      runtimeReachable,
      lifecycleStatus,
      observedAt: timestamp,
    });

    const ollamaVramUsedBytes =
      runtimeReachable && lifecycleStatus === 'SUCCESS'
        ? loadedModels.reduce((sum, entry) => sum + (entry.vramBytes ?? 0), 0)
        : null;

    const resourceHealth = this.resourceTelemetryPort
      ? await this.tracingService
          .startSpan(
            {
              name: 'ai.provider.resource_telemetry',
              kind: 'INTERNAL',
              attributes: {
                component: AiHealthService.name,
                operation: 'health.resource_telemetry',
              },
            },
            () =>
              this.resourceTelemetryPort!.collectResources({
                signal: this.shutdownController.signal,
                ollamaVramUsedBytes,
              }),
          )
          .catch(() => undefined)
      : undefined;

    const [ollamaProcess, dockerHealth, databaseHealth] = await Promise.all([
      this.ollamaProcessPort
        ? this.ollamaProcessPort
            .inspectOllamaProcess(this.shutdownController.signal)
            .catch(() => undefined)
        : Promise.resolve(undefined),
      this.dockerHealthPort
        ? this.dockerHealthPort
            .inspectDockerServices({ signal: this.shutdownController.signal })
            .catch(() => undefined)
        : Promise.resolve(undefined),
      this.databaseHealthPort
        ? this.databaseHealthPort
            .checkDatabaseInfrastructure({ signal: this.shutdownController.signal })
            .catch(() => undefined)
        : Promise.resolve(undefined),
    ]);

    const llmModelHealth = this.buildModelHealthSnapshot({
      role: 'LLM',
      configuredIdentifier: this.config.chatModel,
      match: chatMatch,
      runtimeReachable,
      inventoryFailed,
      isLoaded: chatLoaded,
      failureCategory: providerHealth.errorCategory,
      verifiedAt: timestamp,
    });
    const embeddingModelHealth = this.buildModelHealthSnapshot({
      role: 'EMBEDDING',
      configuredIdentifier: this.config.embeddingModel,
      match: embedMatch,
      runtimeReachable,
      inventoryFailed,
      isLoaded: embedLoaded,
      failureCategory: providerHealth.errorCategory,
      verifiedAt: timestamp,
    });

    const llmInference = this.inferenceTracker?.getSnapshot('LLM', 'ollama', this.config.chatModel);
    const embeddingInference = this.inferenceTracker?.getSnapshot(
      'EMBEDDING',
      'ollama',
      this.config.embeddingModel,
    );
    const failureThreshold = this.config.failureThreshold ?? 3;
    const inferenceDegraded =
      (llmInference?.consecutiveFailures ?? 0) >= failureThreshold ||
      (embeddingInference?.consecutiveFailures ?? 0) >= failureThreshold;

    let overallStatus: 'OPERATIONAL' | 'DEGRADED' | 'DISABLED' | 'OFFLINE';
    if (!runtimeReachable) {
      overallStatus = 'OFFLINE';
    } else if (chatCapable && embedCapable) {
      overallStatus = inferenceDegraded ? 'DEGRADED' : 'OPERATIONAL';
    } else if (chatCapable || embedCapable) {
      overallStatus = 'DEGRADED';
    } else {
      overallStatus = 'OFFLINE';
    }

    const llmHealth: ProviderHealthReport = {
      isHealthy: chatCapable,
      model: this.config.chatModel,
      latencyMs,
    };

    const embeddingHealth: ProviderHealthReport = {
      isHealthy: embedCapable,
      model: this.config.embeddingModel,
      latencyMs,
    };

    if (!runtimeReachable) {
      this.structuredLogger.error({
        event: 'ai.provider.unavailable',
        component: AiHealthService.name,
        operation: 'health.check',
        provider: 'ollama',
        model: this.config.chatModel,
        status: 'FAILED',
        durationMs: latencyMs,
        errorCategory: providerHealth.errorCategory ?? 'PROVIDER_UNAVAILABLE',
        errorCode: providerHealth.errorCode ?? 'PROVIDER_ENDPOINT_UNREACHABLE',
      });
    } else if (!chatInstalled || !embedInstalled) {
      this.structuredLogger.warn({
        event: 'ai.provider.model_unavailable',
        component: AiHealthService.name,
        operation: 'health.check',
        provider: 'ollama',
        model: !chatInstalled ? this.config.chatModel : this.config.embeddingModel,
        status: 'FAILED',
        durationMs: latencyMs,
        errorCategory: 'MODEL_UNAVAILABLE',
        errorCode: 'MODEL_NOT_FOUND',
      });
    } else if (this.previousConnectivity === 'UNAVAILABLE' && overallStatus === 'OPERATIONAL') {
      this.structuredLogger.info({
        event: 'ai.provider.recovered',
        component: AiHealthService.name,
        operation: 'health.check',
        provider: 'ollama',
        model: this.config.chatModel,
        status: 'SUCCESS',
        durationMs: latencyMs,
      });
    }

    this.previousConnectivity = runtimeReachable ? 'AVAILABLE' : 'UNAVAILABLE';
    this.lastCheckedAtMs = Date.now();
    if (chatCapable || embedCapable) {
      this.lastSuccessfulCheckAtMs = this.lastCheckedAtMs;
    }
    this.updateAvailabilityGauges(chatCapable, embedCapable);

    this.metricsService.recordProviderHealthCheck({
      provider: 'ollama',
      status: overallStatus,
      durationMs: latencyMs,
    });
    if (!runtimeReachable) {
      const errCategory = providerHealth.errorCategory ?? 'PROVIDER_UNAVAILABLE';
      this.metricsService.recordProviderError({
        provider: 'ollama',
        role: 'provider',
        operation: 'health.check',
        errorCategory: errCategory,
      });
      if (
        errCategory === 'PROVIDER_REQUEST_TIMEOUT' ||
        errCategory === 'PROVIDER_TIMEOUT' ||
        providerHealth.failureReason === 'CONNECTION_TIMEOUT' ||
        providerHealth.failureReason === 'REQUEST_TIMEOUT'
      ) {
        this.metricsService.recordProviderTimeout({
          provider: 'ollama',
          role: 'provider',
          operation: 'health.check',
        });
      }
    }
    if (resourceHealth) {
      this.metricsService.recordResourceTelemetry(resourceHealth);
      this.inferenceTracker?.assessResourcePressure(resourceHealth);
    }
    if (ollamaProcess) {
      this.metricsService.recordOllamaProcessTelemetry(ollamaProcess);
    }
    if (dockerHealth) {
      this.metricsService.recordDockerInfrastructureHealth(dockerHealth);
    }
    if (databaseHealth) {
      this.metricsService.recordDatabaseInfrastructureHealth(databaseHealth);
    }

    const pressureAssessment = this.pressureAnalyzer
      ? this.pressureAnalyzer.analyze({
          resourceHealth,
          dockerHealth,
          databaseHealth,
          ollamaProcess,
          providerConnectivity: providerHealth.connectivity,
          inference: {
            llm: llmInference,
            embedding: embeddingInference,
          },
          lifecycle: {
            llm: llmLifecycle,
            embedding: embeddingLifecycle,
          },
        })
      : undefined;

    this.emitTransitionLogs({
      overallStatus,
      latencyMs,
      errorCategory: providerHealth.errorCategory,
      llmModelHealth,
      embeddingModelHealth,
      llmLifecycle,
      embeddingLifecycle,
      resourceHealth,
    });

    this.structuredLogger.emit({
      level: overallStatus === 'OPERATIONAL' ? 'INFO' : 'WARN',
      event: 'ai.provider.availability_check.completed',
      component: AiHealthService.name,
      operation: 'health.check',
      provider: 'ollama',
      model: this.config.chatModel,
      status: overallStatus === 'OPERATIONAL' ? 'SUCCESS' : 'FAILED',
      durationMs: latencyMs,
      degraded: overallStatus === 'DEGRADED' ? true : undefined,
    });

    return {
      enabled: true,
      overallStatus,
      provider: 'ollama',
      runtimeReachable,
      models: {
        chat: {
          name: this.config.chatModel,
          isInstalled: chatInstalled,
          isLoaded: chatLoaded,
          isCapable: chatCapable,
          latencyMs,
        },
        embedding: {
          name: this.config.embeddingModel,
          dimensions: this.config.embeddingDimensions,
          isInstalled: embedInstalled,
          isLoaded: embedLoaded,
          isCapable: embedCapable,
          latencyMs,
        },
      },
      llm: llmHealth,
      embedding: embeddingHealth,
      providerHealth: {
        ...providerHealth,
        operationalStatus: overallStatus,
      },
      ...(ollamaProcess ? { ollamaProcess } : {}),
      modelHealth: {
        llm: llmModelHealth,
        embedding: embeddingModelHealth,
      },
      ...(llmInference && embeddingInference
        ? {
            inferenceHealth: {
              llm: llmInference,
              embedding: embeddingInference,
            },
          }
        : {}),
      lifecycleHealth: {
        llm: llmLifecycle,
        embedding: embeddingLifecycle,
      },
      ...(resourceHealth ? { resourceHealth } : {}),
      ...(dockerHealth ? { dockerHealth } : {}),
      ...(databaseHealth ? { databaseHealth } : {}),
      ...(pressureAssessment ? { pressureAssessment } : {}),
      timestamp,
    };
  }

  private buildModelLifecycleSnapshot(params: {
    role: ModelRole;
    configuredIdentifier: string;
    installed: boolean;
    loadedEntry?: RuntimeLoadedModelEntry;
    runtimeReachable: boolean;
    lifecycleStatus: ModelLifecycleInventory['status'];
    observedAt: string;
  }): ModelLifecycleSnapshot {
    let state: ModelLifecycleState;
    if (params.lifecycleStatus === 'UNSUPPORTED') {
      state = 'UNSUPPORTED';
    } else if (!params.runtimeReachable || params.lifecycleStatus !== 'SUCCESS') {
      state = 'UNKNOWN';
    } else if (params.loadedEntry) {
      state = 'LOADED';
    } else if (params.installed) {
      state = 'NOT_LOADED';
    } else {
      state = 'UNKNOWN';
    }

    return {
      role: params.role,
      configuredIdentifier: params.configuredIdentifier,
      runtimeIdentifier: params.loadedEntry?.model ?? null,
      digest: params.loadedEntry?.digest ?? null,
      state,
      sizeBytes: params.loadedEntry?.sizeBytes ?? null,
      vramBytes: params.loadedEntry?.vramBytes ?? null,
      expiresAt: params.loadedEntry?.expiresAt ?? null,
      observedAt: params.observedAt,
    };
  }

  public refreshStaleAvailability(nowMs = Date.now()): {
    isStale: boolean;
    lastCheckedAtMs?: number;
    lastSuccessfulCheckAtMs?: number;
  } {
    const isStale =
      this.lastCheckedAtMs === undefined || nowMs - this.lastCheckedAtMs > this.availabilityTtlMs;
    if (isStale) {
      this.updateAvailabilityGauges(false, false);
    }
    return {
      isStale,
      lastCheckedAtMs: this.lastCheckedAtMs,
      lastSuccessfulCheckAtMs: this.lastSuccessfulCheckAtMs,
    };
  }

  public async getOperationalHealthReport(options?: {
    forceRefresh?: boolean;
    nowMs?: number;
    tenantId?: string;
  }): Promise<AiOperationalHealthReport> {
    const report = await this.getHealthReport({ forceRefresh: options?.forceRefresh });
    let ingestionSummary: InfrastructureHealthReport['ingestion'] = null;
    if (this.ingestionReportService && options?.tenantId) {
      try {
        const ing = await this.ingestionReportService.getOperationalReport({
          tenantId: options.tenantId,
          window: '1h',
        });
        ingestionSummary = {
          telemetryAvailability: ing.health.telemetryAvailability,
          persistenceStateAvailable: ing.health.persistenceStateAvailable,
          pendingJobs: ing.jobState.pending,
          runningJobs: ing.jobState.running,
          failedJobs: ing.jobState.failed,
          isStale: ing.health.isStale,
        };
      } catch {
        ingestionSummary = null;
      }
    }
    return this.buildOperationalHealthReport(
      report,
      options?.nowMs ?? Date.now(),
      ingestionSummary,
    );
  }

  public buildOperationalHealthReport(
    report: AiSubsystemHealth,
    nowMs = Date.now(),
    ingestionSummary: InfrastructureHealthReport['ingestion'] = null,
  ): AiOperationalHealthReport {
    const staleAfterMs = this.availabilityTtlMs;
    const lastCheckedAt =
      report.timestamp ||
      (this.lastCheckedAtMs !== undefined ? new Date(this.lastCheckedAtMs).toISOString() : null);
    const parsedCheckedMs = lastCheckedAt ? Date.parse(lastCheckedAt) : Number.NaN;
    const ageMs = Number.isFinite(parsedCheckedMs) ? Math.max(0, nowMs - parsedCheckedMs) : null;
    const isStale = report.enabled ? ageMs === null || ageMs > staleAfterMs : false;

    const lastSuccessfulCheckAt =
      report.providerHealth?.lastSuccessfulCheckAt ??
      (this.lastSuccessfulCheckAtMs !== undefined
        ? new Date(this.lastSuccessfulCheckAtMs).toISOString()
        : null);

    const providerConnectivity =
      report.providerHealth?.connectivity ??
      (!report.enabled || report.overallStatus === 'DISABLED'
        ? 'UNKNOWN'
        : report.runtimeReachable
          ? 'AVAILABLE'
          : 'UNAVAILABLE');

    const provider = {
      providerId:
        report.providerHealth?.providerId ??
        (report.provider === 'mock' ? 'mock-local' : 'ollama-primary'),
      providerType: report.provider,
      connectivity: providerConnectivity,
      version: report.providerHealth?.providerVersion ?? null,
      lastSuccessfulCheckAt,
      lastCheckedAt,
      lastFailureCategory: report.providerHealth?.errorCategory ?? null,
      checkDurationMs: report.providerHealth?.checkDurationMs ?? report.llm.latencyMs,
    };

    const buildModelEntry = (
      role: 'llm' | 'embedding',
      configuredName: string,
      readiness: ModelReadinessReport,
    ): OperationalModelReport => {
      const mh = report.modelHealth?.[role];
      const lh = report.lifecycleHealth?.[role];
      const loadedState =
        mh?.loadedState ??
        (lh?.state === 'LOADED' ? 'LOADED' : readiness.isLoaded ? 'LOADED' : 'UNKNOWN');
      return {
        configuredIdentifier: mh?.configuredIdentifier ?? configuredName,
        actualProviderIdentifier:
          mh?.actualProviderIdentifier ?? (readiness.isInstalled ? configuredName : null),
        versionOrRevision: mh?.versionOrRevision ?? null,
        digest: mh?.digest ?? lh?.digest ?? null,
        availability:
          mh?.availability ??
          (!report.enabled || report.overallStatus === 'DISABLED'
            ? 'UNKNOWN'
            : readiness.isInstalled
              ? 'AVAILABLE'
              : report.runtimeReachable
                ? 'MISSING'
                : 'UNAVAILABLE'),
        loadedState,
        lastSuccessfulVerificationAt: mh?.lastSuccessfulVerificationAt ?? null,
        lastFailureCategory: mh?.lastFailureCategory ?? null,
        verifiedAt: mh?.verifiedAt ?? lastCheckedAt,
      };
    };

    const llmModel = buildModelEntry('llm', report.models.chat.name, report.models.chat);
    const embeddingModel = buildModelEntry(
      'embedding',
      report.models.embedding.name,
      report.models.embedding,
    );

    const mapInference = (snap?: InferenceHealthSnapshot): OperationalInferenceReport => ({
      status: snap?.status ?? 'UNKNOWN',
      consecutiveFailures: snap?.consecutiveFailures ?? 0,
      totalExecutions: snap?.totalExecutions ?? 0,
      totalFailures: snap?.totalFailures ?? 0,
      lastDurationMs: snap?.lastDurationMs ?? null,
      lastOutcomeAt: snap?.lastOutcomeAt ?? null,
      lastErrorCategory: snap?.lastErrorCategory ?? null,
    });

    const llmInference = mapInference(
      report.inferenceHealth?.llm ??
        this.inferenceTracker?.getSnapshot('LLM', report.provider, report.models.chat.name),
    );
    const embeddingInference = mapInference(
      report.inferenceHealth?.embedding ??
        this.inferenceTracker?.getSnapshot(
          'EMBEDDING',
          report.provider,
          report.models.embedding.name,
        ),
    );

    const resCollectedAt = report.resourceHealth?.collectedAt ?? null;
    const resParsedMs = resCollectedAt ? Date.parse(resCollectedAt) : Number.NaN;
    const resAgeMs = Number.isFinite(resParsedMs) ? Math.max(0, nowMs - resParsedMs) : null;
    const resources = {
      status: report.resourceHealth?.status ?? 'UNKNOWN',
      gpuStatus: report.resourceHealth?.gpuStatus ?? 'UNKNOWN',
      gpuReason: report.resourceHealth?.gpuReason ?? null,
      gpus: report.resourceHealth?.gpus ?? [],
      ollamaVramUsedBytes: report.resourceHealth?.ollamaVramUsedBytes ?? null,
      system: report.resourceHealth?.system ?? null,
      collectedAt: resCollectedAt,
      freshness: {
        isStale: resAgeMs === null || resAgeMs > staleAfterMs,
        staleAfterMs,
        ageMs: resAgeMs,
        cached: report.resourceHealth?.cached ?? false,
      },
    };

    let generationCap: AiCapabilityOperationalStatus;
    let embeddingCap: AiCapabilityOperationalStatus;
    let overallStatus: OperationalHealthStatus;

    if (!report.enabled || report.overallStatus === 'DISABLED') {
      generationCap = 'DISABLED';
      embeddingCap = 'DISABLED';
      overallStatus = 'DISABLED';
    } else if (isStale || providerConnectivity === 'UNKNOWN') {
      generationCap = 'UNKNOWN';
      embeddingCap = 'UNKNOWN';
      overallStatus = 'UNKNOWN';
    } else if (!report.runtimeReachable || providerConnectivity === 'UNAVAILABLE') {
      generationCap = 'UNAVAILABLE';
      embeddingCap = 'UNAVAILABLE';
      overallStatus = 'UNAVAILABLE';
    } else {
      const failureThreshold = this.config.failureThreshold ?? 3;
      const llmAvailable =
        llmModel.availability === 'AVAILABLE' ||
        (report.provider === 'mock' && report.models.chat.isCapable);
      const embedAvailable =
        embeddingModel.availability === 'AVAILABLE' ||
        (report.provider === 'mock' && report.models.embedding.isCapable);

      const llmFailing =
        llmInference.status === 'FAILURE' ||
        llmInference.status === 'TIMEOUT' ||
        llmInference.consecutiveFailures >= failureThreshold;
      const embedFailing =
        embeddingInference.status === 'FAILURE' ||
        embeddingInference.status === 'TIMEOUT' ||
        embeddingInference.consecutiveFailures >= failureThreshold;

      generationCap = !llmAvailable ? 'UNAVAILABLE' : llmFailing ? 'DEGRADED' : 'AVAILABLE';
      embeddingCap = !embedAvailable ? 'UNAVAILABLE' : embedFailing ? 'DEGRADED' : 'AVAILABLE';

      if (generationCap === 'UNAVAILABLE' && embeddingCap === 'UNAVAILABLE') {
        overallStatus = 'UNAVAILABLE';
      } else if (
        generationCap !== 'AVAILABLE' ||
        embeddingCap !== 'AVAILABLE' ||
        report.overallStatus === 'DEGRADED'
      ) {
        overallStatus = 'DEGRADED';
      } else {
        overallStatus = 'HEALTHY';
      }
    }

    const infrastructure = this.buildInfrastructureHealthReport({
      report,
      aiOverallStatus: overallStatus,
      providerConnectivity,
      llmModel,
      embeddingModel,
      llmInference,
      nowMs,
      staleAfterMs,
      ingestionSummary,
    });

    return {
      enabled: report.enabled,
      overallStatus,
      capabilities: {
        generation: generationCap,
        embedding: embeddingCap,
      },
      provider,
      models: {
        llm: llmModel,
        embedding: embeddingModel,
      },
      inference: {
        llm: llmInference,
        embedding: embeddingInference,
      },
      resources,
      freshness: {
        lastCheckedAt,
        lastSuccessfulCheckAt,
        isStale,
        staleAfterMs,
        ageMs,
        cached: Boolean(report.providerHealth?.cached),
      },
      infrastructure,
      timestamp: new Date(nowMs).toISOString(),
    };
  }

  private buildSectionFreshness(
    collectedAt: string | null,
    cached: boolean,
    nowMs: number,
    staleAfterMs: number,
  ): SectionFreshnessReport {
    const parsed = collectedAt ? Date.parse(collectedAt) : Number.NaN;
    const ageMs = Number.isFinite(parsed) ? Math.max(0, nowMs - parsed) : null;
    return {
      isStale: ageMs === null || ageMs > staleAfterMs,
      staleAfterMs,
      ageMs,
      cached,
    };
  }

  private buildInfrastructureHealthReport(params: {
    readonly report: AiSubsystemHealth;
    readonly aiOverallStatus: OperationalHealthStatus;
    readonly providerConnectivity: ProviderConnectivityStatus;
    readonly llmModel: OperationalModelReport;
    readonly embeddingModel: OperationalModelReport;
    readonly llmInference: OperationalInferenceReport;
    readonly nowMs: number;
    readonly staleAfterMs: number;
    readonly ingestionSummary: InfrastructureHealthReport['ingestion'];
  }): InfrastructureHealthReport {
    const {
      report,
      aiOverallStatus,
      providerConnectivity,
      llmModel,
      embeddingModel,
      llmInference,
      nowMs,
      staleAfterMs,
      ingestionSummary,
    } = params;

    const rh = report.resourceHealth;
    const dh = report.dockerHealth;
    const dbh = report.databaseHealth;
    const pressure = report.pressureAssessment ?? null;

    const computeFreshness = this.buildSectionFreshness(
      rh?.collectedAt ?? null,
      rh?.cached ?? false,
      nowMs,
      staleAfterMs,
    );
    const containerFreshness = this.buildSectionFreshness(
      dh?.collectedAt ?? null,
      dh?.cached ?? false,
      nowMs,
      staleAfterMs,
    );
    const dbFreshness = this.buildSectionFreshness(
      dbh?.collectedAt ?? null,
      dbh?.cached ?? false,
      nowMs,
      staleAfterMs,
    );

    const disks = rh?.disks ?? [];
    const storageStatus =
      disks.length > 0 && disks.every((d) => d.status === 'AVAILABLE')
        ? 'AVAILABLE'
        : disks.some((d) => d.status === 'UNAVAILABLE')
          ? 'UNAVAILABLE'
          : (disks[0]?.status ?? 'UNKNOWN');

    const postgresStatus = dbh?.postgres.status ?? 'UNKNOWN';
    const pgvectorStatus = dbh?.pgvector.status ?? 'UNKNOWN';

    let infraOverall: OperationalHealthStatus;
    if (
      (dbh && dbh.postgres.reachable === false && postgresStatus === 'UNAVAILABLE') ||
      aiOverallStatus === 'UNAVAILABLE'
    ) {
      infraOverall = 'UNAVAILABLE';
    } else if (
      (dbh && dbh.postgres.reachable && pgvectorStatus === 'UNAVAILABLE') ||
      aiOverallStatus === 'DEGRADED' ||
      pressure?.overallPressure === 'CRITICAL' ||
      pressure?.overallPressure === 'ELEVATED'
    ) {
      infraOverall = 'DEGRADED';
    } else if (
      aiOverallStatus === 'UNKNOWN' ||
      (postgresStatus === 'UNKNOWN' && (rh?.status ?? 'UNKNOWN') === 'UNKNOWN')
    ) {
      infraOverall = 'UNKNOWN';
    } else {
      infraOverall = 'HEALTHY';
    }

    return {
      overallStatus: infraOverall,
      aiRuntime: {
        ollamaProcessStatus: report.ollamaProcess?.status ?? 'UNKNOWN',
        ollamaProcessRestarted: report.ollamaProcess?.restarted ?? false,
        apiStatus: providerConnectivity,
        llmModelStatus: llmModel.availability,
        embeddingModelStatus: embeddingModel.availability,
        inferenceStatus: llmInference.status,
      },
      compute: {
        gpuStatus: rh?.gpuStatus ?? 'UNKNOWN',
        gpuReason: rh?.gpuReason ?? null,
        gpus: rh?.gpus ?? [],
        cpuStatus: rh?.cpu?.status ?? 'UNKNOWN',
        cpuUtilizationPercent: rh?.cpu?.utilizationPercent ?? null,
        cpuCoreCount: rh?.cpu?.coreCount ?? null,
        systemMemoryStatus: rh?.system ? 'AVAILABLE' : 'UNKNOWN',
        systemMemoryUtilizationPercent:
          rh?.system?.scope === 'CONTAINER'
            ? (rh.system.containerMemoryUtilizationPercent ?? null)
            : (rh?.system?.hostMemoryUtilizationPercent ?? null),
        collectedAt: rh?.collectedAt ?? null,
        freshness: computeFreshness,
      },
      storage: {
        status: storageStatus,
        volumes: disks,
        collectedAt: rh?.collectedAt ?? null,
        freshness: computeFreshness,
      },
      containers: {
        status: dh?.status ?? 'UNKNOWN',
        daemonAvailable: dh?.daemonAvailable ?? null,
        runtime: dh?.runtime ?? 'UNKNOWN',
        selfContainerScoped: dh?.selfContainerScoped ?? false,
        reason: dh?.reason ?? null,
        services: dh?.services ?? [],
        collectedAt: dh?.collectedAt ?? null,
        freshness: containerFreshness,
      },
      database: {
        postgresStatus,
        reachable: dbh?.postgres.reachable ?? null,
        latencyMs: dbh?.postgres.latencyMs ?? null,
        activeConnections: dbh?.postgres.activeConnections ?? null,
        idleConnections: dbh?.postgres.idleConnections ?? null,
        maxConnections: dbh?.postgres.maxConnections ?? null,
        configuredPoolLimit: dbh?.postgres.configuredPoolLimit ?? null,
        poolExhausted: dbh?.postgres.poolExhausted ?? false,
        databaseSizeBytes: dbh?.postgres.databaseSizeBytes ?? null,
        pgvectorStatus,
        extensionInstalled: dbh?.pgvector.extensionInstalled ?? null,
        extensionVersion: dbh?.pgvector.extensionVersion ?? null,
        schemaCompatible: dbh?.pgvector.schemaCompatible ?? null,
        vectorQueryHealthy: dbh?.pgvector.vectorQueryHealthy ?? null,
        vectorQueryLatencyMs: dbh?.pgvector.vectorQueryLatencyMs ?? null,
        failureCategory: dbh?.postgres.failureCategory ?? dbh?.pgvector.failureCategory ?? null,
        collectedAt: dbh?.collectedAt ?? null,
        freshness: dbFreshness,
      },
      pressure,
      ingestion: ingestionSummary,
      timestamp: new Date(nowMs).toISOString(),
    };
  }

  private buildModelHealthSnapshot(params: {
    readonly role: ModelRole;
    readonly configuredIdentifier: string;
    readonly match: ModelInventoryEntry | undefined;
    readonly runtimeReachable: boolean;
    readonly inventoryFailed: boolean;
    readonly isLoaded: boolean;
    readonly failureCategory: string | null;
    readonly verifiedAt: string;
  }): ModelHealthSnapshot {
    const {
      role,
      configuredIdentifier,
      match,
      runtimeReachable,
      inventoryFailed,
      isLoaded,
      failureCategory,
      verifiedAt,
    } = params;

    if (!configuredIdentifier || !configuredIdentifier.trim()) {
      return {
        provider: 'ollama',
        role,
        configuredIdentifier: '',
        actualProviderIdentifier: null,
        tag: null,
        digest: null,
        versionOrRevision: null,
        sizeBytes: null,
        format: null,
        family: null,
        availability: 'UNKNOWN',
        loadedState: 'UNKNOWN',
        lastSuccessfulVerificationAt: this.lastSuccessfulModelVerificationAt[role],
        lastFailureCategory: null,
        verifiedAt,
        digestChanged: false,
      };
    }

    if (!runtimeReachable || inventoryFailed) {
      return {
        provider: 'ollama',
        role,
        configuredIdentifier,
        actualProviderIdentifier: null,
        tag: null,
        digest: null,
        versionOrRevision: null,
        sizeBytes: null,
        format: null,
        family: null,
        availability: 'UNAVAILABLE',
        loadedState: 'UNKNOWN',
        lastSuccessfulVerificationAt: this.lastSuccessfulModelVerificationAt[role],
        lastFailureCategory: failureCategory ?? 'PROVIDER_UNAVAILABLE',
        verifiedAt,
        digestChanged: false,
      };
    }

    if (!match) {
      return {
        provider: 'ollama',
        role,
        configuredIdentifier,
        actualProviderIdentifier: null,
        tag: null,
        digest: null,
        versionOrRevision: null,
        sizeBytes: null,
        format: null,
        family: null,
        availability: 'MISSING',
        loadedState: 'UNLOADED',
        lastSuccessfulVerificationAt: this.lastSuccessfulModelVerificationAt[role],
        lastFailureCategory: 'MODEL_UNAVAILABLE',
        verifiedAt,
        digestChanged: false,
      };
    }

    const previousDigest = this.lastKnownModelDigest[role];
    const currentDigest = match.digest;
    const digestChanged =
      previousDigest !== null && currentDigest !== null && previousDigest !== currentDigest;
    if (currentDigest !== null) {
      this.lastKnownModelDigest[role] = currentDigest;
    }
    this.lastSuccessfulModelVerificationAt[role] = verifiedAt;

    return {
      provider: 'ollama',
      role,
      configuredIdentifier,
      actualProviderIdentifier: match.name,
      tag: match.tag,
      digest: currentDigest,
      versionOrRevision: currentDigest ?? match.tag,
      sizeBytes: match.sizeBytes,
      format: match.format,
      family: match.family,
      availability: 'AVAILABLE',
      loadedState: isLoaded ? 'LOADED' : 'UNLOADED',
      lastSuccessfulVerificationAt: verifiedAt,
      lastFailureCategory: null,
      verifiedAt,
      digestChanged,
    };
  }

  private updateAvailabilityGauges(chatAvailable: boolean, embeddingAvailable: boolean): void {
    this.metricsService.setProviderAvailability({
      provider: this.config.llmProvider,
      model: this.config.chatModel,
      role: 'chat',
      available: chatAvailable,
    });
    this.metricsService.setProviderAvailability({
      provider: this.config.embeddingProvider,
      model: this.config.embeddingModel,
      role: 'embedding',
      available: embeddingAvailable,
    });
  }

  private emitTransitionLogs(params: {
    overallStatus: 'OPERATIONAL' | 'DEGRADED' | 'DISABLED' | 'OFFLINE';
    latencyMs: number;
    errorCategory: string | null;
    llmModelHealth: ModelHealthSnapshot;
    embeddingModelHealth: ModelHealthSnapshot;
    llmLifecycle: ModelLifecycleSnapshot;
    embeddingLifecycle: ModelLifecycleSnapshot;
    resourceHealth?: ResourceHealthSnapshot;
  }): void {
    if (this.previousOverallStatus !== params.overallStatus) {
      this.structuredLogger.emit({
        level: params.overallStatus === 'OPERATIONAL' ? 'INFO' : 'WARN',
        event: 'ai.provider.health_transition',
        component: AiHealthService.name,
        operation: 'health.transition',
        provider: 'ollama',
        model: this.config.chatModel,
        status: params.overallStatus === 'OPERATIONAL' ? 'SUCCESS' : 'FAILED',
        durationMs: params.latencyMs,
        degraded: params.overallStatus === 'DEGRADED' ? true : undefined,
        errorCategory: params.errorCategory ?? undefined,
        message: `${this.previousOverallStatus}->${params.overallStatus}`,
      });
      this.previousOverallStatus = params.overallStatus;
    }

    const modelChecks: readonly {
      role: ModelRole;
      model: ModelHealthSnapshot;
      lifecycle: ModelLifecycleSnapshot;
    }[] = [
      { role: 'LLM', model: params.llmModelHealth, lifecycle: params.llmLifecycle },
      {
        role: 'EMBEDDING',
        model: params.embeddingModelHealth,
        lifecycle: params.embeddingLifecycle,
      },
    ];

    for (const item of modelChecks) {
      if (this.previousModelAvailability[item.role] !== item.model.availability) {
        this.structuredLogger.emit({
          level: item.model.availability === 'AVAILABLE' ? 'INFO' : 'WARN',
          event: 'ai.model.availability_transition',
          component: AiHealthService.name,
          operation: 'health.model_transition',
          provider: 'ollama',
          model: item.model.configuredIdentifier,
          stage: item.role,
          status: item.model.availability === 'AVAILABLE' ? 'SUCCESS' : 'FAILED',
          errorCategory: item.model.lastFailureCategory ?? undefined,
          message: `${this.previousModelAvailability[item.role]}->${item.model.availability}`,
        });
        this.previousModelAvailability[item.role] = item.model.availability;
      }

      if (this.previousModelLifecycle[item.role] !== item.lifecycle.state) {
        if (item.lifecycle.state === 'LOADED' || item.lifecycle.state === 'NOT_LOADED') {
          this.structuredLogger.info({
            event: 'ai.model.lifecycle_observed',
            component: AiHealthService.name,
            operation: 'health.model_lifecycle',
            provider: 'ollama',
            model: item.lifecycle.configuredIdentifier,
            stage: item.role,
            status: 'SUCCESS',
            message: `${this.previousModelLifecycle[item.role]}->${item.lifecycle.state}`,
          });
        }
        this.previousModelLifecycle[item.role] = item.lifecycle.state;
      }
    }

    if (params.resourceHealth) {
      const currentGpuStatus = params.resourceHealth.gpuStatus;
      if (currentGpuStatus === 'UNAVAILABLE' && this.previousGpuStatus !== 'UNAVAILABLE') {
        this.structuredLogger.warn({
          event: 'ai.resource.telemetry_unavailable',
          component: AiHealthService.name,
          operation: 'health.resource_telemetry',
          status: 'FAILED',
          errorCategory: params.resourceHealth.gpuReason ?? 'GPU_TELEMETRY_UNAVAILABLE',
        });
      }
      this.previousGpuStatus = currentGpuStatus;
    }
  }
}
