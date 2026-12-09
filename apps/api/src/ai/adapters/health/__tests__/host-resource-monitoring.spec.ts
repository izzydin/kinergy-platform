import { AiMetricsService } from '../../../observability/ai-metrics.service';
import { AI_METRIC_NAMES, PROHIBITED_METRIC_LABELS } from '../../../observability/ai-metrics.types';
import {
  LocalResourceTelemetryAdapter,
  ResourceTelemetryDeps,
} from '../local-resource-telemetry.adapter';

function createBaseDeps(overrides?: Partial<ResourceTelemetryDeps>): ResourceTelemetryDeps {
  let cpuTick = 0;
  return {
    runNvidiaSmi: jest
      .fn()
      .mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
    readTextFile: jest
      .fn()
      .mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
    getOsMetrics: jest.fn().mockReturnValue({
      platform: 'win32',
      totalMemBytes: 16 * 1024 ** 3,
      freeMemBytes: 6 * 1024 ** 3,
      loadAvg1m: 0,
      processRssBytes: 150 * 1024 ** 2,
    }),
    sampleCpu: jest.fn().mockImplementation(() => {
      cpuTick += 1;
      return {
        coreCount: 8,
        cpuTimes: {
          idleMs: cpuTick === 1 ? 1000 : 1700,
          totalMs: cpuTick === 1 ? 2000 : 3000,
        },
        processCpuMicros: cpuTick === 1 ? 100_000 : 300_000,
        timestampMs: cpuTick === 1 ? 1000 : 1100,
      };
    }),
    statFilesystem: jest.fn().mockResolvedValue({
      bsize: 4096,
      blocks: 1_000_000,
      bfree: 400_000,
      bavail: 350_000,
    }),
    checkWritable: jest.fn().mockResolvedValue(true),
    getMonitoredDiskPaths: jest.fn().mockReturnValue([
      { mountScope: 'STORAGE_ROOT', path: '/var/lib/kinergy/storage' },
      { mountScope: 'APP_ROOT', path: '/app' },
    ]),
    ...overrides,
  };
}

