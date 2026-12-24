import { CommandHandler } from '../../shared/command-handler.interface';
import { ApplicationResult } from '../../shared/application-result';
import {
  NOOP_SCHEDULING_UNIT_OF_WORK,
  SchedulingUnitOfWork,
} from '../../shared/scheduling-unit-of-work.port';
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
  ) {
    if (!unitOfWork || typeof unitOfWork.executeInTransaction !== 'function') {
      throw new Error('SchedulingUnitOfWork is required for CreateRecurrenceSeriesHandler.');
    }
  }

  public async execute(
    _command: CreateRecurrenceSeriesCommand,
  ): Promise<ApplicationResult<CreateRecurrenceSeriesResultDTO>> {
    return ApplicationResult.fail(RECURRENCE_DISABLED_ERROR);
  }

  /**
   * @internal Transactional application implementation kept behind the disabled execute() gate until PRO-05B.4 cutover.
   */
  public async executeTransactional(
    command: CreateRecurrenceSeriesCommand,
  ): Promise<ApplicationResult<CreateRecurrenceSeriesResultDTO>> {
    try {
      if (!this.unitOfWork || this.unitOfWork === NOOP_SCHEDULING_UNIT_OF_WORK) {
        return ApplicationResult.fail(
          'A transactional SchedulingUnitOfWork is required to create a recurrence series.',
        );
      }

      const trustedTenantId = requireTrustedTenantId(command.trustedContext);
      if (!trustedTenantId) {
        return ApplicationResult.fail(
          'Trusted tenant context is required to create a recurrence series.',
        );
      }

      const { input } = command;
      const apptType = AppointmentType.create(input.serviceType);

      const frequency =
        typeof input.frequency === 'string'
          ? (input.frequency.toUpperCase() as RecurrenceFrequency)
          : input.frequency;

      const pattern = RecurrencePattern.create({
        frequency,
        startDate: new Date(input.startDate),
        endDate: input.endDate ? new Date(input.endDate) : undefined,
        maxOccurrences: input.maxOccurrences,
        localStartTime: input.localStartTime,
        durationMinutes: input.durationMinutes,
        timezone: input.timezone ?? this.clock.timezone(),
      });

      return await this.unitOfWork.executeInTransaction(async () => {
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
          ),
        );

        if (!genResult.isSuccess) {
          throw new Error(`Series initial generation failed: ${genResult.getError()}`);
        }

        return ApplicationResult.ok({
          series: RecurrenceSeriesMapper.toDTO(series),
          initialGeneration: genResult.getValue(),
        });
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return ApplicationResult.fail(message);
    }
  }
}
