import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import {
  AI_RUN_TRACER_PORT,
  AiRunContext,
  AiRunContextStore,
  IAiRunTracerPort,
  NOOP_RUN_HANDLE,
} from '../ai-run-tracer.port';
import { NoopRunTracerAdapter } from '../noop-run-tracer.adapter';

describe('AI-15.3.2 Tracing Contracts, NoopRunTracerAdapter, and DI', () => {
  it('resolves AI_RUN_TRACER_PORT to NoopRunTracerAdapter by default in NestJS DI', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        NoopRunTracerAdapter,
        {
          provide: AI_RUN_TRACER_PORT,
          useExisting: NoopRunTracerAdapter,
        },
      ],
    }).compile();

    const tracer = moduleRef.get<IAiRunTracerPort>(AI_RUN_TRACER_PORT);
    expect(tracer).toBeInstanceOf(NoopRunTracerAdapter);
    expect(tracer.isEnabled()).toBe(false);
    expect(tracer.getActiveContext()).toBeNull();

    await moduleRef.close();
  });

  it('executes nested runInSpan calls with NOOP_RUN_HANDLE and preserves return values and errors', async () => {
    const tracer = new NoopRunTracerAdapter();

    const result = await tracer.runInSpan(
      { name: 'rag.query', runType: 'chain' },
      async (rootHandle) => {
        expect(rootHandle).toBe(NOOP_RUN_HANDLE);
        expect(rootHandle.isRecording).toBe(false);
        rootHandle.setMetadata({ operation: 'rag.query' });
        rootHandle.addTags(['env:test']);
        rootHandle.setOutcome('SUCCESS');

        const childResult = await tracer.runInSpan(
          { name: 'ollama.generate', runType: 'llm' },
          async (childHandle) => {
            expect(childHandle).toBe(NOOP_RUN_HANDLE);
            await childHandle.end();
            return 'generated';
          },
        );

        await rootHandle.end();
        return childResult;
      },
    );

    expect(result).toBe('generated');

    await expect(
      tracer.runInSpan({ name: 'rag.fail', runType: 'chain' }, async (handle) => {
        handle.recordSafeError(new Error('boom'));
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    await expect(tracer.flush(100)).resolves.toBeUndefined();
    await expect(tracer.shutdown()).resolves.toBeUndefined();
  });

  it('isolates AiRunContextStore across concurrent Promise.all executions', async () => {
    const ctxA: AiRunContext = {
      traceId: 'trace-a',
      runId: 'run-a',
      correlationId: 'corr-a',
      sampled: true,
    };
    const ctxB: AiRunContext = {
      traceId: 'trace-b',
      runId: 'run-b',
      correlationId: 'corr-b',
      sampled: true,
    };

    const [obsA, obsB] = await Promise.all([
      AiRunContextStore.run(ctxA, async () => {
        await new Promise((r) => setTimeout(r, 15));
        return AiRunContextStore.current();
      }),
      AiRunContextStore.run(ctxB, async () => {
        await new Promise((r) => setTimeout(r, 5));
        return AiRunContextStore.current();
      }),
    ]);

    expect(obsA?.traceId).toBe('trace-a');
    expect(obsA?.correlationId).toBe('corr-a');
    expect(obsB?.traceId).toBe('trace-b');
    expect(obsB?.correlationId).toBe('corr-b');
    expect(AiRunContextStore.current()).toBeNull();
  });
});
