import { AsyncLocalStorage } from 'async_hooks';
import { randomUUID } from 'crypto';

export const AI_RUN_TRACER_PORT = Symbol('AiRunTracerPort');

export type AiRunType = 'chain' | 'llm' | 'retriever' | 'embedding' | 'tool';

export type AiRunOutcome =
  'SUCCESS' | 'EMPTY' | 'ABSTAINED' | 'PARTIAL_FALLBACK' | 'CANCELLED' | 'TIMEOUT' | 'FAILED';

export type AiRunMetadataValue = string | number | boolean;

export interface AiRunContext {
  readonly traceId: string;
  readonly runId: string;
  readonly parentRunId?: string;
  readonly correlationId?: string;
  readonly requestId?: string;
  readonly executionId?: string;
  readonly threadIdHash?: string;
  readonly sampled: boolean;
}

export interface StartAiRunOptions {
  readonly name: string;
  readonly runType: AiRunType;
  readonly inputs?: Readonly<Record<string, unknown>>;
  readonly metadata?: Readonly<Record<string, AiRunMetadataValue | undefined>>;
  readonly tags?: readonly string[];
  readonly parentContext?: AiRunContext | null;
}

export interface AiRunHandle {
  readonly runId: string;
  readonly traceId: string;
  readonly isRecording: boolean;
  setMetadata(metadata: Readonly<Record<string, AiRunMetadataValue | undefined>>): void;
  addTags(tags: readonly string[]): void;
  setInputs(inputs: Readonly<Record<string, unknown>>): void;
  setOutputs(outputs: Readonly<Record<string, unknown>>): void;
  setOutcome(outcome: AiRunOutcome): void;
  recordSafeError(error: unknown): void;
  end(): Promise<void>;
}

export interface IAiRunTracerPort {
  isEnabled(): boolean;
  getActiveContext(): AiRunContext | null;
  runInSpan<T>(options: StartAiRunOptions, fn: (run: AiRunHandle) => Promise<T>): Promise<T>;
  startSpan(options: StartAiRunOptions): AiRunHandle;
  flush(timeoutMs?: number): Promise<void>;
  shutdown(): Promise<void>;
}

export const NOOP_RUN_HANDLE: AiRunHandle = Object.freeze({
  runId: '00000000-0000-0000-0000-000000000000',
  traceId: '00000000-0000-0000-0000-000000000000',
  isRecording: false,
  setMetadata: () => undefined,
  addTags: () => undefined,
  setInputs: () => undefined,
  setOutputs: () => undefined,
  setOutcome: () => undefined,
  recordSafeError: () => undefined,
  end: async () => undefined,
});

/**
 * AsyncLocalStorage-backed execution context store for Kinergy AI run tracing.
 * Immutable per scope to guarantee isolation across concurrent requests and workers.
 */
export class AiRunContextStore {
  private static readonly storage = new AsyncLocalStorage<AiRunContext>();

  public static run<R>(context: AiRunContext, fn: () => R): R {
    return this.storage.run(Object.freeze({ ...context }), fn);
  }

  public static current(): AiRunContext | null {
    return this.storage.getStore() ?? null;
  }
}

export function generateRunId(): string {
  return randomUUID();
}
