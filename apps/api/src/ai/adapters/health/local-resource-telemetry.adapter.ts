import { execFile } from 'child_process';
import { access, constants, readFile, statfs } from 'fs/promises';
import * as os from 'os';
import { promisify } from 'util';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { AI_CONFIG_TOKEN } from '../../ai.tokens';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import {
  CpuTelemetrySnapshot,
  DiskMountScope,
  DiskTelemetrySnapshot,
  GPU_TELEMETRY_PORT,
  GpuDeviceSnapshot,
  GpuTelemetryStatus,
  IGpuTelemetryPort,
  IResourceTelemetryPort,
  ResourceHealthSnapshot,
  SystemResourceSnapshot,
} from '../../observability/resource-health.types';
import { NvidiaGpuTelemetryAdapter } from './nvidia-gpu-telemetry.adapter';

const execFileAsync = promisify(execFile);

export interface CpuTimesSample {
  readonly idleMs: number;
  readonly totalMs: number;
}

export interface StatfsResult {
  readonly bsize: number;
  readonly blocks: number;
  readonly bfree: number;
  readonly bavail: number;
}

export interface ResourceTelemetryDeps {
  readonly runNvidiaSmi?: (timeoutMs: number, signal?: AbortSignal) => Promise<string>;
  readonly readTextFile?: (filePath: string) => Promise<string>;
  readonly getOsMetrics?: () => {
    readonly platform: string;
    readonly totalMemBytes: number;
    readonly freeMemBytes: number;
    readonly loadAvg1m: number;
    readonly processRssBytes: number;
  };
  readonly sampleCpu?: () => {
    readonly coreCount: number;
    readonly cpuTimes: CpuTimesSample;
    readonly processCpuMicros: number;
    readonly timestampMs: number;
  };
  readonly statFilesystem?: (targetPath: string) => Promise<StatfsResult>;
  readonly checkWritable?: (targetPath: string) => Promise<boolean>;
  readonly getMonitoredDiskPaths?: () => ReadonlyArray<{
    readonly mountScope: DiskMountScope;
    readonly path: string;
  }>;
}

@Injectable()
export class LocalResourceTelemetryAdapter implements IResourceTelemetryPort {
  private readonly config: AiConfiguration;
  private readonly deps: Required<ResourceTelemetryDeps>;
  private readonly gpuTelemetryPort: IGpuTelemetryPort;
  private inFlight: Promise<ResourceHealthSnapshot> | null = null;
  private cachedSnapshot: ResourceHealthSnapshot | null = null;
  private cachedAtMs: number | null = null;
  private prevCpuSample: {
    readonly coreCount: number;
    readonly cpuTimes: CpuTimesSample;
    readonly processCpuMicros: number;
    readonly timestampMs: number;
  } | null = null;

  constructor(
    @Optional()
    @Inject(AI_CONFIG_TOKEN)
    config?: Partial<AiConfiguration>,
    @Optional()
    deps?: ResourceTelemetryDeps,
    @Optional()
    @Inject(GPU_TELEMETRY_PORT)
    gpuTelemetryPort?: IGpuTelemetryPort,
  ) {
    this.config = { ...DEFAULT_AI_CONFIG, ...config };
    this.gpuTelemetryPort =
      gpuTelemetryPort ??
      new NvidiaGpuTelemetryAdapter(
        config,
        deps?.runNvidiaSmi ? { runNvidiaSmi: deps.runNvidiaSmi } : undefined,
      );
    this.deps = {
      runNvidiaSmi:
        deps?.runNvidiaSmi ??
        (async (timeoutMs, signal) => {
          const { stdout } = await execFileAsync(
            'nvidia-smi',
            [
              '--query-gpu=name,utilization.gpu,memory.used,memory.total',
              '--format=csv,noheader,nounits',
            ],
            {
              timeout: timeoutMs,
              windowsHide: true,
              signal,
            },
          );
          return stdout;
        }),
      readTextFile: deps?.readTextFile ?? ((filePath) => readFile(filePath, 'utf8')),
      getOsMetrics:
        deps?.getOsMetrics ??
        (() => ({
          platform: process.platform,
          totalMemBytes: os.totalmem(),
          freeMemBytes: os.freemem(),
          loadAvg1m: os.loadavg()[0] ?? 0,
          processRssBytes: process.memoryUsage().rss,
        })),
      sampleCpu:
        deps?.sampleCpu ??
        (() => {
          const cpus = os.cpus();
          let idleMs = 0;
          let totalMs = 0;
          for (const cpu of cpus) {
            idleMs += cpu.times.idle;
            totalMs +=
              cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.irq + cpu.times.idle;
          }
          const proc = process.cpuUsage();
          return {
            coreCount: cpus.length,
            cpuTimes: { idleMs, totalMs },
            processCpuMicros: proc.user + proc.system,
            timestampMs: Date.now(),
          };
        }),
      statFilesystem:
        deps?.statFilesystem ??
        (async (targetPath: string) => {
          const res = await statfs(targetPath);
          return {
            bsize: Number(res.bsize),
            blocks: Number(res.blocks),
            bfree: Number(res.bfree),
            bavail: Number(res.bavail),
          };
        }),
      checkWritable:
        deps?.checkWritable ??
        (async (targetPath: string) => {
          await access(targetPath, constants.W_OK);
          return true;
        }),
      getMonitoredDiskPaths:
        deps?.getMonitoredDiskPaths ??
        (() => {
          const paths: Array<{ readonly mountScope: DiskMountScope; readonly path: string }> = [
            { mountScope: 'APP_ROOT', path: process.cwd() },
          ];
          const storageRoot = process.env.STORAGE_LOCAL_ROOT?.trim();
          if (storageRoot && storageRoot !== process.cwd()) {
            paths.unshift({ mountScope: 'STORAGE_ROOT', path: storageRoot });
          }
          return paths;
        }),
    };
  }

