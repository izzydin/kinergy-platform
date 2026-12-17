import { Test } from '@nestjs/testing';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import {
  AgentRuntimeModule,
  ILangGraphRuntimePort,
  LANGGRAPH_RUNTIME_PORT,
  PrismaLangGraphCheckpointerAdapter,
} from '../index';

describe('PrismaLangGraphCheckpointerAdapter PostgreSQL Integration (AI-13.1.2)', () => {
  let prisma: PrismaService;
  let adapter: PrismaLangGraphCheckpointerAdapter;
  const tenantA = `test-tenant-a-${Date.now()}`;
  const tenantB = `test-tenant-b-${Date.now()}`;

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    adapter = new PrismaLangGraphCheckpointerAdapter(prisma);
  });

  afterAll(async () => {
    await prisma.aiLanggraphCheckpointWrite.deleteMany({
      where: { tenantId: { in: [tenantA, tenantB] } },
    });
    await prisma.aiLanggraphCheckpoint.deleteMany({
      where: { tenantId: { in: [tenantA, tenantB] } },
    });
    await prisma.$disconnect();
  });

  it('verifies PostgreSQL checkpointer health initialization', async () => {
    const health = await adapter.checkHealth();
    expect(health).toEqual({ isHealthy: true, backend: 'postgres' });
  });

  it('persists checkpoints, updates, pending writes, lists history, and resumes after runtime recreation', async () => {
    const CounterState = Annotation.Root({
      count: Annotation<number>({
        reducer: (prev, next) => prev + next,
        default: () => 0,
      }),
      lastLabel: Annotation<string>(),
    });

    const buildGraph = (saver: PrismaLangGraphCheckpointerAdapter) =>
      new StateGraph(CounterState)
        .addNode('step', (state) => ({
          count: 1,
          lastLabel: state.lastLabel,
        }))
        .addEdge(START, 'step')
        .addEdge('step', END)
        .compile({ checkpointer: saver });

    const graph1 = buildGraph(adapter);
    const threadId = `thread-resume-${Date.now()}`;

    const first = await graph1.invoke(
      { count: 0, lastLabel: 'run-1' },
      { configurable: { tenantId: tenantA, thread_id: threadId } },
    );
    expect(first).toEqual({ count: 1, lastLabel: 'run-1' });

    // Create a fresh checkpointer instance to prove durability across restarts
    const freshAdapter = new PrismaLangGraphCheckpointerAdapter(prisma);
    const graph2 = buildGraph(freshAdapter);

    const second = await graph2.invoke(
      { count: 0, lastLabel: 'run-2' },
      { configurable: { tenantId: tenantA, thread_id: threadId } },
    );
    expect(second).toEqual({ count: 2, lastLabel: 'run-2' });

    // Verify multiple checkpoints exist for the same thread via list()
    const history: string[] = [];
    for await (const item of freshAdapter.list({
      configurable: { tenantId: tenantA, thread_id: threadId },
    })) {
      history.push(item.checkpoint.id);
    }
    expect(history.length).toBeGreaterThanOrEqual(2);

    // Verify pending writes persistence, update, and retrieval
    const latestTuple = await freshAdapter.getTuple({
      configurable: { tenantId: tenantA, thread_id: threadId },
    });
    expect(latestTuple).toBeDefined();

    await freshAdapter.putWrites(
      {
        configurable: {
          tenantId: tenantA,
          thread_id: threadId,
          checkpoint_ns: '',
          checkpoint_id: latestTuple!.checkpoint.id,
        },
      },
      [['lastLabel', 'pending-override-1']],
      'task-1',
      'path/0',
    );
    await freshAdapter.putWrites(
      {
        configurable: {
          tenantId: tenantA,
          thread_id: threadId,
          checkpoint_ns: '',
          checkpoint_id: latestTuple!.checkpoint.id,
        },
      },
      [['lastLabel', 'pending-override-2']],
      'task-1',
      'path/0',
    );

    const reloadedWithWrites = await freshAdapter.getTuple({
      configurable: { tenantId: tenantA, thread_id: threadId },
    });
    expect(reloadedWithWrites?.pendingWrites).toEqual([
      ['task-1', 'lastLabel', 'pending-override-2'],
    ]);
  });

  it('survives full NestJS AgentRuntimeModule restart simulation and cleans up resources', async () => {
    const pgConfig = {
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      langgraphEnabled: true,
      langgraphCheckpointerProvider: 'postgres' as const,
    };

    const EchoState = Annotation.Root({
      stepCount: Annotation<number>({
        reducer: (prev, next) => prev + next,
        default: () => 0,
      }),
    });

    const threadId = `thread-nestjs-restart-${Date.now()}`;

    // Boot 1
    const module1 = await Test.createTestingModule({
      imports: [AgentRuntimeModule.register(pgConfig, prisma)],
    }).compile();
    const runtime1 = module1.get<ILangGraphRuntimePort>(LANGGRAPH_RUNTIME_PORT);
    const compiled1 = runtime1.compile((saver) =>
      new StateGraph(EchoState)
        .addNode('inc', () => ({ stepCount: 1 }))
        .addEdge(START, 'inc')
        .addEdge('inc', END)
        .compile({ checkpointer: saver }),
    );
    const res1 = await runtime1.invoke(
      compiled1,
      { stepCount: 0 },
      { tenantId: tenantA, threadId },
    );
    expect(res1).toEqual({ stepCount: 1 });
    await module1.close();

    // Boot 2 (simulated application restart)
    const module2 = await Test.createTestingModule({
      imports: [AgentRuntimeModule.register(pgConfig, prisma)],
    }).compile();
    const runtime2 = module2.get<ILangGraphRuntimePort>(LANGGRAPH_RUNTIME_PORT);
    const compiled2 = runtime2.compile((saver) =>
      new StateGraph(EchoState)
        .addNode('inc', () => ({ stepCount: 1 }))
        .addEdge(START, 'inc')
        .addEdge('inc', END)
        .compile({ checkpointer: saver }),
    );
    const res2 = await runtime2.invoke(
      compiled2,
      { stepCount: 0 },
      { tenantId: tenantA, threadId },
    );
    expect(res2).toEqual({ stepCount: 2 });

    // Reject invocation missing tenantId when postgres checkpointer is active
    await expect(runtime2.invoke(compiled2, { stepCount: 0 }, { threadId })).rejects.toThrow(
      'requires a non-empty tenantId',
    );

    await module2.close();
  });

  it('enforces tenant and thread isolation across getTuple, list, and deleteThreadForTenant', async () => {
    const sharedThreadId = `shared-thread-${Date.now()}`;
    const cpA = {
      v: 4,
      id: '0001-cp-a',
      ts: new Date().toISOString(),
      channel_values: { marker: 'tenant-a' },
      channel_versions: { marker: 1 },
      versions_seen: {},
    };
    const cpB = {
      v: 4,
      id: '0001-cp-b',
      ts: new Date().toISOString(),
      channel_values: { marker: 'tenant-b' },
      channel_versions: { marker: 1 },
      versions_seen: {},
    };

    await adapter.put(
      { configurable: { tenantId: tenantA, thread_id: sharedThreadId } },
      cpA,
      { source: 'input', step: 0, parents: {} },
      {},
    );
    await adapter.put(
      { configurable: { tenantId: tenantB, thread_id: sharedThreadId } },
      cpB,
      { source: 'input', step: 0, parents: {} },
      {},
    );

    const tupleA = await adapter.getTuple({
      configurable: { tenantId: tenantA, thread_id: sharedThreadId },
    });
    const tupleB = await adapter.getTuple({
      configurable: { tenantId: tenantB, thread_id: sharedThreadId },
    });

    expect(tupleA?.checkpoint.channel_values['marker']).toBe('tenant-a');
    expect(tupleB?.checkpoint.channel_values['marker']).toBe('tenant-b');

    // Missing tenantId must throw
    await expect(adapter.getTuple({ configurable: { thread_id: sharedThreadId } })).rejects.toThrow(
      'requires a non-empty tenantId',
    );

    // Deleting tenantA thread must not affect tenantB
    await adapter.deleteThreadForTenant(tenantA, sharedThreadId);
    expect(
      await adapter.getTuple({ configurable: { tenantId: tenantA, thread_id: sharedThreadId } }),
    ).toBeUndefined();
    expect(
      await adapter.getTuple({ configurable: { tenantId: tenantB, thread_id: sharedThreadId } }),
    ).toBeDefined();
  });

  it('handles concurrent checkpoint writes safely across independent threads', async () => {
    const writes = Array.from({ length: 5 }, (_, idx) =>
      adapter.put(
        { configurable: { tenantId: tenantA, thread_id: `concurrent-thread-${idx}` } },
        {
          v: 4,
          id: `0001-cp-${idx}`,
          ts: new Date().toISOString(),
          channel_values: { idx },
          channel_versions: { idx: 1 },
          versions_seen: {},
        },
        { source: 'input', step: idx, parents: {} },
        {},
      ),
    );

    await expect(Promise.all(writes)).resolves.toHaveLength(5);
  });
});
