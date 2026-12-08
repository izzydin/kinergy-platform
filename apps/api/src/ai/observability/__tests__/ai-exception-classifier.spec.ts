import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  UnauthorizedException,
} from '@nestjs/common';
import {
  ActiveIndexGenerationNotFoundException,
  ConversationPersistenceException,
  CorruptDocumentExtractionException,
  DocumentMalformedException,
  EmbeddingDimensionMismatchException,
  GenerationCancelledException,
  GenerationFailedException,
  LLMProviderUnavailableException,
  ModelNotFoundException,
  ProviderTimeoutException,
  RetrievalDatabaseException,
  RetrievalProviderException,
  UnauthorizedRetrievalException,
} from '@kinergy-platform/core';
import { classifyAiException } from '../ai-exception-classifier';

describe('AI-11.1.04: classifyAiException', () => {
  it('distinguishes CANCELLED as an expected, non-retryable outcome', () => {
    const res = classifyAiException(new GenerationCancelledException('User cancelled'));
    expect(res.errorCategory).toBe('CANCELLED');
    expect(res.isExpected).toBe(true);
    expect(res.retryable).toBe(false);

    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    expect(classifyAiException(abortErr).errorCategory).toBe('CANCELLED');
  });

  it('distinguishes MODEL_UNAVAILABLE, PROVIDER_TIMEOUT, and PROVIDER_UNAVAILABLE', () => {
    const modelMissing = classifyAiException(new ModelNotFoundException('qwen3:4b'));
    expect(modelMissing.errorCategory).toBe('MODEL_UNAVAILABLE');
    expect(modelMissing.errorCode).toBe('MODEL_NOT_FOUND');
    expect(modelMissing.retryable).toBe(false);

    const timeout = classifyAiException(new ProviderTimeoutException('ollama timed out'));
    expect(timeout.errorCategory).toBe('PROVIDER_TIMEOUT');
    expect(timeout.retryable).toBe(true);

    const down = classifyAiException(new LLMProviderUnavailableException('ECONNREFUSED'));
    expect(down.errorCategory).toBe('PROVIDER_UNAVAILABLE');
    expect(down.retryable).toBe(true);
  });

  it('maps EMBEDDING_FAILED, RETRIEVAL_FAILED, GENERATION_FAILED, PROVIDER_ERROR, DOCUMENT_PROCESSING_FAILED, INGESTION_FAILED, and PERSISTENCE_FAILED', () => {
    expect(
      classifyAiException(new EmbeddingDimensionMismatchException(1024, 768)).errorCategory,
    ).toBe('EMBEDDING_FAILED');
    expect(
      classifyAiException(new ActiveIndexGenerationNotFoundException('tenant-1')).errorCategory,
    ).toBe('RETRIEVAL_FAILED');
    expect(classifyAiException(new GenerationFailedException('bad json')).errorCategory).toBe(
      'GENERATION_FAILED',
    );
    expect(classifyAiException(new RetrievalProviderException('tei 503')).errorCategory).toBe(
      'PROVIDER_ERROR',
    );
    expect(
      classifyAiException(
        new CorruptDocumentExtractionException('doc-1', 'ver-1', 'bad pdf trailer'),
      ).errorCategory,
    ).toBe('DOCUMENT_PROCESSING_FAILED');
    expect(
      classifyAiException(new DocumentMalformedException('CORRUPT_HEADER')).errorCategory,
    ).toBe('INGESTION_FAILED');
    expect(classifyAiException(new RetrievalDatabaseException('pg error')).errorCategory).toBe(
      'PERSISTENCE_FAILED',
    );
    expect(
      classifyAiException(new ConversationPersistenceException('save failed')).errorCategory,
    ).toBe('PERSISTENCE_FAILED');
  });

  it('maps AUTHENTICATION, AUTHORIZATION, RATE_LIMITED, and VALIDATION cleanly', () => {
    expect(classifyAiException(new UnauthorizedException()).errorCategory).toBe('AUTHENTICATION');
    expect(classifyAiException(new ForbiddenException()).errorCategory).toBe('AUTHORIZATION');
    expect(
      classifyAiException(new UnauthorizedRetrievalException('missing tenant')).errorCategory,
    ).toBe('AUTHORIZATION');
    expect(
      classifyAiException(new HttpException('Too Many Requests', HttpStatus.TOO_MANY_REQUESTS))
        .errorCategory,
    ).toBe('RATE_LIMITED');
    expect(classifyAiException(new BadRequestException('invalid')).errorCategory).toBe(
      'VALIDATION',
    );
  });

  it('falls back safely to INTERNAL for unknown or null exceptions without leaking secrets', () => {
    const unknownErr = new Error(
      'Unexpected failure calling http://127.0.0.1:11434?token=secret123 Bearer abc.def sk-secretkey12345 postgresql://user:pass@localhost/db',
    );
    const classified = classifyAiException(unknownErr);

    expect(classified.errorCategory).toBe('INTERNAL');
    expect(classified.errorCode).toBe('AI_INTERNAL_ERROR');
    expect(classified.isExpected).toBe(false);
    expect(classified.retryable).toBe(false);

    const serialized = JSON.stringify(classified.toSafeLogFields('rag.generate'));
    expect(serialized).not.toContain('secret123');
    expect(serialized).not.toContain('sk-secretkey12345');
    expect(serialized).not.toContain('postgresql://');
    expect(serialized).not.toContain('user:pass');
    // Non-enumerable cause is preserved for debugging but omitted from JSON.stringify
    expect((classified as { cause?: unknown }).cause).toBe(unknownErr);
    expect(JSON.stringify(classified)).not.toContain('secret123');

    expect(classifyAiException(null).errorCategory).toBe('INTERNAL');
    expect(classifyAiException(undefined).errorCategory).toBe('INTERNAL');
  });
});
