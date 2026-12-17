import { Test } from '@nestjs/testing';
import { DEFAULT_AI_CONFIG, AiConfiguration } from '../../config/ai.config';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AiTracingService } from '../../observability/ai-tracing.service';
import {
  AgentRuntimeModule,
  GraphCancelledException,
  GraphThreadBusyException,
  ILangGraphDefinition,
  ILangGraphExecutionPort,
  INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
  InfrastructureVerificationGraph,
  InfrastructureVerificationInput,
  InfrastructureVerificationOutput,
  InMemoryLangGraphCheckpointerAdapter,
  InvalidGraphLifecycleTransitionException,
  LANGGRAPH_EXECUTION_PORT,
  LangGraphExecutionService,
  LangGraphRegistryService,
  LangGraphRuntimeAdapter,
  TrustedGraphExecutionContext,
} from '../index';

describe('LangGraph Execution Lifecycle, Concurrency, Idempotency & Recovery (AI-13.1.4)', () => {
  const buildConfig = (overrides: Partial<AiConfiguration> = {}): AiConfiguration => ({
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    langgraphEnabled: true,
    langgraphCheckpointerProvider: 'memory',
    langgraphRecursionLimit: 10,
    langgraphExecutionTimeoutMs: 5000,
    ...overrides,
  });

  const baseCtx: TrustedGraphExecutionContext = {
    actorId: 'staff-1',
    tenantId: 'tenant-1',
    roles: ['Receptionist'],
    permissions: ['appointments.create'],
    conversationId: 'conv-1',
    executionId: 'exec-1',
  };

  it('rejects concurrent same-thread execution with GraphThreadBusyException while allowing parallel distinct threads', async () => {
    const slowGraph: ILangGraphDefinition<{ delayMs: number }, { done: boolean }> = {
      graphId: 'test.slow',
      description: 'deterministic slow graph',
      requiresCheckpointer: false,
      buildAndCompile: () => ({
        invoke: async (input) => {
          const ms = (input as { delayMs?: number })?.delayMs ?? 60;
          await new Promise((resolve) => setTimeout(resolve, ms));
          return { done: true };
        },
      }),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [
        AgentRuntimeModule.register(buildConfig(), undefined, [
          slowGraph as unknown as ILangGraphDefinition<unknown, unknown>,
        ]),
      ],
    }).compile();

    const exec = moduleRef.get<ILangGraphExecutionPort>(LANGGRAPH_EXECUTION_PORT);

    const firstPromise = exec.execute({
      graphId: 'test.slow',
      threadId: 'thread-busy-1',
      trustedContext: { ...baseCtx, executionId: 'exec-a' },
      input: { delayMs: 80 },
    });

    // Same thread while in flight -> GraphThreadBusyException
    await expect(
      exec.execute({
        graphId: 'test.slow',
        threadId: 'thread-busy-1',
        trustedContext: { ...baseCtx, executionId: 'exec-b' },
        input: { delayMs: 10 },
      }),
    ).rejects.toThrow(GraphThreadBusyException);

    // Different thread in parallel -> succeeds
    const otherThreadResult = await exec.execute({
      graphId: 'test.slow',
      threadId: 'thread-other-2',
      trustedContext: { ...baseCtx, executionId: 'exec-c' },
      input: { delayMs: 10 },
    });
    expect(otherThreadResult.status).toBe('COMPLETED');

    await expect(firstPromise).resolves.toMatchObject({ status: 'COMPLETED' });
    await moduleRef.close();
  });

  it('deduplicates repeated executionId submissions deterministically without re-invoking graph', async () => {
    let invokeCount = 0;
    const countingGraph: ILangGraphDefinition<{ v: string }, { count: number }> = {
      graphId: 'test.counting',
      description: 'counting graph',
      requiresCheckpointer: false,
      buildAndCompile: () => ({
        invoke: async () => {
          invokeCount += 1;
          return { count: invokeCount };
        },
      }),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [
        AgentRuntimeModule.register(buildConfig(), undefined, [
          countingGraph as unknown as ILangGraphDefinition<unknown, unknown>,
        ]),
      ],
    }).compile();

    const exec = moduleRef.get<ILangGraphExecutionPort>(LANGGRAPH_EXECUTION_PORT);

    const first = await exec.execute({
      graphId: 'test.counting',
      threadId: 'thread-idem-1',
      trustedContext: { ...baseCtx, executionId: 'exec-dup-1' },
      input: { v: 'x' },
    });
    expect(first.deduplicated).toBeUndefined();
    expect(first.output).toEqual({ count: 1 });

    const duplicate = await exec.execute({
      graphId: 'test.counting',
      threadId: 'thread-idem-1',
      trustedContext: { ...baseCtx, executionId: 'exec-dup-1' },
      input: { v: 'x' },
    });
    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.output).toEqual({ count: 1 });
    expect(invokeCount).toBe(1);

    await moduleRef.close();
  });

  it('rejects invalid lifecycle transitions: resuming non-interrupted thread or sending new input to interrupted thread', async () => {
    const verificationGraph = new InfrastructureVerificationGraph();
    const moduleRef = await Test.createTestingModule({
      imports: [
        AgentRuntimeModule.register(buildConfig(), undefined, [
          verificationGraph as unknown as ILangGraphDefinition<unknown, unknown>,
        ]),
      ],
    }).compile();

    const exec = moduleRef.get<ILangGraphExecutionPort>(LANGGRAPH_EXECUTION_PORT);

    // 1. Cannot resume a thread with no checkpoint
    await expect(
      exec.execute({
        graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
        threadId: 'thread-never-started',
        trustedContext: { ...baseCtx, executionId: 'exec-res-0' },
        resumePayload: { approved: true },
      }),
    ).rejects.toThrow(InvalidGraphLifecycleTransitionException);

    // 2. Interrupt the thread
    const interrupted = await exec.execute<
      InfrastructureVerificationInput,
      InfrastructureVerificationOutput
    >({
      graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
      threadId: 'thread-transition-1',
      trustedContext: { ...baseCtx, executionId: 'exec-int-1' },
      input: { payload: 'p1', simulateInterrupt: true },
    });
    expect(interrupted.lifecycleStatus).toBe('INTERRUPTED');

    // 3. Cannot send new input while thread is INTERRUPTED
    await expect(
      exec.execute<InfrastructureVerificationInput, InfrastructureVerificationOutput>({
        graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
        threadId: 'thread-transition-1',
        trustedContext: { ...baseCtx, executionId: 'exec-bypass-1' },
        input: { payload: 'p2' },
      }),
    ).rejects.toThrow(InvalidGraphLifecycleTransitionException);

    // 4. Valid resume transitions to COMPLETED
    const resumed = await exec.execute<
      InfrastructureVerificationInput,
      InfrastructureVerificationOutput
    >({
      graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
      threadId: 'thread-transition-1',
      trustedContext: { ...baseCtx, executionId: 'exec-res-1' },
      resumePayload: { approved: true },
    });
    expect(resumed.lifecycleStatus).toBe('COMPLETED');

    // 5. Duplicate resume with same executionId returns deduplicated result; new executionId on completed thread fails transition
    const dupResume = await exec.execute({
      graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
      threadId: 'thread-transition-1',
      trustedContext: { ...baseCtx, executionId: 'exec-res-1' },
      resumePayload: { approved: true },
    });
    expect(dupResume.deduplicated).toBe(true);

    await expect(
      exec.execute({
        graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
        threadId: 'thread-transition-1',
        trustedContext: { ...baseCtx, executionId: 'exec-res-2' },
        resumePayload: { approved: true },
      }),
    ).rejects.toThrow(InvalidGraphLifecycleTransitionException);

    await moduleRef.close();
  });

  it('aborts active executions on module shutdown (OnModuleDestroy) and records AI-11 observability metrics/traces', async () => {
    const metricsService = new AiMetricsService(undefined, { enabled: true });
    const tracingService = new AiTracingService(undefined, { enabled: true });
    const startMetricSpy = jest.spyOn(metricsService, 'recordRequestStarted');
    const completeMetricSpy = jest.spyOn(metricsService, 'recordRequestCompleted');
    const failMetricSpy = jest.spyOn(metricsService, 'recordRequestFailed');
    const spanSpy = jest.spyOn(tracingService, 'startSpan');

    const abortableGraph: ILangGraphDefinition<{ waitMs: number }, { ok: boolean }> = {
      graphId: 'test.abortable',
      description: 'abortable',
      requiresCheckpointer: false,
      buildAndCompile: () => ({
        invoke: (_input, config) =>
          new Promise((resolve, reject) => {
            const signal = config?.['signal'] as AbortSignal | undefined;
            const timer = setTimeout(() => resolve({ ok: true }), 5000);
            signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
              },
              { once: true },
            );
          }),
      }),
    };

    const quickGraph: ILangGraphDefinition<Record<string, unknown>, { ok: boolean }> = {
      graphId: 'test.quick',
      description: 'quick',
      requiresCheckpointer: false,
      buildAndCompile: () => ({
        invoke: async () => ({ ok: true }),
      }),
    };

    const config = buildConfig();
    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
    const runtime = new LangGraphRuntimeAdapter(config, checkpointer);
    const registry = new LangGraphRegistryService(checkpointer, [
      abortableGraph as unknown as ILangGraphDefinition<unknown, unknown>,
      quickGraph as unknown as ILangGraphDefinition<unknown, unknown>,
    ]);
    const execService = new LangGraphExecutionService(
      config,
      runtime,
      registry,
      tracingService,
      metricsService,
    );
    expect(registry.has('test.quick')).toBe(true);

    // Quick execution records start, complete, and span
    await execService.execute({
      graphId: 'test.quick',
      threadId: 'thread-obs-1',
      trustedContext: { ...baseCtx, executionId: 'exec-obs-1' },
      input: {},
    });
    expect(startMetricSpy).toHaveBeenCalled();
    expect(completeMetricSpy).toHaveBeenCalled();
    expect(spanSpy).toHaveBeenCalled();

    // Start in-flight execution, then trigger module shutdown
    const inFlight = execService.execute({
      graphId: 'test.abortable',
      threadId: 'thread-shutdown-1',
      trustedContext: { ...baseCtx, executionId: 'exec-shutdown-1' },
      input: { waitMs: 5000 },
    });

    execService.onModuleDestroy();
    await expect(inFlight).rejects.toThrow(GraphCancelledException);
    expect(failMetricSpy).toHaveBeenCalled();
  });
});
