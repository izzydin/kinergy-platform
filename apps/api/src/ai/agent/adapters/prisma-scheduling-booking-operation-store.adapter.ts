import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import type { BookingOperationLifecycleStatus } from '../contracts/scheduling-booking-operation.contract';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import type {
  AcquireOperationOutcome,
  DurableBookingOperationRecord,
  DurableOperationInput,
  ISchedulingBookingOperationStorePort,
} from '../ports/scheduling-booking-operation-store.port';

interface RawOperationRow {
  operation_id: string;
  idempotency_key: string;
  tenant_id: string;
  facility_id: string | null;
  actor_id: string;
  conversation_id: string;
  proposal_hash: string;
  status: string;
  appointment_id: string | null;
  appointment_status: string | null;
  error_code: string | null;
  message: string | null;
}

/**
 * PostgreSQL-backed durable booking operation store using atomic row locks
 * and PostgreSQL advisory locks to prevent duplicate appointment creation and
 * serialize concurrent overlapping slot bookings across processes (AI-13.6.5).
 */
@Injectable()
export class PrismaSchedulingBookingOperationStoreAdapter implements ISchedulingBookingOperationStorePort {
  constructor(private readonly prisma: PrismaService) {}

  public async acquireForExecution(params: {
    readonly operation: DurableOperationInput;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<AcquireOperationOutcome> {
    const { operation, trustedContext } = params;
    const snapshotPayload =
      'snapshot' in operation
        ? operation.snapshot
        : {
            originalAppointment: operation.originalAppointment,
            ...(operation.operationType === 'RESCHEDULE'
              ? { proposedChanges: operation.proposedChanges }
              : { reason: operation.reason }),
          };

    return this.prisma.$transaction(async (tx) => {
      const inserted = await tx.$queryRawUnsafe<Array<{ operation_id: string }>>(
        `INSERT INTO ai_scheduling_booking_operations (
          operation_id, idempotency_key, tenant_id, facility_id, actor_id,
          conversation_id, proposal_hash, status, snapshot_json, expires_at, confirmed_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::timestamptz, $11::timestamptz)
        ON CONFLICT (idempotency_key) DO NOTHING
        RETURNING operation_id`,
        operation.operationId,
        operation.idempotencyKey,
        trustedContext.tenantId,
        trustedContext.facilityId ?? null,
        trustedContext.actorId,
        trustedContext.conversationId,
        operation.proposalHash,
        'EXECUTING',
        JSON.stringify(snapshotPayload),
        operation.expiresAtIso,
        operation.confirmedAtIso,
      );

      if (inserted.length > 0) {
        return { outcome: 'ACQUIRED' };
      }

      const rows = await tx.$queryRawUnsafe<RawOperationRow[]>(
        `SELECT operation_id, idempotency_key, tenant_id, facility_id, actor_id,
                conversation_id, proposal_hash, status, appointment_id, appointment_status,
                error_code, message
         FROM ai_scheduling_booking_operations
         WHERE idempotency_key = $1
         FOR UPDATE`,
        operation.idempotencyKey,
      );

      const row = rows[0];
      if (!row) {
        return { outcome: 'ACQUIRED' };
      }

      if (
        row.proposal_hash !== operation.proposalHash ||
        row.tenant_id !== trustedContext.tenantId ||
        row.actor_id !== trustedContext.actorId
      ) {
        return { outcome: 'PAYLOAD_MISMATCH' };
      }

      if (row.status === 'SUCCEEDED') {
        return {
          outcome: 'ALREADY_SUCCEEDED',
          appointmentId: row.appointment_id,
          appointmentStatus: row.appointment_status,
        };
      }

      if (row.status === 'EXECUTING') {
        return { outcome: 'IN_FLIGHT' };
      }

      if (row.status === 'OUTCOME_UNKNOWN') {
        return { outcome: 'OUTCOME_UNKNOWN' };
      }

      if (row.status === 'FAILED') {
        await tx.$executeRawUnsafe(
          `UPDATE ai_scheduling_booking_operations SET status = 'EXECUTING', updated_at = NOW() WHERE operation_id = $1`,
          row.operation_id,
        );
        return { outcome: 'ACQUIRED' };
      }

      return { outcome: 'OUTCOME_UNKNOWN' };
    });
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
    await this.prisma.$executeRawUnsafe(
      `UPDATE ai_scheduling_booking_operations
       SET status = $1,
           appointment_id = $2,
           appointment_status = $3,
           error_code = $4,
           message = $5,
           updated_at = NOW()
       WHERE operation_id = $6 AND proposal_hash = $7 AND status <> 'SUCCEEDED'`,
      params.status,
      params.appointmentId,
      params.appointmentStatus,
      params.errorCode,
      params.message,
      params.operationId,
      params.proposalHash,
    );
  }

  public async getOperationRecord(params: {
    readonly operationId: string;
    readonly tenantId: string;
  }): Promise<DurableBookingOperationRecord | null> {
    const rows = await this.prisma.$queryRawUnsafe<RawOperationRow[]>(
      `SELECT operation_id, idempotency_key, tenant_id, facility_id, actor_id,
              conversation_id, proposal_hash, status, appointment_id, appointment_status,
              error_code, message
       FROM ai_scheduling_booking_operations
       WHERE operation_id = $1 AND tenant_id = $2`,
      params.operationId,
      params.tenantId,
    );
    const row = rows[0];
    if (!row) {
      return null;
    }
    return {
      operationId: row.operation_id,
      idempotencyKey: row.idempotency_key,
      tenantId: row.tenant_id,
      facilityId: row.facility_id,
      actorId: row.actor_id,
      conversationId: row.conversation_id,
      proposalHash: row.proposal_hash,
      status: row.status as BookingOperationLifecycleStatus,
      appointmentId: row.appointment_id,
      appointmentStatus: row.appointment_status,
      errorCode: row.error_code,
      message: row.message,
    };
  }

  public async withSlotLock<T>(
    params: {
      readonly therapistId: string;
      readonly roomId: string;
      readonly startTimeIso: string;
    },
    fn: () => Promise<T>,
  ): Promise<T> {
    const keys = [
      this.hashToInt64(`therapist:${params.therapistId}:${params.startTimeIso.slice(0, 10)}`),
      this.hashToInt64(`room:${params.roomId}:${params.startTimeIso.slice(0, 10)}`),
    ].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));

    return await this.prisma.$transaction(async (tx) => {
      for (const lockKey of keys) {
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock($1::bigint)`, lockKey);
      }
      return await fn();
    });
  }

  private hashToInt64(input: string): string {
    const buf = createHash('sha256').update(input).digest();
    return buf.readBigInt64BE(0).toString();
  }
}
