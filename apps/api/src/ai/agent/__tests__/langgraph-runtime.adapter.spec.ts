import { Test } from '@nestjs/testing';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { AiConfiguration, DEFAULT_AI_CONFIG } from '../../config/ai.config';
import {
  AgentRuntimeModule,
  ILangGraphRuntimePort,
  InMemoryLangGraphCheckpointerAdapter,
  LANGGRAPH_CHECKPOINTER_PROVIDER,
  LANGGRAPH_RUNTIME_PORT,
  LangGraphRuntimeAdapter,
} from '../index';

describe('LangGraphRuntimeAdapter & AgentRuntimeModule (AI-13.1.1)', () => {
  const buildConfig = (overrides: Partial<AiConfiguration> = {}): AiConfiguration => ({
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    langgraphEnabled: true,
    langgraphRecursionLimit: 10,
    langgraphExecutionTimeoutMs: 5000,
    ...overrides,
  });

  it('resolves singleton LangGraphRuntimeAdapter and checkpointer via NestJS DI', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AgentRuntimeModule.register(buildConfig())],
    }).compile();

    const runtimeA = moduleRef.get<ILangGraphRuntimePort>(LANGGRAPH_RUNTIME_PORT);
    const runtimeB = moduleRef.get<LangGraphRuntimeAdapter>(LangGraphRuntimeAdapter);
    const checkpointer = moduleRef.get<InMemoryLangGraphCheckpointerAdapter>(
      LANGGRAPH_CHECKPOINTER_PROVIDER,
    );

    expect(runtimeA).toBe(runtimeB);
    expect(runtimeA).toBeInstanceOf(LangGraphRuntimeAdapter);
    expect(checkpointer).toBeInstanceOf(InMemoryLangGraphCheckpointerAdapter);
    expect(runtimeA.isEnabled()).toBe(true);

    const health = await runtimeA.checkHealth();
    expect(health).toEqual({
      isEnabled: true,
      isHealthy: true,
      checkpointerBackend: 'memory',
      recursionLimit: 10,
      executionTimeoutMs: 5000,
    });

    await moduleRef.close();
  });

  it('compiles and invokes a minimal infrastructure smoke graph with thread checkpointing', async () => {
    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
    const runtime = new LangGraphRuntimeAdapter(buildConfig(), checkpointer);

    const SmokeState = Annotation.Root({
      message: Annotation<string>(),
      visits: Annotation<number>({
        reducer: (prev, next) => prev + next,
        default: () => 0,
      }),
    });

    const compiled = runtime.compile((saver) =>
      new StateGraph(SmokeState)
        .addNode('echo', (state) => ({
          message: `ack:${state.message}`,
          visits: 1,
        }))
        .addEdge(START, 'echo')
        .addEdge('echo', END)
        .compile({ checkpointer: saver }),
    );

    const first = await runtime.invoke(
      compiled,
      { message: 'hello', visits: 0 },
      { threadId: 'thread-smoke-1' },
    );
    expect(first).toEqual({ message: 'ack:hello', visits: 1 });

    const second = await runtime.invoke(
      compiled,
      { message: 'again', visits: 0 },
      { threadId: 'thread-smoke-1' },
    );
    expect(second).toEqual({ message: 'ack:again', visits: 2 });
  });

  it('rejects graph invocation when AI_LANGGRAPH_ENABLED is false', async () => {
    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
    const runtime = new LangGraphRuntimeAdapter(
      buildConfig({ langgraphEnabled: false }),
      checkpointer,
    );

    expect(runtime.isEnabled()).toBe(false);
    await expect(
      runtime.invoke({ invoke: jest.fn() }, { message: 'hello' }, { threadId: 'thread-disabled' }),
    ).rejects.toThrow('LangGraph runtime is disabled');
  });

  it('rejects graph invocation with an empty threadId', async () => {
    const checkpointer = new InMemoryLangGraphCheckpointerAdapter();
    const runtime = new LangGraphRuntimeAdapter(buildConfig(), checkpointer);

    await expect(
      runtime.invoke({ invoke: jest.fn() }, { message: 'hello' }, { threadId: '   ' }),
    ).rejects.toThrow('non-empty threadId');
  });
});
