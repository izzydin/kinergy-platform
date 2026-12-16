import * as os from 'os';
import {
  BenchmarkReproducibilityMetadata,
  IBenchmarkEnvironmentProvider,
  IResourceMonitorPort,
  OptionalMeasurement,
  PerformanceBenchmarkDefinition,
  ResourceSample,
} from '@kinergy-platform/core';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { LocalResourceTelemetryAdapter } from '../../adapters/health/local-resource-telemetry.adapter';
import { NvidiaGpuTelemetryAdapter } from '../../adapters/health/nvidia-gpu-telemetry.adapter';
import { collectBenchmarkEnvironmentMetadata } from './benchmark-metadata';

function toOptionalNumber(
  value: number | null | undefined,
  reason: string,
): OptionalMeasurement<number> {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return { available: true, value };
  }
  return { available: false, reason };
}

function toOptionalString(
  value: string | null | undefined,
  reason: string,
): OptionalMeasurement<string> {
  if (typeof value === 'string' && value.trim().length > 0) {
    return { available: true, value: value.trim() };
  }
  return { available: false, reason };
}

export interface NodeResourceMonitorOptions {
  readonly aiConfig?: Partial<AiConfiguration>;
  readonly resourceAdapter?: LocalResourceTelemetryAdapter;
  readonly gpuAdapter?: NvidiaGpuTelemetryAdapter;
}

/**
 * Node/OS + NVIDIA SMI implementation of IResourceMonitorPort reusing AI-11.9 telemetry adapters.
 * Clearly distinguishes process-scoped RSS from system-wide RAM and device-wide GPU usage.
 */
export class NodeResourceMonitorAdapter implements IResourceMonitorPort {
  private readonly resourceAdapter: LocalResourceTelemetryAdapter;
  private readonly gpuAdapter: NvidiaGpuTelemetryAdapter;

  constructor(options?: Partial<AiConfiguration> | NodeResourceMonitorOptions) {
    const isOptionsObj =
      options !== undefined &&
      ('resourceAdapter' in options || 'gpuAdapter' in options || 'aiConfig' in options);
    const aiConfig = isOptionsObj
      ? (options as NodeResourceMonitorOptions).aiConfig
      : (options as Partial<AiConfiguration> | undefined);

    const merged: AiConfiguration = {
      ...DEFAULT_AI_CONFIG,
      ...aiConfig,
      enabled: true,
      resourceTelemetryEnabled: true,
      gpuTelemetryEnabled: aiConfig?.gpuTelemetryEnabled ?? true,
    };

    this.resourceAdapter =
      (isOptionsObj ? (options as NodeResourceMonitorOptions).resourceAdapter : undefined) ??
      new LocalResourceTelemetryAdapter(merged);
    this.gpuAdapter =
      (isOptionsObj ? (options as NodeResourceMonitorOptions).gpuAdapter : undefined) ??
      new NvidiaGpuTelemetryAdapter(merged);
  }

