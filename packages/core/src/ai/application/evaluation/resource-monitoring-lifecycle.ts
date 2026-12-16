import {
  aggregateResourceSamples,
  computeResourceDeltas,
} from '../../domain/evaluation/performance-benchmark-aggregator';
import {
  BenchmarkFailureRecord,
  IResourceMonitorPort,
  ResourceAttributionScope,
  ResourceMonitoringReport,
  ResourceSample,
} from '../../domain/evaluation/performance-benchmark.contracts';

export interface ResourceMonitoringLifecycleOptions {
  readonly enabled: boolean;
  readonly samplingIntervalMs: number;
  readonly monitoringSource?: string;
  readonly attributionScope?: ResourceAttributionScope;
  readonly signal?: AbortSignal;
}

function unrefHandle(handle: unknown): void {
  if (
    typeof handle === 'object' &&
    handle !== null &&
    typeof (handle as { unref?: unknown }).unref === 'function'
  ) {
    (handle as { unref: () => void }).unref();
  }
}

/**
 * Reusable resource monitoring lifecycle for benchmark executions:
 * 1. Capture initial resource state.
 * 2. Start periodic sampling (non-overlapping).
 * 3. Execute workload.
 * 4. Stop sampling safely (even on throw/timeout/cancel).
 * 5. Capture final resource state.
 * 6. Compute peaks and deltas.
 */
export class ResourceMonitoringLifecycle {
  private readonly samples: ResourceSample[] = [];
  private readonly failures: BenchmarkFailureRecord[] = [];
  private initialSample: ResourceSample | null = null;
  private finalSample: ResourceSample | null = null;
  private failedSampleCount = 0;
  private lastErrorMessage: string | undefined;
  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private inFlightSample: Promise<unknown> | null = null;
  private stopped = false;

  constructor(
    private readonly resourceMonitor: IResourceMonitorPort | undefined,
    private readonly options: ResourceMonitoringLifecycleOptions,
  ) {}

  public getFailureRecords(): readonly BenchmarkFailureRecord[] {
    return this.failures;
  }

  private async captureSample(): Promise<ResourceSample | null> {
    if (!this.options.enabled || !this.resourceMonitor) {
      return null;
    }
    try {
      const sample = await this.resourceMonitor.sampleResources(this.options.signal);
      this.samples.push(sample);
      return sample;
    } catch (err: unknown) {
      this.failedSampleCount += 1;
      const message = err instanceof Error ? err.message : String(err);
      this.lastErrorMessage = message;
      this.failures.push({
        category: 'RESOURCE_MONITORING_FAILURE',
        code: 'RESOURCE_SAMPLE_FAILED',
        message,
        occurredAtIso: new Date().toISOString(),
      });
      return null;
    }
  }

  public async start(): Promise<void> {
    if (!this.options.enabled || !this.resourceMonitor) {
      return;
    }
    this.stopped = false;
    this.initialSample = await this.captureSample();

    const intervalMs = Math.max(50, this.options.samplingIntervalMs);
    this.intervalHandle = setInterval(() => {
      if (this.stopped || this.inFlightSample) {
        return;
      }
      this.inFlightSample = this.captureSample().finally(() => {
        this.inFlightSample = null;
      });
    }, intervalMs);
    unrefHandle(this.intervalHandle);
  }

  public async stop(): Promise<ResourceMonitoringReport> {
    this.stopped = true;
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
    if (this.inFlightSample) {
      await this.inFlightSample;
    }
    if (this.options.enabled && this.resourceMonitor) {
      this.finalSample = await this.captureSample();
    }
    return this.buildReport();
  }

  /**
   * Executes a workload wrapped in the full start -> workload -> stop lifecycle,
   * guaranteeing cleanup even if the workload throws.
   */
  public async runWithMonitoring<T>(
    workload: () => Promise<T>,
  ): Promise<{ result: T; report: ResourceMonitoringReport }> {
    await this.start();
    try {
      const result = await workload();
      const report = await this.stop();
      return { result, report };
    } catch (err: unknown) {
      await this.stop().catch(() => undefined);
      throw err;
    }
  }

  public buildReport(): ResourceMonitoringReport {
    const limitations: string[] = [];
    if (!this.options.enabled) {
      limitations.push('Resource monitoring is disabled by benchmark configuration.');
    } else if (!this.resourceMonitor) {
      limitations.push('No IResourceMonitorPort provided; resource monitoring unavailable.');
    } else {
      limitations.push(...this.resourceMonitor.getLimitations());
    }

    const firstScope = this.samples[0]?.attributionScope;

    return {
      enabled: this.options.enabled,
      available: this.options.enabled && Boolean(this.resourceMonitor) && this.samples.length > 0,
      samplingIntervalMs: this.options.samplingIntervalMs,
      monitoringSource: this.options.monitoringSource,
      attributionScope: this.options.attributionScope ?? firstScope,
      sampleCount: this.samples.length,
      failedSampleCount: this.failedSampleCount,
      initialSample: this.initialSample,
      finalSample: this.finalSample,
      samples: [...this.samples],
      peaks: aggregateResourceSamples(this.samples),
      deltas: computeResourceDeltas(this.initialSample, this.finalSample),
      limitations,
      errorMessage: this.lastErrorMessage,
    };
  }
}
