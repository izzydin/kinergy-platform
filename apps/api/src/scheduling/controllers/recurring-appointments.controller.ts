import {
  Body,
  Controller,
  ForbiddenException,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Patch,
  Post,
  Req,
  ServiceUnavailableException,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { AuthenticationGuard } from '../../platform/identity/guards/authentication.guard';
import { AuthorizationGuard } from '../../platform/identity/authorization/authorization.guard';
import { AuthenticatedUserContext } from '../../platform/identity/context/authenticated-user-context';
import { Permissions, Roles } from '../../platform/identity/decorators';
import {
  CorrelationContext,
  normalizeExternalCorrelationId,
} from '../../platform/audit/correlation-context';
import { PrismaService } from '../../platform/persistence/prisma/prisma.service';
import {
  AppointmentDTO,
  CancelRecurrenceSeriesHandler,
  CreateRecurrenceSeriesHandler,
  EditFutureOccurrencesHandler,
  EditSingleOccurrenceHandler,
  SkipRecurrenceOccurrenceHandler,
  TrustedAppointmentCommandContext,
} from '@kinergy-platform/core';
import {
  CancelRecurrenceSeriesRequestDto,
  CancelRecurrenceSeriesResponseDto,
  CreateRecurrenceSeriesRequestDto,
  CreateRecurrenceSeriesResponseDto,
  EditFutureOccurrencesRequestDto,
  EditFutureOccurrencesResponseDto,
  EditSingleOccurrenceRequestDto,
  RECURRENCE_IDEMPOTENCY_KEY_HEADER,
  SkipOccurrenceRequestDto,
  SkipOccurrenceResponseDto,
  toCancelRecurrenceSeriesCommand,
  toCreateRecurrenceSeriesCommand,
  toEditFutureOccurrencesCommand,
  toEditSingleOccurrenceCommand,
  toSkipRecurrenceOccurrenceCommand,
} from '../dto';
import {
  SchedulingExceptionFilter,
  mapErrorDetailsToHttpException,
  mapRecurrenceFailureToHttpException,
} from '../filters';

export const RECURRENCE_API_CONFIG = 'RECURRENCE_API_CONFIG';

export interface RecurrenceApiConfig {
  readonly enabled: boolean;
}

const RECURRENCE_DISABLED_MESSAGE =
  'Recurrence series operations are temporarily disabled until tenant ownership is established on RecurrenceSeries.';

@ApiTags('Recurring Appointments')
@ApiBearerAuth()
@UseGuards(AuthenticationGuard, AuthorizationGuard)
@UseFilters(SchedulingExceptionFilter)
@Controller('api/v1/scheduling/recurring-appointments')
export class RecurringAppointmentsController {
  constructor(
    private readonly createSeriesHandler: CreateRecurrenceSeriesHandler,
    private readonly skipOccurrenceHandler: SkipRecurrenceOccurrenceHandler,
    private readonly editSingleOccurrenceHandler: EditSingleOccurrenceHandler,
    private readonly editFutureOccurrencesHandler: EditFutureOccurrencesHandler,
    private readonly cancelSeriesHandler: CancelRecurrenceSeriesHandler,
    @Optional()
    @Inject(RECURRENCE_API_CONFIG)
    private readonly recurrenceConfig?: RecurrenceApiConfig,
    @Optional()
    private readonly prisma?: PrismaService,
  ) {}

  private assertRecurrenceEnabled(): void {
    if (this.recurrenceConfig?.enabled !== true) {
      throw new ForbiddenException(RECURRENCE_DISABLED_MESSAGE);
    }
  }

  private extractTrustedContext(req?: Request): TrustedAppointmentCommandContext {
    const reqUser = (req as unknown as { user?: AuthenticatedUserContext } | undefined)?.user;
    const tenantId = typeof reqUser?.tenantId === 'string' ? reqUser.tenantId.trim() : '';
    const actorId = typeof reqUser?.userId === 'string' ? reqUser.userId.trim() : '';

    if (!tenantId || !actorId) {
      throw mapErrorDetailsToHttpException({
        code: 'TRUSTED_CONTEXT_REQUIRED',
        message: 'Authenticated tenant and actor context are required.',
        category: 'AUTHENTICATION',
      });
    }

    const correlationId = normalizeExternalCorrelationId(
      CorrelationContext.current()?.correlationId,
    );
    return correlationId ? { tenantId, actorId, correlationId } : { tenantId, actorId };
  }

  private async assertIdempotencySchemaReady(): Promise<void> {
    if (!this.prisma || typeof this.prisma.$queryRaw !== 'function') {
      throw new ServiceUnavailableException({
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        code: 'RECURRENCE_MIGRATION_PENDING',
        message:
          'Recurrence command idempotency persistence is unavailable. Verify migration 20261224000003_add_recurrence_command_idempotency has been applied.',
      });
    }

    try {
      const rows = await this.prisma.$queryRaw<Array<{ reg: string | null }>>`
        SELECT to_regclass('public.recurrence_command_idempotency')::text AS reg
      `;
      if (!rows[0]?.reg) {
        throw new ServiceUnavailableException({
          statusCode: HttpStatus.SERVICE_UNAVAILABLE,
          code: 'RECURRENCE_MIGRATION_PENDING',
          message:
            'Recurrence command idempotency schema is not ready. Apply migration 20261224000003_add_recurrence_command_idempotency before enabling recurrence operations.',
        });
      }
    } catch (error: unknown) {
      if (error instanceof ServiceUnavailableException) {
        throw error;
      }
      throw new ServiceUnavailableException({
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        code: 'RECURRENCE_MIGRATION_PENDING',
        message: 'Unable to verify recurrence command idempotency schema readiness.',
      });
    }
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.create')
  @ApiHeader({
    name: RECURRENCE_IDEMPOTENCY_KEY_HEADER,
    required: true,
    description: 'Unique idempotency key (1-128 characters matching [A-Za-z0-9._:-])',
  })
  @ApiOperation({
    summary: 'Create recurring appointment series and generate initial rolling window',
    description:
      'Instantiates a new RecurrenceSeries aggregate, persists it, and deterministically generates initial unconflicted occurrences for the horizon window.',
  })
  @ApiResponse({
    status: 201,
    description: 'Series created successfully with initial generation metrics.',
    type: CreateRecurrenceSeriesResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Invalid request payload or malformed arguments.' })
  @ApiResponse({ status: 401, description: 'Authentication required.' })
  @ApiResponse({ status: 403, description: 'Insufficient privileges.' })
  @ApiResponse({ status: 409, description: 'Conflict detected during occurrence generation.' })
  @ApiResponse({ status: 422, description: 'Booking policy or duration violation.' })
  public async createSeries(
    @Body() dto: CreateRecurrenceSeriesRequestDto,
    @Headers('idempotency-key') idempotencyKeyHeader?: string | string[],
    @Req() req?: Request,
  ): Promise<CreateRecurrenceSeriesResponseDto> {
    this.assertRecurrenceEnabled();
    const trustedContext = this.extractTrustedContext(req);
    await this.assertIdempotencySchemaReady();

    const command = toCreateRecurrenceSeriesCommand(dto, idempotencyKeyHeader, trustedContext);
    const result = await this.createSeriesHandler.executeTransactional(command);
    if (!result.isSuccess) {
      throw mapRecurrenceFailureToHttpException(result);
    }
    const val = result.getValue();
    return {
      series: {
        ...val.series,
        exceptions: [...val.series.exceptions],
      },
      initialGeneration: {
        seriesId: val.initialGeneration.seriesId,
        generatedCount: val.initialGeneration.generatedCount,
        conflictCount: val.initialGeneration.conflictCount,
        conflictingOccurrences: val.initialGeneration.conflictingOccurrences.map((c) => ({
          occurrenceIndex: c.occurrenceIndex,
          startTime: c.timeRange.start,
          endTime: c.timeRange.end,
          conflictType: c.conflicts[0]?.conflictType ?? 'CONFLICT',
          conflictingEntityId: '',
          reason: c.conflicts.map((x) => x.message).join('; '),
        })),
      },
    };
  }

  @Post(':seriesId/skip')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.update')
  @ApiOperation({
    summary: 'Skip a specific recurrence occurrence slot',
    description:
      'Records a SKIPPED exception on the parent series and automatically cancels any materialized appointment aggregate for that occurrence slot.',
  })
  @ApiParam({ name: 'seriesId', description: 'ID of the recurrence series', type: String })
  @ApiResponse({
    status: 200,
    description: 'Occurrence slot skipped successfully.',
    type: SkipOccurrenceResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Invalid request parameters.' })
  @ApiResponse({ status: 401, description: 'Authentication required.' })
  @ApiResponse({ status: 403, description: 'Insufficient privileges.' })
  @ApiResponse({ status: 404, description: 'Recurrence series not found.' })
  @ApiResponse({ status: 422, description: 'Cannot skip occurrence on non-active series.' })
  public async skipOccurrence(
    @Param('seriesId') seriesId: string,
    @Body() dto: SkipOccurrenceRequestDto,
    @Req() req?: Request,
  ): Promise<SkipOccurrenceResponseDto> {
    this.assertRecurrenceEnabled();
    const trustedContext = this.extractTrustedContext(req);

    const command = toSkipRecurrenceOccurrenceCommand(seriesId, dto, trustedContext);
    const result = await this.skipOccurrenceHandler.executeTransactional(command);
    if (!result.isSuccess) {
      throw mapRecurrenceFailureToHttpException(result);
    }
    const val = result.getValue();
    return {
      seriesId: val.seriesId,
      occurrenceIndex: val.occurrenceIndex,
      occurrenceDate: val.date,
      materializedAppointmentCancelled: Boolean(val.cancelledAppointmentId),
    };
  }

  @Patch('occurrences/:appointmentId')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.update')
  @ApiOperation({
    summary: 'Edit and detach a single materialized occurrence',
    description:
      'Detaches the specific appointment aggregate from the recurring series (isDetachedFromSeries = true), records a MODIFIED exception on the parent series, and applies requested schedule/resource changes with full conflict detection.',
  })
  @ApiParam({
    name: 'appointmentId',
    description: 'ID of the materialized appointment occurrence',
    type: String,
  })
  @ApiResponse({
    status: 200,
    description: 'Appointment detached and updated successfully.',
  })
  @ApiResponse({ status: 400, description: 'Invalid request payload.' })
  @ApiResponse({ status: 401, description: 'Authentication required.' })
  @ApiResponse({ status: 403, description: 'Insufficient privileges.' })
  @ApiResponse({ status: 404, description: 'Appointment or parent series not found.' })
  @ApiResponse({ status: 409, description: 'Rescheduling conflict detected.' })
  public async editSingleOccurrence(
    @Param('appointmentId') appointmentId: string,
    @Body() dto: EditSingleOccurrenceRequestDto,
    @Req() req?: Request,
  ): Promise<AppointmentDTO> {
    this.assertRecurrenceEnabled();
    const trustedContext = this.extractTrustedContext(req);

    const command = toEditSingleOccurrenceCommand(appointmentId, dto, trustedContext);
    const result = await this.editSingleOccurrenceHandler.executeTransactional(command);
    if (!result.isSuccess) {
      throw mapRecurrenceFailureToHttpException(result);
    }
    return result.getValue();
  }

  @Post(':seriesId/edit-future')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.update')
  @ApiHeader({
    name: RECURRENCE_IDEMPOTENCY_KEY_HEADER,
    required: true,
    description: 'Unique idempotency key (1-128 characters matching [A-Za-z0-9._:-])',
  })
  @ApiOperation({
    summary: 'Edit future recurrence occurrences (Cutoff-and-Fork)',
    description:
      'Terminates the existing series at the cutoff date, cancels future unmaterialized/scheduled appointments of the old series, creates a new series aggregate starting at the cutoff date with updated parameters, and immediately materializes the new initial rolling window.',
  })
  @ApiParam({ name: 'seriesId', description: 'ID of the existing recurrence series', type: String })
  @ApiResponse({
    status: 200,
    description: 'Future series branch created and initialized.',
    type: EditFutureOccurrencesResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Invalid request payload.' })
  @ApiResponse({ status: 401, description: 'Authentication required.' })
  @ApiResponse({ status: 403, description: 'Insufficient privileges.' })
  @ApiResponse({ status: 404, description: 'Recurrence series not found.' })
  @ApiResponse({ status: 422, description: 'Cannot edit future occurrences on non-active series.' })
  public async editFutureOccurrences(
    @Param('seriesId') seriesId: string,
    @Body() dto: EditFutureOccurrencesRequestDto,
    @Headers('idempotency-key') idempotencyKeyHeader?: string | string[],
    @Req() req?: Request,
  ): Promise<EditFutureOccurrencesResponseDto> {
    this.assertRecurrenceEnabled();
    const trustedContext = this.extractTrustedContext(req);
    await this.assertIdempotencySchemaReady();

    const command = toEditFutureOccurrencesCommand(
      seriesId,
      dto,
      idempotencyKeyHeader,
      trustedContext,
    );
    const result = await this.editFutureOccurrencesHandler.executeTransactional(command);
    if (!result.isSuccess) {
      throw mapRecurrenceFailureToHttpException(result);
    }
    const val = result.getValue();
    return {
      originalSeriesId: val.oldSeriesId,
      newSeriesId: val.newSeriesId,
      cancelledFutureCount: val.cancelledAppointmentsCount,
      newSeriesGeneration: {
        seriesId: val.newSeriesId,
        generatedCount: val.newSeriesGeneratedCount,
        conflictCount: val.newSeriesConflictCount,
        conflictingOccurrences: val.newSeriesConflictingOccurrences.map((c) => ({
          occurrenceIndex: c.occurrenceIndex,
          startTime: c.timeRange.start,
          endTime: c.timeRange.end,
          conflictType: c.conflicts[0]?.conflictType ?? 'CONFLICT',
          conflictingEntityId: c.conflicts[0]?.conflictingEntityId ?? '',
          reason: c.conflicts.map((x) => x.message).join('; '),
        })),
      },
    };
  }

  @Post(':seriesId/cancel')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.delete')
  @ApiOperation({
    summary: 'Cancel recurring appointment series',
    description:
      'Marks the RecurrenceSeries as CANCELLED, cancels all future non-detached materialized appointments, and cleanly preserves past completed appointments.',
  })
  @ApiParam({ name: 'seriesId', description: 'ID of the recurrence series', type: String })
  @ApiResponse({
    status: 200,
    description: 'Series cancelled successfully.',
    type: CancelRecurrenceSeriesResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Invalid request payload.' })
  @ApiResponse({ status: 401, description: 'Authentication required.' })
  @ApiResponse({ status: 403, description: 'Insufficient privileges.' })
  @ApiResponse({ status: 404, description: 'Recurrence series not found.' })
  public async cancelSeries(
    @Param('seriesId') seriesId: string,
    @Body() dto: CancelRecurrenceSeriesRequestDto,
    @Req() req?: Request,
  ): Promise<CancelRecurrenceSeriesResponseDto> {
    this.assertRecurrenceEnabled();
    const trustedContext = this.extractTrustedContext(req);

    const command = toCancelRecurrenceSeriesCommand(seriesId, dto, trustedContext);
    const result = await this.cancelSeriesHandler.executeTransactional(command);
    if (!result.isSuccess) {
      throw mapRecurrenceFailureToHttpException(result);
    }
    const val = result.getValue();
    return {
      seriesId: val.seriesId,
      cancelledFutureAppointmentsCount: val.cancelledAppointmentsCount,
      ...(val.preservedCompletedCount !== undefined
        ? { preservedCompletedCount: val.preservedCompletedCount }
        : {}),
    };
  }
}
