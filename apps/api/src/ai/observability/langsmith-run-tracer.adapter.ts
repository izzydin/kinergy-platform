import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { Client, RunTree } from 'langsmith';
import { createAnonymizer } from 'langsmith/anonymizer';
import { withRunTree } from 'langsmith/traceable';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../config/ai.config';
import { CorrelationContext } from '../../platform/audit/correlation-context';
import { AI_METRICS_SERVICE, AiMetricsService } from './ai-metrics.service';
import {
  AiRunContext,
  AiRunContextStore,
  AiRunHandle,
  AiRunMetadataValue,
  AiRunOutcome,
  generateRunId,
  IAiRunTracerPort,
  NOOP_RUN_HANDLE,
  StartAiRunOptions,
} from './ai-run-tracer.port';
import { LangSmithDeliveryQueue, TelemetryQueueEvent } from './langsmith-delivery-queue';
import { MAX_SERIALIZED_EVENT_BYTES } from './langsmith-metadata.schema';
import { LangSmithPayloadSanitizer } from './langsmith-payload-sanitizer';
import { TraceContext } from './trace-context';

export interface LangSmithRunTracerAdapterOptions {
  readonly fetchImplementation?: typeof fetch;
  readonly sampleRandom?: () => number;
  readonly aiMetricsService?: AiMetricsService;
}

const MAX_ACTIVE_RUNS_TRACKED = 1000;

/**
 * Infrastructure adapter implementing IAiRunTracerPort via the official LangSmith TypeScript SDK.
 * - Enforces LangSmithPayloadSanitizer on all exported metadata, tags, I/O, and errors.
 * - Delivers telemetry asynchronously through LangSmithDeliveryQueue (never blocks business paths).
 * - Isolates all SDK initialization, serialization, auth, and network errors (fail-open).
 */
@Injectable()
export class LangSmithRunTracerAdapter implements IAiRunTracerPort, OnModuleDestroy {
  private readonly logger = new Logger(LangSmithRunTracerAdapter.name);
  private readonly config: AiConfiguration;
  private readonly sanitizer: LangSmithPayloadSanitizer;
  private readonly queue: LangSmithDeliveryQueue;
  private readonly client: Client | null = null;
  private readonly activeRuns = new Map<string, RunTree>();
  private readonly sampleRandom: () => number;
  private readonly aiMetricsService?: AiMetricsService;
  private readonly enabled: boolean;
  private isShutDown = false;
  private internalErrorCount = 0;
  private hasLoggedWarning = false;