  public async collectResources(options?: {
    readonly signal?: AbortSignal;
    readonly forceRefresh?: boolean;
    readonly ollamaVramUsedBytes?: number | null;
  }): Promise<ResourceHealthSnapshot> {
    const collectedAt = new Date().toISOString();

    if (!this.config.enabled || this.config.resourceTelemetryEnabled === false) {
      return {
        status: 'UNKNOWN',
        gpuStatus: 'UNKNOWN',
        gpuReason: 'RESOURCE_MONITORING_DISABLED',
        gpus: [],
        ollamaVramUsedBytes: options?.ollamaVramUsedBytes ?? null,
        system: null,
        cpu: null,
        disks: [],
        collectedAt,
        cached: false,
      };
    }

    const cacheTtlMs = this.config.healthCacheTtlMs ?? 0;
    if (
      !options?.forceRefresh &&
      cacheTtlMs > 0 &&
      this.cachedSnapshot &&
      this.cachedAtMs !== null &&
      Date.now() - this.cachedAtMs < cacheTtlMs
    ) {
      return {
        ...this.cachedSnapshot,
        ollamaVramUsedBytes:
          options?.ollamaVramUsedBytes ?? this.cachedSnapshot.ollamaVramUsedBytes,
        cached: true,
      };
    }

    if (this.inFlight) {
      return this.inFlight;
    }

    this.inFlight = this.executeCollection(options?.signal, options?.ollamaVramUsedBytes ?? null)
      .then((snap) => {
        this.cachedSnapshot = snap;
        this.cachedAtMs = Date.now();
        return snap;
      })
      .finally(() => {
        this.inFlight = null;
      });

    return this.inFlight;
  }

  private async executeCollection(
    signal?: AbortSignal,
    ollamaVramUsedBytes: number | null = null,
  ): Promise<ResourceHealthSnapshot> {
    const collectedAt = new Date().toISOString();
    const [system, cpu, disks, gpu] = await Promise.all([
      this.collectSystemResources(collectedAt),
      this.collectCpuTelemetry(collectedAt),
      this.collectDiskTelemetry(collectedAt, signal),
      this.collectGpuResources(signal),
    ]);

    const status: ResourceHealthSnapshot['status'] =
      system === null && gpu.gpuStatus === 'UNAVAILABLE'
        ? 'UNAVAILABLE'
        : gpu.gpuStatus === 'UNAVAILABLE' ||
            cpu?.status === 'UNAVAILABLE' ||
            disks.some((d) => d.status === 'UNAVAILABLE')
          ? 'DEGRADED'
          : system !== null || gpu.gpuStatus === 'AVAILABLE'
            ? 'AVAILABLE'
            : 'UNKNOWN';

    return {
      status,
      gpuStatus: gpu.gpuStatus,
      gpuReason: gpu.gpuReason,
      gpus: gpu.gpus,
      ollamaVramUsedBytes,
      system,
      cpu,
      disks,
      collectedAt,
      cached: false,
    };
  }

