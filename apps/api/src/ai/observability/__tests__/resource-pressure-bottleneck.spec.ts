import { AiMetricsService } from '../ai-metrics.service';
import { AI_METRIC_NAMES } from '../ai-metrics.types';
import { ResourcePressureAnalyzerService } from '../resource-pressure-analyzer.service';
import { StructuredAiLoggerService } from '../structured-ai-logger.service';
import { ResourceHealthSnapshot } from '../resource-health.types';

function makeResourceHealth(overrides?: Partial<ResourceHealthSnapshot>): ResourceHealthSnapshot {
  return {
    status: 'AVAILABLE',
    gpuStatus: 'AVAILABLE',
    gpuReason: null,
    gpus: [
      {
        deviceName: 'NVIDIA RTX 4090',
        utilizationPercent: 30,
        memoryUsedBytes: 8 * 1024 ** 3,
        memoryFreeBytes: 16 * 1024 ** 3,
        memoryTotalBytes: 24 * 1024 ** 3,
        memoryUtilizationPercent: 33.3,
      },
    ],
    ollamaVramUsedBytes: 8 * 1024 ** 3,
    system: {
      scope: 'HOST',
      hostMemoryTotalBytes: 32 * 1024 ** 3,
      hostMemoryAvailableBytes: 20 * 1024 ** 3,
      hostMemoryUsedBytes: 12 * 1024 ** 3,
      hostMemoryUtilizationPercent: 37.5,
      containerMemoryUsedBytes: null,
      containerMemoryLimitBytes: null,
      containerMemoryUtilizationPercent: null,
      processRssBytes: 256 * 1024 ** 2,
      cpuLoadAverage1m: 1.2,
      collectedAt: new Date().toISOString(),
    },
    cpu: {
      scope: 'HOST',
      status: 'AVAILABLE',
      reason: null,
      utilizationPercent: 25,
      processCpuPercent: 10,
      coreCount: 8,
      loadAverage1m: 1.2,
      containerCpuLimitCores: null,
      collectedAt: new Date().toISOString(),
    },
    disks: [
      {
        mountScope: 'STORAGE_ROOT',
        status: 'AVAILABLE',
        reason: null,
        capacityBytes: 500 * 1024 ** 3,
        usedBytes: 200 * 1024 ** 3,
        availableBytes: 300 * 1024 ** 3,
        utilizationPercent: 40,
        writable: true,
        collectedAt: new Date().toISOString(),
      },
    ],
    collectedAt: new Date().toISOString(),
    cached: false,
    ...overrides,
  };
}

