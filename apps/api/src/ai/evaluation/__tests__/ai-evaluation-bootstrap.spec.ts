import { SEMANTIC_SEARCH_USE_CASE_PORT } from '@kinergy-platform/core';
import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import { AI_CONFIG_TOKEN } from '../../ai.tokens';
import { AiEvaluationBootstrapModule } from '../cli/run-ci-evaluation-tier';

describe('AiEvaluationBootstrapModule (AI-15.16.7.2)', () => {
  let app: INestApplicationContext | undefined;
  let connectSpy: jest.SpyInstance | undefined;
  let disconnectSpy: jest.SpyInstance | undefined;
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    'AI_ENABLED',
    'AI_LANGSMITH_ENABLED',
    'AI_LANGSMITH_DATASET_SYNC_ENABLED',
    'AI_OLLAMA_BASE_URL',
    'AI_TIMEOUT_MS',
  ];

  beforeAll(async () => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
    }
    process.env['AI_ENABLED'] = 'false';
    process.env['AI_LANGSMITH_ENABLED'] = 'false';
    process.env['AI_LANGSMITH_DATASET_SYNC_ENABLED'] = 'false';
    process.env['AI_OLLAMA_BASE_URL'] = 'http://127.0.0.1:59999';
    process.env['AI_TIMEOUT_MS'] = '500';

    connectSpy = jest.spyOn(PrismaService.prototype, '$connect').mockResolvedValue(undefined);
    disconnectSpy = jest.spyOn(PrismaService.prototype, '$disconnect').mockResolvedValue(undefined);

    app = await NestFactory.createApplicationContext(AiEvaluationBootstrapModule, {
      logger: ['error', 'warn'],
    });
  });

  afterAll(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
    connectSpy?.mockRestore();
    disconnectSpy?.mockRestore();
    for (const key of envKeys) {
      const prev = savedEnv[key];
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
  });

  it('compiles AiEvaluationBootstrapModule and resolves AI_CONFIG_TOKEN, PrismaService, and SEMANTIC_SEARCH_USE_CASE_PORT', () => {
    expect(app).toBeDefined();
    const config = app!.get(AI_CONFIG_TOKEN);
    const prisma = app!.get(PrismaService);
    const semanticSearch = app!.get(SEMANTIC_SEARCH_USE_CASE_PORT);

    expect(config).toBeDefined();
    expect(prisma).toBeDefined();
    expect(semanticSearch).toBeDefined();
  });

  it('closes the application context cleanly without leaking resources', async () => {
    expect(app).toBeDefined();
    await expect(app!.close()).resolves.toBeUndefined();
    app = undefined;
  });
});
