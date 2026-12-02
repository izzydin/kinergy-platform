import * as fs from 'fs';
import * as path from 'path';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '../../platform/identity/decorators/public.decorator';
import { AuthenticationGuard } from '../../platform/identity/guards/authentication.guard';
import { AuthorizationGuard } from '../../platform/identity/authorization/authorization.guard';
import { AiHealthController } from '../controllers/ai-health.controller';
import { AiHealthService } from '../services/ai-health.service';
import { DEFAULT_AI_CONFIG } from '../config/ai.config';
import { OllamaLLMAdapter } from '../adapters/llm/ollama-llm.adapter';
import { OllamaEmbeddingAdapter } from '../adapters/embedding/ollama-embedding.adapter';
import { MockLLMAdapter } from '../adapters/mocks/mock-llm.adapter';
import { MockEmbeddingAdapter } from '../adapters/mocks/mock-embedding.adapter';

const REPO_ROOT = path.resolve(__dirname, '../../../../..');

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
}

describe('AI-10.6-04: Ollama and Internal AI Service Protection', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('Docker Compose Network & Host Port Isolation', () => {
    it('keeps production ollama and postgres/api unexposed on host and isolates ollama to internal-only network', () => {
      const prodCompose = readRepoFile('docker-compose.production.yml');

      // Internal-only AI network
      expect(prodCompose).toMatch(
        /kinergy-ai-internal:\s+name:\s+kinergy_ai_internal\s+driver:\s+bridge\s+internal:\s+true/,
      );

      // Ollama service exists under ai profile with no host ports and only kinergy-ai-internal
      const ollamaBlock =
        prodCompose.split(/\n\s{2}ollama:\s*\r?\n/)[1]?.split(/\n\s{2}web:\s*\r?\n/)[0] ?? '';
      expect(ollamaBlock).toContain('kinergy-ai-internal');
      expect(ollamaBlock).not.toMatch(/\bports:/);
      expect(ollamaBlock).not.toContain('kinergy-prod-network');

      // Web (Nginx) is not connected to kinergy-ai-internal
      const webBlock = prodCompose.split(/\n\s{2}web:\s*\r?\n/)[1]?.split(/\nvolumes:/)[0] ?? '';
      expect(webBlock).not.toContain('kinergy-ai-internal');

      // Postgres and API do not publish host ports in production
      const postgresBlock =
        prodCompose.split(/\n\s{2}postgres:\s*\r?\n/)[1]?.split(/\n\s{2}api:\s*\r?\n/)[0] ?? '';
      const apiBlock =
        prodCompose.split(/\n\s{2}api:\s*\r?\n/)[1]?.split(/\n\s{2}ollama:\s*\r?\n/)[0] ?? '';
      expect(postgresBlock).not.toMatch(/\bports:/);
      expect(apiBlock).not.toMatch(/\bports:/);
    });

    it('binds all published ports in dev, demo, and staging Compose files to 127.0.0.1', () => {
      for (const file of [
        'docker-compose.yml',
        'docker-compose.demo.yml',
        'docker-compose.staging.yml',
      ]) {
        const content = readRepoFile(file);
        const portLines = content.match(/^\s*-\s*['"]?[^#\n]*:\d+['"]?\s*$/gm) ?? [];
        expect(portLines.length).toBeGreaterThan(0);
        for (const line of portLines) {
          expect(line).toContain('127.0.0.1:');
        }
      }
    });
  });

  describe('Browser & Reverse-Proxy Boundary', () => {
    it('nginx.conf does not expose Ollama or port 11434 and only proxies /api to http://api:3000', () => {
      const nginxConf = readRepoFile('infrastructure/deployment/docker/nginx.conf');
      expect(nginxConf).not.toContain('11434');
      expect(nginxConf.toLowerCase()).not.toContain('ollama');
      expect(nginxConf).toContain('proxy_pass http://api:3000;');
    });

    it('vite.config.ts does not expose AI_OLLAMA_BASE_URL or AI_ server config to browser bundles', () => {
      const viteConfig = readRepoFile('apps/web/vite.config.ts');
      expect(viteConfig).not.toContain('AI_OLLAMA_BASE_URL');
      expect(viteConfig).not.toContain('AI_PREVIEW_TOKEN_SECRET');
    });
  });

  describe('Internal AI Health Endpoint Protection', () => {
    it('requires AuthenticationGuard and AuthorizationGuard on AiHealthController without @Public()', () => {
      const reflector = new Reflector();
      const isPublicClass = reflector.get<boolean>(IS_PUBLIC_KEY, AiHealthController);
      const isPublicMethod = reflector.get<boolean>(
        IS_PUBLIC_KEY,
        AiHealthController.prototype.getHealth,
      );
      expect(isPublicClass).toBeUndefined();
      expect(isPublicMethod).toBeUndefined();

      const guards = reflector.get<unknown[]>(GUARDS_METADATA, AiHealthController) ?? [];
      expect(guards).toContain(AuthenticationGuard);
      expect(guards).toContain(AuthorizationGuard);
    });

    it('does not probe Ollama when AI_HEALTH_CHECK_ENABLED is false', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch');
      const service = new AiHealthService(
        {
          ...DEFAULT_AI_CONFIG,
          enabled: true,
          healthCheckEnabled: false,
          llmProvider: 'ollama',
          embeddingProvider: 'ollama',
          ollamaBaseUrl: 'http://ollama:11434',
        },
        new MockLLMAdapter(),
        new MockEmbeddingAdapter(),
      );

      const report = await service.getHealthReport();
      expect(report.overallStatus).toBe('DISABLED');
      expect(report.enabled).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('Backend Connectivity & Model Management Restrictions', () => {
    it('allows backend OllamaLLMAdapter inference over internal service URL without calling admin endpoints', async () => {
      const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            model: 'qwen3:4b',
            response: 'Grounded response',
            done: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const adapter = new OllamaLLMAdapter({ ollamaBaseUrl: 'http://ollama:11434' });
      const result = await adapter.generateText('Hello');

      expect(result.text).toBe('Grounded response');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const calledUrl = String(fetchMock.mock.calls[0]?.[0]);
      expect(calledUrl).toBe('http://ollama:11434/api/generate');
      expect(calledUrl).not.toMatch(/\/api\/(pull|delete|create|copy|push)/);
    });

    it('allows backend OllamaEmbeddingAdapter requests over internal service URL without calling admin endpoints', async () => {
      const mockVector = new Array(1024).fill(0.123);
      const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            embeddings: [mockVector],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const adapter = new OllamaEmbeddingAdapter({ ollamaBaseUrl: 'http://ollama:11434' });
      const result = await adapter.generateEmbedding('Clinical note');

      expect(result.length).toBe(1024);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const calledUrl = String(fetchMock.mock.calls[0]?.[0]);
      expect(calledUrl).toBe('http://ollama:11434/api/embed');
      expect(calledUrl).not.toMatch(/\/api\/(pull|delete|create|copy|push)/);
    });
  });
});
