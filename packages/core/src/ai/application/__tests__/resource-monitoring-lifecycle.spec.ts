import {
  IResourceMonitorPort,
  ResourceSample,
} from '../../domain/evaluation/performance-benchmark.contracts';
import { ResourceMonitoringLifecycle } from '../evaluation/resource-monitoring-lifecycle';

function makeSample(params: {
  rss: number;
  sysUsed: number;
  sysAvail: number;
  gpuUsed?: number;
  gpuAvail?: boolean;
}): ResourceSample {
  const gpuAvailable = params.gpuAvail ?? true;
  return {
    timestampIso: new Date().toISOString(),
    processRssBytes: { available: true, value: params.rss },
    systemMemoryTotalBytes: { available: true, value: 16_000_000_000 },
    systemMemoryUsedBytes: { available: true, value: params.sysUsed },
    systemMemoryAvailableBytes: { available: true, value: params.sysAvail },
    systemMemoryUtilizationPercent: { available: true, value: 50 },
    gpuModel: gpuAvailable
      ? { available: true, value: 'NVIDIA GeForce RTX 3060 Ti' }
      : { available: false, reason: 'NO_GPU_DEVICES_REPORTED' },
    gpuMemoryUsedBytes: gpuAvailable
      ? { available: true, value: params.gpuUsed ?? 2_000_000_000 }
      : { available: false, reason: 'NO_GPU_DEVICES_REPORTED' },
    gpuMemoryFreeBytes: gpuAvailable
      ? { available: true, value: 6_000_000_000 }
      : { available: false, reason: 'NO_GPU_DEVICES_REPORTED' },
    gpuMemoryTotalBytes: gpuAvailable
      ? { available: true, value: 8_589_934_592 }
      : { available: false, reason: 'NO_GPU_DEVICES_REPORTED' },
    gpuUtilizationPercent: gpuAvailable
      ? { available: true, value: 40 }
      : { available: false, reason: 'NO_GPU_DEVICES_REPORTED' },
    processGpuMemoryBytes: { available: false, reason: 'DEVICE_WIDE_NVIDIA_SMI_ONLY' },
    attributionScope: 'MIXED',
  };
}

describe('AI-12.5.3: ResourceMonitoringLifecycle', () => {
  it('captures initial, periodic, and final samples and computes peaks and deltas', async () => {
    const sequence: ResourceSample[] = [
      makeSample({
        rss: 100_000_000,
        sysUsed: 8_000_000_000,
        sysAvail: 8_000_000_000,
        gpuUsed: 1_500_000_000,
      }),
      makeSample({
        rss: 250_000_000,
        sysUsed: 9_000_000_000,
        sysAvail: 7_000_000_000,
        gpuUsed: 3_500_000_000,
      }),
      makeSample({
        rss: 180_000_000,
        sysUsed: 8_400_000_000,
        sysAvail: 7_600_000_000,
        gpuUsed: 2_000_000_000,
      }),
    ];
    let idx = 0;
    const monitor: IResourceMonitorPort = {
      sampleResources: async () => {
        const s = sequence[Math.min(idx, sequence.length - 1)]!;
        idx += 1;
        return s;
      },
      getLimitations: () => ['Device-wide GPU attribution only'],
    };

    const lifecycle = new ResourceMonitoringLifecycle(monitor, {
      enabled: true,
      samplingIntervalMs: 50,
      monitoringSource: 'test-monitor',
    });

    const { result, report } = await lifecycle.runWithMonitoring(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return 'workload-done';
    });

    expect(result).toBe('workload-done');
    expect(report.enabled).toBe(true);
    expect(report.available).toBe(true);
    expect(report.sampleCount).toBeGreaterThanOrEqual(3);
    expect(report.initialSample?.processRssBytes).toEqual({ available: true, value: 100_000_000 });
    expect(report.peaks.peakProcessRssBytes).toEqual({ available: true, value: 250_000_000 });
    expect(report.peaks.peakGpuMemoryUsedBytes).toEqual({ available: true, value: 3_500_000_000 });
    expect(report.deltas?.processRssDeltaBytes.available).toBe(true);
    expect(report.attributionScope).toBe('MIXED');
  });

  it('stops periodic sampling safely when workload throws an exception', async () => {
    let calls = 0;
    const monitor: IResourceMonitorPort = {
      sampleResources: async () => {
        calls += 1;
        return makeSample({ rss: 100_000_000, sysUsed: 8_000_000_000, sysAvail: 8_000_000_000 });
      },
      getLimitations: () => [],
    };

    const lifecycle = new ResourceMonitoringLifecycle(monitor, {
      enabled: true,
      samplingIntervalMs: 50,
    });

    await expect(
      lifecycle.runWithMonitoring(async () => {
        throw new Error('Workload exploded');
      }),
    ).rejects.toThrow('Workload exploded');

    const callsAfterStop = calls;
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(calls).toBe(callsAfterStop);
  });

  it('does not call sampleResources when monitoring is disabled', async () => {
    const sampleSpy = jest.fn();
    const monitor: IResourceMonitorPort = {
      sampleResources: sampleSpy,
      getLimitations: () => [],
    };

    const lifecycle = new ResourceMonitoringLifecycle(monitor, {
      enabled: false,
      samplingIntervalMs: 100,
    });

    const { report } = await lifecycle.runWithMonitoring(async () => 42);
    expect(sampleSpy).not.toHaveBeenCalled();
    expect(report.enabled).toBe(false);
    expect(report.available).toBe(false);
    expect(report.sampleCount).toBe(0);
    expect(report.limitations[0]).toContain('disabled');
  });

  it('records sampling failures without throwing or zeroing metrics', async () => {
    const monitor: IResourceMonitorPort = {
      sampleResources: async () => {
        throw new Error('sensor read error');
      },
      getLimitations: () => [],
    };

    const lifecycle = new ResourceMonitoringLifecycle(monitor, {
      enabled: true,
      samplingIntervalMs: 100,
    });

    const { report } = await lifecycle.runWithMonitoring(async () => 'ok');
    expect(report.available).toBe(false);
    expect(report.failedSampleCount).toBe(2); // initial + final
    expect(report.errorMessage).toBe('sensor read error');
    expect(report.peaks.peakProcessRssBytes.available).toBe(false);
    expect(lifecycle.getFailureRecords().length).toBe(2);
  });
});
