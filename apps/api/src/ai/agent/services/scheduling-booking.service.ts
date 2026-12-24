import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  AppointmentConflictException,
  Clock,
  CreateAppointmentCommand,
  CreateAppointmentHandler,
  FindAppointmentsByRangeHandler,
  FindAppointmentsByRangeQuery,
  SystemClock,
} from '@kinergy-platform/core';
import { AI_METRICS_SERVICE, AiMetricsService } from '../../observability/ai-metrics.service';
import { AI_TRACING_SERVICE, AiTracingService } from '../../observability/ai-tracing.service';
import { SCHEDULING_CLOCK_TOKEN } from '../../../scheduling/scheduling.module';
import { InMemorySchedulingBookingOperationStoreAdapter } from '../adapters/in-memory-scheduling-booking-operation-store.adapter';
import type { BookingExecutionResult } from '../contracts/scheduling-booking.contract';
import type { PendingBookingOperation } from '../contracts/scheduling-booking-operation.contract';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import {
  type ISchedulingBookingOperationStorePort,
  SCHEDULING_BOOKING_OPERATION_STORE_PORT,
} from '../ports/scheduling-booking-operation-store.port';
import type { ISchedulingBookingPort } from '../ports/scheduling-booking.port';
import {
  type ISchedulingClientLookupPort,
  type ISchedulingProfessionalLookupPort,
  SCHEDULING_CLIENT_LOOKUP_PORT,
  SCHEDULING_PROFESSIONAL_LOOKUP_PORT,
} from '../ports/scheduling-identity-lookup.port';
import { SchedulingBookingOperationLifecycle } from './scheduling-booking-operation.lifecycle';

/**
 * Controlled application-level appointment creation service (AI-13.6.4 + AI-13.6.5).
 *
 * Enforces durable idempotency via ISchedulingBookingOperationStorePort, serializes
 * overlapping slot executions, revalidates authorization and entity eligibility,
 * delegates to Kynergy's authoritative CreateAppointmentHandler, and supports
 * uncertain-outcome reconciliation.
 */
@Injectable()
export class SchedulingBookingService implements ISchedulingBookingPort {
  private readonly logger = new Logger(SchedulingBookingService.name);
  private readonly lifecycle = new SchedulingBookingOperationLifecycle();

  constructor(
    @Optional()
    private readonly createAppointmentHandler?: CreateAppointmentHandler,
    @Optional()
    @Inject(SCHEDULING_CLIENT_LOOKUP_PORT)
    private readonly clientLookup?: ISchedulingClientLookupPort,
    @Optional()
    @Inject(SCHEDULING_PROFESSIONAL_LOOKUP_PORT)
    private readonly professionalLookup?: ISchedulingProfessionalLookupPort,
    @Optional()
    @Inject(SCHEDULING_CLOCK_TOKEN)
    private readonly clock: Clock = new SystemClock(),
    @Optional()
    @Inject(SCHEDULING_BOOKING_OPERATION_STORE_PORT)
    private readonly operationStore: ISchedulingBookingOperationStorePort = new InMemorySchedulingBookingOperationStoreAdapter(),
    @Optional()
    private readonly findAppointmentsByRangeHandler?: FindAppointmentsByRangeHandler,
    @Optional()
    @Inject(AI_TRACING_SERVICE)
    private readonly tracingService?: AiTracingService,
    @Optional()
    @Inject(AI_METRICS_SERVICE)
    private readonly metricsService?: AiMetricsService,
  ) {}

