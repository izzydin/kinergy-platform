import { execFile } from 'child_process';
import { promisify } from 'util';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { AI_CONFIG_TOKEN } from '../../ai.tokens';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import {
  GpuDeviceSnapshot,
  GpuTelemetryResult,
  IGpuTelemetryPort,
} from '../../observability/resource-health.types';

const execFileAsync = promisify(execFile);

export interface NvidiaGpuAdapterDeps {
  readonly runNvidiaSmi?: (timeoutMs: number, signal?: AbortSignal) => Promise<string>;
}

const NVIDIA_SMI_FIELDS = [
  'index',
  'name',
  'driver_version',
  'utilization.gpu',
  'memory.used',
  'memory.total',
  'memory.free',
  'temperature.gpu',
  'power.draw',
] as const;

function parseOptionalMetric(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed === '[N/A]' ||
    trimmed === '[Not Supported]' ||
    trimmed.toUpperCase() === 'N/A'
  ) {
    return null;
  }
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

function parseOptionalString(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed === '[N/A]' ||
    trimmed === '[Not Supported]' ||
    trimmed.toUpperCase() === 'N/A'
  ) {
    return null;
  }
  return trimmed;
}

@Injectable()
export class NvidiaGpuTelemetryAdapter implements IGpuTelemetryPort {
  private readonly config: AiConfiguration;
  private readonly runNvidiaSmi: (timeoutMs: number, signal?: AbortSignal) => Promise<string>;

  constructor(
    @Optional()
    @Inject(AI_CONFIG_TOKEN)
    config?: Partial<AiConfiguration>,
    @Optional()
    deps?: NvidiaGpuAdapterDeps,
  ) {
    this.config = { ...DEFAULT_AI_CONFIG, ...config };
    this.runNvidiaSmi =
      deps?.runNvidiaSmi ??
      (async (timeoutMs, signal) => {
        const { stdout } = await execFileAsync(
          'nvidia-smi',
          [`--query-gpu=${NVIDIA_SMI_FIELDS.join(',')}`, '--format=csv,noheader,nounits'],
          {
            timeout: timeoutMs,
            windowsHide: true,
            signal,
          },
        );
        return stdout;
      });
  }

  public async collectGpuTelemetry(signal?: AbortSignal): Promise<GpuTelemetryResult> {
    const collectedAt = new Date().toISOString();

    if (!this.config.enabled || this.config.resourceTelemetryEnabled === false) {
      return {
        gpuStatus: 'UNSUPPORTED',
        gpuReason: 'GPU_TELEMETRY_DISABLED',
        deviceCount: 0,
        gpus: [],
        collectedAt,
      };
    }

    if (!this.config.gpuTelemetryEnabled) {
      return {
        gpuStatus: 'UNSUPPORTED',
        gpuReason: 'GPU_TELEMETRY_DISABLED',
        deviceCount: 0,
        gpus: [],
        collectedAt,
      };
    }

    const timeoutMs = Math.min(Math.max(250, this.config.healthTimeoutMs ?? 2000), 2000);

    try {
      const stdout = await this.runNvidiaSmi(timeoutMs, signal);
      const lowerOut = stdout.toLowerCase();
      if (
        lowerOut.includes('failed to initialize nvml') ||
        lowerOut.includes('nvidia-smi has failed') ||
        lowerOut.includes('driver/library version mismatch')
      ) {
        return {
          gpuStatus: 'UNAVAILABLE',
          gpuReason: 'NVIDIA_DRIVER_UNAVAILABLE',
          deviceCount: 0,
          gpus: [],
          collectedAt,
        };
      }

      if (lowerOut.includes('no devices were found')) {
        return {
          gpuStatus: 'UNAVAILABLE',
          gpuReason: 'NO_GPU_DEVICES_REPORTED',
          deviceCount: 0,
          gpus: [],
          collectedAt,
        };
      }

      const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0);

      if (lines.length === 0) {
        return {
          gpuStatus: 'UNAVAILABLE',
          gpuReason: 'NO_GPU_DEVICES_REPORTED',
          deviceCount: 0,
          gpus: [],
          collectedAt,
        };
      }

      const gpus: GpuDeviceSnapshot[] = [];
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        const parts = line.split(',').map((p) => p.trim());

        // Support both legacy 4-column mock format (name, util, used, total)
        // and full 9-column format (index, name, driver, util, used, total, free, temp, power)
        if (parts.length >= 6) {
          const indexVal = parseOptionalMetric(parts[0]);
          const deviceId = `gpu-${indexVal ?? i}`;
          const deviceName = parts[1] || 'GPU';
          const driverVersion = parseOptionalString(parts[2]);
          const utilizationPercent = parseOptionalMetric(parts[3]);
          const usedMiB = parseOptionalMetric(parts[4]);
          const totalMiB = parseOptionalMetric(parts[5]);
          const freeMiB = parseOptionalMetric(parts[6]);
          const temperatureCelsius = parseOptionalMetric(parts[7]);
          const powerWatts = parseOptionalMetric(parts[8]);

          const memoryUsedBytes = usedMiB !== null ? usedMiB * 1024 * 1024 : null;
          const memoryTotalBytes = totalMiB !== null ? totalMiB * 1024 * 1024 : null;
          const memoryFreeBytes =
            freeMiB !== null
              ? freeMiB * 1024 * 1024
              : memoryTotalBytes !== null && memoryUsedBytes !== null
                ? Math.max(0, memoryTotalBytes - memoryUsedBytes)
                : null;
          const memoryUtilizationPercent =
            memoryUsedBytes !== null && memoryTotalBytes !== null && memoryTotalBytes > 0
              ? Math.round((memoryUsedBytes / memoryTotalBytes) * 10000) / 100
              : null;

          gpus.push({
            deviceId,
            deviceName,
            driverVersion,
            utilizationPercent,
            memoryUsedBytes,
            memoryFreeBytes,
            memoryTotalBytes,
            memoryUtilizationPercent,
            temperatureCelsius,
            powerWatts,
            scope: 'DEVICE_WIDE',
            source: 'nvidia-smi',
            collectedAt,
          });
        } else if (parts.length >= 4) {
          const deviceName = parts[0] || 'GPU';
          const utilizationPercent = parseOptionalMetric(parts[1]);
          const usedMiB = parseOptionalMetric(parts[2]);
          const totalMiB = parseOptionalMetric(parts[3]);
          const memoryUsedBytes = usedMiB !== null ? usedMiB * 1024 * 1024 : null;
          const memoryTotalBytes = totalMiB !== null ? totalMiB * 1024 * 1024 : null;
          const memoryUtilizationPercent =
            memoryUsedBytes !== null && memoryTotalBytes !== null && memoryTotalBytes > 0
              ? Math.round((memoryUsedBytes / memoryTotalBytes) * 10000) / 100
              : null;

          gpus.push({
            deviceName,
            utilizationPercent,
            memoryUsedBytes,
            memoryTotalBytes,
            memoryUtilizationPercent,
          });
        }
      }