describe('AI-11.6.7 — Infrastructure Resource Pressure and Bottleneck Detection', () => {
  it('1, 2 & 3. distinguishes GPU memory pressure, explicit GPU OOM exhaustion, and high GPU compute utilization', () => {
    const analyzer = new ResourcePressureAnalyzerService();

    // 1. High GPU memory without OOM -> GPU_MEMORY_PRESSURE (OBSERVED)
    const memPressure = analyzer.analyze({
      resourceHealth: makeResourceHealth({
        gpus: [
          {
            deviceName: 'NVIDIA RTX 4090',
            utilizationPercent: 40,
            memoryUsedBytes: 22 * 1024 ** 3,
            memoryFreeBytes: 2 * 1024 ** 3,
            memoryTotalBytes: 24 * 1024 ** 3,
            memoryUtilizationPercent: 93,
          },
        ],
      }),
    });
    expect(memPressure.dimensions.gpuMemory.level).toBe('CRITICAL');
    expect(memPressure.bottlenecks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ category: 'GPU_MEMORY_PRESSURE', confidence: 'OBSERVED' }),
      ]),
    );
    expect(memPressure.bottlenecks.some((b) => b.category === 'GPU_MEMORY_EXHAUSTION')).toBe(false);

    // 2. Explicit RESOURCE_EXHAUSTION -> CONFIRMED GPU_MEMORY_EXHAUSTION
    const explicitOom = analyzer.analyze({
      resourceHealth: makeResourceHealth(),
      inference: {
        llm: {
          role: 'LLM',
          provider: 'ollama',
          model: 'qwen3:4b',
          status: 'FAILURE',
          lastErrorCategory: 'RESOURCE_EXHAUSTION',
          lastDurationMs: 1200,
          lastLoadDurationMs: null,
          lastOutcomeAt: new Date().toISOString(),
          consecutiveFailures: 1,
          totalExecutions: 1,
          totalFailures: 1,
        },
      },
    });
    expect(explicitOom.bottlenecks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ category: 'GPU_MEMORY_EXHAUSTION', confidence: 'CONFIRMED' }),
      ]),
    );

    // 3. High GPU compute utilization (96%) without memory exhaustion -> never GPU_MEMORY_EXHAUSTION
    const highCompute = analyzer.analyze({
      resourceHealth: makeResourceHealth({
        gpus: [
          {
            deviceName: 'NVIDIA RTX 4090',
            utilizationPercent: 96,
            memoryUsedBytes: 8 * 1024 ** 3,
            memoryFreeBytes: 16 * 1024 ** 3,
            memoryTotalBytes: 24 * 1024 ** 3,
            memoryUtilizationPercent: 33.3,
          },
        ],
      }),
    });
    expect(highCompute.dimensions.gpuUtilization.level).toBe('CRITICAL');
    expect(highCompute.dimensions.gpuMemory.level).toBe('NORMAL');
    expect(highCompute.bottlenecks.some((b) => b.category === 'GPU_MEMORY_EXHAUSTION')).toBe(false);
    expect(highCompute.bottlenecks.some((b) => b.category === 'GPU_MEMORY_PRESSURE')).toBe(false);
  });

  it('4, 5 & 6. detects system memory pressure, CPU saturation with slow inference, and disk capacity pressure', () => {
    const analyzer = new ResourcePressureAnalyzerService();
    const res = analyzer.analyze({
      resourceHealth: makeResourceHealth({
        system: {
          ...makeResourceHealth().system!,
          hostMemoryUtilizationPercent: 92,
        },
        cpu: {
          ...makeResourceHealth().cpu!,
          utilizationPercent: 95,
        },
        disks: [
          {
            ...makeResourceHealth().disks![0]!,
            utilizationPercent: 91,
          },
        ],
      }),
      inference: {
        llm: {
          role: 'LLM',
          provider: 'ollama',
          model: 'qwen3:4b',
          status: 'SUCCESS',
          lastErrorCategory: null,
          lastDurationMs: 7500,
          lastLoadDurationMs: 200,
          lastOutcomeAt: new Date().toISOString(),
          consecutiveFailures: 0,
          totalExecutions: 1,
          totalFailures: 0,
        },
      },
    });

    expect(res.dimensions.systemMemory.level).toBe('CRITICAL');
    expect(res.dimensions.cpu.level).toBe('CRITICAL');
    expect(res.dimensions.disk.level).toBe('CRITICAL');
    expect(res.bottlenecks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ category: 'SYSTEM_MEMORY_PRESSURE', confidence: 'SUSPECTED' }),
        expect.objectContaining({ category: 'CPU_BOUND_INFERENCE', confidence: 'SUSPECTED' }),
        expect.objectContaining({ category: 'DISK_CAPACITY_PRESSURE', confidence: 'OBSERVED' }),
      ]),
    );
  });

  it('7 & 8. detects database pool pressure, slow vector operations, and ingestion correlation', () => {
    const analyzer = new ResourcePressureAnalyzerService();
    const res = analyzer.analyze({
      resourceHealth: makeResourceHealth(),
      databaseHealth: {
        postgres: {
          status: 'AVAILABLE',
          reachable: true,
          latencyMs: 300,
          connectionAcquisitionDurationMs: 300,
          activeConnections: 18,
          idleConnections: 1,
          maxConnections: 20,
          configuredPoolLimit: 20,
          poolExhausted: false,
          databaseSizeBytes: 10_000_000,
          failureCategory: null,
          reason: null,
        },
        pgvector: {
          status: 'AVAILABLE',
          extensionInstalled: true,
          extensionVersion: '0.7.0',
          schemaCompatible: true,
          expectedDimensions: 1024,
          vectorQueryHealthy: true,
          vectorQueryLatencyMs: 650,
          failureCategory: null,
          reason: null,
        },
        collectedAt: new Date().toISOString(),
        cached: false,
      },
      ingestion: {
        queueWaitMs: 45_000,
        vectorPersistenceMs: 12_000,
      },
    });

    expect(res.dimensions.databasePool.level).toBe('CRITICAL');
    expect(res.bottlenecks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ category: 'DATABASE_POOL_SATURATION', confidence: 'SUSPECTED' }),
        expect.objectContaining({ category: 'VECTOR_LATENCY', confidence: 'OBSERVED' }),
        expect.objectContaining({ category: 'INGESTION_QUEUE_BACKLOG', confidence: 'OBSERVED' }),
        expect.objectContaining({
          category: 'INGESTION_PERSISTENCE_BOTTLENECK',
          confidence: 'SUSPECTED',
        }),
      ]),
    );
  });

  it('9 & 10. classifies slow inference with no infrastructure cause as SUSPECTED UNEXPLAINED_SLOW_INFERENCE, distinct from CONFIRMED', () => {
    const analyzer = new ResourcePressureAnalyzerService();
    const unexplained = analyzer.analyze({
      resourceHealth: makeResourceHealth(),
      inference: {
        llm: {
          role: 'LLM',
          provider: 'ollama',
          model: 'qwen3:4b',
          status: 'SUCCESS',
          lastErrorCategory: null,
          lastDurationMs: 8500,
          lastLoadDurationMs: 100,
          lastOutcomeAt: new Date().toISOString(),
          consecutiveFailures: 0,
          totalExecutions: 1,
          totalFailures: 0,
        },
      },
    });

    expect(unexplained.overallPressure).toBe('NORMAL');
    expect(unexplained.bottlenecks).toEqual([
      expect.objectContaining({
        category: 'UNEXPLAINED_SLOW_INFERENCE',
        confidence: 'SUSPECTED',
      }),
    ]);
  });

  it('11 & 12. supports configurable thresholds and hysteresis on recovery', () => {
    const analyzer = new ResourcePressureAnalyzerService(undefined, undefined, {
      cpu: { elevatedPercent: 70, criticalPercent: 85 },
      hysteresisPercent: 5,
    });

    expect(analyzer.getThresholds().cpu.criticalPercent).toBe(85);

    // Cross critical (86 >= 85) -> CRITICAL
    const s1 = analyzer.analyze({
      resourceHealth: makeResourceHealth({
        cpu: { ...makeResourceHealth().cpu!, utilizationPercent: 86 },
      }),
    });
    expect(s1.dimensions.cpu.level).toBe('CRITICAL');

    // Drop to 82 (> 85 - 5 = 80) -> hysteresis holds CRITICAL
    const s2 = analyzer.analyze({
      resourceHealth: makeResourceHealth({
        cpu: { ...makeResourceHealth().cpu!, utilizationPercent: 82 },
      }),
    });
    expect(s2.dimensions.cpu.level).toBe('CRITICAL');

    // Drop to 79 (<= 80) -> recovers to ELEVATED
    const s3 = analyzer.analyze({
      resourceHealth: makeResourceHealth({
        cpu: { ...makeResourceHealth().cpu!, utilizationPercent: 79 },
      }),
    });
    expect(s3.dimensions.cpu.level).toBe('ELEVATED');

    // Drop to 64 (<= 70 - 5 = 65) -> recovers to NORMAL
    const s4 = analyzer.analyze({
      resourceHealth: makeResourceHealth({
        cpu: { ...makeResourceHealth().cpu!, utilizationPercent: 64 },
      }),
    });
    expect(s4.dimensions.cpu.level).toBe('NORMAL');
  });

  it('13. marks missing telemetry as UNKNOWN rather than NORMAL', () => {
    const analyzer = new ResourcePressureAnalyzerService();
    const res = analyzer.analyze({});

    expect(res.overallPressure).toBe('UNKNOWN');
    expect(res.dimensions.gpuMemory.level).toBe('UNKNOWN');
    expect(res.dimensions.cpu.level).toBe('UNKNOWN');
    expect(res.dimensions.disk.level).toBe('UNKNOWN');
    expect(res.dimensions.databasePool.level).toBe('UNKNOWN');
  });

  it('14. emits transition events only when overall pressure state changes and records bounded metrics', () => {
    const logger = new StructuredAiLoggerService();
    const emitSpy = jest.spyOn(logger, 'emit').mockImplementation(() => null);
    const metrics = new AiMetricsService();
    const analyzer = new ResourcePressureAnalyzerService(logger, metrics);

    // First assessment: UNKNOWN -> NORMAL (1 transition event)
    analyzer.analyze({ resourceHealth: makeResourceHealth() });
    // Second assessment with unchanged NORMAL state (0 new transition events)
    analyzer.analyze({ resourceHealth: makeResourceHealth() });
    // Third assessment: NORMAL -> CRITICAL (1 transition event)
    analyzer.analyze({
      resourceHealth: makeResourceHealth({
        cpu: { ...makeResourceHealth().cpu!, utilizationPercent: 96 },
      }),
    });
    // Fourth assessment still CRITICAL (0 new transition events)
    analyzer.analyze({
      resourceHealth: makeResourceHealth({
        cpu: { ...makeResourceHealth().cpu!, utilizationPercent: 97 },
      }),
    });

    const pressureTransitions = emitSpy.mock.calls.filter(
      ([event]) => event.event === 'ai.resource.pressure_transition',
    );
    expect(pressureTransitions).toHaveLength(2);
    expect(pressureTransitions[0]?.[0].message).toBe('UNKNOWN->NORMAL');
    expect(pressureTransitions[1]?.[0].message).toBe('NORMAL->CRITICAL');

    const levelSnap = metrics.getMetricSnapshot(AI_METRIC_NAMES.RESOURCE_PRESSURE_LEVEL);
    expect(levelSnap?.scalarSeries.length).toBeGreaterThanOrEqual(7);
  });
});
