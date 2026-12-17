import { Test } from '@nestjs/testing';
import { DEFAULT_AI_CONFIG, AiConfiguration } from '../../config/ai.config';
import {
  AgentRuntimeModule,
  GraphCancelledException,
  GraphCheckpointException,
  GraphCompilationException,
  GraphConstructionException,
  GraphDuplicateRegistrationException,
  GraphExecutionException,
  GraphNotFoundException,
  GraphTimeoutException,
  ILangGraphDefinition,
  ILangGraphExecutionPort,
  INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
  InfrastructureVerificationGraph,
  InfrastructureVerificationInput,
  InfrastructureVerificationOutput,
  InMemoryLangGraphCheckpointerAdapter,
  InvalidGraphExecutionConfigException,
  LANGGRAPH_EXECUTION_PORT,
  LangGraphExecutionService,
  LangGraphRegistryService,
  TrustedGraphExecutionContext,
} from '../index';

describe('LangGraphRegistryService & LangGraphExecutionService (AI-13.1.3)', () => {
  const buildConfig = (overrides: Partial<AiConfiguration> = {}): AiConfiguration => ({
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    langgraphEnabled: true,
    langgraphCheckpointerProvider: 'memory',
    langgraphRecursionLimit: 10,
    langgraphExecutionTimeoutMs: 5000,
    ...overrides,
  });

  const trustedContext: TrustedGraphExecutionContext = {
    actorId: 'staff-receptionist-1',
    tenantId: 'tenant-kinergy-main',
    facilityId: null,
    roles: ['Receptionist'],
    permissions: ['appointments.create', 'appointments.read'],
    conversationId: 'conv-123',
    executionId: 'exec-456',
    correlationId: 'corr-789',
  };

  it('registers, compiles once, and executes InfrastructureVerificationGraph via NestJS DI', async () => {
    const verificationGraph = new InfrastructureVerificationGraph();
    const compileSpy = jest.spyOn(verificationGraph, 'buildAndCompile');

    const moduleRef = await Test.createTestingModule({
      imports: [
        AgentRuntimeModule.register(buildConfig(), undefined, [
          verificationGraph as unknown as ILangGraphDefinition<unknown, unknown>,
        ]),
      ],
    }).compile();

    const executionPort = moduleRef.get<ILangGraphExecutionPort>(LANGGRAPH_EXECUTION_PORT);
    expect(executionPort.isEnabled()).toBe(true);
    expect(executionPort.listRegisteredGraphIds()).toEqual([INFRASTRUCTURE_VERIFICATION_GRAPH_ID]);

    const first = await executionPort.execute<
      InfrastructureVerificationInput,
      InfrastructureVerificationOutput
    >({
      graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
      threadId: 'thread-exec-1',
      trustedContext,
      input: { payload: 'ping-1' },
    });

    expect(first.status).toBe('COMPLETED');
    expect(first.output).toMatchObject({
      payload: 'processed:ping-1',
      trace: ['entry', 'process', 'exit'],
      observedTenantId: 'tenant-kinergy-main',
      observedActorId: 'staff-receptionist-1',
      observedExecutionId: 'exec-456',
    });

    // Second execution reuses compiled graph (buildAndCompile called only once at registration)
    await executionPort.execute<InfrastructureVerificationInput, InfrastructureVerificationOutput>({
      graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
      threadId: 'thread-exec-1',
      trustedContext: { ...trustedContext, executionId: 'exec-457' },
      input: { payload: 'ping-2' },
    });
    expect(compileSpy).toHaveBeenCalledTimes(1);

    const state = await executionPort.getState<InfrastructureVerificationOutput>({
      graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
      threadId: 'thread-exec-1',
      trustedContext,
    });
    expect(state).not.toBeNull();
    expect(state?.values.observedExecutionId).toBe('exec-457');
    expect(state?.isInterrupted).toBe(false);

    await moduleRef.close();
  });

  it('supports LangGraph interrupt() and Command({ resume }) continuation with checkpoint state', async () => {
    const verificationGraph = new InfrastructureVerificationGraph();
    const moduleRef = await Test.createTestingModule({
      imports: [
        AgentRuntimeModule.register(buildConfig(), undefined, [
          verificationGraph as unknown as ILangGraphDefinition<unknown, unknown>,
        ]),
      ],
    }).compile();

    const executionPort = moduleRef.get<ILangGraphExecutionPort>(LANGGRAPH_EXECUTION_PORT);

    const paused = await executionPort.execute<
      InfrastructureVerificationInput,
      InfrastructureVerificationOutput
    >({
      graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
      threadId: 'thread-interrupt-1',
      trustedContext,
      input: { payload: 'needs-approval', simulateInterrupt: true },
    });

    expect(paused.status).toBe('INTERRUPTED');
    expect(paused.interrupts).toEqual([
      { kind: 'INFRASTRUCTURE_CHECK', payload: 'needs-approval' },
    ]);

    const interruptedState = await executionPort.getState<InfrastructureVerificationOutput>({
      graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
      threadId: 'thread-interrupt-1',
      trustedContext,
    });
    expect(interruptedState?.isInterrupted).toBe(true);

    const resumed = await executionPort.execute<
      InfrastructureVerificationInput,
      InfrastructureVerificationOutput
    >({
      graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
      threadId: 'thread-interrupt-1',
      trustedContext: { ...trustedContext, executionId: 'exec-resume-1' },
      resumePayload: { approved: true },
    });

    expect(resumed.status).toBe('COMPLETED');
    expect(resumed.executionId).toBe('exec-resume-1');
    expect(resumed.output).toMatchObject({
      payload: 'processed:needs-approval',
      resumedValue: { approved: true },
      observedExecutionId: 'exec-456',
    });

    await moduleRef.close();
  });

  it('rejects duplicate registration, missing graphs, and construction/compilation failures', () => {
    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
    const registry = new LangGraphRegistryService(checkpointer);

    const def = new InfrastructureVerificationGraph();
    registry.register(def);

    expect(() => registry.register(def)).toThrow(GraphDuplicateRegistrationException);
    expect(() => registry.getCompiled('nonexistent')).toThrow(GraphNotFoundException);

    expect(() =>
      registry.register({
        graphId: 'broken.construct',
        description: 'broken',
        buildAndCompile: () => {
          throw new Error('node wiring failure');
        },
      }),
    ).toThrow(GraphConstructionException);

    expect(() =>
      registry.register({
        graphId: 'broken.compile',
        description: 'broken compile',
        buildAndCompile: () => ({}) as never,
      }),
    ).toThrow(GraphCompilationException);
  });

  it('classifies invalid config, cancellation, timeout, checkpoint, and runtime execution errors', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AgentRuntimeModule.register(buildConfig())],
    }).compile();

    const registry = moduleRef.get(LangGraphRegistryService);
    const execService = moduleRef.get(LangGraphExecutionService);

    // Invalid config
    await expect(
      execService.execute({
        graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
        threadId: 't1',
        trustedContext: { ...trustedContext, tenantId: '' },
        input: {},
      }),
    ).rejects.toThrow(InvalidGraphExecutionConfigException);

    // Register synthetic failing graphs for error classification
    registry.register({
      graphId: 'fail.timeout',
      description: 'timeout',
      requiresCheckpointer: false,
      buildAndCompile: () => ({
        invoke: async () => {
          const err = new Error('LangGraph execution exceeded timeout of 10ms');
          err.name = 'AbortError';
          throw err;
        },
      }),
    });

    registry.register({
      graphId: 'fail.checkpoint',
      description: 'checkpoint',
      requiresCheckpointer: false,
      buildAndCompile: () => ({
        invoke: async () => {
          throw new Error('ECONNREFUSED checkpoint store');
        },
      }),
    });

    registry.register({
      graphId: 'fail.runtime',
      description: 'runtime',
      requiresCheckpointer: false,
      buildAndCompile: () => ({
        invoke: async () => {
          throw new Error('unexpected node crash');
        },
      }),
    });

    await expect(
      execService.execute({
        graphId: 'fail.timeout',
        threadId: 't1',
        trustedContext,
        input: {},
      }),
    ).rejects.toThrow(GraphTimeoutException);

    await expect(
      execService.execute({
        graphId: 'fail.checkpoint',
        threadId: 't1',
        trustedContext,
        input: {},
      }),
    ).rejects.toThrow(GraphCheckpointException);

    await expect(
      execService.execute({
        graphId: 'fail.runtime',
        threadId: 't1',
        trustedContext,
        input: {},
      }),
    ).rejects.toThrow(GraphExecutionException);

    const controller = new AbortController();
    controller.abort();
    await expect(
      execService.execute({
        graphId: 'fail.runtime',
        threadId: 't1',
        trustedContext,
        input: {},
        signal: controller.signal,
      }),
    ).rejects.toThrow(GraphCancelledException);

    await moduleRef.close();
  });
});