  private async collectSystemResources(
    collectedAt: string,
  ): Promise<SystemResourceSnapshot | null> {
    try {
      const osStats = this.deps.getOsMetrics();
      const cgroup = await this.readContainerMemoryCgroup(osStats.platform);
      const hostUsed = Math.max(0, osStats.totalMemBytes - osStats.freeMemBytes);
      const hostUtil =
        osStats.totalMemBytes > 0
          ? Math.round((hostUsed / osStats.totalMemBytes) * 10000) / 100
          : null;
      const containerUtil =
        cgroup && cgroup.limitBytes && cgroup.limitBytes > 0
          ? Math.round((cgroup.usedBytes / cgroup.limitBytes) * 10000) / 100
          : null;

      return {
        scope: cgroup ? 'CONTAINER' : 'HOST',
        hostMemoryTotalBytes: osStats.totalMemBytes,
        hostMemoryAvailableBytes: osStats.freeMemBytes,
        hostMemoryUsedBytes: hostUsed,
        hostMemoryUtilizationPercent: hostUtil,
        containerMemoryUsedBytes: cgroup?.usedBytes ?? null,
        containerMemoryLimitBytes: cgroup?.limitBytes ?? null,
        containerMemoryUtilizationPercent: containerUtil,
        processRssBytes: osStats.processRssBytes,
        cpuLoadAverage1m:
          osStats.platform === 'win32' ? null : Math.round(osStats.loadAvg1m * 100) / 100,
        collectedAt,
      };
    } catch {
      return null;
    }
  }

  private async collectCpuTelemetry(collectedAt: string): Promise<CpuTelemetrySnapshot> {
    try {
      const osStats = this.deps.getOsMetrics();
      const containerCpuLimitCores = await this.readContainerCpuLimitCores(osStats.platform);
      const scope = containerCpuLimitCores !== null ? 'CONTAINER' : 'HOST';

      if (!this.prevCpuSample) {
        this.prevCpuSample = this.deps.sampleCpu();
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      const current = this.deps.sampleCpu();
      const prev = this.prevCpuSample;
      this.prevCpuSample = current;

      const deltaTotal = current.cpuTimes.totalMs - prev.cpuTimes.totalMs;
      const deltaIdle = current.cpuTimes.idleMs - prev.cpuTimes.idleMs;
      const utilizationPercent =
        deltaTotal > 0
          ? Math.max(
              0,
              Math.min(100, Math.round(((deltaTotal - deltaIdle) / deltaTotal) * 10000) / 100),
            )
          : null;

      const elapsedMs = Math.max(1, current.timestampMs - prev.timestampMs);
      const deltaProcMs = (current.processCpuMicros - prev.processCpuMicros) / 1000;
      const effectiveCores = Math.max(1, containerCpuLimitCores ?? current.coreCount);
      const processCpuPercent =
        deltaProcMs >= 0
          ? Math.max(
              0,
              Math.min(100, Math.round((deltaProcMs / (elapsedMs * effectiveCores)) * 10000) / 100),
            )
          : null;

      return {
        scope,
        status: utilizationPercent !== null ? 'AVAILABLE' : 'UNKNOWN',
        reason: utilizationPercent !== null ? null : 'INSUFFICIENT_CPU_SAMPLE_DELTA',
        utilizationPercent,
        processCpuPercent,
        coreCount: current.coreCount,
        loadAverage1m:
          osStats.platform === 'win32' ? null : Math.round(osStats.loadAvg1m * 100) / 100,
        containerCpuLimitCores,
        collectedAt,
      };
    } catch {
      return {
        scope: 'HOST',
        status: 'UNAVAILABLE',
        reason: 'CPU_TELEMETRY_ERROR',
        utilizationPercent: null,
        processCpuPercent: null,
        coreCount: null,
        loadAverage1m: null,
        containerCpuLimitCores: null,
        collectedAt,
      };
    }
  }

  private async readContainerCpuLimitCores(platform: string): Promise<number | null> {
    if (platform !== 'linux') {
      return null;
    }

    // cgroup v2: "<quota> <period>"
    try {
      const cpuMaxRaw = await this.deps.readTextFile('/sys/fs/cgroup/cpu.max');
      const [quotaRaw, periodRaw] = cpuMaxRaw.trim().split(/\s+/);
      if (quotaRaw && periodRaw && quotaRaw !== 'max') {
        const quota = Number(quotaRaw);
        const period = Number(periodRaw);
        if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
          return Math.round((quota / period) * 100) / 100;
        }
      }
      return null;
    } catch {
      // Fallback to cgroup v1
    }

    try {
      const [quotaRaw, periodRaw] = await Promise.all([
        this.deps.readTextFile('/sys/fs/cgroup/cpu/cpu.cfs_quota_us'),
        this.deps.readTextFile('/sys/fs/cgroup/cpu/cpu.cfs_period_us'),
      ]);
      const quota = Number(quotaRaw.trim());
      const period = Number(periodRaw.trim());
      if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
        return Math.round((quota / period) * 100) / 100;
      }
    } catch {
      // Not inside a cgroup CPU-limited container
    }

