import { execFile } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import * as os from 'os';
import { promisify } from 'util';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { LocalResourceTelemetryAdapter } from '../../adapters/health/local-resource-telemetry.adapter';
import { NvidiaGpuTelemetryAdapter } from '../../adapters/health/nvidia-gpu-telemetry.adapter';
import {
  BenchmarkEnvironmentMetadata,
  BenchmarkModelReference,
  BenchmarkResourceSnapshot,
} from './benchmark.types';

const execFileAsync = promisify(execFile);

export interface EnvironmentMetadataDeps {
  readonly getGitCommitSha?: () => Promise<string | null>;
  readonly getOllamaVersion?: () => Promise<string | null>;
  readonly getPostgresVersion?: () => Promise<string | null>;
  readonly resourceTelemetry?: LocalResourceTelemetryAdapter;
  readonly gpuTelemetry?: NvidiaGpuTelemetryAdapter;
}

async function defaultGetGitCommitSha(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
      timeout: 2000,
      windowsHide: true,
    });
    const sha = stdout.trim();
    return sha.length > 0 ? sha : null;
  } catch {
    return null;
  }
}

async function defaultGetOllamaVersion(baseUrl: string): Promise<string | null> {
  try {
    const response = await fetch(`${baseUrl}/api/version`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { version?: string };
    return typeof body.version === 'string' ? body.version : null;
  } catch {
    return null;
  }
}

/**
 * Sanitizes AI configuration into non-secret scalar fields suitable for benchmark artifacts.
 */
export function extractSafeAiSettings(
  config: Partial<AiConfiguration>,
): Readonly<Record<string, string | number | boolean>> {
  const merged = { ...DEFAULT_AI_CONFIG, ...config };
  return {
    enabled: merged.enabled,
    llmProvider: merged.llmProvider,
    embeddingProvider: merged.embeddingProvider,
    chatModel: merged.chatModel,
    chatTemperature: merged.chatTemperature,
    chatMaxTokens: merged.chatMaxTokens,
    chatContextWindow: merged.chatContextWindow,
    chatMaxConcurrent: merged.chatMaxConcurrent,
    embeddingModel: merged.embeddingModel,
    embeddingDimensions: merged.embeddingDimensions,
    embeddingBatchSize: merged.embeddingBatchSize,
    embeddingMaxConcurrent: merged.embeddingMaxConcurrent,
    retrievalSearchMode: merged.retrievalSearchMode,
    retrievalDefaultTopK: merged.retrievalDefaultTopK,
    retrievalSimilarityThreshold: merged.retrievalSimilarityThreshold,
    retrievalRrfConstant: merged.retrievalRrfConstant,
    retrievalRerankerEnabled: merged.retrievalRerankerEnabled,
    retrievalTimeoutMs: merged.retrievalTimeoutMs,
    contextBuilderTimeoutMs: merged.contextBuilderTimeoutMs,
    generationTimeoutMs: merged.generationTimeoutMs,
    requestTimeoutMs: merged.requestTimeoutMs,
  };
}

export async function collectBenchmarkEnvironmentMetadata(params: {
  readonly runId?: string;
  readonly datasetVersion: string;
  readonly modelConfig: BenchmarkModelReference;
  readonly aiConfig?: Partial<AiConfiguration>;
  readonly deps?: EnvironmentMetadataDeps;
}): Promise<BenchmarkEnvironmentMetadata> {
  const mergedConfig: AiConfiguration = {
    ...DEFAULT_AI_CONFIG,
    ...params.aiConfig,
    enabled: true,
    gpuTelemetryEnabled: params.aiConfig?.gpuTelemetryEnabled ?? true,
    resourceTelemetryEnabled: true,
  };

  const resourceAdapter =
    params.deps?.resourceTelemetry ?? new LocalResourceTelemetryAdapter(mergedConfig);
  const gpuAdapter = params.deps?.gpuTelemetry ?? new NvidiaGpuTelemetryAdapter(mergedConfig);

  const [gitCommitSha, ollamaVersion, postgresVersion, resourceSnap, gpuSnap] = await Promise.all([
    params.deps?.getGitCommitSha ? params.deps.getGitCommitSha() : defaultGetGitCommitSha(),
    params.deps?.getOllamaVersion
      ? params.deps.getOllamaVersion()
      : defaultGetOllamaVersion(mergedConfig.ollamaBaseUrl),
    params.deps?.getPostgresVersion ? params.deps.getPostgresVersion() : Promise.resolve(null),
    resourceAdapter.collectResources().catch(() => null),
    gpuAdapter.collectGpuTelemetry().catch(() => null),
  ]);

  const cpus = os.cpus();
  const cpuModel = cpus[0]?.model?.trim() || 'unknown';
  const cpuCores = cpus.length;
  const totalSystemMemoryBytes = os.totalmem();
  const availableSystemMemoryBytes = resourceSnap?.system?.hostMemoryAvailableBytes ?? os.freemem();

  const primaryGpu = gpuSnap?.gpus?.[0] ?? null;

  return {
    runId: params.runId ?? `bench_${Date.now()}_${randomUUID().slice(0, 8)}`,
    timestampIso: new Date().toISOString(),
    gitCommitSha,
    environment: process.env.NODE_ENV ?? 'development',
    hostnameHash: createHash('sha256').update(os.hostname()).digest('hex').slice(0, 12),
    platform: `${process.platform}/${process.arch}`,
    nodeVersion: process.version,
    cpuModel,
    cpuCores,
    totalSystemMemoryBytes,
    availableSystemMemoryBytes,
    gpuModel: primaryGpu?.deviceName ?? null,
    gpuDriverVersion: primaryGpu?.driverVersion ?? null,
    gpuTotalMemoryBytes: primaryGpu?.memoryTotalBytes ?? null,
    gpuFreeMemoryBytes: primaryGpu?.memoryFreeBytes ?? null,
    containerMemoryLimitBytes: resourceSnap?.system?.containerMemoryLimitBytes ?? null,
    containerCpuLimitCores: resourceSnap?.cpu?.containerCpuLimitCores ?? null,
    ollamaVersion,
    postgresVersion,
    embeddingModel: params.modelConfig.embeddingModel,
    llmModel: params.modelConfig.llmModel,
    modelConfig: params.modelConfig,
    datasetVersion: params.datasetVersion,
    aiSettings: extractSafeAiSettings(mergedConfig),
  };
}

export async function captureResourceSnapshot(
  resourceAdapter: LocalResourceTelemetryAdapter,
  gpuAdapter: NvidiaGpuTelemetryAdapter,
  signal?: AbortSignal,
): Promise<BenchmarkResourceSnapshot> {
  const [res, gpu] = await Promise.all([
    resourceAdapter.collectResources({ signal }).catch(() => null),
    gpuAdapter.collectGpuTelemetry(signal).catch(() => null),
  ]);
  const primaryGpu = gpu?.gpus?.[0] ?? null;

  return {
    capturedAtIso: new Date().toISOString(),
    cpuUtilizationPercent: res?.cpu?.utilizationPercent ?? null,
    systemMemoryUsedBytes:
      res?.system?.containerMemoryUsedBytes ?? res?.system?.hostMemoryUsedBytes ?? null,
    systemMemoryAvailableBytes: res?.system?.hostMemoryAvailableBytes ?? null,
    gpuUtilizationPercent: primaryGpu?.utilizationPercent ?? null,
    gpuMemoryUsedBytes: primaryGpu?.memoryUsedBytes ?? null,
    gpuMemoryTotalBytes: primaryGpu?.memoryTotalBytes ?? null,
  };
}
