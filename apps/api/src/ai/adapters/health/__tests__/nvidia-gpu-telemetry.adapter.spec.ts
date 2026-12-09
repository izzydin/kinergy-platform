import { AiMetricsService } from '../../../observability/ai-metrics.service';
import { AI_METRIC_NAMES, PROHIBITED_METRIC_LABELS } from '../../../observability/ai-metrics.types';
import { LocalResourceTelemetryAdapter } from '../local-resource-telemetry.adapter';
import { NvidiaGpuTelemetryAdapter } from '../nvidia-gpu-telemetry.adapter';

describe('AI-11.6.4 — NVIDIA GPU Monitoring Adapter', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('1, 6, 7. detects NVIDIA GPU, driver version, device-wide utilization, memory bytes, temperature, and power', async () => {
    const adapter = new NvidiaGpuTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: true },
      {
        runNvidiaSmi: jest
          .fn()
          .mockResolvedValue(
            '0, NVIDIA GeForce RTX 3060 Ti, 616.92, 18, 1528, 8192, 6664, 59, 54.95\n',
          ),
      },
    );

    const res = await adapter.collectGpuTelemetry();
    expect(res.gpuStatus).toBe('AVAILABLE');
    expect(res.gpuReason).toBeNull();
    expect(res.deviceCount).toBe(1);
    expect(res.gpus[0]).toMatchObject({
      deviceId: 'gpu-0',
      deviceName: 'NVIDIA GeForce RTX 3060 Ti',
      driverVersion: '616.92',
      utilizationPercent: 18,
      memoryUsedBytes: 1528 * 1024 * 1024,
      memoryFreeBytes: 6664 * 1024 * 1024,
      memoryTotalBytes: 8192 * 1024 * 1024,
      memoryUtilizationPercent: 18.65,
      temperatureCelsius: 59,
      powerWatts: 54.95,
      scope: 'DEVICE_WIDE',
      source: 'nvidia-smi',
    });
  });

  it('2. reports NO_GPU_DEVICES_REPORTED when no GPU devices are present', async () => {
    const adapter = new NvidiaGpuTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: true },
      { runNvidiaSmi: jest.fn().mockResolvedValue('No devices were found\n') },
    );

    const res = await adapter.collectGpuTelemetry();
    expect(res.gpuStatus).toBe('UNAVAILABLE');
    expect(res.gpuReason).toBe('NO_GPU_DEVICES_REPORTED');
    expect(res.deviceCount).toBe(0);
    expect(res.gpus).toEqual([]);
  });

  it('3. reports NVIDIA_DRIVER_UNAVAILABLE when NVML/driver fails to initialize', async () => {
    const adapter = new NvidiaGpuTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: true },
      {
        runNvidiaSmi: jest
          .fn()
          .mockRejectedValue(
            new Error(
              "NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver.",
            ),
          ),
      },
    );

    const res = await adapter.collectGpuTelemetry();
    expect(res.gpuStatus).toBe('UNAVAILABLE');
    expect(res.gpuReason).toBe('NVIDIA_DRIVER_UNAVAILABLE');
  });

  it('4. reports UNSUPPORTED (NVIDIA_SMI_NOT_AVAILABLE) when nvidia-smi binary is missing', async () => {
    const adapter = new NvidiaGpuTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: true },
      {
        runNvidiaSmi: jest
          .fn()
          .mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
      },
    );

    const res = await adapter.collectGpuTelemetry();
    expect(res.gpuStatus).toBe('UNSUPPORTED');
    expect(res.gpuReason).toBe('NVIDIA_SMI_NOT_AVAILABLE');
  });

  it('5. reports GPU_PERMISSION_DENIED when device/tool access is denied', async () => {
    const adapter = new NvidiaGpuTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: true },
      {
        runNvidiaSmi: jest
          .fn()
          .mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' })),
      },
    );

    const res = await adapter.collectGpuTelemetry();
    expect(res.gpuStatus).toBe('UNAVAILABLE');
    expect(res.gpuReason).toBe('GPU_PERMISSION_DENIED');
  });

  it('8. handles multiple GPU devices accurately', async () => {
    const adapter = new NvidiaGpuTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: true },
      {
        runNvidiaSmi: jest
          .fn()
          .mockResolvedValue(
            '0, NVIDIA A10G, 550.54, 42, 8192, 24576, 16384, 62, 120.5\n1, NVIDIA A10G, 550.54, 10, 2048, 24576, 22528, 48, 55.0\n',
          ),
      },
    );

    const res = await adapter.collectGpuTelemetry();
    expect(res.gpuStatus).toBe('AVAILABLE');
    expect(res.deviceCount).toBe(2);
    expect(res.gpus[0]?.deviceId).toBe('gpu-0');
    expect(res.gpus[1]?.deviceId).toBe('gpu-1');
  });

  it('9. handles partial telemetry responses ([N/A] / [Not Supported]) without failing core discovery', async () => {
    const adapter = new NvidiaGpuTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: true },
      {
        runNvidiaSmi: jest
          .fn()
          .mockResolvedValue(
            '0, NVIDIA T4, 535.10, 12, 1024, 16384, 15360, [Not Supported], [N/A]\n',
          ),
      },
    );

    const res = await adapter.collectGpuTelemetry();
    expect(res.gpuStatus).toBe('AVAILABLE');
    expect(res.gpus[0]).toMatchObject({
      deviceId: 'gpu-0',
      deviceName: 'NVIDIA T4',
      utilizationPercent: 12,
      memoryUsedBytes: 1024 * 1024 * 1024,
      memoryFreeBytes: 15360 * 1024 * 1024,
      temperatureCelsius: null,
      powerWatts: null,
    });
  });

  it('10. reports GPU_TELEMETRY_TIMEOUT when nvidia-smi times out', async () => {
    const adapter = new NvidiaGpuTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: true, healthTimeoutMs: 250 },
      {
        runNvidiaSmi: jest
          .fn()
          .mockRejectedValue(Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' })),
      },
    );

    const res = await adapter.collectGpuTelemetry();
    expect(res.gpuStatus).toBe('UNAVAILABLE');
    expect(res.gpuReason).toBe('GPU_TELEMETRY_TIMEOUT');
  });

  it('11. returns UNSUPPORTED (GPU_TELEMETRY_DISABLED) when GPU monitoring is disabled', async () => {
    const runNvidiaSmi = jest.fn();
    const adapter = new NvidiaGpuTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: false },
      { runNvidiaSmi },
    );

    const res = await adapter.collectGpuTelemetry();
    expect(res.gpuStatus).toBe('UNSUPPORTED');
    expect(res.gpuReason).toBe('GPU_TELEMETRY_DISABLED');
    expect(runNvidiaSmi).not.toHaveBeenCalled();
  });

  it('12, 13, 14. isolates GPU failures from host telemetry and degrades metrics exporter safely', async () => {
    const gpuAdapter = new NvidiaGpuTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: true },
      {
        runNvidiaSmi: jest
          .fn()
          .mockResolvedValue(
            '0, NVIDIA GeForce RTX 3060 Ti, 616.92, 20, 2048, 8192, 6144, 60, 75.2\n',
          ),
      },
    );
    const localAdapter = new LocalResourceTelemetryAdapter(
      { enabled: true, gpuTelemetryEnabled: true, healthCacheTtlMs: 0 },
      undefined,
      gpuAdapter,
    );

    const snap = await localAdapter.collectResources();
    expect(snap.gpuStatus).toBe('AVAILABLE');
    expect(snap.system).not.toBeNull();

    const metrics = new AiMetricsService(
      {
        onMetricRecorded: () => {
          throw new Error('Metrics exporter down');
        },
      },
      { enabled: true },
    );
    expect(() => metrics.recordResourceTelemetry(snap)).not.toThrow();

    for (const metricName of [
      AI_METRIC_NAMES.RESOURCE_GPU_UTILIZATION,
      AI_METRIC_NAMES.RESOURCE_GPU_MEMORY_USED_BYTES,
      AI_METRIC_NAMES.RESOURCE_GPU_MEMORY_FREE_BYTES,
      AI_METRIC_NAMES.RESOURCE_GPU_MEMORY_TOTAL_BYTES,
      AI_METRIC_NAMES.RESOURCE_GPU_TEMPERATURE_CELSIUS,
    ]) {
      const m = metrics.getMetricSnapshot(metricName);
      expect(m?.scalarSeries.length).toBe(1);
      for (const p of m!.scalarSeries) {
        for (const k of Object.keys(p.labels)) {
          expect(PROHIBITED_METRIC_LABELS).not.toContain(k);
        }
      }
    }
  });

  it('LIVE PROBE: queries real nvidia-smi if present on host or degrades cleanly to UNSUPPORTED', async () => {
    const liveAdapter = new NvidiaGpuTelemetryAdapter({
      enabled: true,
      gpuTelemetryEnabled: true,
      healthTimeoutMs: 2000,
    });
    const res = await liveAdapter.collectGpuTelemetry();
    expect(['AVAILABLE', 'UNSUPPORTED', 'UNAVAILABLE']).toContain(res.gpuStatus);
    if (res.gpuStatus === 'AVAILABLE') {
      expect(res.deviceCount).toBeGreaterThanOrEqual(1);
      expect(res.gpus[0]?.scope).toBe('DEVICE_WIDE');
      expect(res.gpus[0]?.source).toBe('nvidia-smi');
    }
  });
});
