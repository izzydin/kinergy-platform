import {
  IdempotencyKeyRequiredException,
  IdempotencyKeyReuseException,
  IdempotencyOperationInProgressException,
  IdempotencyReconciliationRequiredException,
} from '../../domain/exceptions/idempotency.exceptions';
import { SchedulingUnitOfWork } from './scheduling-unit-of-work.port';
import type {
  RecurrenceObservabilityPort,
  RecurrenceOperationType as ObsOperationType,
} from '../recurrence/recurrence-observability.port';
import { safeEmitRecurrenceEvent } from '../recurrence/recurrence-observability.port';

export enum RecurrenceCommandOperationType {
  CREATE_RECURRENCE_SERIES = 'CREATE_RECURRENCE_SERIES',
  EDIT_FUTURE_OCCURRENCES = 'EDIT_FUTURE_OCCURRENCES',
}

export enum RecurrenceCommandIdempotencyStatus {
  IN_PROGRESS = 'IN_PROGRESS',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  OUTCOME_UNKNOWN = 'OUTCOME_UNKNOWN',
}

export interface RecurrenceIdempotencyRecord<TResult = unknown> {
  readonly id: string;
  readonly tenantId: string;
  readonly operationType: RecurrenceCommandOperationType;
  readonly idempotencyKey: string;
  readonly requestFingerprint: string;
  readonly status: RecurrenceCommandIdempotencyStatus;
  readonly resultJson: TResult | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

export class IdempotencyRecordConflictError extends Error {
  constructor(
    public readonly tenantId: string,
    public readonly operationType: RecurrenceCommandOperationType,
    public readonly idempotencyKey: string,
    cause?: unknown,
  ) {
    super(
      `Concurrent idempotency conflict for '${operationType}' key '${idempotencyKey}'.`,
      cause !== undefined ? { cause } : undefined,
    );
    this.name = 'IdempotencyRecordConflictError';
  }
}

export interface RecurrenceIdempotencyPort {
  findByScope<TResult = unknown>(
    tenantId: string,
    operationType: RecurrenceCommandOperationType,
    idempotencyKey: string,
  ): Promise<RecurrenceIdempotencyRecord<TResult> | null>;

  createInProgress(params: {
    tenantId: string;
    operationType: RecurrenceCommandOperationType;
    idempotencyKey: string;
    requestFingerprint: string;
  }): Promise<RecurrenceIdempotencyRecord>;

  retryFromFailed(params: {
    tenantId: string;
    operationType: RecurrenceCommandOperationType;
    idempotencyKey: string;
    requestFingerprint: string;
  }): Promise<boolean>;

  markCompleted<TResult>(params: {
    tenantId: string;
    operationType: RecurrenceCommandOperationType;
    idempotencyKey: string;
    resultJson: TResult;
  }): Promise<void>;
}

export const RECURRENCE_IDEMPOTENCY_PORT = Symbol('RecurrenceIdempotencyPort');

/**
 * Computes a deterministic, environment-independent fingerprint over canonicalized
 * semantic command input (excluding volatile commandId/timestamp metadata).
 */
export function computeRecurrenceRequestFingerprint(payload: Record<string, unknown>): string {
  const canonicalize = (value: unknown): unknown => {
    if (value instanceof Date) {
      return value.toISOString();
    }
    if (Array.isArray(value)) {
      return value.map((item) => canonicalize(item));
    }
    if (value !== null && typeof value === 'object') {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        const entry = (value as Record<string, unknown>)[key];
        if (entry !== undefined) {
          sorted[key] = canonicalize(entry);
        }
      }
      return sorted;
    }
    return value;
  };

  const serialized = JSON.stringify(canonicalize(payload));
  // Pure FNV-1a 64-bit dual-lane hex digest (framework/Node-crypto independent for domain/application purity)
  let h1 = 0xcbf29ce484222325n;
  let h2 = 0x84222325cbf29ce4n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < serialized.length; i++) {
    const code = BigInt(serialized.charCodeAt(i));
    h1 = ((h1 ^ code) * prime) & mask;
    h2 = ((h2 ^ (code + BigInt(i))) * prime) & mask;
  }
  return `${h1.toString(16).padStart(16, '0')}${h2.toString(16).padStart(16, '0')}`;
}

