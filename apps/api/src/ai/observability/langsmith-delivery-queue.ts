import { AiRunMetadataValue, AiRunType } from './ai-run-tracer.port';

export const DEFAULT_MAX_QUEUE_SIZE = 500;
export const DEFAULT_MAX_QUEUE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_FLUSH_TIMEOUT_MS = 2000;
export const DEFAULT_DELIVERY_MAX_RETRIES = 1;
export const DEFAULT_DRAIN_INTERVAL_MS = 25;
export const DEFAULT_DRAIN_BATCH_SIZE = 20;

export type TelemetryQueueEvent =
  | {
      readonly type: 'START';
      readonly runId: string;
      readonly traceId: string;
      readonly parentRunId?: string;
      readonly name: string;
      readonly runType: AiRunType;
      readonly startTimeMs: number;
      readonly inputs?: Readonly<Record<string, unknown>>;
      readonly metadata: Readonly<Record<string, AiRunMetadataValue>>;
      readonly tags: readonly string[];
    }
  | {
      readonly type: 'END';
      readonly runId: string;
      readonly endTimeMs: number;
      readonly outputs?: Readonly<Record<string, unknown>>;
      readonly metadata?: Readonly<Record<string, AiRunMetadataValue>>;
      readonly errorMessage?: string;
    };

export type LangSmithDropReason =
  'QUEUE_FULL' | 'QUEUE_BYTES_FULL' | 'SHUTTING_DOWN' | 'SERIALIZATION_ERROR';

export interface LangSmithDeliveryQueueOptions {
  readonly maxQueueSize?: number;
  readonly maxQueueBytes?: number;
  readonly maxRetries?: number;
  readonly drainIntervalMs?: number;
  readonly drainBatchSize?: number;
  readonly onDrop?: (reason: LangSmithDropReason) => void;
  readonly onDeliveryError?: (error: unknown, event: TelemetryQueueEvent) => void;
  readonly onDeliverySuccess?: (event: TelemetryQueueEvent, durationMs: number) => void;
  readonly onRetry?: (attempt: number, event: TelemetryQueueEvent) => void;
  readonly onQueueStateChange?: (state: {
    readonly depth: number;
    readonly queuedBytes: number;
  }) => void;
}

export type TelemetryEventDeliverer = (event: TelemetryQueueEvent) => Promise<void>;

/**
 * Bounded, non-blocking, in-process FIFO telemetry delivery queue.
 * - enqueue() is strictly synchronous with zero network I/O.
 * - Drops new events on overflow (never blocks callers or grows unbounded).
 * - Preserves START -> END ordering and isolates individual delivery failures.
 * - Supports bounded shutdown draining without leaving referenced timers.
 */
interface QueuedEntry {
  readonly event: TelemetryQueueEvent;
  readonly byteSize: number;
}

export class LangSmithDeliveryQueue {
  private readonly queue: QueuedEntry[] = [];
  private readonly maxQueueSize: number;
  private readonly maxQueueBytes: number;
  private readonly maxRetries: number;
  private readonly drainIntervalMs: number;
  private readonly drainBatchSize: number;
  private readonly onDrop?: (reason: LangSmithDropReason) => void;
  private readonly onDeliveryError?: (error: unknown, event: TelemetryQueueEvent) => void;
  private readonly onDeliverySuccess?: (event: TelemetryQueueEvent, durationMs: number) => void;
  private readonly onRetry?: (attempt: number, event: TelemetryQueueEvent) => void;
  private readonly onQueueStateChange?: (state: {
    readonly depth: number;
    readonly queuedBytes: number;
  }) => void;

  private timer: NodeJS.Timeout | null = null;
  private isDraining = false;
  private isShuttingDown = false;
  private queuedBytes = 0;
  private droppedCount = 0;
  private deliveredCount = 0;
  private failedCount = 0;

  constructor(
    private readonly deliverer: TelemetryEventDeliverer,
    options: LangSmithDeliveryQueueOptions = {},
  ) {
    this.maxQueueSize = Math.max(1, options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE);
    this.maxQueueBytes = Math.max(256, options.maxQueueBytes ?? DEFAULT_MAX_QUEUE_BYTES);
    this.maxRetries = Math.max(0, Math.min(2, options.maxRetries ?? DEFAULT_DELIVERY_MAX_RETRIES));
    this.drainIntervalMs = Math.max(5, options.drainIntervalMs ?? DEFAULT_DRAIN_INTERVAL_MS);
    this.drainBatchSize = Math.max(1, options.drainBatchSize ?? DEFAULT_DRAIN_BATCH_SIZE);
    this.onDrop = options.onDrop;
    this.onDeliveryError = options.onDeliveryError;
    this.onDeliverySuccess = options.onDeliverySuccess;
    this.onRetry = options.onRetry;
    this.onQueueStateChange = options.onQueueStateChange;
    this.emitQueueState();
  }

