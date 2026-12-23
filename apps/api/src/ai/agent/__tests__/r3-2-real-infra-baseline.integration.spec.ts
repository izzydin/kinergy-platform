import { randomUUID } from 'crypto';
import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import { Annotation, Command, END, START, StateGraph, interrupt } from '@langchain/langgraph';
import {
  GenerationFailedException,
  LLMProviderUnavailableException,
  MalformedToolCallException,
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

const describeLiveOllama =
  process.env['RUN_OLLAMA_LIVE_TESTS'] === 'true' ? describe : describe.skip;

interface EphemeralHttpServer {
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}

async function startHttpFixtureServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<EphemeralHttpServer> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo | null;
  if (!address) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error('Failed to bind ephemeral HTTP fixture server.');
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function getUnusedPortUrl(): Promise<string> {
  const fixture = await startHttpFixtureServer((_req, res) => {
    res.statusCode = 204;
    res.end();
  });
  const url = fixture.baseUrl;
  await fixture.close();
  return url;
}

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

  describe('PostgreSQL & LangGraph Checkpointer Baseline', () => {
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
  });

  describe('Deterministic Adapter & Checkpointer Failure Classification', () => {
    it('reports unhealthy checkpointer when PostgreSQL is unavailable', async () => {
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
    });

    it('throws LLMProviderUnavailableException and reports unhealthy when Ollama endpoint is unreachable', async () => {
      const unreachableUrl = await getUnusedPortUrl();
      const unreachableOllama = new OllamaChatToolLLMAdapter({
        enabled: true,
        llmProvider: 'ollama',
        ollamaBaseUrl: unreachableUrl,
        chatModel: 'qwen3:4b',
        healthTimeoutMs: 1000,
        generationTimeoutMs: 2000,
        requestTimeoutMs: 2000,
      });

      const health = await unreachableOllama.checkHealth();
      expect(health.isHealthy).toBe(false);
      expect(health.model).toBe('qwen3:4b');

      await expect(
        unreachableOllama.generateChatWithTools([{ role: 'user', content: 'hola' }], []),
      ).rejects.toThrow(LLMProviderUnavailableException);
    });

    it('throws ModelNotFoundException when Ollama is reachable but requested model is missing (HTTP 404)', async () => {
      const missingModelName = 'nonexistent-model-r32:99b';
      const server = await startHttpFixtureServer((req, res) => {
        if (req.url === '/api/tags' && req.method === 'GET') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ models: [] }));
          return;
        }
        if (req.url === '/api/chat' && req.method === 'POST') {
          res.statusCode = 404;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: `model '${missingModelName}' not found` }));
          return;
        }
        res.statusCode = 404;
        res.end();
      });

      try {
        const adapter = new OllamaChatToolLLMAdapter({
          enabled: true,
          llmProvider: 'ollama',
          ollamaBaseUrl: server.baseUrl,
          chatModel: missingModelName,
          generationTimeoutMs: 2000,
          requestTimeoutMs: 2000,
        });

        const health = await adapter.checkHealth();
        expect(health.isHealthy).toBe(true);

        await expect(
          adapter.generateChatWithTools([{ role: 'user', content: 'hola' }], []),
        ).rejects.toThrow(ModelNotFoundException);
      } finally {
        await server.close();
      }
    });

    it('throws ProviderTimeoutException when Ollama /api/chat exceeds generation timeout', async () => {
      const pendingResponses: ServerResponse[] = [];
      const server = await startHttpFixtureServer((_req, res) => {
        pendingResponses.push(res);
        // Intentionally delay response past the adapter timeout
      });

      try {
        const timeoutOllama = new OllamaChatToolLLMAdapter({
          enabled: true,
          llmProvider: 'ollama',
          ollamaBaseUrl: server.baseUrl,
          chatModel: 'qwen3:4b',
          generationTimeoutMs: 50,
          requestTimeoutMs: 50,
          timeoutMs: 50,
        });

        await expect(
          timeoutOllama.generateChatWithTools(
            [{ role: 'user', content: 'Explica la rodilla' }],
            [],
          ),
        ).rejects.toThrow(ProviderTimeoutException);
      } finally {
        for (const res of pendingResponses) {
          if (!res.writableEnded) {
            res.destroy();
          }
        }
        await server.close();
      }
    });

    it('throws GenerationFailedException on HTTP 500 or malformed JSON/payload responses', async () => {
      let mode: 'http500' | 'bad-json' | 'missing-message' = 'http500';
      const server = await startHttpFixtureServer((_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (mode === 'http500') {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: 'internal server error' }));
          return;
        }
        res.statusCode = 200;
        if (mode === 'bad-json') {
          res.end('{not-valid-json');
          return;
        }
        res.end(JSON.stringify({ model: 'qwen3:4b', done: true }));
      });

      try {
        const adapter = new OllamaChatToolLLMAdapter({
          enabled: true,
          llmProvider: 'ollama',
          ollamaBaseUrl: server.baseUrl,
          chatModel: 'qwen3:4b',
          generationTimeoutMs: 2000,
          requestTimeoutMs: 2000,
        });

        mode = 'http500';
        await expect(
          adapter.generateChatWithTools([{ role: 'user', content: 'hola' }], []),
        ).rejects.toThrow(GenerationFailedException);

        mode = 'bad-json';
        await expect(
          adapter.generateChatWithTools([{ role: 'user', content: 'hola' }], []),
        ).rejects.toThrow(GenerationFailedException);

        mode = 'missing-message';
        await expect(
          adapter.generateChatWithTools([{ role: 'user', content: 'hola' }], []),
        ).rejects.toThrow(GenerationFailedException);
      } finally {
        await server.close();
      }
    });

    it('throws MalformedToolCallException when provider returns non-array tool_calls', async () => {
      const server = await startHttpFixtureServer((_req, res) => {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            model: 'qwen3:4b',
            message: { role: 'assistant', content: '', tool_calls: 'invalid-shape' },
            done: true,
            done_reason: 'stop',
          }),
        );
      });

      try {
        const adapter = new OllamaChatToolLLMAdapter({
          enabled: true,
          llmProvider: 'ollama',
          ollamaBaseUrl: server.baseUrl,
          chatModel: 'qwen3:4b',
          generationTimeoutMs: 2000,
          requestTimeoutMs: 2000,
        });

        await expect(
          adapter.generateChatWithTools([{ role: 'user', content: 'hola' }], []),
        ).rejects.toThrow(MalformedToolCallException);
      } finally {
        await server.close();
      }
    });
  });

  // Opt-in / dedicated CI infra job only (requires live Ollama + qwen3:4b)
  describeLiveOllama('Real Ollama Infrastructure Baseline (Opt-in / Infra CI)', () => {
    it('verifies real OllamaChatToolLLMAdapter health, model inventory, and inference with qwen3:4b', async () => {
      const ollamaBaseUrl = process.env['AI_OLLAMA_BASE_URL'] ?? 'http://127.0.0.1:11434';
      const chatModel = process.env['AI_CHAT_MODEL'] ?? 'qwen3:4b';

      const adapter = new OllamaChatToolLLMAdapter({
        enabled: true,
        llmProvider: 'ollama',
        ollamaBaseUrl,
        chatModel,
        requestTimeoutMs: 30000,
        generationTimeoutMs: 30000,
      });

      const health = await adapter.checkHealth();
      if (!health.isHealthy) {
        throw new Error(
          `Ollama prerequisite unavailable at ${ollamaBaseUrl} for model ${chatModel}. Ensure Ollama is running or omit RUN_OLLAMA_LIVE_TESTS=true.`,
        );
      }
      expect(health.isHealthy).toBe(true);
      expect(health.model).toBe(chatModel);

      const tagsResponse = await fetch(`${ollamaBaseUrl}/api/tags`);
      expect(tagsResponse.ok).toBe(true);
      const tagsPayload = (await tagsResponse.json()) as {
        models?: Array<{ name?: string; model?: string }>;
      };
      const installedModels = (tagsPayload.models ?? [])
        .map((m) => m.name ?? m.model ?? '')
        .filter(Boolean);
      expect(installedModels).toContain(chatModel);

      const start = Date.now();
      const res = await adapter.generateChatWithTools(
        [{ role: 'user', content: 'Responde brevemente: ¿Qué es la kinesiología?' }],
        [],
        { temperature: 0.2, maxTokens: 128 },
      );
      const elapsedMs = Date.now() - start;

      expect(res.content.trim().length).toBeGreaterThan(0);
      expect(res.metadata.modelIdentifier).toBe(chatModel);
      expect(elapsedMs).toBeGreaterThan(0);
    }, 60000);
  });
});