describe('AI-11.6.3 — Host Resource Monitoring', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('1. collects host CPU utilization, process CPU, core count, and timestamp', async () => {
    const adapter = new LocalResourceTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: false, healthCacheTtlMs: 0 },
      createBaseDeps(),
    );

    const snapshot = await adapter.collectResources();
    expect(snapshot.cpu).toMatchObject({
      scope: 'HOST',
      status: 'AVAILABLE',
      reason: null,
      utilizationPercent: 30,
      processCpuPercent: 25,
      coreCount: 8,
      loadAverage1m: null,
      containerCpuLimitCores: null,
    });
    expect(snapshot.cpu?.collectedAt).toBeDefined();
  });

  it('2. reports CPU telemetry as UNAVAILABLE when sampling throws', async () => {
    const adapter = new LocalResourceTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: false, healthCacheTtlMs: 0 },
      createBaseDeps({
        sampleCpu: jest.fn().mockImplementation(() => {
          throw new Error('CPU counter read failed');
        }),
      }),
    );

    const snapshot = await adapter.collectResources();
    expect(snapshot.cpu?.status).toBe('UNAVAILABLE');
    expect(snapshot.cpu?.reason).toBe('CPU_TELEMETRY_ERROR');
    expect(snapshot.cpu?.utilizationPercent).toBeNull();
  });

  it('3, 5. distinguishes Linux container cgroup CPU and memory limits from physical host metrics', async () => {
    const adapter = new LocalResourceTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: false, healthCacheTtlMs: 0 },
      createBaseDeps({
        getOsMetrics: jest.fn().mockReturnValue({
          platform: 'linux',
          totalMemBytes: 32 * 1024 ** 3,
          freeMemBytes: 12 * 1024 ** 3,
          loadAvg1m: 1.42,
          processRssBytes: 256 * 1024 ** 2,
        }),
        readTextFile: jest.fn().mockImplementation(async (filePath: string) => {
          if (filePath === '/sys/fs/cgroup/memory.current') return String(2 * 1024 ** 3);
          if (filePath === '/sys/fs/cgroup/memory.max') return String(4 * 1024 ** 3);
          if (filePath === '/sys/fs/cgroup/cpu.max') return '200000 100000';
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }),
      }),
    );

    const snapshot = await adapter.collectResources();
    expect(snapshot.cpu?.scope).toBe('CONTAINER');
    expect(snapshot.cpu?.containerCpuLimitCores).toBe(2);
    expect(snapshot.cpu?.loadAverage1m).toBe(1.42);

    expect(snapshot.system).toMatchObject({
      scope: 'CONTAINER',
      hostMemoryTotalBytes: 32 * 1024 ** 3,
      containerMemoryUsedBytes: 2 * 1024 ** 3,
      containerMemoryLimitBytes: 4 * 1024 ** 3,
      containerMemoryUtilizationPercent: 50,
    });
  });

  it('4. reports accurate host memory bytes and utilization percentage', async () => {
    const adapter = new LocalResourceTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: false, healthCacheTtlMs: 0 },
      createBaseDeps(),
    );

    const snapshot = await adapter.collectResources();
    expect(snapshot.system).toMatchObject({
      scope: 'HOST',
      hostMemoryTotalBytes: 16 * 1024 ** 3,
      hostMemoryAvailableBytes: 6 * 1024 ** 3,
      hostMemoryUsedBytes: 10 * 1024 ** 3,
      hostMemoryUtilizationPercent: 62.5,
      containerMemoryUsedBytes: null,
      containerMemoryLimitBytes: null,
    });
  });

  it('6. monitors disk capacity, usage, writability without exposing raw host paths', async () => {
    const adapter = new LocalResourceTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: false, healthCacheTtlMs: 0 },
      createBaseDeps(),
    );

    const snapshot = await adapter.collectResources();
    expect(snapshot.disks).toHaveLength(2);
    expect(snapshot.disks?.[0]).toMatchObject({
      mountScope: 'STORAGE_ROOT',
      status: 'AVAILABLE',
      reason: null,
      capacityBytes: 4_096_000_000,
      usedBytes: 2_457_600_000,
      availableBytes: 1_433_600_000,
      utilizationPercent: 60,
      writable: true,
    });
    expect(JSON.stringify(snapshot)).not.toContain('/var/lib/kinergy/storage');
  });

  it('7, 8, 9. distinguishes missing filesystem, permission denied, and collection timeout for disk probes', async () => {
    const adapter = new LocalResourceTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: false, healthCacheTtlMs: 0, healthTimeoutMs: 250 },
      createBaseDeps({
        getMonitoredDiskPaths: jest.fn().mockReturnValue([
          { mountScope: 'STORAGE_ROOT', path: '/missing' },
          { mountScope: 'APP_ROOT', path: '/restricted' },
        ]),
        statFilesystem: jest.fn().mockImplementation(async (p: string) => {
          if (p === '/missing') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        }),
      }),
    );

    const snap = await adapter.collectResources();
    expect(snap.disks?.[0]).toMatchObject({
      mountScope: 'STORAGE_ROOT',
      status: 'UNAVAILABLE',
      reason: 'DISK_PATH_NOT_FOUND',
      usedBytes: null,
    });
    expect(snap.disks?.[1]).toMatchObject({
      mountScope: 'APP_ROOT',
      status: 'UNAVAILABLE',
      reason: 'PERMISSION_DENIED',
      usedBytes: null,
    });

    const timeoutAdapter = new LocalResourceTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: false, healthCacheTtlMs: 0, healthTimeoutMs: 250 },
      createBaseDeps({
        getMonitoredDiskPaths: jest
          .fn()
          .mockReturnValue([{ mountScope: 'APP_ROOT', path: '/slow' }]),
        statFilesystem: jest
          .fn()
          .mockImplementation(
            () =>
              new Promise((resolve) =>
                setTimeout(
                  () => resolve({ bsize: 4096, blocks: 100, bfree: 50, bavail: 50 }),
                  1000,
                ),
              ),
          ),
      }),
    );

    const timedOut = await timeoutAdapter.collectResources();
    expect(timedOut.disks?.[0]).toMatchObject({
      mountScope: 'APP_ROOT',
      status: 'UNAVAILABLE',
      reason: 'DISK_TELEMETRY_TIMEOUT',
    });
  });

  it('10, 11. caches latest measurements within TTL and deduplicates concurrent collection cycles', async () => {
    const deps = createBaseDeps();
    const adapter = new LocalResourceTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: false, healthCacheTtlMs: 30_000 },
      deps,
    );

    const [a, b] = await Promise.all([adapter.collectResources(), adapter.collectResources()]);
    expect(a).toEqual(b);
    expect(deps.getOsMetrics).toHaveBeenCalledTimes(2); // 1 for system + 1 for cpu in single execution

    const cached = await adapter.collectResources();
    expect(cached.cached).toBe(true);
    expect(deps.getOsMetrics).toHaveBeenCalledTimes(2);
  });

  it('12. returns explicit UNKNOWN status when resource monitoring is disabled', async () => {
    const adapter = new LocalResourceTelemetryAdapter(
      { enabled: true, resourceTelemetryEnabled: false },
      createBaseDeps(),
    );

    const snap = await adapter.collectResources();
    expect(snap.status).toBe('UNKNOWN');
    expect(snap.gpuReason).toBe('RESOURCE_MONITORING_DISABLED');
    expect(snap.system).toBeNull();
    expect(snap.cpu).toBeNull();
    expect(snap.disks).toEqual([]);
  });

  it('13, 14. records bounded CPU/memory/disk metrics and degrades safely when exporter throws', async () => {
    const adapter = new LocalResourceTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: false, healthCacheTtlMs: 0 },
      createBaseDeps(),
    );
    const snapshot = await adapter.collectResources();

    const metrics = new AiMetricsService(
      {
        onMetricRecorded: () => {
          throw new Error('Exporter down');
        },
      },
      { enabled: true },
    );

    expect(() => metrics.recordResourceTelemetry(snapshot)).not.toThrow();

    for (const metricName of [
      AI_METRIC_NAMES.RESOURCE_CPU_UTILIZATION_PERCENT,
      AI_METRIC_NAMES.RESOURCE_DISK_USED_BYTES,
      AI_METRIC_NAMES.RESOURCE_DISK_AVAILABLE_BYTES,
      AI_METRIC_NAMES.RESOURCE_DISK_UTILIZATION_PERCENT,
      AI_METRIC_NAMES.RESOURCE_SYSTEM_MEMORY_USED_BYTES,
      AI_METRIC_NAMES.RESOURCE_SYSTEM_MEMORY_AVAILABLE_BYTES,
    ]) {
      const snap = metrics.getMetricSnapshot(metricName);
      expect(snap?.scalarSeries.length).toBeGreaterThan(0);
      for (const point of snap!.scalarSeries) {
        for (const labelKey of Object.keys(point.labels)) {
          expect(PROHIBITED_METRIC_LABELS).not.toContain(labelKey);
        }
      }
    }
  });
});
