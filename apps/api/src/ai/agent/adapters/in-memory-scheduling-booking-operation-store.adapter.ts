import { Injectable } from '@nestjs/common';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import type {
  AcquireOperationOutcome,
  DurableBookingOperationRecord,
  DurableOperationInput,
  ISchedulingBookingOperationStorePort,
} from '../ports/scheduling-booking-operation-store.port';

@Injectable()
export class InMemorySchedulingBookingOperationStoreAdapter implements ISchedulingBookingOperationStorePort {
  private readonly recordsById = new Map<string, DurableBookingOperationRecord>();
  private readonly idByIdempotencyKey = new Map<string, string>();
  private readonly slotQueues = new Map<string, Promise<unknown>>();

  public async acquireForExecution(params: {
    readonly operation: DurableOperationInput;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<AcquireOperationOutcome> {
    const { operation, trustedContext } = params;
    const existingId =
      this.idByIdempotencyKey.get(operation.idempotencyKey) ?? operation.operationId;
    const existing = this.recordsById.get(existingId);

    if (existing) {
      if (
        existing.proposalHash !== operation.proposalHash ||
        existing.tenantId !== trustedContext.tenantId ||
        existing.actorId !== trustedContext.actorId
      ) {
        return { outcome: 'PAYLOAD_MISMATCH' };
      }
      if (existing.status === 'SUCCEEDED') {
        return {
          outcome: 'ALREADY_SUCCEEDED',
          appointmentId: existing.appointmentId,
          appointmentStatus: existing.appointmentStatus,
        };
      }
      if (existing.status === 'EXECUTING') {
        return { outcome: 'IN_FLIGHT' };
      }
      if (existing.status === 'OUTCOME_UNKNOWN') {
        return { outcome: 'OUTCOME_UNKNOWN' };
      }
    }

    const record: DurableBookingOperationRecord = {
      operationId: operation.operationId,
      idempotencyKey: operation.idempotencyKey,
      tenantId: trustedContext.tenantId,
      facilityId: trustedContext.facilityId ?? null,
      actorId: trustedContext.actorId,
      conversationId: trustedContext.conversationId,
      proposalHash: operation.proposalHash,
      status: 'EXECUTING',
      appointmentId: null,
      appointmentStatus: null,
      errorCode: null,
      message: null,
    };

    this.recordsById.set(operation.operationId, record);
    this.idByIdempotencyKey.set(operation.idempotencyKey, operation.operationId);
    return { outcome: 'ACQUIRED' };
  }

  public async recordOutcome(params: {
    readonly operationId: string;
    readonly proposalHash: string;
    readonly status: 'SUCCEEDED' | 'FAILED' | 'OUTCOME_UNKNOWN';
    readonly appointmentId: string | null;
    readonly appointmentStatus: string | null;
    readonly errorCode: string | null;
    readonly message: string | null;
  }): Promise<void> {
    const existing = this.recordsById.get(params.operationId);
    if (
      !existing ||
      existing.proposalHash !== params.proposalHash ||
      existing.status === 'SUCCEEDED'
    ) {
      return;
    }
    this.recordsById.set(params.operationId, {
      ...existing,
      status: params.status,
      appointmentId: params.appointmentId,
      appointmentStatus: params.appointmentStatus,
      errorCode: params.errorCode,
      message: params.message,
    });
  }

  public async getOperationRecord(params: {
    readonly operationId: string;
    readonly tenantId: string;
  }): Promise<DurableBookingOperationRecord | null> {
    const rec = this.recordsById.get(params.operationId);
    if (!rec || rec.tenantId !== params.tenantId) {
      return null;
    }
    return rec;
  }

  public async withSlotLock<T>(
    params: {
      readonly therapistId: string;
      readonly roomId: string;
      readonly startTimeIso: string;
    },
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = `${params.therapistId}:${params.startTimeIso.slice(0, 10)}`;
    const prev = this.slotQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.then(() => gate);
    this.slotQueues.set(key, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.slotQueues.get(key) === next) {
        this.slotQueues.delete(key);
      }
    }
  }
}