  public async executeConfirmedBooking(params: {
    readonly operation: PendingBookingOperation;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<BookingExecutionResult> {
    const { operation, trustedContext } = params;
    const startedAt = Date.now();
    const recordBusinessMetric = (result: BookingExecutionResult): BookingExecutionResult => {
      const durationMs = Date.now() - startedAt;
      this.metricsService?.recordSchedulingOperation({
        operationType: 'BOOK',
        outcome: result.status,
        durationMs,
      });
      if (result.status === 'UNAUTHORIZED') {
        this.metricsService?.recordSchedulingSecurityEvent({
          boundary: 'booking_service',
          reasonCode: 'UNAUTHORIZED',
        });
      }
      return result;
    };

    if (!this.tracingService) {
      return recordBusinessMetric(await this.executeConfirmedBookingInner(params));
    }
    return this.tracingService.startSpan(
      {
        name: 'scheduling.operation.book',
        kind: 'INTERNAL',
        attributes: {
          'ai.operation': 'scheduling.operation.book',
          'ai.operation_id': operation.operationId,
          'ai.operation_type': 'BOOK',
          'ai.execution_id': trustedContext.executionId,
          ...(trustedContext.correlationId
            ? { 'ai.correlation_id': trustedContext.correlationId }
            : {}),
          ...(trustedContext.requestId ? { 'ai.request_id': trustedContext.requestId } : {}),
        },
      },
      async (span) => {
        const result = recordBusinessMetric(await this.executeConfirmedBookingInner(params));
        span.setAttribute('ai.operation_outcome', result.status);
        span.setOutcome(
          result.status === 'CREATED' || result.status === 'ALREADY_COMPLETED'
            ? 'SUCCESS'
            : 'FAILED',
        );
        return result;
      },
    );
  }

  private async executeConfirmedBookingInner(params: {
    readonly operation: PendingBookingOperation;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<BookingExecutionResult> {
    const { operation, trustedContext } = params;

    const authCheck = this.lifecycle.validateActorAndScope(operation, trustedContext);
    if (!authCheck.ok) {
      return this.failResult(operation, 'UNAUTHORIZED', authCheck.message);
    }

    if (operation.status === 'SUCCEEDED' && operation.executionResult?.appointmentId) {
      return {
        status: 'ALREADY_COMPLETED',
        operationId: operation.operationId,
        appointmentId: operation.executionResult.appointmentId,
        appointmentStatus: operation.executionResult.appointmentStatus,
        startTimeIso: operation.snapshot.startTimeIso,
        endTimeIso: operation.snapshot.endTimeIso,
        roomId: operation.snapshot.roomId,
        serviceType: operation.snapshot.serviceType,
        actorId: trustedContext.actorId,
        message: 'This booking operation has already been completed.',
      };
    }

    if (operation.status === 'OUTCOME_UNKNOWN') {
      return this.reconcileOperation({ operation, trustedContext });
    }

    // 1. Validate operation schema, hash, expiration, actor, scope, and permissions
    const canExec = this.lifecycle.canExecuteOperation({
      operation,
      trustedContext,
      now: this.clock.now(),
    });
    if (!canExec.ok) {
      const mappedStatus =
        canExec.reasonCode === 'PROPOSAL_EXPIRED'
          ? 'EXPIRED'
          : canExec.reasonCode === 'RECONCILIATION_REQUIRED'
            ? 'OUTCOME_UNKNOWN'
            : canExec.reasonCode === 'ACTOR_MISMATCH' ||
                canExec.reasonCode === 'SCOPE_MISMATCH' ||
                canExec.reasonCode === 'UNAUTHORIZED'
              ? 'UNAUTHORIZED'
              : 'INVALID_OPERATION_STATE';

      return this.failResult(operation, mappedStatus, canExec.message);
    }

    // 2. Atomically acquire durable operation execution lock
    const acquired = await this.operationStore.acquireForExecution({ operation, trustedContext });
    if (acquired.outcome === 'PAYLOAD_MISMATCH') {
      return this.failResult(
        operation,
        'INVALID_OPERATION_STATE',
        'Idempotency key reuse with a modified booking payload is not permitted.',
      );
    }
    if (acquired.outcome === 'ALREADY_SUCCEEDED') {
      return {
        status: 'ALREADY_COMPLETED',
        operationId: operation.operationId,
        appointmentId: acquired.appointmentId,
        appointmentStatus: acquired.appointmentStatus,
        startTimeIso: operation.snapshot.startTimeIso,
        endTimeIso: operation.snapshot.endTimeIso,
        roomId: operation.snapshot.roomId,
        serviceType: operation.snapshot.serviceType,
        actorId: trustedContext.actorId,
        message: 'This booking operation was already completed.',
      };
    }
    if (acquired.outcome === 'IN_FLIGHT' || acquired.outcome === 'OUTCOME_UNKNOWN') {
      return this.reconcileOperation({ operation, trustedContext });
    }

    // 3. Revalidate beneficiary & professional eligibility
    if (this.clientLookup) {
      const client = await this.clientLookup.getClientById({
        clientId: operation.snapshot.clientId,
        trustedContext,
      });
      if (!client) {
        const msg = 'Selected client is no longer accessible or eligible in this scope.';
        await this.recordSafeOutcome(operation, 'FAILED', null, null, 'ELIGIBILITY_FAILED', msg);
        return this.failResult(operation, 'ELIGIBILITY_FAILED', msg);
      }
    }

    if (this.professionalLookup) {
      const professional = await this.professionalLookup.getProfessionalById({
        professionalId: operation.snapshot.therapistId,
        trustedContext,
      });
      if (!professional) {
        const msg = 'Selected professional is no longer accessible or eligible in this scope.';
        await this.recordSafeOutcome(operation, 'FAILED', null, null, 'ELIGIBILITY_FAILED', msg);
        return this.failResult(operation, 'ELIGIBILITY_FAILED', msg);
      }
    }

    if (!this.createAppointmentHandler) {
      const msg = 'Appointment creation capability is not configured.';
      await this.recordSafeOutcome(operation, 'FAILED', null, null, 'INFRASTRUCTURE_FAILURE', msg);
      return this.failResult(operation, 'INFRASTRUCTURE_FAILURE', msg);
    }

    // 4. Serialize overlapping slot creation and delegate to CreateAppointmentHandler
    return this.operationStore.withSlotLock(
      {
        therapistId: operation.snapshot.therapistId,
        roomId: operation.snapshot.roomId,
        startTimeIso: operation.snapshot.startTimeIso,
      },
      async () => {
        try {
          const command = new CreateAppointmentCommand(
            {
              clientId: operation.snapshot.clientId,
              therapistId: operation.snapshot.therapistId,
              roomId: operation.snapshot.roomId,
              type: operation.snapshot.serviceType,
              startTime: operation.snapshot.startTimeIso,
              endTime: operation.snapshot.endTimeIso,
              requestToken: operation.idempotencyKey,
            },
            undefined,
            undefined,
            { tenantId: trustedContext.tenantId },
          );

          const appResult = await this.createAppointmentHandler!.execute(command);
          if (!appResult.isSuccess) {
            const errText = appResult.getError();
            if (
              /ECONNREFUSED|ECONNRESET|ETIMEDOUT|postgres:\/\/|database|connection/i.test(errText)
            ) {
              this.logger.warn(
                `Booking execution failed in handler: operationId=${operation.operationId} conversationId=${trustedContext.conversationId} reason=${errText}`,
              );
              const msg =
                'Unable to complete appointment creation right now due to an operational failure.';
              await this.recordSafeOutcome(
                operation,
                'FAILED',
                null,
                null,
                'INFRASTRUCTURE_FAILURE',
                msg,
              );
              return this.failResult(operation, 'INFRASTRUCTURE_FAILURE', msg);
            }

            const isDuplicate = /duplicate request detected/i.test(errText);
            if (isDuplicate) {
              return this.reconcileOperation({ operation, trustedContext });
            }

            const msg = this.sanitizeValidationMessage(errText);
            await this.recordSafeOutcome(operation, 'FAILED', null, null, 'VALIDATION_FAILED', msg);
            return this.failResult(operation, 'VALIDATION_FAILED', msg);
          }

          const dto = appResult.getValue();
          await this.recordSafeOutcome(
            operation,
            'SUCCEEDED',
            dto.id,
            dto.status,
            null,
            'Appointment created successfully.',
          );

          return {
            status: 'CREATED',
            operationId: operation.operationId,
            appointmentId: dto.id,
            appointmentStatus: dto.status,
            startTimeIso: dto.startTime,
            endTimeIso: dto.endTime,
            roomId: dto.roomId,
            serviceType: operation.snapshot.serviceType,
            actorId: trustedContext.actorId,
            message: 'Appointment created successfully.',
          };
        } catch (error: unknown) {
          if (error instanceof AppointmentConflictException) {
            const msg =
              'The selected appointment slot is no longer available due to a scheduling conflict.';
            await this.recordSafeOutcome(operation, 'FAILED', null, null, 'SLOT_CONFLICT', msg);
            return this.failResult(operation, 'SLOT_CONFLICT', msg);
          }

          const reason = error instanceof Error ? error.message : String(error);
          this.logger.warn(
            `Booking execution uncertain/failed: operationId=${operation.operationId} conversationId=${trustedContext.conversationId} reason=${reason}`,
          );
          const msg =
            'Unable to confirm appointment creation outcome due to an operational error. Reconciliation is required.';
          await this.recordSafeOutcome(
            operation,
            'OUTCOME_UNKNOWN',
            null,
            null,
            'INFRASTRUCTURE_FAILURE',
            msg,
          );
          return this.failResult(operation, 'OUTCOME_UNKNOWN', msg);
        }
      },
    );
  }

  public async reconcileOperation(params: {
    readonly operation: PendingBookingOperation;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<BookingExecutionResult> {
    const { operation, trustedContext } = params;

    const record = await this.operationStore.getOperationRecord({
      operationId: operation.operationId,
      tenantId: trustedContext.tenantId,
    });

    if (record && record.proposalHash !== operation.proposalHash) {
      return this.failResult(
        operation,
        'INVALID_OPERATION_STATE',
        'Durable operation record does not match the supplied proposal payload.',
      );
    }

    if (record?.status === 'SUCCEEDED' && record.appointmentId) {
      return {
        status: 'ALREADY_COMPLETED',
        operationId: operation.operationId,
        appointmentId: record.appointmentId,
        appointmentStatus: record.appointmentStatus,
        startTimeIso: operation.snapshot.startTimeIso,
        endTimeIso: operation.snapshot.endTimeIso,
        roomId: operation.snapshot.roomId,
        serviceType: operation.snapshot.serviceType,
        actorId: trustedContext.actorId,
        message: 'Reconciled: appointment was already created for this operation.',
      };
    }

    if (this.findAppointmentsByRangeHandler) {
      try {
        const rangeRes = await this.findAppointmentsByRangeHandler.execute(
          new FindAppointmentsByRangeQuery(
            {
              startTime: operation.snapshot.startTimeIso,
              endTime: operation.snapshot.endTimeIso,
              therapistId: operation.snapshot.therapistId,
              clientId: operation.snapshot.clientId,
              roomId: operation.snapshot.roomId,
            },
            undefined,
            undefined,
            { tenantId: trustedContext.tenantId },
          ),
        );

        if (rangeRes.isSuccess) {
          const match = rangeRes
            .getValue()
            .find(
              (a) =>
                a.status !== 'CANCELLED' &&
                a.startTime === operation.snapshot.startTimeIso &&
                a.endTime === operation.snapshot.endTimeIso &&
                a.clientId === operation.snapshot.clientId &&
                a.therapistId === operation.snapshot.therapistId &&
                a.roomId === operation.snapshot.roomId,
            );

          if (match) {
            await this.recordSafeOutcome(
              operation,
              'SUCCEEDED',
              match.id,
              match.status,
              null,
              'Reconciled from authoritative appointment store.',
            );
            return {
              status: 'ALREADY_COMPLETED',
              operationId: operation.operationId,
              appointmentId: match.id,
              appointmentStatus: match.status,
              startTimeIso: match.startTime,
              endTimeIso: match.endTime,
              roomId: match.roomId,
              serviceType: operation.snapshot.serviceType,
              actorId: trustedContext.actorId,
              message: 'Reconciled: appointment was already created for this operation.',
            };
          }
        }
      } catch (err: unknown) {
        this.logger.warn(
          `Reconciliation lookup failed: operationId=${operation.operationId} reason=${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return this.failResult(
      operation,
      'OUTCOME_UNKNOWN',
      'Booking execution outcome is unknown and could not be reconciled automatically.',
    );
  }

  private async recordSafeOutcome(
    operation: PendingBookingOperation,
    status: 'SUCCEEDED' | 'FAILED' | 'OUTCOME_UNKNOWN',
    appointmentId: string | null,
    appointmentStatus: string | null,
    errorCode: string | null,
    message: string | null,
  ): Promise<void> {
    await this.operationStore.recordOutcome({
      operationId: operation.operationId,
      proposalHash: operation.proposalHash,
      status,
      appointmentId,
      appointmentStatus,
      errorCode,
      message,
    });
  }

  private failResult(
    operation: PendingBookingOperation,
    status: BookingExecutionResult['status'],
    message: string,
  ): BookingExecutionResult {
    return {
      status,
      operationId: operation.operationId,
      appointmentId: null,
      appointmentStatus: null,
      startTimeIso: null,
      endTimeIso: null,
      roomId: null,
      serviceType: null,
      actorId: null,
      message,
    };
  }

  private sanitizeValidationMessage(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) {
      return 'Appointment details failed domain validation.';
    }
    if (/prisma|postgres|sql|select |insert |update |constraint|econn|stack|at \//i.test(trimmed)) {
      return 'Appointment details failed domain validation.';
    }
    return trimmed.slice(0, 200);
  }
}
