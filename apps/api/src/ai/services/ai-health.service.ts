import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ILLMProviderPort, IEmbeddingProviderPort } from '@kinergy-platform/core';
import { AI_LLM_PROVIDER_TOKEN, AI_EMBEDDING_PROVIDER_TOKEN, AI_CONFIG_TOKEN } from '../ai.tokens';
import { AiConfiguration } from '../config/ai.config';
import { AI_METRICS_SERVICE, AiMetricsService } from '../observability/ai-metrics.service';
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
  timestamp: string;
}

interface OllamaTagModel {
  name: string;
  model: string;
  size: number;
  digest: string;
}

interface OllamaPsModel {
  name: string;
  model: string;
  size_vram?: number;
}

@Injectable()
export class AiHealthService {
  private readonly logger = new Logger(AiHealthService.name);
  private readonly structuredLogger: StructuredAiLoggerService;
  private readonly metricsService: AiMetricsService;
  private readonly availabilityTtlMs = 60_000;
  private lastCheckedAtMs?: number;
  private lastSuccessfulCheckAtMs?: number;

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
  ) {
    this.structuredLogger = structuredLogger ?? new StructuredAiLoggerService();
    this.metricsService = metricsService ?? new AiMetricsService();
    // Conservative startup state: unavailable (0) until an actual check succeeds.
    this.updateAvailabilityGauges(false, false);
  }

  public async getHealthReport(): Promise<AiSubsystemHealth> {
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
        timestamp,
      };
    }

    // Live Ollama non-invasive inspection via /api/tags and /api/ps
    const t0 = Date.now();
    let runtimeReachable = false;
    let installedModels: OllamaTagModel[] = [];
    let loadedModels: OllamaPsModel[] = [];

    try {
      const timeoutMs = this.config.healthTimeoutMs;
      const [tagsRes, psRes] = await Promise.all([
        fetch(`${this.config.ollamaBaseUrl}/api/tags`, {
          signal: AbortSignal.timeout(timeoutMs),
        }),
        fetch(`${this.config.ollamaBaseUrl}/api/ps`, {
          signal: AbortSignal.timeout(timeoutMs),
        }).catch(() => null),
      ]);

      if (tagsRes.ok) {
        runtimeReachable = true;
        const tagsData = (await tagsRes.json()) as { models?: OllamaTagModel[] };
        installedModels = tagsData.models ?? [];
      }

      if (psRes && psRes.ok) {
        const psData = (await psRes.json()) as { models?: OllamaPsModel[] };
        loadedModels = psData.models ?? [];
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Connection failed';
      this.logger.debug(`Ollama health check unreachable: ${msg}`);
      runtimeReachable = false;
    }

    const latencyMs = Date.now() - t0;

    const isModelInstalled = (target: string): boolean =>
      installedModels.some(
        (m) => m.name === target || m.name.startsWith(`${target}:`) || m.model === target,
      );

    const isModelLoaded = (target: string): boolean =>
      loadedModels.some(
        (m) => m.name === target || m.name.startsWith(`${target}:`) || m.model === target,
      );

    const chatInstalled = isModelInstalled(this.config.chatModel);
    const chatLoaded = isModelLoaded(this.config.chatModel);
    const chatCapable = runtimeReachable && chatInstalled;

    const embedInstalled = isModelInstalled(this.config.embeddingModel);
    const embedLoaded = isModelLoaded(this.config.embeddingModel);
    const embedCapable = runtimeReachable && embedInstalled;

    let overallStatus: 'OPERATIONAL' | 'DEGRADED' | 'DISABLED' | 'OFFLINE';
    if (!runtimeReachable) {
      overallStatus = 'OFFLINE';
    } else if (chatCapable && embedCapable) {
      overallStatus = 'OPERATIONAL';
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
        errorCategory: 'PROVIDER_UNAVAILABLE',
        errorCode: 'PROVIDER_ENDPOINT_UNREACHABLE',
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
    }

    this.lastCheckedAtMs = Date.now();
    if (chatCapable || embedCapable) {
      this.lastSuccessfulCheckAtMs = this.lastCheckedAtMs;
    }
    this.updateAvailabilityGauges(chatCapable, embedCapable);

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
      timestamp,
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
}
