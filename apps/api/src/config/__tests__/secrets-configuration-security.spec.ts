import { validateEnv } from '../env.validation';
import { PreviewTokenService } from '../../ai/services/preview-token.service';
import { OllamaLLMAdapter } from '../../ai/adapters/llm/ollama-llm.adapter';
import { OllamaEmbeddingAdapter } from '../../ai/adapters/embedding/ollama-embedding.adapter';
import { AiConfigurationInvalidException } from '@kinergy-platform/core';

describe('AI-10.6-03 — Secrets Management & Provider Configuration Security', () => {
  const validProdBase = {
    NODE_ENV: 'production',
    DATABASE_URL:
      'postgresql://kinergy_app:StrongProdPass99!@db.internal:5432/kinergy_prod?sslmode=require',
    CORS_ORIGINS: 'https://app.kinergy.cl',
    SWAGGER_ENABLED: 'false',
    JWT_ACCESS_SECRET: 'prod-access-secret-value-at-least-32-characters-long!',
    JWT_REFRESH_SECRET: 'prod-refresh-secret-value-at-least-32-characters-long!',
  };

  describe('1. Production Credential & Placeholder Secret Enforcement', () => {
    it('rejects hardcoded staging and production placeholder JWT secrets in production mode', () => {
      expect(() =>
        validateEnv({
          ...validProdBase,
          JWT_ACCESS_SECRET: 'kinergy-prod-access-token-secret-minimum-32-chars!',
        }),
      ).toThrow(/JWT_ACCESS_SECRET is required/);

      expect(() =>
        validateEnv({
          ...validProdBase,
          JWT_REFRESH_SECRET: 'kinergy-staging-refresh-token-secret-minimum-32-chars!',
        }),
      ).toThrow(/JWT_REFRESH_SECRET is required/);
    });

    it('rejects default dev/staging/prod database passwords in production DATABASE_URL', () => {
      expect(() =>
        validateEnv({
          ...validProdBase,
          DATABASE_URL:
            'postgresql://kinergy_prod_user:kinergy_prod_secure_password@db.internal:5432/kinergy_prod',
        }),
      ).toThrow(/DATABASE_URL must be explicitly configured/);
    });

    it('requires AI_PREVIEW_TOKEN_SECRET when AI_ENABLED is true in production', () => {
      expect(() =>
        validateEnv({
          ...validProdBase,
          AI_ENABLED: 'true',
          AI_OLLAMA_BASE_URL: 'https://ollama.internal:11434',
        }),
      ).toThrow(/AI_PREVIEW_TOKEN_SECRET is required in production/);

      const validWithAi = validateEnv({
        ...validProdBase,
        AI_ENABLED: 'true',
        AI_OLLAMA_BASE_URL: 'https://ollama.internal:11434',
        AI_PREVIEW_TOKEN_SECRET: 'prod-preview-hmac-secret-at-least-32-chars!',
      });
      expect(validWithAi.AI_ENABLED).toBe(true);
    });

    it('requires S3 credentials in production when STORAGE_PROVIDER is s3', () => {
      expect(() =>
        validateEnv({
          ...validProdBase,
          STORAGE_PROVIDER: 's3',
          STORAGE_S3_BUCKET: 'kinergy-prod',
        }),
      ).toThrow(/STORAGE_S3_BUCKET, STORAGE_S3_ACCESS_KEY_ID/);
    });

    it('never leaks secret values inside validateEnv error messages', () => {
      const secretInput = 'too-short-secret-xyz';
      let thrownMessage = '';
      try {
        validateEnv({
          ...validProdBase,
          JWT_ACCESS_SECRET: secretInput,
        });
      } catch (err) {
        thrownMessage = err instanceof Error ? err.message : String(err);
      }
      expect(thrownMessage).toContain('JWT_ACCESS_SECRET');
      expect(thrownMessage).not.toContain(secretInput);
    });
  });

  describe('2. Ollama & Provider URL Validation', () => {
    it('allows http://127.0.0.1:11434 in development mode', () => {
      const devEnv = validateEnv({
        NODE_ENV: 'development',
        AI_ENABLED: 'true',
        AI_LLM_PROVIDER: 'ollama',
        AI_EMBEDDING_PROVIDER: 'ollama',
        AI_OLLAMA_BASE_URL: 'http://127.0.0.1:11434',
      });
      expect(devEnv.AI_OLLAMA_BASE_URL).toBe('http://127.0.0.1:11434');
    });

    it('rejects plaintext http:// for remote non-loopback Ollama hosts in production', () => {
      expect(() =>
        validateEnv({
          ...validProdBase,
          AI_ENABLED: 'true',
          AI_PREVIEW_TOKEN_SECRET: 'prod-preview-hmac-secret-at-least-32-chars!',
          AI_OLLAMA_BASE_URL: 'http://gpu-node.external.example.com:11434',
        }),
      ).toThrow(/must use HTTPS for non-loopback remote hosts/);
    });

    it('rejects embedded credentials in AI_OLLAMA_BASE_URL and adapter constructors without leaking them', () => {
      const taintedUrl = 'https://admin:SuperSecretPass!@ollama.internal:11434';

      expect(() =>
        validateEnv({
          ...validProdBase,
          AI_ENABLED: 'true',
          AI_PREVIEW_TOKEN_SECRET: 'prod-preview-hmac-secret-at-least-32-chars!',
          AI_OLLAMA_BASE_URL: taintedUrl,
        }),
      ).toThrow(/without embedded credentials/);

      let llmErr = '';
      try {
        new OllamaLLMAdapter({ ollamaBaseUrl: taintedUrl });
      } catch (e) {
        expect(e).toBeInstanceOf(AiConfigurationInvalidException);
        llmErr = e instanceof Error ? e.message : String(e);
      }
      expect(llmErr).not.toContain('SuperSecretPass!');

      let embErr = '';
      try {
        new OllamaEmbeddingAdapter({ ollamaBaseUrl: taintedUrl });
      } catch (e) {
        expect(e).toBeInstanceOf(AiConfigurationInvalidException);
        embErr = e instanceof Error ? e.message : String(e);
      }
      expect(embErr).not.toContain('SuperSecretPass!');
    });
  });

  describe('3. PreviewTokenService Production Secret Isolation', () => {
    it('fails closed in production when AI_PREVIEW_TOKEN_SECRET is absent (does not reuse JWT_ACCESS_SECRET)', () => {
      const prevNodeEnv = process.env['NODE_ENV'];
      const prevJest = process.env['JEST_WORKER_ID'];
      const prevPreview = process.env['AI_PREVIEW_TOKEN_SECRET'];
      const prevJwt = process.env['JWT_SECRET'];
      const prevAccess = process.env['JWT_ACCESS_SECRET'];

      try {
        process.env['NODE_ENV'] = 'production';
        delete process.env['JEST_WORKER_ID'];
        delete process.env['AI_PREVIEW_TOKEN_SECRET'];
        delete process.env['JWT_SECRET'];
        process.env['JWT_ACCESS_SECRET'] = 'only-access-secret-configured-32-chars!';

        expect(() => new PreviewTokenService()).toThrow(/AI_PREVIEW_TOKEN_SECRET/);
      } finally {
        process.env['NODE_ENV'] = prevNodeEnv;
        if (prevJest !== undefined) process.env['JEST_WORKER_ID'] = prevJest;
        if (prevPreview !== undefined) process.env['AI_PREVIEW_TOKEN_SECRET'] = prevPreview;
        if (prevJwt !== undefined) process.env['JWT_SECRET'] = prevJwt;
        if (prevAccess !== undefined) process.env['JWT_ACCESS_SECRET'] = prevAccess;
      }
    });
  });
});
