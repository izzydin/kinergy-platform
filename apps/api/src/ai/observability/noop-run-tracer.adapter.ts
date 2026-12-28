import { Injectable } from '@nestjs/common';
import {
  AiRunContext,
  AiRunContextStore,
  AiRunHandle,
  IAiRunTracerPort,
  NOOP_RUN_HANDLE,
  StartAiRunOptions,
} from './ai-run-tracer.port';

/**
 * Default no-op implementation of IAiRunTracerPort when LangSmith is disabled.
 * Performs zero network I/O, zero SDK allocation, and preserves business execution semantics.
 */
@Injectable()
export class NoopRunTracerAdapter implements IAiRunTracerPort {
  public isEnabled(): boolean {
    return false;
  }

  public getActiveContext(): AiRunContext | null {
    return AiRunContextStore.current();
  }

  public async runInSpan<T>(
    _options: StartAiRunOptions,
    fn: (run: AiRunHandle) => Promise<T>,
  ): Promise<T> {
    return fn(NOOP_RUN_HANDLE);
  }

  public startSpan(_options: StartAiRunOptions): AiRunHandle {
    return NOOP_RUN_HANDLE;
  }

  public async flush(_timeoutMs?: number): Promise<void> {
    return undefined;
  }

  public async shutdown(): Promise<void> {
    return undefined;
  }
}
