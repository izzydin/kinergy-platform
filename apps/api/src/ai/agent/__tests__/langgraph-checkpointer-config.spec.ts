import { DEFAULT_AI_CONFIG, AiConfiguration } from '../../config/ai.config';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import {
  createCheckpointerProvider,
  InMemoryLangGraphCheckpointerAdapter,
  PrismaLangGraphCheckpointerAdapter,
} from '../index';

describe('LangGraph Checkpointer Provider Selection & Guardrails (AI-13.1.A)', () => {
  const baseConfig: AiConfiguration = {
    ...DEFAULT_AI_CONFIG,
    enabled: true,
    langgraphEnabled: true,
  };

  const originalEnv = process.env['NODE_ENV'];

  afterEach(() => {
    process.env['NODE_ENV'] = originalEnv;
  });

  it('selects InMemoryLangGraphCheckpointerAdapter when provider is "memory" outside production', () => {
    process.env['NODE_ENV'] = 'test';
    const provider = createCheckpointerProvider({
      ...baseConfig,
      langgraphCheckpointerProvider: 'memory',
    });
    expect(provider).toBeInstanceOf(InMemoryLangGraphCheckpointerAdapter);
    expect(provider.getBackendType()).toBe('memory');
  });

  it('selects PrismaLangGraphCheckpointerAdapter when provider is "postgres" and PrismaService is provided', () => {
    const mockPrisma = {
      getClient: jest.fn(),
      runInTransaction: jest.fn(),
    } as unknown as PrismaService;
    const provider = createCheckpointerProvider(
      { ...baseConfig, langgraphCheckpointerProvider: 'postgres' },
      mockPrisma,
    );
    expect(provider).toBeInstanceOf(PrismaLangGraphCheckpointerAdapter);
    expect(provider.getBackendType()).toBe('postgres');
  });

  it('throws on invalid LANGGRAPH_CHECKPOINTER_PROVIDER value', () => {
    expect(() =>
      createCheckpointerProvider({
        ...baseConfig,
        langgraphCheckpointerProvider: 'redis' as unknown as 'memory',
      }),
    ).toThrow("Invalid LANGGRAPH_CHECKPOINTER_PROVIDER 'redis'");
  });

  it('refuses in-memory checkpointer in production', () => {
    process.env['NODE_ENV'] = 'production';
    expect(() =>
      createCheckpointerProvider({
        ...baseConfig,
        langgraphCheckpointerProvider: 'memory',
      }),
    ).toThrow("cannot be 'memory' in production");
  });

  it('throws actionable error when postgres is selected without PrismaService', () => {
    expect(() =>
      createCheckpointerProvider({
        ...baseConfig,
        langgraphCheckpointerProvider: 'postgres',
      }),
    ).toThrow('requires PrismaService / DATABASE_URL');
  });

  it('forbids unscoped deleteThread and propagates DB unavailability on getTuple/checkHealth', async () => {
    const failingPrisma = {
      getClient: () => ({
        aiLanggraphCheckpoint: {
          count: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')),
          findFirst: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')),
        },
      }),
    } as unknown as PrismaService;

    const adapter = new PrismaLangGraphCheckpointerAdapter(failingPrisma);
    await expect(adapter.deleteThread('thread-1')).rejects.toThrow(
      'Unscoped deleteThread is forbidden',
    );
    await expect(
      adapter.getTuple({ configurable: { tenantId: 't1', thread_id: 'thread-1' } }),
    ).rejects.toThrow('ECONNREFUSED');

    const health = await adapter.checkHealth();
    expect(health).toEqual({ isHealthy: false, backend: 'postgres' });
  });
});
