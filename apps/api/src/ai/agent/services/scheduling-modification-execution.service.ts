import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  AppointmentConflictException,
  CancelAppointmentCommand,
  CancelAppointmentHandler,
  Clock,
  GetAppointmentByIdHandler,
  GetAppointmentByIdQuery,
  OptimisticLockException,
  RescheduleAppointmentCommand,
  RescheduleAppointmentHandler,
  SystemClock,
} from '@kinergy-platform/core';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { AI_METRICS_SERVICE, AiMetricsService } from '../../observability/ai-metrics.service';
import { AI_TRACING_SERVICE, AiTracingService } from '../../observability/ai-tracing.service';
import { SCHEDULING_CLOCK_TOKEN } from '../../../scheduling/controllers/appointments.controller';
import { InMemorySchedulingBookingOperationStoreAdapter } from '../adapters/in-memory-scheduling-booking-operation-store.adapter';
import type {
  CancelExecutionResult,
  CancelExecutionStatus,
  RescheduleExecutionResult,
  RescheduleExecutionStatus,
} from '../contracts/scheduling-modification-execution.contract';
import type {
  PendingCancelOperation,
  PendingRescheduleOperation,
} from '../contracts/scheduling-modification-operation.contract';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import {
  type ISchedulingBookingOperationStorePort,
  SCHEDULING_BOOKING_OPERATION_STORE_PORT,
} from '../ports/scheduling-booking-operation-store.port';
import {
  type ISchedulingClientLookupPort,
  SCHEDULING_CLIENT_LOOKUP_PORT,
} from '../ports/scheduling-identity-lookup.port';
import type { ISchedulingModificationExecutionPort } from '../ports/scheduling-modification-execution.port';
import { SchedulingModificationOperationLifecycle } from './scheduling-modification-operation.lifecycle';

const RESCHEDULABLE_STATUSES = new Set(['SCHEDULED', 'CONFIRMED', 'RESCHEDULED']);
const TERMINAL_STATUSES = new Set(['COMPLETED', 'CANCELLED', 'NO_SHOW']);

@Injectable()
export class SchedulingModificationExecutionService implements ISchedulingModificationExecutionPort {
  private readonly logger = new Logger(SchedulingModificationExecutionService.name);
  private readonly lifecycle = new SchedulingModificationOperationLifecycle();

  constructor(
    @Optional()
    private readonly rescheduleAppointmentHandler?: RescheduleAppointmentHandler,
    @Optional()
    private readonly cancelAppointmentHandler?: CancelAppointmentHandler,
    @Optional()
    private readonly getAppointmentByIdHandler?: GetAppointmentByIdHandler,
    @Optional()
    @Inject(SCHEDULING_CLIENT_LOOKUP_PORT)
    private readonly clientLookup?: ISchedulingClientLookupPort,
    @Optional()
    @Inject(SCHEDULING_CLOCK_TOKEN)
    private readonly clock: Clock = new SystemClock(),
    @Optional()
    @Inject(SCHEDULING_BOOKING_OPERATION_STORE_PORT)
    private readonly operationStore: ISchedulingBookingOperationStorePort = new InMemorySchedulingBookingOperationStoreAdapter(),
    @Optional()
    @Inject(AI_TRACING_SERVICE)
    private readonly tracingService?: AiTracingService,
    @Optional()
    @Inject(AI_METRICS_SERVICE)
    private readonly metricsService?: AiMetricsService,
  ) {}