export async function executeWithRecurrenceIdempotency<TResult>(params: {
  unitOfWork: SchedulingUnitOfWork;
  idempotencyPort: RecurrenceIdempotencyPort;
  tenantId: string;
  operationType: RecurrenceCommandOperationType;
  idempotencyKey?: string;
  requestFingerprint: string;
  work: () => Promise<TResult>;
  observability?: RecurrenceObservabilityPort;
  actorId?: string;
  correlationId?: string;
  onOutcome?: (meta: { replayed: boolean; idempotencyOperationId?: string }) => void;
}): Promise<TResult> {
  const startedAt = Date.now();
  const obsOpType = params.operationType as unknown as ObsOperationType;
  const trimmedKey = typeof params.idempotencyKey === 'string' ? params.idempotencyKey.trim() : '';
  if (!trimmedKey) {
    safeEmitRecurrenceEvent(params.observability, {
      eventName: 'recurrence.idempotency.evaluated',
      operationType: obsOpType,
      outcome: 'VALIDATION_FAILED',
      tenantId: params.tenantId,
      actorId: params.actorId,
      correlationId: params.correlationId,
      errorCode: 'IDEMPOTENCY_KEY_REQUIRED',
      durationMs: Date.now() - startedAt,
      timestamp: new Date().toISOString(),
    });
    throw new IdempotencyKeyRequiredException(params.operationType);
  }

  let outcomeReplayed = false;
  let idempotencyOperationId: string | undefined;

  const resolveExisting = (existing: RecurrenceIdempotencyRecord<TResult>): 'RETRY' | TResult => {
    idempotencyOperationId = existing.id;
    if (existing.requestFingerprint !== params.requestFingerprint) {
      safeEmitRecurrenceEvent(params.observability, {
        eventName: 'recurrence.idempotency.evaluated',
        operationType: obsOpType,
        outcome: 'CONFLICT',
        tenantId: params.tenantId,
        actorId: params.actorId,
        correlationId: params.correlationId,
        idempotencyOperationId: existing.id,
        errorCode: 'IDEMPOTENCY_KEY_REUSE_CONFLICT',
        durationMs: Date.now() - startedAt,
        timestamp: new Date().toISOString(),
      });
      throw new IdempotencyKeyReuseException(params.operationType, trimmedKey);
    }
    if (existing.status === RecurrenceCommandIdempotencyStatus.COMPLETED) {
      if (existing.resultJson === null) {
        safeEmitRecurrenceEvent(params.observability, {
          eventName: 'recurrence.idempotency.evaluated',
          operationType: obsOpType,
          outcome: 'RECONCILIATION_REQUIRED',
          tenantId: params.tenantId,
          actorId: params.actorId,
          correlationId: params.correlationId,
          idempotencyOperationId: existing.id,
          errorCode: 'IDEMPOTENCY_RECONCILIATION_REQUIRED',
          durationMs: Date.now() - startedAt,
          timestamp: new Date().toISOString(),
        });
        throw new IdempotencyReconciliationRequiredException(params.operationType, trimmedKey);
      }
      outcomeReplayed = true;
      return existing.resultJson;
    }
    if (existing.status === RecurrenceCommandIdempotencyStatus.IN_PROGRESS) {
      safeEmitRecurrenceEvent(params.observability, {
        eventName: 'recurrence.idempotency.evaluated',
        operationType: obsOpType,
        outcome: 'CONFLICT',
        tenantId: params.tenantId,
        actorId: params.actorId,
        correlationId: params.correlationId,
        idempotencyOperationId: existing.id,
        errorCode: 'IDEMPOTENCY_OPERATION_IN_PROGRESS',
        durationMs: Date.now() - startedAt,
        timestamp: new Date().toISOString(),
      });
      throw new IdempotencyOperationInProgressException(params.operationType, trimmedKey);
    }
    if (existing.status === RecurrenceCommandIdempotencyStatus.OUTCOME_UNKNOWN) {
      safeEmitRecurrenceEvent(params.observability, {
        eventName: 'recurrence.idempotency.evaluated',
        operationType: obsOpType,
        outcome: 'RECONCILIATION_REQUIRED',
        tenantId: params.tenantId,
        actorId: params.actorId,
        correlationId: params.correlationId,
        idempotencyOperationId: existing.id,
        errorCode: 'IDEMPOTENCY_RECONCILIATION_REQUIRED',
        durationMs: Date.now() - startedAt,
        timestamp: new Date().toISOString(),
      });
      throw new IdempotencyReconciliationRequiredException(params.operationType, trimmedKey);
    }
    return 'RETRY';
  };

  try {
    const txResult = await params.unitOfWork.executeInTransaction(async () => {
      const existing = await params.idempotencyPort.findByScope<TResult>(
        params.tenantId,
        params.operationType,
        trimmedKey,
      );
      if (existing) {
        const resolution = resolveExisting(existing);
        if (resolution !== 'RETRY') {
          return resolution;
        }
        const claimed = await params.idempotencyPort.retryFromFailed({
          tenantId: params.tenantId,
          operationType: params.operationType,
          idempotencyKey: trimmedKey,
          requestFingerprint: params.requestFingerprint,
        });
        if (!claimed) {
          throw new IdempotencyOperationInProgressException(params.operationType, trimmedKey);
        }
      } else {
        const created = await params.idempotencyPort.createInProgress({
          tenantId: params.tenantId,
          operationType: params.operationType,
          idempotencyKey: trimmedKey,
          requestFingerprint: params.requestFingerprint,
        });
        idempotencyOperationId = created.id;
      }

      const result = await params.work();

      await params.idempotencyPort.markCompleted({
        tenantId: params.tenantId,
        operationType: params.operationType,
        idempotencyKey: trimmedKey,
        resultJson: result,
      });

      return result;
    });

    params.onOutcome?.({ replayed: outcomeReplayed, idempotencyOperationId });
    safeEmitRecurrenceEvent(params.observability, {
      eventName: 'recurrence.idempotency.evaluated',
      operationType: obsOpType,
      outcome: outcomeReplayed ? 'REPLAYED' : 'SUCCEEDED',
      tenantId: params.tenantId,
      actorId: params.actorId,
      correlationId: params.correlationId,
      idempotencyOperationId,
      durationMs: Date.now() - startedAt,
      timestamp: new Date().toISOString(),
    });
    return txResult;
  } catch (error: unknown) {
    if (error instanceof IdempotencyRecordConflictError) {
      const raced = await params.idempotencyPort.findByScope<TResult>(
        params.tenantId,
        params.operationType,
        trimmedKey,
      );
      if (raced) {
        const resolution = resolveExisting(raced);
        if (resolution !== 'RETRY') {
          params.onOutcome?.({ replayed: true, idempotencyOperationId: raced.id });
          safeEmitRecurrenceEvent(params.observability, {
            eventName: 'recurrence.idempotency.evaluated',
            operationType: obsOpType,
            outcome: 'REPLAYED',
            tenantId: params.tenantId,
            actorId: params.actorId,
            correlationId: params.correlationId,
            idempotencyOperationId: raced.id,
            durationMs: Date.now() - startedAt,
            timestamp: new Date().toISOString(),
          });
          return resolution;
        }
      }
      safeEmitRecurrenceEvent(params.observability, {
        eventName: 'recurrence.idempotency.evaluated',
        operationType: obsOpType,
        outcome: 'CONFLICT',
        tenantId: params.tenantId,
        actorId: params.actorId,
        correlationId: params.correlationId,
        errorCode: 'IDEMPOTENCY_OPERATION_IN_PROGRESS',
        durationMs: Date.now() - startedAt,
        timestamp: new Date().toISOString(),
      });
      throw new IdempotencyOperationInProgressException(params.operationType, trimmedKey);
    }
    throw error;
  }
}
