import { randomUUID } from 'crypto';
import { Annotation, Command, END, START, StateGraph, interrupt } from '@langchain/langgraph';
import {
  LLMProviderUnavailableException,
  ModelNotFoundException,
  ProviderTimeoutException,
} from '@kinergy-platform/core';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import { OllamaChatToolLLMAdapter } from '../../adapters/llm/ollama-chat-tool-llm.adapter';
import { LangGraphRuntimeAdapter } from '../adapters/langgraph-runtime.adapter';
import { PrismaLangGraphCheckpointerAdapter } from '../adapters/prisma-langgraph-checkpointer.adapter';

const SmokeState = Annotation.Root({
  step: Annotation<string>(),
  approved: Annotation<boolean>(),
});

describe('R3.2 — Real Infrastructure Connectivity & Baseline Instrumentation', () => {
  let prisma: PrismaService;
  const createdThreadIds: string[] = [];
  const tenantId = 'tenant-kinergy-main';

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
  });

  afterAll(async () => {
    if (createdThreadIds.length > 0) {
      await prisma.aiLanggraphCheckpointWrite.deleteMany({
        where: { tenantId, threadId: { in: createdThreadIds } },
      });
      await prisma.aiLanggraphCheckpoint.deleteMany({
        where: { tenantId, threadId: { in: createdThreadIds } },
      });
    }
    await prisma.$disconnect();
  });

  it('verifies real PostgreSQL connectivity, query latency, and Prisma checkpointer health', async () => {
    const start = Date.now();
    await prisma.$queryRaw`SELECT 1`;
    const pingMs = Date.now() - start;

    const checkpointer = new PrismaLangGraphCheckpointerAdapter(prisma);
    const health = await checkpointer.checkHealth();
    expect(health).toEqual({ isHealthy: true, backend: 'postgres' });

    const opsCount = await prisma.aiSchedulingBookingOperation.count();
    expect(opsCount).toBeGreaterThanOrEqual(0);
    expect(pingMs).toBeLessThan(2000);
  });

  it('verifies real OllamaChatToolLLMAdapter inference with qwen3:4b', async () => {
    const adapter = new OllamaChatToolLLMAdapter({
      enabled: true,
      llmProvider: 'ollama',
      ollamaBaseUrl: 'http://127.0.0.1:11434',
      chatModel: 'qwen3:4b',
      requestTimeoutMs: 30000,
    });

    const health = await adapter.checkHealth();
    expect(health.isHealthy).toBe(true);
    expect(health.model).toBe('qwen3:4b');

    const start = Date.now();
    const res = await adapter.generateChatWithTools(
      [{ role: 'user', content: 'Responde brevemente: ¿Qué es la kinesiología?' }],
      [],
      { temperature: 0.2, maxTokens: 128 },
    );
    const elapsedMs = Date.now() - start;

    expect(res.content.trim().length).toBeGreaterThan(0);
    expect(elapsedMs).toBeGreaterThan(0);
  }, 45000);

  it('persists LangGraph checkpoint state to real PostgreSQL across interrupt and simulated process restart', async () => {
    const threadId = `r32-smoke-${randomUUID()}`;
    createdThreadIds.push(threadId);

    const buildGraph = (runtime: LangGraphRuntimeAdapter) =>
      runtime.compile((cp) =>
        new StateGraph(SmokeState)
          .addNode('prepare', () => ({ step: 'PREPARED', approved: false }))
          .addNode('await_approval', () => {
            const decision = interrupt({ reason: 'CONFIRM_REQUIRED' }) as { approved?: boolean };
            return { step: 'RESUMED_AND_COMPLETED', approved: Boolean(decision?.approved) };
          })
          .addEdge(START, 'prepare')
          .addEdge('prepare', 'await_approval')
          .addEdge('await_approval', END)
          .compile({ checkpointer: cp }),
      );

    const aiConfig = {
      enabled: true,
      langgraphEnabled: true,
      langgraphRecursionLimit: 10,
      langgraphExecutionTimeoutMs: 25000,
      langgraphCheckpointerProvider: 'postgres',
    } as never;

    // Process 1: Start & interrupt
    const cp1 = new PrismaLangGraphCheckpointerAdapter(prisma);
    const rt1 = new LangGraphRuntimeAdapter(aiConfig, cp1);
    const g1 = buildGraph(rt1);
    await rt1.invoke(g1, { step: 'INIT', approved: false }, { threadId, tenantId });

    const persistedRows = await prisma.aiLanggraphCheckpoint.count({
      where: { tenantId, threadId },
    });
    expect(persistedRows).toBeGreaterThanOrEqual(1);

    // Process 2 (simulated restart): Fresh checkpointer + runtime + compiled graph resumes from PostgreSQL
    const cp2 = new PrismaLangGraphCheckpointerAdapter(prisma);
    const rt2 = new LangGraphRuntimeAdapter(aiConfig, cp2);
    const g2 = buildGraph(rt2);
    const resumed = await rt2.invoke(g2, new Command({ resume: { approved: true } }) as never, {
      threadId,
      tenantId,
    });

    expect(resumed).toEqual({ step: 'RESUMED_AND_COMPLETED', approved: true });
  }, 20000);

  it('handles controlled infrastructure failure scenarios safely', async () => {
    // 1. PostgreSQL unavailable for checkpointer
    const failingPrisma = {
      getClient: () => ({
        aiLanggraphCheckpoint: {
          count: async () => {
            throw new Error('ECONNREFUSED postgres:5433');
          },
        },
      }),
    } as unknown as PrismaService;
    const failingCp = new PrismaLangGraphCheckpointerAdapter(failingPrisma);
    expect(await failingCp.checkHealth()).toEqual({ isHealthy: false, backend: 'postgres' });

    // 2. Ollama unavailable
    const unreachableOllama = new OllamaChatToolLLMAdapter({
      enabled: true,
      llmProvider: 'ollama',
      ollamaBaseUrl: 'http://127.0.0.1:19999',
      chatModel: 'qwen3:4b',
      requestTimeoutMs: 2000,
    });
    await expect(
      unreachableOllama.generateChatWithTools([{ role: 'user', content: 'hola' }], []),
    ).rejects.toThrow(LLMProviderUnavailableException);

    // 3. Model not installed
    const missingModel = new OllamaChatToolLLMAdapter({
      enabled: true,
      llmProvider: 'ollama',
      ollamaBaseUrl: 'http://127.0.0.1:11434',
      chatModel: 'nonexistent-model-r32:99b',
      requestTimeoutMs: 5000,
    });
    await expect(
      missingModel.generateChatWithTools([{ role: 'user', content: 'hola' }], []),
    ).rejects.toThrow(ModelNotFoundException);

    // 4. Inference timeout
    const timeoutOllama = new OllamaChatToolLLMAdapter({
      enabled: true,
      llmProvider: 'ollama',
      ollamaBaseUrl: 'http://127.0.0.1:11434',
      chatModel: 'qwen3:4b',
      generationTimeoutMs: 1,
      requestTimeoutMs: 1,
      timeoutMs: 1,
    });
    await expect(
      timeoutOllama.generateChatWithTools([{ role: 'user', content: 'Explica la rodilla' }], []),
    ).rejects.toThrow(ProviderTimeoutException);
  }, 20000);
});