  constructor(
    config?: Partial<AiConfiguration>,
    @Optional() options?: LangSmithRunTracerAdapterOptions,
    @Optional() @Inject(AI_METRICS_SERVICE) aiMetricsService?: AiMetricsService,
  ) {
    const mergedConfig = { ...DEFAULT_AI_CONFIG, ...config };
    const isProduction = process.env['NODE_ENV'] === 'production';
    this.config = isProduction
      ? {
          ...mergedConfig,
          langsmithInputsEnabled: false,
          langsmithOutputsEnabled: false,
          langsmithMetadataAllowHashedIds: false,
        }
      : mergedConfig;
    this.sampleRandom = options?.sampleRandom ?? Math.random;
    this.aiMetricsService = aiMetricsService ?? options?.aiMetricsService;

    this.sanitizer = new LangSmithPayloadSanitizer({
      allowHashedIds: this.config.langsmithMetadataAllowHashedIds,
      hmacSecret: this.config.langsmithHmacSecret,
      inputsEnabled: this.config.langsmithInputsEnabled,
      outputsEnabled: this.config.langsmithOutputsEnabled,
    });

    this.queue = new LangSmithDeliveryQueue((event) => this.deliverEvent(event), {
      maxQueueSize: this.config.langsmithMaxQueueSize,
      maxRetries: this.config.langsmithMaxRetries,
      onDrop: (reason) => {
        this.recordInternalWarning(`LangSmith telemetry queue dropped event (${reason}).`);
        this.aiMetricsService?.recordLangSmithDroppedEvent(reason);
      },
      onDeliveryError: (err) => {
        this.recordInternalWarning('LangSmith telemetry delivery failed.', err);
        this.aiMetricsService?.recordLangSmithDelivery('FAILED');
      },
      onDeliverySuccess: () => {
        this.aiMetricsService?.recordLangSmithDelivery('SUCCESS');
      },
      onRetry: () => {
        this.aiMetricsService?.recordLangSmithRetry();
      },
      onQueueStateChange: (state) => {
        this.aiMetricsService?.recordLangSmithQueueState(state);
      },
    });

    const globallyDisabled = process.env.OBSERVABILITY_ENABLED === 'false';
    const hasApiKey = Boolean(
      this.config.langsmithApiKey && this.config.langsmithApiKey.trim().length > 0,
    );
    if (!this.config.langsmithEnabled || globallyDisabled || !hasApiKey) {
      this.enabled = false;
      if (this.config.langsmithEnabled && !globallyDisabled && !hasApiKey) {
        this.recordInternalWarning(
          'AI_LANGSMITH_ENABLED=true but AI_LANGSMITH_API_KEY is missing; LangSmith tracing disabled.',
        );
      }
      return;
    }

    try {
      const anonymizer = createAnonymizer([
        { pattern: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, replace: '[REDACTED]' },
        { pattern: /\bsk-[A-Za-z0-9_-]{8,}\b/g, replace: '[REDACTED_API_KEY]' },
        { pattern: /\b(?:postgres(?:ql)?|mysql|redis):\/\/\S+/gi, replace: '[REDACTED_DB_URL]' },
      ]);

      this.client = new Client({
        apiUrl: this.config.langsmithEndpoint,
        apiKey: this.config.langsmithApiKey,
        timeout_ms: this.config.langsmithTimeoutMs,
        callerOptions: { maxRetries: this.config.langsmithMaxRetries },
        autoBatchTracing: false,
        omitTracedRuntimeInfo: true,
        hideInputs: !this.config.langsmithInputsEnabled,
        hideOutputs: !this.config.langsmithOutputsEnabled,
        anonymizer,
        ...(options?.fetchImplementation
          ? { fetchImplementation: options.fetchImplementation }
          : {}),
      });
      this.enabled = true;
    } catch (err: unknown) {
      this.enabled = false;
      this.client = null;
      this.recordInternalWarning(
        'Failed to initialize LangSmith Client; falling back to disabled.',
        err,
      );
    }
  }

  public isEnabled(): boolean {
    return this.enabled && !this.isShutDown && this.client !== null;
  }

  public getActiveContext(): AiRunContext | null {
    return AiRunContextStore.current();
  }

  public getInternalErrorCount(): number {
    return this.internalErrorCount;
  }

  public getQueueStats(): ReturnType<LangSmithDeliveryQueue['getStats']> {
    return this.queue.getStats();
  }

  public startSpan(options: StartAiRunOptions, preSampled?: boolean): AiRunHandle {
    if (!this.isEnabled()) {
      return NOOP_RUN_HANDLE;
    }

    const parent =
      options.parentContext === null
        ? null
        : (options.parentContext ?? AiRunContextStore.current());
    const sampled =
      preSampled !== undefined ? preSampled : parent ? parent.sampled : this.shouldSample();
    if (!sampled) {
      return NOOP_RUN_HANDLE;
    }

    const runId = generateRunId();
    const traceId = parent?.traceId ?? runId;
    const correlation = CorrelationContext.current();
    const w3cTrace = TraceContext.current();

    const baseMetadata: Record<string, AiRunMetadataValue | undefined> = {
      ...(correlation?.correlationId ? { correlation_id: correlation.correlationId } : {}),
      ...(correlation?.requestId ? { request_id: correlation.requestId } : {}),
      ...(w3cTrace?.traceId ? { w3c_trace_id: w3cTrace.traceId } : {}),
      ...options.metadata,
    };

    const metaResult = this.sanitizer.sanitizeMetadata(baseMetadata);
    if (!metaResult.ok) {
      this.recordInternalWarning(`Metadata sanitization failed: ${metaResult.reason}`);
      this.aiMetricsService?.recordLangSmithDroppedEvent('OVERSIZED_OR_INVALID');
      return NOOP_RUN_HANDLE;
    }

    const inputsResult = this.sanitizer.sanitizeInputs(options.inputs);
    if (!inputsResult.ok) {
      this.recordInternalWarning(`Inputs sanitization failed: ${inputsResult.reason}`);
      this.aiMetricsService?.recordLangSmithDroppedEvent('OVERSIZED_OR_INVALID');
      return NOOP_RUN_HANDLE;
    }

    const safeTags = this.sanitizer.sanitizeTags(options.tags);

    this.queue.enqueue({
      type: 'START',
      runId,
      traceId,
      parentRunId: parent?.runId,
      name: options.name,
      runType: options.runType,
      startTimeMs: Date.now(),
      inputs: inputsResult.value,
      metadata: metaResult.value,
      tags: safeTags,
    });

    return this.createHandle(runId, traceId);
  }

