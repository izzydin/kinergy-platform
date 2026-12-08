import { HttpException, HttpStatus } from '@nestjs/common';
import {
  AiConfigurationInvalidException,
  AiFailureCategory,
  AiFailureClassifier,
  ConversationPersistenceException,
  DocumentExtractionException,
  EmbeddingDimensionMismatchException,
  EmbeddingProviderUnavailableException,
  GenerationCancelledException,
  GenerationFailedException,
  InvalidEmbeddingRequestException,
  LLMProviderUnavailableException,
  ModelNotFoundException,
  PersistenceConflictError,
  ProviderTimeoutException,
  RetrievalDatabaseException,
  RetrievalDomainException,
  RetrievalProviderException,
  TransactionFailureError,
  TransientTransactionFailureError,
} from '@kinergy-platform/core';

export type AiObservabilityErrorCategory =
  | 'VALIDATION'
  | 'AUTHENTICATION'
  | 'AUTHORIZATION'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_ERROR'
  | 'MODEL_UNAVAILABLE'
  | 'EMBEDDING_FAILED'
  | 'RETRIEVAL_FAILED'
  | 'GENERATION_FAILED'
  | 'DOCUMENT_PROCESSING_FAILED'
  | 'INGESTION_FAILED'
  | 'PERSISTENCE_FAILED'
  | 'RATE_LIMITED'
  | 'CANCELLED'
  | 'INTERNAL';

export interface ClassifiedAiObservabilityError {
  readonly errorCategory: AiObservabilityErrorCategory;
  readonly errorCode: string;
  readonly isExpected: boolean;
  readonly retryable: boolean;
  readonly safeMessage: string;
  toSafeLogFields(operation: string): {
    readonly errorCategory: AiObservabilityErrorCategory;
    readonly errorCode: string;
    readonly operation: string;
    readonly retryable: boolean;
    readonly message: string;
  };
}

function sanitizeErrorText(raw: string): string {
  return raw
    .replace(/([?&]token=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED_API_KEY]')
    .replace(
      /https?:\/\/(?:127\.0\.0\.1|localhost|ollama|host\.docker\.internal)(?::\d+)?/gi,
      '[REDACTED_INTERNAL_URL]',
    )
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, '[REDACTED_DB_URL]')
    .slice(0, 256);
}

function extractTypedErrorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) {
    return undefined;
  }
  if ('errorCode' in err && typeof err.errorCode === 'string' && err.errorCode.trim().length > 0) {
    return err.errorCode.trim();
  }
  if ('code' in err && typeof err.code === 'string' && err.code.trim().length > 0) {
    return err.code.trim();
  }
  return undefined;
}

function buildResult(
  errorCategory: AiObservabilityErrorCategory,
  errorCode: string,
  isExpected: boolean,
  retryable: boolean,
  safeMessage: string,
  cause: unknown,
): ClassifiedAiObservabilityError {
  const cleanedMessage = sanitizeErrorText(safeMessage);
  const result: ClassifiedAiObservabilityError = {
    errorCategory,
    errorCode,
    isExpected,
    retryable,
    safeMessage: cleanedMessage,
    toSafeLogFields(operation: string) {
      return {
        errorCategory,
        errorCode,
        operation,
        retryable,
        message: cleanedMessage,
      };
    },
  };

  // Preserve original cause non-enumerably for internal debugging without JSON serialization leakage
  Object.defineProperty(result, 'cause', {
    value: cause,
    enumerable: false,
    writable: false,
    configurable: false,
  });

  return result;
}

/**
 * Shared observability exception classifier for all Kynergy AI modules.
 * Maps typed domain, application, and NestJS HTTP exceptions to stable
 * machine-readable observability categories without relying on brittle
 * arbitrary message-string heuristics.
 */