  public enqueue(event: TelemetryQueueEvent): boolean {
    if (this.isShuttingDown) {
      this.droppedCount += 1;
      this.safeCallback(() => this.onDrop?.('SHUTTING_DOWN'));
      return false;
    }

    if (this.queue.length >= this.maxQueueSize) {
      this.droppedCount += 1;
      this.safeCallback(() => this.onDrop?.('QUEUE_FULL'));
      return false;
    }

    let byteSize: number;
    let frozenEvent: TelemetryQueueEvent;
    try {
      frozenEvent =
        event.type === 'START'
          ? Object.freeze({
              ...event,
              metadata: Object.freeze({ ...event.metadata }),
              tags: Object.freeze([...event.tags]),
            })
          : Object.freeze({
              ...event,
              ...(event.metadata ? { metadata: Object.freeze({ ...event.metadata }) } : {}),
            });
      byteSize = Buffer.byteLength(JSON.stringify(frozenEvent), 'utf8');
    } catch {
      this.droppedCount += 1;
      this.safeCallback(() => this.onDrop?.('SERIALIZATION_ERROR'));
      return false;
    }

    if (this.queuedBytes + byteSize > this.maxQueueBytes) {
      this.droppedCount += 1;
      this.safeCallback(() => this.onDrop?.('QUEUE_BYTES_FULL'));
      return false;
    }

    this.queue.push({ event: frozenEvent, byteSize });
    this.queuedBytes += byteSize;
    this.emitQueueState();
    this.scheduleDrain();
    return true;
  }

  public getDepth(): number {
    return this.queue.length;
  }

  public getStats(): {
    readonly depth: number;
    readonly queuedBytes: number;
    readonly droppedCount: number;
    readonly deliveredCount: number;
    readonly failedCount: number;
  } {
    return {
      depth: this.queue.length,
      queuedBytes: this.queuedBytes,
      droppedCount: this.droppedCount,
      deliveredCount: this.deliveredCount,
      failedCount: this.failedCount,
    };
  }

  public async flush(timeoutMs = DEFAULT_FLUSH_TIMEOUT_MS): Promise<void> {
    const budgetMs = Math.max(50, timeoutMs);
    const deadline = Date.now() + budgetMs;

    const drainUntilDone = async (): Promise<void> => {
      while ((this.queue.length > 0 || this.isDraining) && Date.now() < deadline) {
        if (!this.isDraining && this.queue.length > 0) {
          await this.drainBatch();
        } else {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
    };

    let timeoutHandle: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        drainUntilDone(),
        new Promise<void>((resolve) => {
          timeoutHandle = setTimeout(resolve, budgetMs);
          if (timeoutHandle.unref) {
            timeoutHandle.unref();
          }
        }),
      ]);
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  public async shutdown(timeoutMs = DEFAULT_FLUSH_TIMEOUT_MS): Promise<void> {
    this.isShuttingDown = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.flush(timeoutMs);
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.emitQueueState();
  }

  private scheduleDrain(): void {
    if (this.timer || this.isShuttingDown) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.drainBatch().finally(() => {
        if (this.queue.length > 0 && !this.isShuttingDown) {
          this.scheduleDrain();
        }
      });
    }, this.drainIntervalMs);
    if (this.timer.unref) {
      this.timer.unref();
    }
  }

  private async drainBatch(): Promise<void> {
    if (this.isDraining || this.queue.length === 0) {
      return;
    }
    this.isDraining = true;
    try {
      let processed = 0;
      while (processed < this.drainBatchSize && this.queue.length > 0) {
        const entry = this.queue.shift()!;
        this.queuedBytes = Math.max(0, this.queuedBytes - entry.byteSize);
        this.emitQueueState();
        processed += 1;
        await this.deliverWithRetry(entry.event);
      }
    } finally {
      this.isDraining = false;
    }
  }

  private async deliverWithRetry(event: TelemetryQueueEvent): Promise<void> {
    const started = performance.now();
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        await this.deliverer(event);
        this.deliveredCount += 1;
        this.safeCallback(() => this.onDeliverySuccess?.(event, performance.now() - started));
        return;
      } catch (err: unknown) {
        if (attempt < this.maxRetries && !this.isShuttingDown) {
          this.safeCallback(() => this.onRetry?.(attempt + 1, event));
          await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
          continue;
        }
        this.failedCount += 1;
        this.safeCallback(() => this.onDeliveryError?.(err, event));
        return;
      }
    }
  }

  private emitQueueState(): void {
    this.safeCallback(() =>
      this.onQueueStateChange?.({
        depth: this.queue.length,
        queuedBytes: this.queuedBytes,
      }),
    );
  }

  private safeCallback(fn: () => void): void {
    try {
      fn();
    } catch {
      // Telemetry callbacks must never disrupt queue delivery or shutdown.
    }
  }
}
