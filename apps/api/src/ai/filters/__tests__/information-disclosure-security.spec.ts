import { ArgumentsHost } from '@nestjs/common';
import {
  AiFailureClassifier,
  AiConversationRedactionService,
  LLMProviderUnavailableException,
  ProviderTimeoutException,
  DocumentAccessRestrictedError,
  TenantOwnershipViolationError,
  VisibilityScope,
} from '@kinergy-platform/core';
import { AiExceptionFilter } from '../ai-exception.filter';
import { RAGTurnPipelineAdapter } from '../../adapters/rag/rag-turn-pipeline.adapter';
import { GenerationObservabilityService } from '../../services/rag/generation-observability.service';

describe('AI-10.5-05 — Information Disclosure Protection & Safe Error Handling', () => {
  let filter: AiExceptionFilter;

  const createMockHost = (headers: Record<string, string> = {}) => {
    const jsonMock = jest.fn();
    const statusMock = jest.fn().mockReturnValue({ json: jsonMock });
    const setHeaderMock = jest.fn();
    const mockResponse = {
      status: statusMock,
      setHeader: setHeaderMock,
    };
    const mockRequest = {
      url: '/api/v1/ai/conversations/conv_1/turns?token=synthetic_secret_tok',
      headers,
    };
    const host = {
      switchToHttp: () => ({
        getResponse: () => mockResponse,
        getRequest: () => mockRequest,
      }),
    } as unknown as ArgumentsHost;
    return { host, statusMock, jsonMock, setHeaderMock };
  };

  beforeEach(() => {
    filter = new AiExceptionFilter();
  });

  describe('1. Stack Trace, SQL & Database Error Leakage Prevention', () => {
    it('scrubs JavaScript/TypeScript stack trace frames from public error responses', () => {
      const err = new Error(
        'Unexpected failure at GroundedGenerationService (apps/api/src/ai/services/rag/grounded.ts:124:15)',
      );
      const { host, statusMock, jsonMock } = createMockHost();

      filter.catch(err, host);

      expect(statusMock).toHaveBeenCalledWith(500);
      const body = jsonMock.mock.calls[0][0] as Record<string, unknown>;
      expect(body['stack']).toBeUndefined();
      expect(String(body['message'])).not.toContain('grounded.ts');
      expect(String(body['message'])).not.toContain('124:15');
    });

    it('scrubs SQL queries, Prisma errors, and database connection strings', () => {
      const dbUrlMsg = AiFailureClassifier.sanitizeErrorMessage(
        'Connection failed for postgresql://kinergy_admin:SuperSecret99!@10.0.1.5:5432/kinergy_prod',
      );
      expect(dbUrlMsg).not.toContain('SuperSecret99!');
      expect(dbUrlMsg).toContain('[REDACTED_DATABASE_URL]');

      const sqlMsg = AiFailureClassifier.sanitizeErrorMessage(
        'PrismaClientKnownRequestError: SELECT * FROM ai_conversations WHERE tenant_id = "t1"',
      );
      expect(sqlMsg).not.toContain('SELECT');
      expect(sqlMsg).not.toContain('ai_conversations');
      expect(sqlMsg).not.toContain('Prisma');
    });
  });

  describe('2. Secret, API Key & Prompt Extraction Protection', () => {
    it('scrubs synthetic API keys, Bearer tokens, JWTs, and env secrets', () => {
      const syntheticJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfMSJ9.signature123';
      const syntheticApiKey = 'sk-proj-SyntheticTestKey1234567890ABCD';
      const msg = AiFailureClassifier.sanitizeErrorMessage(
        `Upstream auth failed with Bearer ${syntheticJwt} and key ${syntheticApiKey} (JWT_SECRET=my_local_secret_32chars)`,
      );

      expect(msg).not.toContain(syntheticJwt);
      expect(msg).not.toContain(syntheticApiKey);
      expect(msg).not.toContain('my_local_secret_32chars');
      expect(msg).toContain('Bearer [REDACTED]');
      expect(msg).toContain('[REDACTED_API_KEY]');
    });

    it('scrubs internal prompt markers if accidentally surfaced in an exception', () => {
      const promptLeak = AiFailureClassifier.sanitizeErrorMessage(
        'Failure parsing <developer_instructions> KINERGY_RAG_PROMPT_V1 rules',
      );
      expect(promptLeak).not.toContain('developer_instructions');
      expect(promptLeak).not.toContain('KINERGY_RAG_PROMPT');
    });
  });

  describe('3. Internal URL & Filesystem Path Disclosure Prevention', () => {
    it('scrubs internal service URLs (localhost, 127.0.0.1, private RFC1918, ollama)', () => {
      const internalErr = AiFailureClassifier.sanitizeErrorMessage(
        'Fetch failed calling http://127.0.0.1:11434/api/generate and http://10.24.5.8:8080/internal',
      );
      expect(internalErr).not.toContain('127.0.0.1:11434');
      expect(internalErr).not.toContain('10.24.5.8:8080');
      expect(internalErr).toContain('[REDACTED_INTERNAL_URL]');
    });

    it('scrubs Windows and POSIX filesystem paths', () => {
      const winErr = AiFailureClassifier.sanitizeErrorMessage(
        'Failed reading C:\\Projects\\kinergy-platform\\secrets\\key.pem',
      );
      const posixErr = AiFailureClassifier.sanitizeErrorMessage(
        'ENOENT: no such file /var/app/kinergy/storage/tenant_1/doc.pdf',
      );

      expect(winErr).not.toContain('C:\\Projects');
      expect(posixErr).not.toContain('/var/app');
    });
  });

  describe('4. Provider & Pipeline Error Mapping (No Raw Provider Bodies)', () => {
    it('sanitizes errors inside RAGTurnPipelineAdapter so raw provider/DB strings are never persisted', async () => {
      const mockOrchestrator = {
        execute: jest
          .fn()
          .mockRejectedValue(
            new LLMProviderUnavailableException(
              'Ollama failed at http://127.0.0.1:11434/api/generate with Bearer synthetic_tok_999',
            ),
          ),
      };
      const adapter = new RAGTurnPipelineAdapter(mockOrchestrator as never);

      const result = await adapter.executeTurn({
        tenantId: 't1',
        conversationId: 'c1',
        turnId: 'turn1',
        userMessageId: 'u1',
        userPrompt: 'Hola',
        canonicalHistory: [],
        attemptId: 'att1',
        attemptNumber: 1,
        actorContext: { userId: 'usr1', roles: ['Doctor'], permissions: [] },
      });

      expect(result.outcome).toBe('FAILED');
      expect(result.errorMessage).not.toContain('127.0.0.1:11434');
      expect(result.errorMessage).not.toContain('synthetic_tok_999');
    });

    it('maps ProviderTimeoutException safely in RAGTurnPipelineAdapter', async () => {
      const mockOrchestrator = {
        execute: jest
          .fn()
          .mockRejectedValue(
            new ProviderTimeoutException(
              'Timeout calling http://ollama:11434/api/generate after 30000ms',
            ),
          ),
      };
      const adapter = new RAGTurnPipelineAdapter(mockOrchestrator as never);

      const result = await adapter.executeTurn({
        tenantId: 't1',
        conversationId: 'c1',
        turnId: 'turn2',
        userMessageId: 'u1',
        userPrompt: 'Hola',
        canonicalHistory: [],
        attemptId: 'att1',
        attemptNumber: 1,
        actorContext: { userId: 'usr1', roles: ['Doctor'], permissions: [] },
      });

      expect(result.outcome).toBe('FAILED');
      expect(result.errorCode).toBe('PROVIDER_TIMEOUT');
      expect(result.errorMessage).not.toContain('http://ollama:11434');
    });
  });

  describe('5. Authorization Disclosure & Enumeration Protection', () => {
    it('classifies unauthorized document and tenant violations safely without leaking storage paths', () => {
      const restricted = AiFailureClassifier.classify(
        new DocumentAccessRestrictedError('doc_secret_1', VisibilityScope.MANAGEMENT),
      );
      expect(restricted.statusCode).toBe(403);
      expect(restricted.message).not.toContain('tenants/');

      const ownership = AiFailureClassifier.classify(
        new TenantOwnershipViolationError('AiConversation', 'conv_other', 't_other'),
      );
      expect(ownership.statusCode).toBe(403);
    });
  });

  describe('6. Log Redaction, Telemetry & Correlation ID Behavior', () => {
    it('redacts sensitive context fields in AiConversationRedactionService', () => {
      const redacted = AiConversationRedactionService.sanitizeContext({
        tenantId: 't1',
        conversationId: 'c1',
        prompt: 'Confidential patient question',
        token: 'synthetic_lease_token',
        secret: 'synthetic_secret',
      } as never);

      expect(redacted?.tenantId).toBe('t1');
      expect((redacted as Record<string, unknown>)?.['prompt']).toBe('[REDACTED]');
      expect((redacted as Record<string, unknown>)?.['token']).toBe('[REDACTED]');
      expect((redacted as Record<string, unknown>)?.['secret']).toBe('[REDACTED]');
    });

    it('sanitizes errorMessage inside GenerationObservabilityService telemetry logs', () => {
      const obs = new GenerationObservabilityService();
      const entry = obs.recordGeneration({
        requestId: 'req_1',
        correlationId: 'corr_123',
        tenantId: 't1',
        userId: 'u1',
        query: '¿Protocolo?',
        modelIdentifier: 'qwen3:4b',
        promptVersion: 'v1',
        retrievalCount: 1,
        contextChunkCount: 1,
        inputTokenEstimate: 100,
        outputTokenCount: 0,
        retrievalDurationMs: 10,
        contextDurationMs: 5,
        generationDurationMs: 20,
        validationDurationMs: 2,
        totalDurationMs: 37,
        retryCount: 0,
        outcome: 'PROVIDER_ERROR',
        citationCount: 0,
        isGrounded: false,
        errorMessage:
          'Error calling http://127.0.0.1:11434 with key sk-proj-SyntheticSecretKey99999',
      });

      expect(entry.correlationId).toBe('corr_123');
      expect(entry.errorMessage).not.toContain('127.0.0.1:11434');
      expect(entry.errorMessage).not.toContain('SyntheticSecretKey99999');
    });

    it('preserves incoming x-correlation-id and generates UUID fallback when absent', () => {
      const {
        host: hostWithCorr,
        jsonMock: json1,
        setHeaderMock: hdr1,
      } = createMockHost({
        'x-correlation-id': 'corr-client-abc-123',
      });
      filter.catch(new Error('Generic error'), hostWithCorr);
      expect(hdr1).toHaveBeenCalledWith('x-correlation-id', 'corr-client-abc-123');
      expect((json1.mock.calls[0][0] as Record<string, unknown>)['correlationId']).toBe(
        'corr-client-abc-123',
      );

      const { host: hostNoCorr, jsonMock: json2, setHeaderMock: hdr2 } = createMockHost({});
      filter.catch(new Error('Generic error'), hostNoCorr);
      const generatedCorr = (json2.mock.calls[0][0] as Record<string, unknown>)['correlationId'];
      expect(typeof generatedCorr).toBe('string');
      expect((generatedCorr as string).length).toBeGreaterThan(10);
      expect(hdr2).toHaveBeenCalledWith('x-correlation-id', generatedCorr);
    });
  });
});
