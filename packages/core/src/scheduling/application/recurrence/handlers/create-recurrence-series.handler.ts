import { CommandHandler } from '../../shared/command-handler.interface';
import { ApplicationResult } from '../../shared/application-result';
import {
  NOOP_SCHEDULING_UNIT_OF_WORK,
  SchedulingUnitOfWork,
} from '../../shared/scheduling-unit-of-work.port';
import {
  RecurrenceCommandOperationType,
  RecurrenceIdempotencyPort,
  computeRecurrenceRequestFingerprint,
  executeWithRecurrenceIdempotency,
} from '../../shared/recurrence-idempotency.port';
import { requireTrustedTenantId } from '../../shared/tenant-appointment-lookup';
import { CreateRecurrenceSeriesCommand } from '../commands/create-recurrence-series.command';
import { CreateRecurrenceSeriesResultDTO } from '../dtos/create-recurrence-series-result.dto';
import { RecurrenceSeriesMapper } from '../mappers/recurrence-series.mapper';
import { RecurrenceSeriesRepository } from '../../../domain/repositories/recurrence-series.repository';
import { RecurrenceSeries } from '../../../domain/recurrence/recurrence-series.aggregate';
import { RecurrencePattern } from '../../../domain/recurrence/value-objects/recurrence-pattern.vo';
import { RecurrenceFrequency } from '../../../domain/recurrence/value-objects/recurrence-frequency.enum';
import { AppointmentType } from '../../../domain/value-objects/appointment-type.vo';
import { GenerateRecurringOccurrencesHandler } from './generate-recurring-occurrences.handler';
import { GenerateRecurringOccurrencesCommand } from '../commands/generate-recurring-occurrences.command';
import { Clock, SystemClock } from '../../../domain/shared/clock';
import {
  failRecurrence,
  runRecurrenceInputValidation,
  throwPropagatedRecurrenceFailure,
  toRecurrenceApplicationFailure,
} from '../recurrence-application-error';
import {
  NOOP_RECURRENCE_OBSERVABILITY,
  RecurrenceObservabilityPort,
  mapErrorCategoryToOutcome,
  safeEmitRecurrenceEvent,
} from '../recurrence-observability.port';

const RECURRENCE_DISABLED_ERROR =
  'Recurrence series operations are temporarily disabled until tenant ownership is established on RecurrenceSeries.';

export class CreateRecurrenceSeriesHandler implements CommandHandler<
  CreateRecurrenceSeriesCommand,
  ApplicationResult<CreateRecurrenceSeriesResultDTO>