  public async sampleResources(signal?: AbortSignal): Promise<ResourceSample> {
    const [res, gpu] = await Promise.all([
      this.resourceAdapter.collectResources({ signal, forceRefresh: true }),
      this.gpuAdapter.collectGpuTelemetry(signal),
    ]);

    const primaryGpu = gpu.gpus[0] ?? null;
    const gpuUnavailableReason = gpu.gpuReason ?? 'GPU_TELEMETRY_UNAVAILABLE';

    const totalMemBytes =
      res.system?.containerMemoryLimitBytes ?? res.system?.hostMemoryTotalBytes ?? os.totalmem();
    const usedMemBytes = res.system?.containerMemoryUsedBytes ?? res.system?.hostMemoryUsedBytes;
    const availMemBytes = res.system?.hostMemoryAvailableBytes;
    const memUtilPercent =
      res.system?.containerMemoryUtilizationPercent ?? res.system?.hostMemoryUtilizationPercent;

    return {
      timestampIso: new Date().toISOString(),
      processRssBytes: toOptionalNumber(
        res.system?.processRssBytes ?? process.memoryUsage().rss,
        'PROCESS_RSS_UNAVAILABLE',
      ),
      systemMemoryTotalBytes: toOptionalNumber(totalMemBytes, 'SYSTEM_MEMORY_UNAVAILABLE'),
      systemMemoryUsedBytes: toOptionalNumber(usedMemBytes, 'SYSTEM_MEMORY_UNAVAILABLE'),
      systemMemoryAvailableBytes: toOptionalNumber(availMemBytes, 'SYSTEM_MEMORY_UNAVAILABLE'),
      systemMemoryUtilizationPercent: toOptionalNumber(memUtilPercent, 'SYSTEM_MEMORY_UNAVAILABLE'),
      gpuModel: toOptionalString(primaryGpu?.deviceName, gpuUnavailableReason),
      gpuMemoryUsedBytes: toOptionalNumber(primaryGpu?.memoryUsedBytes, gpuUnavailableReason),
      gpuMemoryFreeBytes: toOptionalNumber(primaryGpu?.memoryFreeBytes, gpuUnavailableReason),
      gpuMemoryTotalBytes: toOptionalNumber(primaryGpu?.memoryTotalBytes, gpuUnavailableReason),
      gpuUtilizationPercent: toOptionalNumber(primaryGpu?.utilizationPercent, gpuUnavailableReason),
      processGpuMemoryBytes: {
        available: false,
        reason: 'DEVICE_WIDE_NVIDIA_SMI_ONLY',
      },
      attributionScope: 'MIXED',
    };
  }

  public getLimitations(): readonly string[] {
    return [
      'GPU memory and utilization are device-wide (nvidia-smi --query-gpu); process-level GPU attribution is unavailable.',
      'System RAM and GPU VRAM may be shared with Ollama, OS services, and other local processes.',
      ...(process.platform === 'win32'
        ? ['Windows host os.loadavg() returns [0, 0, 0]; cgroup container limits are unavailable.']
        : []),
    ];
  }
}

/**
 * Reproducibility metadata provider reusing collectBenchmarkEnvironmentMetadata from AI-11.9.
 */
export class NodeBenchmarkEnvironmentProvider implements IBenchmarkEnvironmentProvider {
  constructor(private readonly aiConfig?: Partial<AiConfiguration>) {}

  public async captureReproducibilityMetadata(
    definition: PerformanceBenchmarkDefinition,
  ): Promise<BenchmarkReproducibilityMetadata> {
    const env = await collectBenchmarkEnvironmentMetadata({
      datasetVersion: definition.datasetVersion ?? 'none',
      modelConfig: {
        llmProvider: definition.generationConfig?.provider === 'ollama' ? 'ollama' : 'mock',
        llmModel: definition.generationConfig?.model ?? DEFAULT_AI_CONFIG.chatModel,
        embeddingProvider: definition.embeddingConfig?.provider === 'ollama' ? 'ollama' : 'mock',
        embeddingModel: definition.embeddingConfig?.model ?? DEFAULT_AI_CONFIG.embeddingModel,
        embeddingDimensions:
          definition.embeddingConfig?.dimensions ?? DEFAULT_AI_CONFIG.embeddingDimensions,
      },
      aiConfig: this.aiConfig,
    });

    return {
      gitCommitSha: env.gitCommitSha,
      nodeVersion: env.nodeVersion,
      packageVersion: process.env.npm_package_version ?? null,
      osPlatform: env.platform,
      osRelease: os.release(),
      cpuModel: env.cpuModel,
      cpuCores: env.cpuCores,
      totalSystemMemoryBytes: env.totalSystemMemoryBytes,
      gpuModel: env.gpuModel,
      gpuTotalMemoryBytes: env.gpuTotalMemoryBytes,
      gpuDriverVersion: env.gpuDriverVersion,
      ollamaVersion: env.ollamaVersion,
      postgresVersion: env.postgresVersion,
      embeddingConfig: definition.embeddingConfig,
      retrievalConfig: definition.retrievalConfig,
      generationConfig: definition.generationConfig,
      datasetVersion: definition.datasetVersion,
      benchmarkVersion: definition.version,
      warmUpIterations: definition.warmUpPolicy.warmUpIterations,
      measuredIterations: definition.measuredIterations,
    };
  }
}