  public async runInSpan<T>(
    options: StartAiRunOptions,
    fn: (run: AiRunHandle) => Promise<T>,
  ): Promise<T> {
    if (!this.isEnabled()) {
      return fn(NOOP_RUN_HANDLE);
    }

    const parent =
      options.parentContext === null
        ? null
        : (options.parentContext ?? AiRunContextStore.current());
    const sampled = parent ? parent.sampled : this.shouldSample();
    const runId = generateRunId();
    const traceId = parent?.traceId ?? runId;
    const correlation = CorrelationContext.current();

    const nextCtx: AiRunContext = {
      traceId,
      runId,
      parentRunId: parent?.runId,
      correlationId: correlation?.correlationId ?? parent?.correlationId,
      requestId: correlation?.requestId ?? parent?.requestId,
      executionId: parent?.executionId,
      sampled,
    };

    if (!sampled) {
      return AiRunContextStore.run(nextCtx, () => fn(NOOP_RUN_HANDLE));
    }

    const handle = this.startSpan({ ...options, parentContext: parent }, sampled);
    if (!handle.isRecording) {
      return AiRunContextStore.run(nextCtx, () => fn(NOOP_RUN_HANDLE));
    }

    const activeCtx: AiRunContext = { ...nextCtx, runId: handle.runId, traceId: handle.traceId };
    return AiRunContextStore.run(activeCtx, async () => {
      try {
        return await fn(handle);
      } catch (err: unknown) {
        handle.recordSafeError(err);
        throw err;
      } finally {
        await handle.end();
      }
    });
  }

  public async flush(timeoutMs?: number): Promise<void> {
    const budget = timeoutMs ?? this.config.langsmithFlushTimeoutMs;
    await this.queue.flush(budget);
    if (this.client) {
      await this.raceWithTimeout(this.client.flush(), budget);
    }
  }

  public async shutdown(): Promise<void> {
    if (this.isShutDown) return;
    this.isShutDown = true;
    const budget = this.config.langsmithFlushTimeoutMs;
    try {
      await this.queue.shutdown(budget);
      if (this.client) {
        await this.raceWithTimeout(this.client.flush(), budget);
      }
    } catch (err: unknown) {
      this.recordInternalWarning('LangSmith shutdown flush failed.', err);
    } finally {
      this.activeRuns.clear();
    }
  }

  public async onModuleDestroy(): Promise<void> {
    await this.shutdown();
  }

  private createHandle(runId: string, traceId: string): AiRunHandle {
    let finalized = false;
    let outcome: AiRunOutcome | undefined;
    let safeErrorMessage: string | undefined;
    const extraMetadata: Record<string, AiRunMetadataValue | undefined> = {};
    let outputsCandidate: Record<string, unknown> | undefined;

    return {
      runId,
      traceId,
      isRecording: true,
      setMetadata: (metadata) => {
        if (finalized) return;
        Object.assign(extraMetadata, metadata);
      },
      addTags: () => undefined,
      setInputs: () => undefined,
      setOutputs: (outputs) => {
        if (finalized) return;
        outputsCandidate = { ...outputs };
      },
      setOutcome: (nextOutcome) => {
        if (finalized) return;
        outcome = nextOutcome;
      },
      recordSafeError: (error) => {
        if (finalized) return;
        const sanitized = this.sanitizer.sanitizeError(error);
        if (sanitized.ok) {
          extraMetadata['error_category'] = sanitized.value.errorCategory;
          extraMetadata['error_code'] = sanitized.value.errorCode;
          safeErrorMessage = `${sanitized.value.errorCategory}:${sanitized.value.errorCode}`;
          outcome =
            sanitized.value.errorCategory === 'CANCELLED'
              ? 'CANCELLED'
              : sanitized.value.errorCategory === 'PROVIDER_TIMEOUT'
                ? 'TIMEOUT'
                : 'FAILED';
        } else {
          safeErrorMessage = 'INTERNAL:SANITIZATION_FAILED';
          outcome = 'FAILED';
        }
      },
      end: async () => {
        if (finalized) return;
        finalized = true;
        if (outcome) {
          extraMetadata['outcome'] = outcome;
        }
        const metaResult = this.sanitizer.sanitizeMetadata(extraMetadata);
        const outResult = this.sanitizer.sanitizeOutputs(outputsCandidate);
        if (!metaResult.ok || !outResult.ok) {
          this.recordInternalWarning('Dropped END telemetry due to sanitization failure.');
          this.aiMetricsService?.recordLangSmithDroppedEvent('OVERSIZED_OR_INVALID');
          return;
        }

        this.queue.enqueue({
          type: 'END',
          runId,
          endTimeMs: Date.now(),
          outputs: outResult.value,
          metadata: metaResult.value,
          errorMessage: safeErrorMessage,
        });
      },
    };
  }

