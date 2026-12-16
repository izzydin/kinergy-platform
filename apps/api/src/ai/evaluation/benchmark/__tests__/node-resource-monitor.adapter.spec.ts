import { LocalResourceTelemetryAdapter } from '../../../adapters/health/local-resource-telemetry.adapter';
import { NvidiaGpuTelemetryAdapter } from '../../../adapters/health/nvidia-gpu-telemetry.adapter';
import { NodeResourceMonitorAdapter } from '../node-resource-monitor.adapter';

function createMockedResourceAdapter(rssBytes = 256 * 1024 * 1024): LocalResourceTelemetryAdapter {
  return new LocalResourceTelemetryAdapter(
    { enabled: true, resourceTelemetryEnabled: true, gpuTelemetryEnabled: false },
    {
      getOsMetrics: () => ({
        platform: 'win32',
        totalMemBytes: 16 * 1024 * 1024 * 1024,
        freeMemBytes: 4 * 1024 * 1024 * 1024,
        loadAvg1m: 0,
        processRssBytes: rssBytes,
      }),
      sampleCpu: () => ({
        coreCount: 12,
        cpuTimes: { idleMs: 1000, totalMs: 2000 },
        processCpuMicros: 5000,
        timestampMs: Date.now(),
      }),
      statFilesystem: async () => ({ bsize: 4096, blocks: 1000, bfree: 500, bavail: 500 }),
      checkWritable: async () => true,
      getMonitoredDiskPaths: () => [],
    },
  );
}

describe('AI-12.5.3: NodeResourceMonitorAdapter', () => {
  it('converts MiB from structured nvidia-smi CSV to exact bytes and labels attributionScope', async () => {
    const gpuAdapter = new NvidiaGpuTelemetryAdapter(
      { enabled: true, resourceTelemetryEnabled: true, gpuTelemetryEnabled: true },
      {
        runNvidiaSmi: async () =>
          '0, NVIDIA GeForce RTX 3060 Ti, 616.92, 45, 2048, 8192, 6144, 58, 120.5\n',
      },
    );

    const monitor = new NodeResourceMonitorAdapter({
      resourceAdapter: createMockedResourceAdapter(300 * 1024 * 1024),
      gpuAdapter,
    });

    const sample = await monitor.sampleResources();

    expect(sample.processRssBytes).toEqual({ available: true, value: 300 * 1024 * 1024 });
    expect(sample.systemMemoryTotalBytes).toEqual({
      available: true,
      value: 16 * 1024 * 1024 * 1024,
    });
    expect(sample.systemMemoryAvailableBytes).toEqual({
      available: true,
      value: 4 * 1024 * 1024 * 1024,
    });
    expect(sample.gpuModel).toEqual({ available: true, value: 'NVIDIA GeForce RTX 3060 Ti' });
    expect(sample.gpuMemoryUsedBytes).toEqual({ available: true, value: 2048 * 1024 * 1024 });
    expect(sample.gpuMemoryTotalBytes).toEqual({ available: true, value: 8192 * 1024 * 1024 });
    expect(sample.gpuMemoryFreeBytes).toEqual({ available: true, value: 6144 * 1024 * 1024 });
    expect(sample.gpuUtilizationPercent).toEqual({ available: true, value: 45 });
    expect(sample.processGpuMemoryBytes).toEqual({
      available: false,
      reason: 'DEVICE_WIDE_NVIDIA_SMI_ONLY',
    });
    expect(sample.attributionScope).toBe('MIXED');
  });

  it('allows CPU-only execution when GPU is missing (ENOENT) with partial resource availability', async () => {
    const gpuAdapter = new NvidiaGpuTelemetryAdapter(
      { enabled: true, resourceTelemetryEnabled: true, gpuTelemetryEnabled: true },
      {
        runNvidiaSmi: async () => {
          const err = new Error('spawn nvidia-smi ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        },
      },
    );

    const monitor = new NodeResourceMonitorAdapter({
      resourceAdapter: createMockedResourceAdapter(),
      gpuAdapter,
    });

    const sample = await monitor.sampleResources();

    expect(sample.processRssBytes.available).toBe(true);
    expect(sample.systemMemoryUsedBytes.available).toBe(true);
    expect(sample.gpuMemoryUsedBytes).toEqual({
      available: false,
      reason: 'NVIDIA_SMI_NOT_AVAILABLE',
    });
    expect(sample.gpuUtilizationPercent).toEqual({
      available: false,
      reason: 'NVIDIA_SMI_NOT_AVAILABLE',
    });
  });

  it('handles invalid/unparseable nvidia-smi output without throwing or zeroing GPU metrics', async () => {
    const gpuAdapter = new NvidiaGpuTelemetryAdapter(
      { enabled: true, resourceTelemetryEnabled: true, gpuTelemetryEnabled: true },
      {
        runNvidiaSmi: async () => 'corrupted output without csv fields\n',
      },
    );

    const monitor = new NodeResourceMonitorAdapter({
      resourceAdapter: createMockedResourceAdapter(),
      gpuAdapter,
    });

    const sample = await monitor.sampleResources();

    expect(sample.processRssBytes.available).toBe(true);
    expect(sample.gpuMemoryUsedBytes).toEqual({
      available: false,
      reason: 'GPU_OUTPUT_UNPARSEABLE',
    });
    expect(sample.gpuModel).toEqual({
      available: false,
      reason: 'GPU_OUTPUT_UNPARSEABLE',
    });
  });
});