      if (gpus.length === 0) {
        return {
          gpuStatus: 'UNAVAILABLE',
          gpuReason: 'GPU_OUTPUT_UNPARSEABLE',
          deviceCount: 0,
          gpus: [],
          collectedAt,
        };
      }

      return {
        gpuStatus: 'AVAILABLE',
        gpuReason: null,
        deviceCount: gpus.length,
        gpus,
        collectedAt,
      };
    } catch (err: unknown) {
      const code = ((err as { code?: string })?.code ?? '').toUpperCase();
      const killed = (err as { killed?: boolean })?.killed === true;
      const name = ((err as { name?: string })?.name ?? '').toUpperCase();
      const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();

      if (code === 'ENOENT') {
        return {
          gpuStatus: 'UNSUPPORTED',
          gpuReason: 'NVIDIA_SMI_NOT_AVAILABLE',
          deviceCount: 0,
          gpus: [],
          collectedAt,
        };
      }
      if (code === 'EACCES' || code === 'EPERM' || msg.includes('permission denied')) {
        return {
          gpuStatus: 'UNAVAILABLE',
          gpuReason: 'GPU_PERMISSION_DENIED',
          deviceCount: 0,
          gpus: [],
          collectedAt,
        };
      }
      if (
        msg.includes('failed to initialize nvml') ||
        msg.includes('nvidia-smi has failed') ||
        msg.includes('driver/library version mismatch')
      ) {
        return {
          gpuStatus: 'UNAVAILABLE',
          gpuReason: 'NVIDIA_DRIVER_UNAVAILABLE',
          deviceCount: 0,
          gpus: [],
          collectedAt,
        };
      }
      if (killed || name === 'ABORTERROR' || name === 'TIMEOUTERROR' || code === 'ETIMEDOUT') {
        return {
          gpuStatus: 'UNAVAILABLE',
          gpuReason: 'GPU_TELEMETRY_TIMEOUT',
          deviceCount: 0,
          gpus: [],
          collectedAt,
        };
      }
      return {
        gpuStatus: 'UNAVAILABLE',
        gpuReason: 'GPU_TELEMETRY_ERROR',
        deviceCount: 0,
        gpus: [],
        collectedAt,
      };
    }
  }
}