> {
  constructor(
    private readonly recurrenceSeriesRepository: RecurrenceSeriesRepository,
    private readonly generationHandler: GenerateRecurringOccurrencesHandler,
    private readonly clock: Clock = new SystemClock(),
    private readonly unitOfWork: SchedulingUnitOfWork,
    private readonly idempotencyPort: RecurrenceIdempotencyPort,
    private readonly observability: RecurrenceObservabilityPort = NOOP_RECURRENCE_OBSERVABILITY,
  ) {
    if (!unitOfWork || typeof unitOfWork.executeInTransaction !== 'function') {
      throw new Error('SchedulingUnitOfWork is required for CreateRecurrenceSeriesHandler.');
    }
    if (!idempotencyPort || typeof idempotencyPort.findByScope !== 'function') {
      throw new Error('RecurrenceIdempotencyPort is required for CreateRecurrenceSeriesHandler.');
    }
  }

  public async execute(
    command: CreateRecurrenceSeriesCommand,
  ): Promise<ApplicationResult<CreateRecurrenceSeriesResultDTO>> {
    safeEmitRecurrenceEvent(this.observability, {
      eventName: 'recurrence.operation.failed',
      operationType: 'CREATE_RECURRENCE_SERIES',
      outcome: 'UNAUTHORIZED',
      tenantId: command.trustedContext?.tenantId,
      actorId: command.trustedContext?.actorId,
      correlationId: command.trustedContext?.correlationId,
      errorCode: 'RECURRENCE_DISABLED',
      durationMs: 0,
      timestamp: this.clock.now().toISOString(),
    });
    return failRecurrence({
      code: 'RECURRENCE_DISABLED',
      message: RECURRENCE_DISABLED_ERROR,
      category: 'AUTHORIZATION',
    });
  }

  /**
   * @internal Transactional application implementation kept behind the disabled execute() gate until PRO-05B.4 cutover.
   */
  public async executeTransactional(
    command: CreateRecurrenceSeriesCommand,
  ): Promise<ApplicationResult<CreateRecurrenceSeriesResultDTO>> {
    const startedAt = Date.now();
    const trustedTenantId = requireTrustedTenantId(command.trustedContext);
    const actorId = command.trustedContext?.actorId;
    const correlationId = command.trustedContext?.correlationId;
    let replayed = false;
    let idempotencyOperationId: string | undefined;
    let createdSeriesId: string | undefined;

    safeEmitRecurrenceEvent(this.observability, {
      eventName: 'recurrence.operation.started',
      operationType: 'CREATE_RECURRENCE_SERIES',
      outcome: 'STARTED',
      tenantId: trustedTenantId ?? undefined,
      actorId,
      correlationId,
      durationMs: 0,
      timestamp: this.clock.now().toISOString(),
    });

    try {
      if (!this.unitOfWork || this.unitOfWork === NOOP_SCHEDULING_UNIT_OF_WORK) {
        const res = failRecurrence<CreateRecurrenceSeriesResultDTO>({
          code: 'RECURRENCE_INFRASTRUCTURE_ERROR',
          message:
            'A transactional SchedulingUnitOfWork is required to create a recurrence series.',
          category: 'INFRASTRUCTURE',
        });
        safeEmitRecurrenceEvent(this.observability, {
          eventName: 'recurrence.operation.failed',
          operationType: 'CREATE_RECURRENCE_SERIES',
          outcome: 'INFRASTRUCTURE_FAILED',
          tenantId: trustedTenantId ?? undefined,
          actorId,
          correlationId,
          errorCode: 'RECURRENCE_INFRASTRUCTURE_ERROR',
          durationMs: Date.now() - startedAt,
          timestamp: this.clock.now().toISOString(),
        });
        return res;
      }

      if (!trustedTenantId) {
        safeEmitRecurrenceEvent(this.observability, {
          eventName: 'recurrence.operation.failed',
          operationType: 'CREATE_RECURRENCE_SERIES',
          outcome: 'UNAUTHORIZED',
          actorId,
          correlationId,
          errorCode: 'TRUSTED_CONTEXT_REQUIRED',
          durationMs: Date.now() - startedAt,
          timestamp: this.clock.now().toISOString(),
        });
        return failRecurrence({
          code: 'TRUSTED_CONTEXT_REQUIRED',
          message: 'Trusted tenant context is required to create a recurrence series.',
          category: 'AUTHENTICATION',
        });
      }

      const { input } = command;
      const apptType = runRecurrenceInputValidation(() =>
        AppointmentType.create(input.serviceType),
      );

      const frequency =
        typeof input.frequency === 'string'
          ? (input.frequency.toUpperCase() as RecurrenceFrequency)
          : input.frequency;

      const pattern = runRecurrenceInputValidation(() =>
        RecurrencePattern.create({
          frequency,
          startDate: new Date(input.startDate),
          endDate: input.endDate ? new Date(input.endDate) : undefined,
          maxOccurrences: input.maxOccurrences,
          localStartTime: input.localStartTime,
          durationMinutes: input.durationMinutes,
          timezone: input.timezone ?? this.clock.timezone(),
        }),
      );

      const requestFingerprint = computeRecurrenceRequestFingerprint({
        clientId: input.clientId.trim(),
        therapistId: input.therapistId.trim(),
        roomId: input.roomId.trim(),
        serviceType: apptType.getValue(),
        frequency,
        startDate: new Date(input.startDate),
        endDate: input.endDate ? new Date(input.endDate) : null,
        maxOccurrences: input.maxOccurrences ?? null,
        localStartTime: input.localStartTime,
        durationMinutes: input.durationMinutes,
        timezone: input.timezone ?? this.clock.timezone(),
        horizonDays: input.horizonDays ?? null,
      });

      const result = await executeWithRecurrenceIdempotency<CreateRecurrenceSeriesResultDTO>({
        unitOfWork: this.unitOfWork,
        idempotencyPort: this.idempotencyPort,
        tenantId: trustedTenantId,
        operationType: RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
        idempotencyKey: input.idempotencyKey,
        requestFingerprint,
        observability: this.observability,
        actorId,
        correlationId,
        onOutcome: (meta) => {
          replayed = meta.replayed;
          idempotencyOperationId = meta.idempotencyOperationId;
        },
        work: async () => {
          const series = RecurrenceSeries.create(
            {
              tenantId: trustedTenantId,
              createdBy: command.trustedContext?.actorId ?? null,
              pattern,
              clientId: input.clientId,
              therapistId: input.therapistId,
              roomId: input.roomId,
              serviceType: apptType.getValue(),
            },
            this.clock,
          );
          createdSeriesId = series.id.toString();

          await this.recurrenceSeriesRepository.save(series);

          const genResult = await this.generationHandler.executeTransactional(
            new GenerateRecurringOccurrencesCommand(
              {
                seriesId: series.id.toString(),
                horizonDays: input.horizonDays,
              },
              undefined,
              undefined,
              command.trustedContext,
              'CREATE_RECURRENCE_SERIES',
            ),
          );

          if (!genResult.isSuccess) {
            throwPropagatedRecurrenceFailure(genResult);
          }

          return {
            series: RecurrenceSeriesMapper.toDTO(series),
            initialGeneration: genResult.getValue(),
          };
        },
      });

      safeEmitRecurrenceEvent(this.observability, {
        eventName: replayed ? 'recurrence.operation.replayed' : 'recurrence.operation.succeeded',
        operationType: 'CREATE_RECURRENCE_SERIES',
        outcome: replayed ? 'REPLAYED' : 'SUCCEEDED',
        tenantId: trustedTenantId,
        actorId,
        seriesId: result.series.id,
        correlationId,
        idempotencyOperationId,
        durationMs: Date.now() - startedAt,
        timestamp: this.clock.now().toISOString(),
      });

      return ApplicationResult.ok(result);
    } catch (error: unknown) {
      const failure = toRecurrenceApplicationFailure<CreateRecurrenceSeriesResultDTO>(error);
      const details = failure.getErrorDetails();
      safeEmitRecurrenceEvent(this.observability, {
        eventName: 'recurrence.operation.failed',
        operationType: 'CREATE_RECURRENCE_SERIES',
        outcome: mapErrorCategoryToOutcome(details?.category),
        tenantId: trustedTenantId ?? undefined,
        actorId,
        seriesId: createdSeriesId,
        correlationId,
        idempotencyOperationId,
        errorCode: details?.code ?? 'RECURRENCE_INFRASTRUCTURE_ERROR',
        durationMs: Date.now() - startedAt,
        timestamp: this.clock.now().toISOString(),
      });
      return failure;
    }
  }
}