export function classifyAiException(exception: unknown): ClassifiedAiObservabilityError {
  if (exception === null || exception === undefined) {
    return buildResult(
      'INTERNAL',
      'UNKNOWN_ERROR',
      false,
      false,
      'An unexpected internal error occurred.',
      exception,
    );
  }

  const errName = exception instanceof Error ? exception.name : '';
  const rawCode = extractTypedErrorCode(exception);

  // 1. Cancellation (distinct expected operational outcome, never retryable)
  if (
    exception instanceof GenerationCancelledException ||
    errName === 'AbortError' ||
    rawCode === 'GENERATION_CANCELLED' ||
    rawCode === 'EXTRACTION_CANCELLED'
  ) {
    return buildResult(
      'CANCELLED',
      rawCode ?? 'GENERATION_CANCELLED',
      true,
      false,
      'AI operation was cancelled.',
      exception,
    );
  }

  // 2. Model unavailability (distinct from general provider outage; not transiently retryable)
  if (exception instanceof ModelNotFoundException || rawCode === 'MODEL_NOT_FOUND') {
    return buildResult(
      'MODEL_UNAVAILABLE',
      'MODEL_NOT_FOUND',
      false,
      false,
      'Configured AI model is unavailable in runtime.',
      exception,
    );
  }

  if (
    exception instanceof AiConfigurationInvalidException ||
    rawCode === 'AI_CONFIGURATION_INVALID'
  ) {
    return buildResult(
      'VALIDATION',
      'AI_CONFIGURATION_INVALID',
      false,
      false,
      'Configured AI provider settings are invalid.',
      exception,
    );
  }

  // 3. Provider timeout
  if (exception instanceof ProviderTimeoutException || rawCode === 'PROVIDER_TIMEOUT') {
    return buildResult(
      'PROVIDER_TIMEOUT',
      'PROVIDER_TIMEOUT',
      false,
      true,
      'AI provider request timed out.',
      exception,
    );
  }

  // 4. Provider unavailability
  if (
    exception instanceof LLMProviderUnavailableException ||
    exception instanceof EmbeddingProviderUnavailableException
  ) {
    return buildResult(
      'PROVIDER_UNAVAILABLE',
      rawCode ?? 'PROVIDER_UNAVAILABLE',
      false,
      true,
      'AI provider runtime is unreachable.',
      exception,
    );
  }

  // 5. Embedding request / dimension errors
  if (
    exception instanceof EmbeddingDimensionMismatchException ||
    exception instanceof InvalidEmbeddingRequestException
  ) {
    return buildResult(
      'EMBEDDING_FAILED',
      rawCode ?? 'EMBEDDING_FAILED',
      false,
      false,
      'Embedding operation failed due to invalid dimensions or request.',
      exception,
    );
  }

  // 6. Persistence / database errors
  if (
    exception instanceof RetrievalDatabaseException ||
    exception instanceof ConversationPersistenceException ||
    exception instanceof TransactionFailureError ||
    exception instanceof TransientTransactionFailureError ||
    exception instanceof PersistenceConflictError ||
    errName.startsWith('PrismaClient')
  ) {
    return buildResult(
      'PERSISTENCE_FAILED',
      rawCode ?? 'PERSISTENCE_FAILED',
      false,
      exception instanceof TransientTransactionFailureError ||
        exception instanceof RetrievalDatabaseException,
      'Persistence operation failed.',
      exception,
    );
  }

  // 7. Document extraction / parser failures
  if (exception instanceof DocumentExtractionException) {
    return buildResult(
      'DOCUMENT_PROCESSING_FAILED',
      rawCode ?? exception.code,
      true,
      exception.isRetryable,
      exception.message,
      exception,
    );
  }

  // 8. Provider errors wrapped in RetrievalProviderException
  if (exception instanceof RetrievalProviderException) {
    return buildResult(
      'PROVIDER_ERROR',
      rawCode ?? 'RETRIEVAL_PROVIDER_ERROR',
      false,
      true,
      exception.message,
      exception,
    );
  }

  // 9. Retrieval failures
  if (exception instanceof RetrievalDomainException) {
    const coreClassified = AiFailureClassifier.classify(exception);
    if (coreClassified.category === AiFailureCategory.FORBIDDEN) {
      return buildResult(
        'AUTHORIZATION',
        coreClassified.code,
        true,
        false,
        coreClassified.message,
        exception,
      );
    }
    if (coreClassified.category === AiFailureCategory.VALIDATION_ERROR) {
      return buildResult(
        'VALIDATION',
        coreClassified.code,
        true,
        false,
        coreClassified.message,
        exception,
      );
    }
    return buildResult(
      'RETRIEVAL_FAILED',
      coreClassified.code,
      false,
      coreClassified.isRetryable,
      coreClassified.message,
      exception,
    );
  }

  // 10. Generation failures
  if (exception instanceof GenerationFailedException) {
    return buildResult(
      'GENERATION_FAILED',
      rawCode ?? 'GENERATION_FAILED',
      false,
      true,
      exception.message,
      exception,
    );
  }

  // 11. NestJS HTTP exceptions (AuthN, AuthZ, Rate Limit, Validation)
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    if (status === HttpStatus.UNAUTHORIZED) {
      return buildResult(
        'AUTHENTICATION',
        rawCode ?? 'AUTHENTICATION_REQUIRED',
        true,
        false,
        'Authentication failed or token missing.',
        exception,
      );
    }
    if (status === HttpStatus.FORBIDDEN) {
      return buildResult(
        'AUTHORIZATION',
        rawCode ?? 'FORBIDDEN',
        true,
        false,
        'Access denied by authorization policy.',
        exception,
      );
    }
    if (status === HttpStatus.TOO_MANY_REQUESTS) {
      return buildResult(
        'RATE_LIMITED',
        rawCode ?? 'RATE_LIMITED',
        true,
        true,
        'Request rate limit exceeded.',
        exception,
      );
    }
    if (status >= 400 && status < 500) {
      return buildResult(
        'VALIDATION',
        rawCode ?? `HTTP_${status}`,
        true,
        false,
        exception.message,
        exception,
      );
    }
  }

  // 12. Delegate to authoritative core AiFailureClassifier for remaining domain/app exceptions
  const classified = AiFailureClassifier.classify(exception);
  switch (classified.category) {
    case AiFailureCategory.UNAUTHENTICATED:
      return buildResult(
        'AUTHENTICATION',
        classified.code,
        true,
        false,
        classified.message,
        exception,
      );
    case AiFailureCategory.FORBIDDEN:
      return buildResult(
        'AUTHORIZATION',
        classified.code,
        true,
        false,
        classified.message,
        exception,
      );
    case AiFailureCategory.RATE_LIMITED:
    case AiFailureCategory.PROVIDER_RATE_LIMITED:
      return buildResult(
        'RATE_LIMITED',
        classified.code,
        true,
        true,
        classified.message,
        exception,
      );
    case AiFailureCategory.VALIDATION_ERROR:
    case AiFailureCategory.RESOURCE_NOT_FOUND:
    case AiFailureCategory.CONFLICT:
    case AiFailureCategory.INSUFFICIENT_KNOWLEDGE:
    case AiFailureCategory.SOURCE_UNAVAILABLE:
      return buildResult('VALIDATION', classified.code, true, false, classified.message, exception);
    case AiFailureCategory.PROVIDER_TIMEOUT:
    case AiFailureCategory.REQUEST_TIMEOUT:
      return buildResult(
        'PROVIDER_TIMEOUT',
        classified.code,
        false,
        true,
        classified.message,
        exception,
      );
    case AiFailureCategory.PROVIDER_UNAVAILABLE:
      return buildResult(
        'PROVIDER_UNAVAILABLE',
        classified.code,
        false,
        true,
        classified.message,
        exception,
      );
    case AiFailureCategory.RETRIEVAL_UNAVAILABLE:
      return buildResult(
        'RETRIEVAL_FAILED',
        classified.code,
        false,
        classified.isRetryable,
        classified.message,
        exception,
      );
    case AiFailureCategory.GENERATION_FAILED:
    case AiFailureCategory.STREAM_INTERRUPTED:
      return buildResult(
        'GENERATION_FAILED',
        classified.code,
        false,
        classified.isRetryable,
        classified.message,
        exception,
      );
    case AiFailureCategory.UPLOAD_FAILED:
    case AiFailureCategory.INGESTION_FAILED:
      return buildResult(
        'INGESTION_FAILED',
        classified.code,
        false,
        classified.isRetryable,
        classified.message,
        exception,
      );
    case AiFailureCategory.INTERNAL_ERROR:
    default:
      return buildResult(
        'INTERNAL',
        classified.code,
        false,
        false,
        'An unexpected internal AI error occurred.',
        exception,
      );
  }
}