  private async deliverEvent(event: TelemetryQueueEvent): Promise<void> {
    if (!this.client) return;
    if (Buffer.byteLength(JSON.stringify(event), 'utf8') > MAX_SERIALIZED_EVENT_BYTES) {
      this.recordInternalWarning('Dropped oversized telemetry event at delivery boundary.');
      return;
    }
    const revalidatedMeta = this.sanitizer.sanitizeMetadata(event.metadata);
    if (!revalidatedMeta.ok) {
      this.recordInternalWarning('Dropped telemetry event failing final metadata revalidation.');
      return;
    }

    if (event.type === 'START') {
      const safeInputs = this.config.langsmithInputsEnabled
        ? (event.inputs as Record<string, unknown> | undefined)
        : undefined;
      const parentRun = event.parentRunId ? this.activeRuns.get(event.parentRunId) : undefined;
      const runTree = parentRun
        ? parentRun.createChild({
            id: event.runId,
            name: event.name,
            run_type: event.runType,
            start_time: event.startTimeMs,
            inputs: safeInputs,
            extra: { metadata: revalidatedMeta.value },
            tags: [...event.tags],
          })
        : new RunTree({
            id: event.runId,
            trace_id: event.traceId,
            name: event.name,
            run_type: event.runType,
            project_name: this.config.langsmithProject,
            client: this.client,
            tracingEnabled: true,
            start_time: event.startTimeMs,
            inputs: safeInputs,
            extra: { metadata: revalidatedMeta.value },
            tags: [...event.tags],
          });

      if (this.activeRuns.size >= MAX_ACTIVE_RUNS_TRACKED) {
        const oldestKey = this.activeRuns.keys().next().value;
        if (oldestKey) {
          this.activeRuns.delete(oldestKey);
        }
      }
      this.activeRuns.set(event.runId, runTree);
      await withRunTree(runTree, () => runTree.postRun());
      return;
    }

    const runTree = this.activeRuns.get(event.runId);
    if (!runTree) return;
    this.activeRuns.delete(event.runId);

    if (Object.keys(revalidatedMeta.value).length > 0) {
      runTree.extra = {
        ...(runTree.extra ?? {}),
        metadata: {
          ...((runTree.extra?.['metadata'] as Record<string, unknown> | undefined) ?? {}),
          ...revalidatedMeta.value,
        },
      };
    }

    const safeOutputs = this.config.langsmithOutputsEnabled
      ? (event.outputs as Record<string, unknown> | undefined)
      : undefined;

    await runTree.end({
      outputs: safeOutputs,
      error: event.errorMessage,
      endTime: event.endTimeMs,
    });
    await runTree.patchRun();
  }

  private shouldSample(): boolean {
    const rate = this.config.langsmithSampleRate;
    if (rate >= 1) return true;
    if (rate <= 0) return false;
    return this.sampleRandom() < rate;
  }

  private async raceWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
    let handle: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        promise,
        new Promise<void>((resolve) => {
          handle = setTimeout(resolve, Math.max(50, timeoutMs));
          if (handle.unref) handle.unref();
        }),
      ]);
    } catch (err: unknown) {
      this.recordInternalWarning('LangSmith client flush failed.', err);
    } finally {
      if (handle) clearTimeout(handle);
    }
  }

  private recordInternalWarning(message: string, error?: unknown): void {
    this.internalErrorCount += 1;
    if (!this.hasLoggedWarning) {
      this.hasLoggedWarning = true;
      const safeDetail = error instanceof Error ? error.name : '';
      this.logger.warn(safeDetail ? `${message} (${safeDetail})` : message);
    }
  }
}