  public async executeConfirmedReschedule(params: {
    readonly operation: PendingRescheduleOperation;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<RescheduleExecutionResult> {
    const { operation, trustedContext } = params;
    const startedAt = Date.now();
    const recordMetric = (result: RescheduleExecutionResult): RescheduleExecutionResult => {
      this.metricsService?.recordSchedulingOperation({
        operationType: 'RESCHEDULE',
        outcome: result.status,
        durationMs: Date.now() - startedAt,
      });
      if (result.status === 'UNAUTHORIZED') {
        this.metricsService?.recordSchedulingSecurityEvent({
          boundary: 'modification_service',
          reasonCode: 'UNAUTHORIZED',
        });
      }
      return result;
    };

    if (!this.tracingService) {
      return recordMetric(await this.executeConfirmedRescheduleInner(params));
    }
    return this.tracingService.startSpan(
      {
        name: 'scheduling.operation.reschedule',
        kind: 'INTERNAL',
        attributes: {
          'ai.operation': 'scheduling.operation.reschedule',
          'ai.operation_id': operation.operationId,
          'ai.operation_type': 'RESCHEDULE',
          'ai.execution_id': trustedContext.executionId,
          ...(trustedContext.correlationId
            ? { 'ai.correlation_id': trustedContext.correlationId }
            : {}),
          ...(trustedContext.requestId ? { 'ai.request_id': trustedContext.requestId } : {}),
        },
      },
      async (span) => {
        const result = recordMetric(await this.executeConfirmedRescheduleInner(params));
        span.setAttribute('ai.operation_outcome', result.status);
        span.setOutcome(
          result.status === 'RESCHEDULED' || result.status === 'ALREADY_COMPLETED'
            ? 'SUCCESS'
            : 'FAILED',
        );
        return result;
      },
    );
  }

  private async executeConfirmedRescheduleInner(params: {
    readonly operation: PendingRescheduleOperation;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<RescheduleExecutionResult> {
    const { operation, trustedContext } = params;

    const accessCheck = this.lifecycle.validateOperationAccess({
      operation,
      trustedContext,
      requiredPermission: PERMISSIONS.APPOINTMENTS.UPDATE,
    });
    if (!accessCheck.ok) {
      return this.rescheduleFailure(
        operation,
        'UNAUTHORIZED',
        accessCheck.message,
        trustedContext.actorId,
        accessCheck.reasonCode,
      );
    }

    if (operation.status === 'SUCCEEDED' && operation.executionResult) {
      return {
        status: 'ALREADY_COMPLETED',
        operationId: operation.operationId,
        appointmentId: operation.originalAppointment.appointmentId,
        appointmentVersion: operation.executionResult.appointmentVersion,
        appointmentStatus: operation.executionResult.appointmentStatus,
        startTimeIso: operation.proposedChanges.newStartTimeIso,
        endTimeIso: operation.proposedChanges.newEndTimeIso,
        roomId: operation.proposedChanges.newRoomId,
        actorId: trustedContext.actorId,
        message: 'This rescheduling operation has already been completed.',
      };
    }

    if (operation.status === 'OUTCOME_UNKNOWN') {
      return this.reconcileRescheduleOperation({ operation, trustedContext });
    }

    const canExec = this.lifecycle.canExecuteRescheduleOperation({
      operation,
      trustedContext,
      now: this.clock.now(),
    });
    if (!canExec.ok) {
      return this.rescheduleFailure(
        operation,
        this.mapLifecycleReasonToRescheduleStatus(canExec.reasonCode),
        canExec.message,
        trustedContext.actorId,
        canExec.reasonCode,
      );
    }

    const acquired = await this.operationStore.acquireForExecution({ operation, trustedContext });
    if (acquired.outcome === 'PAYLOAD_MISMATCH') {
      return this.rescheduleFailure(
        operation,
        'INVALID_OPERATION_STATE',
        'Idempotency key reuse with a modified reschedule payload is not permitted.',
        trustedContext.actorId,
        'PAYLOAD_MISMATCH',
      );
    }
    if (acquired.outcome === 'ALREADY_SUCCEEDED') {
      return {
        status: 'ALREADY_COMPLETED',
        operationId: operation.operationId,
        appointmentId: acquired.appointmentId ?? operation.originalAppointment.appointmentId,
        appointmentVersion: null,
        appointmentStatus: acquired.appointmentStatus,
        startTimeIso: operation.proposedChanges.newStartTimeIso,
        endTimeIso: operation.proposedChanges.newEndTimeIso,
        roomId: operation.proposedChanges.newRoomId,
        actorId: trustedContext.actorId,
        message: 'This rescheduling operation was already completed.',
      };
    }
    if (acquired.outcome === 'IN_FLIGHT' || acquired.outcome === 'OUTCOME_UNKNOWN') {
      return this.reconcileRescheduleOperation({ operation, trustedContext });
    }

    if (!this.rescheduleAppointmentHandler || !this.getAppointmentByIdHandler) {
      await this.safeRecordOutcome(
        operation,
        'FAILED',
        null,
        null,
        'HANDLER_UNAVAILABLE',
        'Handler unavailable',
      );
      return this.rescheduleFailure(
        operation,
        'INFRASTRUCTURE_FAILURE',
        'Rescheduling handler is not configured in this runtime.',
        trustedContext.actorId,
        'HANDLER_UNAVAILABLE',
      );
    }

    return await this.operationStore.withSlotLock(
      {
        therapistId: operation.originalAppointment.therapistId,
        roomId: operation.proposedChanges.newRoomId,
        startTimeIso: operation.proposedChanges.newStartTimeIso,
      },
      async () => {
        try {
          if (this.clientLookup) {
            const client = await this.clientLookup.getClientById({
              clientId: operation.originalAppointment.clientId,
              trustedContext,
            });
            if (!client) {
              await this.safeRecordOutcome(
                operation,
                'FAILED',
                operation.originalAppointment.appointmentId,
                null,
                'UNAUTHORIZED',
                'Client is outside authorized scope.',
              );
              return this.rescheduleFailure(
                operation,
                'UNAUTHORIZED',
                'Appointment client is outside authorized scope.',
                trustedContext.actorId,
                'UNAUTHORIZED',
              );
            }
          }

          const freshRes = await this.getAppointmentByIdHandler!.execute(
            new GetAppointmentByIdQuery(
              {
                appointmentId: operation.originalAppointment.appointmentId,
              },
              undefined,
              undefined,
              { tenantId: trustedContext.tenantId },
            ),
          );
          if (!freshRes.isSuccess) {
            await this.safeRecordOutcome(
              operation,
              'FAILED',
              operation.originalAppointment.appointmentId,
              null,
              'APPOINTMENT_NOT_ELIGIBLE',
              'Appointment no longer exists.',
            );
            return this.rescheduleFailure(
              operation,
              'APPOINTMENT_NOT_ELIGIBLE',
              'The target appointment could not be found.',
              trustedContext.actorId,
              'NOT_FOUND',
            );
          }

          const fresh = freshRes.getValue();
          if (fresh.version !== operation.originalAppointment.expectedVersion) {
            await this.safeRecordOutcome(
              operation,
              'FAILED',
              fresh.id,
              fresh.status,
              'STALE_APPOINTMENT_STATE',
              'Appointment version changed since proposal.',
            );
            return this.rescheduleFailure(
              operation,
              'STALE_APPOINTMENT_STATE',
              'The appointment was modified after the proposal was created. Please review and confirm again.',
              trustedContext.actorId,
              'STALE_APPOINTMENT_STATE',
            );
          }

          if (!RESCHEDULABLE_STATUSES.has(fresh.status)) {
            await this.safeRecordOutcome(
              operation,
              'FAILED',
              fresh.id,
              fresh.status,
              'APPOINTMENT_NOT_ELIGIBLE',
              `Status '${fresh.status}' is not reschedulable.`,
            );
            return this.rescheduleFailure(
              operation,
              'APPOINTMENT_NOT_ELIGIBLE',
              `Appointment in status '${fresh.status}' is no longer eligible for rescheduling.`,
              trustedContext.actorId,
              'APPOINTMENT_NOT_ELIGIBLE',
            );
          }

          const cmdRes = await this.rescheduleAppointmentHandler!.execute(
            new RescheduleAppointmentCommand(
              {
                appointmentId: operation.originalAppointment.appointmentId,
                newStartTime: operation.proposedChanges.newStartTimeIso,
                newEndTime: operation.proposedChanges.newEndTimeIso,
                newRoomId: operation.proposedChanges.newRoomId,
                expectedVersion: operation.originalAppointment.expectedVersion,
              },
              undefined,
              undefined,
              { tenantId: trustedContext.tenantId },
            ),
          );

          if (!cmdRes.isSuccess) {
            const errMsg = cmdRes.getError();
            const lower = errMsg.toLowerCase();
            const status: RescheduleExecutionStatus = lower.includes('version')
              ? 'STALE_APPOINTMENT_STATE'
              : lower.includes('terminal') || lower.includes('cannot reschedule')
                ? 'APPOINTMENT_NOT_ELIGIBLE'
                : 'VALIDATION_FAILED';

            await this.safeRecordOutcome(
              operation,
              'FAILED',
              fresh.id,
              fresh.status,
              status,
              errMsg,
            );
            return this.rescheduleFailure(
              operation,
              status,
              errMsg,
              trustedContext.actorId,
              status,
            );
          }

          const updated = cmdRes.getValue();
          await this.safeRecordOutcome(
            operation,
            'SUCCEEDED',
            updated.id,
            updated.status,
            null,
            'Appointment rescheduled successfully.',
          );

          return {
            status: 'RESCHEDULED',
            operationId: operation.operationId,
            appointmentId: updated.id,
            appointmentVersion: updated.version,
            appointmentStatus: updated.status,
            startTimeIso: new Date(updated.startTime).toISOString(),
            endTimeIso: new Date(updated.endTime).toISOString(),
            roomId: updated.roomId,
            actorId: trustedContext.actorId,
            message: 'Appointment rescheduled successfully.',
          };
        } catch (err: unknown) {
          if (err instanceof AppointmentConflictException) {
            const msg =
              'The requested new slot is no longer available due to a scheduling conflict.';
            await this.safeRecordOutcome(
              operation,
              'FAILED',
              operation.originalAppointment.appointmentId,
              operation.originalAppointment.status,
              'SLOT_CONFLICT',
              msg,
            );
            return this.rescheduleFailure(
              operation,
              'SLOT_CONFLICT',
              msg,
              trustedContext.actorId,
              'SLOT_CONFLICT',
            );
          }

          if (err instanceof OptimisticLockException) {
            const msg =
              'The appointment was modified concurrently. Please review and confirm again.';
            await this.safeRecordOutcome(
              operation,
              'FAILED',
              operation.originalAppointment.appointmentId,
              null,
              'STALE_APPOINTMENT_STATE',
              msg,
            );
            return this.rescheduleFailure(
              operation,
              'STALE_APPOINTMENT_STATE',
              msg,
              trustedContext.actorId,
              'STALE_APPOINTMENT_STATE',
            );
          }

          const rawMsg = err instanceof Error ? err.message : String(err);
          this.logger.warn(
            `Reschedule execution failed cleanly: operationId=${operation.operationId} reason=${rawMsg}`,
          );
          await this.safeRecordOutcome(
            operation,
            'OUTCOME_UNKNOWN',
            operation.originalAppointment.appointmentId,
            null,
            'OUTCOME_UNKNOWN',
            'Execution interrupted; outcome must be reconciled.',
          );
          return this.rescheduleFailure(
            operation,
            'OUTCOME_UNKNOWN',
            'Unable to confirm whether the rescheduling completed. Please verify before retrying.',
            trustedContext.actorId,
            'OUTCOME_UNKNOWN',
          );
        }
      },
    );
  }

  public async executeConfirmedCancel(params: {
    readonly operation: PendingCancelOperation;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<CancelExecutionResult> {
    const { operation, trustedContext } = params;
    const startedAt = Date.now();
    const recordMetric = (result: CancelExecutionResult): CancelExecutionResult => {
      this.metricsService?.recordSchedulingOperation({
        operationType: 'CANCEL',
        outcome: result.status,
        durationMs: Date.now() - startedAt,
      });
      if (result.status === 'UNAUTHORIZED') {
        this.metricsService?.recordSchedulingSecurityEvent({
          boundary: 'modification_service',
          reasonCode: 'UNAUTHORIZED',
        });
      }
      return result;
    };

    if (!this.tracingService) {
      return recordMetric(await this.executeConfirmedCancelInner(params));
    }
    return this.tracingService.startSpan(
      {
        name: 'scheduling.operation.cancel',
        kind: 'INTERNAL',
        attributes: {
          'ai.operation': 'scheduling.operation.cancel',
          'ai.operation_id': operation.operationId,
          'ai.operation_type': 'CANCEL',
          'ai.execution_id': trustedContext.executionId,
          ...(trustedContext.correlationId
            ? { 'ai.correlation_id': trustedContext.correlationId }
            : {}),
          ...(trustedContext.requestId ? { 'ai.request_id': trustedContext.requestId } : {}),
        },
      },
      async (span) => {
        const result = recordMetric(await this.executeConfirmedCancelInner(params));
        span.setAttribute('ai.operation_outcome', result.status);
        span.setOutcome(
          result.status === 'CANCELLED' || result.status === 'ALREADY_COMPLETED'
            ? 'SUCCESS'
            : 'FAILED',
        );
        return result;
      },
    );
  }

  private async executeConfirmedCancelInner(params: {
    readonly operation: PendingCancelOperation;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<CancelExecutionResult> {
    const { operation, trustedContext } = params;

    const accessCheck = this.lifecycle.validateOperationAccess({
      operation,
      trustedContext,
      requiredPermission: PERMISSIONS.APPOINTMENTS.DELETE,
    });
    if (!accessCheck.ok) {
      return this.cancelFailure(
        operation,
        'UNAUTHORIZED',
        accessCheck.message,
        trustedContext.actorId,
        accessCheck.reasonCode,
      );
    }

    if (operation.status === 'SUCCEEDED' && operation.executionResult) {
      return {
        status: 'ALREADY_COMPLETED',
        operationId: operation.operationId,
        appointmentId: operation.originalAppointment.appointmentId,
        appointmentVersion: operation.executionResult.appointmentVersion,
        appointmentStatus: operation.executionResult.appointmentStatus,
        actorId: trustedContext.actorId,
        message: 'This cancellation operation has already been completed.',
      };
    }

    if (operation.status === 'OUTCOME_UNKNOWN') {
      return this.reconcileCancelOperation({ operation, trustedContext });
    }

    const canExec = this.lifecycle.canExecuteCancelOperation({
      operation,
      trustedContext,
      now: this.clock.now(),
    });
    if (!canExec.ok) {
      return this.cancelFailure(
        operation,
        this.mapLifecycleReasonToCancelStatus(canExec.reasonCode),
        canExec.message,
        trustedContext.actorId,
        canExec.reasonCode,
      );
    }

    const acquired = await this.operationStore.acquireForExecution({ operation, trustedContext });
    if (acquired.outcome === 'PAYLOAD_MISMATCH') {
      return this.cancelFailure(
        operation,
        'INVALID_OPERATION_STATE',
        'Idempotency key reuse with a modified cancellation payload is not permitted.',
        trustedContext.actorId,
        'PAYLOAD_MISMATCH',
      );
    }
    if (acquired.outcome === 'ALREADY_SUCCEEDED') {
      return {
        status: 'ALREADY_COMPLETED',
        operationId: operation.operationId,
        appointmentId: acquired.appointmentId ?? operation.originalAppointment.appointmentId,
        appointmentVersion: null,
        appointmentStatus: acquired.appointmentStatus,
        actorId: trustedContext.actorId,
        message: 'This cancellation operation was already completed.',
      };
    }
    if (acquired.outcome === 'IN_FLIGHT' || acquired.outcome === 'OUTCOME_UNKNOWN') {
      return this.reconcileCancelOperation({ operation, trustedContext });
    }

    if (!this.cancelAppointmentHandler || !this.getAppointmentByIdHandler) {
      await this.safeRecordOutcome(
        operation,
        'FAILED',
        null,
        null,
        'HANDLER_UNAVAILABLE',
        'Handler unavailable',
      );
      return this.cancelFailure(
        operation,
        'INFRASTRUCTURE_FAILURE',
        'Cancellation handler is not configured in this runtime.',
        trustedContext.actorId,
        'HANDLER_UNAVAILABLE',
      );
    }

    return await this.operationStore.withSlotLock(
      {
        therapistId: operation.originalAppointment.therapistId,
        roomId: operation.originalAppointment.roomId,
        startTimeIso: operation.originalAppointment.startTimeIso,
      },
      async () => {
        try {
          if (this.clientLookup) {
            const client = await this.clientLookup.getClientById({
              clientId: operation.originalAppointment.clientId,
              trustedContext,
            });
            if (!client) {
              await this.safeRecordOutcome(
                operation,
                'FAILED',
                operation.originalAppointment.appointmentId,
                null,
                'UNAUTHORIZED',
                'Client is outside authorized scope.',
              );
              return this.cancelFailure(
                operation,
                'UNAUTHORIZED',
                'Appointment client is outside authorized scope.',
                trustedContext.actorId,
                'UNAUTHORIZED',
              );
            }
          }

          const freshRes = await this.getAppointmentByIdHandler!.execute(
            new GetAppointmentByIdQuery(
              {
                appointmentId: operation.originalAppointment.appointmentId,
              },
              undefined,
              undefined,
              { tenantId: trustedContext.tenantId },
            ),
          );
          if (!freshRes.isSuccess) {
            await this.safeRecordOutcome(
              operation,
              'FAILED',
              operation.originalAppointment.appointmentId,
              null,
              'APPOINTMENT_NOT_ELIGIBLE',
              'Appointment no longer exists.',
            );
            return this.cancelFailure(
              operation,
              'APPOINTMENT_NOT_ELIGIBLE',
              'The target appointment could not be found.',
              trustedContext.actorId,
              'NOT_FOUND',
            );
          }

          const fresh = freshRes.getValue();
          if (fresh.status === 'CANCELLED') {
            await this.safeRecordOutcome(
              operation,
              'FAILED',
              fresh.id,
              fresh.status,
              'ALREADY_CANCELLED',
              'Appointment is already cancelled.',
            );
            return this.cancelFailure(
              operation,
              'ALREADY_CANCELLED',
              'This appointment has already been cancelled.',
              trustedContext.actorId,
              'ALREADY_CANCELLED',
            );
          }

          if (TERMINAL_STATUSES.has(fresh.status)) {
            await this.safeRecordOutcome(
              operation,
              'FAILED',
              fresh.id,
              fresh.status,
              'APPOINTMENT_NOT_ELIGIBLE',
              `Status '${fresh.status}' cannot be cancelled.`,
            );
            return this.cancelFailure(
              operation,
              'APPOINTMENT_NOT_ELIGIBLE',
              `Appointment in terminal status '${fresh.status}' cannot be cancelled.`,
              trustedContext.actorId,
              'APPOINTMENT_NOT_ELIGIBLE',
            );
          }

          if (fresh.version !== operation.originalAppointment.expectedVersion) {
            await this.safeRecordOutcome(
              operation,
              'FAILED',
              fresh.id,
              fresh.status,
              'STALE_APPOINTMENT_STATE',
              'Appointment version changed since proposal.',
            );
            return this.cancelFailure(
              operation,
              'STALE_APPOINTMENT_STATE',
              'The appointment was modified after the cancellation proposal was created. Please review and confirm again.',
              trustedContext.actorId,
              'STALE_APPOINTMENT_STATE',
            );
          }

          const cmdRes = await this.cancelAppointmentHandler!.execute(
            new CancelAppointmentCommand(
              {
                appointmentId: operation.originalAppointment.appointmentId,
                reason: operation.reason,
                expectedVersion: operation.originalAppointment.expectedVersion,
              },
              undefined,
              undefined,
              { tenantId: trustedContext.tenantId },
            ),
          );

          if (!cmdRes.isSuccess) {
            const errMsg = cmdRes.getError();
            const lower = errMsg.toLowerCase();
            const status: CancelExecutionStatus = lower.includes('version')
              ? 'STALE_APPOINTMENT_STATE'
              : lower.includes('terminal') || lower.includes('cannot cancel')
                ? 'APPOINTMENT_NOT_ELIGIBLE'
                : 'VALIDATION_FAILED';
            await this.safeRecordOutcome(
              operation,
              'FAILED',
              fresh.id,
              fresh.status,
              status,
              errMsg,
            );
            return this.cancelFailure(operation, status, errMsg, trustedContext.actorId, status);
          }

          const updated = cmdRes.getValue();
          await this.safeRecordOutcome(
            operation,
            'SUCCEEDED',
            updated.id,
            updated.status,
            null,
            'Appointment cancelled successfully.',
          );

          return {
            status: 'CANCELLED',
            operationId: operation.operationId,
            appointmentId: updated.id,
            appointmentVersion: updated.version,
            appointmentStatus: updated.status,
            actorId: trustedContext.actorId,
            message: 'Appointment cancelled successfully.',
          };
        } catch (err: unknown) {
          if (err instanceof OptimisticLockException) {
            const msg =
              'The appointment was modified concurrently. Please review and confirm again.';
            await this.safeRecordOutcome(
              operation,
              'FAILED',
              operation.originalAppointment.appointmentId,
              null,
              'STALE_APPOINTMENT_STATE',
              msg,
            );
            return this.cancelFailure(
              operation,
              'STALE_APPOINTMENT_STATE',
              msg,
              trustedContext.actorId,
              'STALE_APPOINTMENT_STATE',
            );
          }

          const rawMsg = err instanceof Error ? err.message : String(err);
          this.logger.warn(
            `Cancel execution failed cleanly: operationId=${operation.operationId} reason=${rawMsg}`,
          );
          await this.safeRecordOutcome(
            operation,
            'OUTCOME_UNKNOWN',
            operation.originalAppointment.appointmentId,
            null,
            'OUTCOME_UNKNOWN',
            'Execution interrupted; outcome must be reconciled.',
          );
          return this.cancelFailure(
            operation,
            'OUTCOME_UNKNOWN',
            'Unable to confirm whether the cancellation completed. Please verify before retrying.',
            trustedContext.actorId,
            'OUTCOME_UNKNOWN',
          );
        }
      },
    );
  }

  public async reconcileRescheduleOperation(params: {
    readonly operation: PendingRescheduleOperation;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<RescheduleExecutionResult> {
    const { operation, trustedContext } = params;
    if (!this.hasPermission(trustedContext, PERMISSIONS.APPOINTMENTS.UPDATE)) {
      return this.rescheduleFailure(
        operation,
        'UNAUTHORIZED',
        'Actor lacks appointments.update permission to reconcile rescheduling.',
        trustedContext.actorId,
        'UNAUTHORIZED',
      );
    }

    const record = await this.operationStore.getOperationRecord({
      operationId: operation.operationId,
      tenantId: trustedContext.tenantId,
    });
    if (record?.status === 'SUCCEEDED') {
      return {
        status: 'ALREADY_COMPLETED',
        operationId: operation.operationId,
        appointmentId: record.appointmentId ?? operation.originalAppointment.appointmentId,
        appointmentVersion: null,
        appointmentStatus: record.appointmentStatus,
        startTimeIso: operation.proposedChanges.newStartTimeIso,
        endTimeIso: operation.proposedChanges.newEndTimeIso,
        roomId: operation.proposedChanges.newRoomId,
        actorId: trustedContext.actorId,
        message: 'Reconciled: rescheduling operation already succeeded.',
      };
    }

    if (this.getAppointmentByIdHandler) {
      const freshRes = await this.getAppointmentByIdHandler.execute(
        new GetAppointmentByIdQuery(
          {
            appointmentId: operation.originalAppointment.appointmentId,
          },
          undefined,
          undefined,
          { tenantId: trustedContext.tenantId },
        ),
      );
      if (freshRes.isSuccess) {
        const appt = freshRes.getValue();
        const startIso = new Date(appt.startTime).toISOString();
        const endIso = new Date(appt.endTime).toISOString();
        if (
          appt.version > operation.originalAppointment.expectedVersion &&
          startIso === operation.proposedChanges.newStartTimeIso &&
          endIso === operation.proposedChanges.newEndTimeIso &&
          appt.roomId === operation.proposedChanges.newRoomId
        ) {
          await this.safeRecordOutcome(
            operation,
            'SUCCEEDED',
            appt.id,
            appt.status,
            null,
            'Reconciled from authoritative appointment state.',
          );
          return {
            status: 'ALREADY_COMPLETED',
            operationId: operation.operationId,
            appointmentId: appt.id,
            appointmentVersion: appt.version,
            appointmentStatus: appt.status,
            startTimeIso: startIso,
            endTimeIso: endIso,
            roomId: appt.roomId,
            actorId: trustedContext.actorId,
            message: 'Reconciled: rescheduling already completed.',
          };
        }
      }
    }

    return this.rescheduleFailure(
      operation,
      'OUTCOME_UNKNOWN',
      'Operation outcome remains unknown; verify appointment state before creating a new proposal.',
      trustedContext.actorId,
      'OUTCOME_UNKNOWN',
    );
  }

  public async reconcileCancelOperation(params: {
    readonly operation: PendingCancelOperation;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<CancelExecutionResult> {
    const { operation, trustedContext } = params;
    if (!this.hasPermission(trustedContext, PERMISSIONS.APPOINTMENTS.DELETE)) {
      return this.cancelFailure(
        operation,
        'UNAUTHORIZED',
        'Actor lacks appointments.delete permission to reconcile cancellation.',
        trustedContext.actorId,
        'UNAUTHORIZED',
      );
    }

    const record = await this.operationStore.getOperationRecord({
      operationId: operation.operationId,
      tenantId: trustedContext.tenantId,
    });
    if (record?.status === 'SUCCEEDED') {
      return {
        status: 'ALREADY_COMPLETED',
        operationId: operation.operationId,
        appointmentId: record.appointmentId ?? operation.originalAppointment.appointmentId,
        appointmentVersion: null,
        appointmentStatus: record.appointmentStatus,
        actorId: trustedContext.actorId,
        message: 'Reconciled: cancellation operation already succeeded.',
      };
    }

    if (this.getAppointmentByIdHandler) {
      const freshRes = await this.getAppointmentByIdHandler.execute(
        new GetAppointmentByIdQuery(
          {
            appointmentId: operation.originalAppointment.appointmentId,
          },
          undefined,
          undefined,
          { tenantId: trustedContext.tenantId },
        ),
      );
      if (freshRes.isSuccess) {
        const appt = freshRes.getValue();
        if (
          appt.status === 'CANCELLED' &&
          appt.version > operation.originalAppointment.expectedVersion
        ) {
          await this.safeRecordOutcome(
            operation,
            'SUCCEEDED',
            appt.id,
            appt.status,
            null,
            'Reconciled from authoritative appointment state.',
          );
          return {
            status: 'ALREADY_COMPLETED',
            operationId: operation.operationId,
            appointmentId: appt.id,
            appointmentVersion: appt.version,
            appointmentStatus: appt.status,
            actorId: trustedContext.actorId,
            message: 'Reconciled: cancellation already completed.',
          };
        }
      }
    }

    return this.cancelFailure(
      operation,
      'OUTCOME_UNKNOWN',
      'Operation outcome remains unknown; verify appointment state before creating a new proposal.',
      trustedContext.actorId,
      'OUTCOME_UNKNOWN',
    );
  }

  private async safeRecordOutcome(
    operation: PendingRescheduleOperation | PendingCancelOperation,
    status: 'SUCCEEDED' | 'FAILED' | 'OUTCOME_UNKNOWN',
    appointmentId: string | null,
    appointmentStatus: string | null,
    errorCode: string | null,
    message: string | null,
  ): Promise<void> {
    try {
      await this.operationStore.recordOutcome({
        operationId: operation.operationId,
        proposalHash: operation.proposalHash,
        status,
        appointmentId,
        appointmentStatus,
        errorCode,
        message,
      });
    } catch {
      // Best effort; store reconciliation handles gaps conservatively
    }
  }

  private hasPermission(
    trustedContext: TrustedGraphExecutionContext,
    requiredPermission: string,
  ): boolean {
    if (!trustedContext.actorId?.trim() || !trustedContext.tenantId?.trim()) {
      return false;
    }
    return (
      trustedContext.permissions.includes('*') ||
      trustedContext.permissions.includes(requiredPermission)
    );
  }

  private mapLifecycleReasonToRescheduleStatus(reasonCode: string): RescheduleExecutionStatus {
    if (reasonCode === 'PROPOSAL_EXPIRED') return 'EXPIRED';
    if (reasonCode === 'RECONCILIATION_REQUIRED') return 'OUTCOME_UNKNOWN';
    if (
      reasonCode === 'ACTOR_MISMATCH' ||
      reasonCode === 'SCOPE_MISMATCH' ||
      reasonCode === 'UNAUTHORIZED'
    ) {
      return 'UNAUTHORIZED';
    }
    return 'INVALID_OPERATION_STATE';
  }

  private mapLifecycleReasonToCancelStatus(reasonCode: string): CancelExecutionStatus {
    if (reasonCode === 'PROPOSAL_EXPIRED') return 'EXPIRED';
    if (reasonCode === 'RECONCILIATION_REQUIRED') return 'OUTCOME_UNKNOWN';
    if (
      reasonCode === 'ACTOR_MISMATCH' ||
      reasonCode === 'SCOPE_MISMATCH' ||
      reasonCode === 'UNAUTHORIZED'
    ) {
      return 'UNAUTHORIZED';
    }
    return 'INVALID_OPERATION_STATE';
  }

  private rescheduleFailure(
    operation: PendingRescheduleOperation,
    status: RescheduleExecutionStatus,
    message: string,
    actorId: string,
    errorCode: string,
  ): RescheduleExecutionResult {
    return {
      status,
      operationId: operation.operationId,
      appointmentId: operation.originalAppointment.appointmentId,
      appointmentVersion: null,
      appointmentStatus: null,
      startTimeIso: operation.proposedChanges.newStartTimeIso,
      endTimeIso: operation.proposedChanges.newEndTimeIso,
      roomId: operation.proposedChanges.newRoomId,
      actorId,
      message,
      errorCode,
    };
  }

  private cancelFailure(
    operation: PendingCancelOperation,
    status: CancelExecutionStatus,
    message: string,
    actorId: string,
    errorCode: string,
  ): CancelExecutionResult {
    return {
      status,
      operationId: operation.operationId,
      appointmentId: operation.originalAppointment.appointmentId,
      appointmentVersion: null,
      appointmentStatus: null,
      actorId,
      message,
      errorCode,
    };
  }
}