    return null;
  }

  private async collectDiskTelemetry(
    collectedAt: string,
    signal?: AbortSignal,
  ): Promise<DiskTelemetrySnapshot[]> {
    const targets = this.deps.getMonitoredDiskPaths();
    const timeoutMs = Math.min(Math.max(250, this.config.healthTimeoutMs ?? 2000), 2000);
    const results: DiskTelemetrySnapshot[] = [];

    for (const target of targets) {
      if (signal?.aborted) {
        results.push({
          mountScope: target.mountScope,
          status: 'UNAVAILABLE',
          reason: 'DISK_TELEMETRY_ABORTED',
          capacityBytes: null,
          usedBytes: null,
          availableBytes: null,
          utilizationPercent: null,
          writable: null,
          collectedAt,
        });
        continue;
      }

      try {
        const [fsStats, writable] = await Promise.race([
          Promise.all([
            this.deps.statFilesystem(target.path),
            this.deps.checkWritable(target.path).catch(() => false),
          ]),
          new Promise<never>((_, reject) =>
            setTimeout(
              () =>
                reject(Object.assign(new Error('Disk telemetry timeout'), { code: 'ETIMEDOUT' })),
              timeoutMs,
            ),
          ),
        ]);

        const capacityBytes = Math.max(0, fsStats.blocks * fsStats.bsize);
        const availableBytes = Math.max(0, fsStats.bavail * fsStats.bsize);
        const usedBytes = Math.max(0, capacityBytes - fsStats.bfree * fsStats.bsize);
        const utilizationPercent =
          capacityBytes > 0 ? Math.round((usedBytes / capacityBytes) * 10000) / 100 : null;

        results.push({
          mountScope: target.mountScope,
          status: 'AVAILABLE',
          reason: null,
          capacityBytes,
          usedBytes,
          availableBytes,
          utilizationPercent,
          writable,
          collectedAt,
        });
      } catch (err: unknown) {
        const code = ((err as { code?: string })?.code ?? '').toUpperCase();
        const reason =
          code === 'ENOENT'
            ? 'DISK_PATH_NOT_FOUND'
            : code === 'EACCES' || code === 'EPERM'
              ? 'PERMISSION_DENIED'
              : code === 'ETIMEDOUT'
                ? 'DISK_TELEMETRY_TIMEOUT'
                : code === 'ENOSYS'
                  ? 'DISK_TELEMETRY_UNSUPPORTED'
                  : 'DISK_TELEMETRY_ERROR';
        results.push({
          mountScope: target.mountScope,
          status: code === 'ENOSYS' ? 'UNSUPPORTED' : 'UNAVAILABLE',
          reason,
          capacityBytes: null,
          usedBytes: null,
          availableBytes: null,
          utilizationPercent: null,
          writable: null,
          collectedAt,
        });
      }
    }

    return results;
  }

  private async readContainerMemoryCgroup(
    platform: string,
  ): Promise<{ usedBytes: number; limitBytes: number | null } | null> {
    if (platform !== 'linux') {
      return null;
    }

    // cgroup v2
    try {
      const [curRaw, maxRaw] = await Promise.all([
        this.deps.readTextFile('/sys/fs/cgroup/memory.current'),
        this.deps.readTextFile('/sys/fs/cgroup/memory.max'),
      ]);
      const usedBytes = Number(curRaw.trim());
      if (Number.isFinite(usedBytes) && usedBytes >= 0) {
        const maxTrimmed = maxRaw.trim();
        const parsedMax = maxTrimmed === 'max' ? null : Number(maxTrimmed);
        return {
          usedBytes,
          limitBytes: parsedMax !== null && Number.isFinite(parsedMax) ? parsedMax : null,
        };
      }
    } catch {
      // Fallback to cgroup v1
    }

    try {
      const [usageRaw, limitRaw] = await Promise.all([
        this.deps.readTextFile('/sys/fs/cgroup/memory/memory.usage_in_bytes'),
        this.deps.readTextFile('/sys/fs/cgroup/memory/memory.limit_in_bytes'),
      ]);
      const usedBytes = Number(usageRaw.trim());
      if (Number.isFinite(usedBytes) && usedBytes >= 0) {
        const parsedLimit = Number(limitRaw.trim());
        const limitBytes = Number.isFinite(parsedLimit) && parsedLimit < 1e15 ? parsedLimit : null;
        return { usedBytes, limitBytes };
      }
    } catch {
      // Not inside a readable cgroup container
    }

    return null;
  }

  private async collectGpuResources(signal?: AbortSignal): Promise<{
    gpuStatus: GpuTelemetryStatus;
    gpuReason: string | null;
    gpus: readonly GpuDeviceSnapshot[];
  }> {
    const result = await this.gpuTelemetryPort.collectGpuTelemetry(signal);
    return {
      gpuStatus: result.gpuStatus,
      gpuReason: result.gpuReason,
      gpus: result.gpus,
    };
  }
}
