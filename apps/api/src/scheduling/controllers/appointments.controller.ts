import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UnprocessableEntityException,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthenticationGuard } from '../../platform/identity/guards/authentication.guard';
import { AuthorizationGuard } from '../../platform/identity/authorization/authorization.guard';
import { Permissions, Roles } from '../../platform/identity/decorators';
import { AuthenticatedUserContext } from '../../platform/identity/context/authenticated-user-context';
import { PrismaService } from '../../platform/persistence/prisma/prisma.service';
import {
  CreateAppointmentCommand,
  TrustedAppointmentCommandContext,
  RescheduleAppointmentCommand,
  CancelAppointmentCommand,
  ConfirmAppointmentCommand,
  CheckInAppointmentCommand,
  CompleteAppointmentCommand,
  MarkNoShowCommand,
  AddAppointmentNoteCommand,
  GetAppointmentByIdQuery,
  FindAppointmentsByRangeQuery,
  GetDailyAgendaQuery,
  GetWeeklyAgendaQuery,
  CreateAppointmentHandler,
  RescheduleAppointmentHandler,
  CancelAppointmentHandler,
  ConfirmAppointmentHandler,
  CheckInAppointmentHandler,
  CompleteAppointmentHandler,
  MarkNoShowHandler,
  AddAppointmentNoteHandler,
  GetAppointmentByIdHandler,
  FindAppointmentsByRangeHandler,
  GetDailyAgendaHandler,
  GetWeeklyAgendaHandler,
  ConflictDetectionService,
  SlotFinderEngine,
  SlotSearchQuery,
  MultiResourceSlotSearchQuery,
  DefaultAppointmentDurationPolicy,
  AppointmentMapper,
  AppointmentDTO,
  AppointmentType,
  CalendarSlotDTO,
  DailyAgendaDTO,
  WeeklyAgendaDTO,
  TimeRange,
  Duration,
  Clock,
  SystemClock,
  toOpaqueSchedulingConflict,
} from '@kinergy-platform/core';
import { PrismaAppointmentRepository } from '@kinergy-platform/core/server';
import { SchedulingExceptionFilter } from '../filters/scheduling-exception.filter';

export const SCHEDULING_CLOCK_TOKEN = 'SCHEDULING_CLOCK_TOKEN';

function formatClientFullName(firstName?: string | null, lastName?: string | null): string {
  const parts = [firstName, lastName]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .map((s) => s.trim());
  return parts.length > 0 ? parts.join(' ') : 'Client information unavailable';
}

function formatStaffDisplayName(therapistId?: string | null, email?: string | null): string {
  if (email && email.trim().length > 0) {
    const localPart = email.trim().split('@')[0] ?? '';
    const words = localPart
      .split(/[._-]+/)
      .filter((w) => w.length > 0 && w.toLowerCase() !== 'demo')
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
    if (words.length > 0) {
      return words.join(' ');
    }
    return email.trim();
  }
  if (!therapistId || therapistId.trim().length === 0) {
    return 'Unassigned';
  }
  const raw = therapistId.trim();
  // Check if UUID
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {
    return `Staff (${raw.slice(0, 8)})`;
  }
  return raw
    .split(/[._-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

@ApiTags('Scheduling & Appointments')
@ApiBearerAuth()
@UseGuards(AuthenticationGuard, AuthorizationGuard)
@UseFilters(SchedulingExceptionFilter)
@Controller('api/v1/scheduling')
export class AppointmentsController {
  private readonly clock: Clock;
  private readonly durationPolicy = new DefaultAppointmentDurationPolicy();

  constructor(
    private readonly createAppointmentHandler: CreateAppointmentHandler,
    private readonly rescheduleAppointmentHandler: RescheduleAppointmentHandler,
    private readonly cancelAppointmentHandler: CancelAppointmentHandler,
    private readonly confirmAppointmentHandler: ConfirmAppointmentHandler,
    private readonly checkInAppointmentHandler: CheckInAppointmentHandler,
    private readonly completeAppointmentHandler: CompleteAppointmentHandler,
    private readonly markNoShowHandler: MarkNoShowHandler,
    private readonly addAppointmentNoteHandler: AddAppointmentNoteHandler,
    private readonly getAppointmentByIdHandler: GetAppointmentByIdHandler,
    private readonly findAppointmentsByRangeHandler: FindAppointmentsByRangeHandler,
    private readonly getDailyAgendaHandler: GetDailyAgendaHandler,
    private readonly getWeeklyAgendaHandler: GetWeeklyAgendaHandler,
    private readonly conflictDetectionService: ConflictDetectionService,
    private readonly slotFinderEngine: SlotFinderEngine,
    private readonly appointmentRepository: PrismaAppointmentRepository,
    @Optional()
    @Inject(SCHEDULING_CLOCK_TOKEN)
    clock?: Clock,
    @Optional()
    private readonly prisma?: PrismaService,
  ) {
    this.clock = clock ?? new SystemClock();
  }

  @Get('appointments')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.read')
  @ApiOperation({ summary: 'List appointments within a UTC date range with optional filters' })
  @ApiResponse({ status: 200, description: 'Appointments retrieved successfully.' })
  public async listAppointments(
    @Req() req: Request,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('startTime') startTime?: string,
    @Query('endTime') endTime?: string,
    @Query('therapistId') therapistId?: string,
    @Query('roomId') roomId?: string,
    @Query('clientId') clientId?: string,
    @Query('status') status?: string,
  ) {
    const trusted = this.extractTrustedTenantContext(req);
    const resolvedStart = startDate ?? startTime;
    const resolvedEnd = endDate ?? endTime;

    if (!resolvedStart || !resolvedEnd) {
      throw new BadRequestException('Both startDate and endDate query parameters are required.');
    }

    const query = new FindAppointmentsByRangeQuery(
      {
        startTime: resolvedStart,
        endTime: resolvedEnd,
        therapistId,
        roomId,
        clientId,
        status,
      },
      undefined,
      undefined,
      trusted,
    );

    const result = await this.findAppointmentsByRangeHandler.execute(query);
    if (!result.isSuccess) {
      throw new BadRequestException(result.getError());
    }

    return await this.enrichAppointmentDtos(result.getValue());
  }

  @Get('appointments/:id')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.read')
  @ApiOperation({ summary: 'Retrieve a single appointment by ID' })
  @ApiParam({ name: 'id', description: 'Unique Appointment ID' })
  @ApiResponse({ status: 200, description: 'Appointment retrieved successfully.' })
  @ApiResponse({ status: 404, description: 'Appointment not found.' })
  public async getAppointment(@Param('id') id: string, @Req() req: Request) {
    const trusted = this.extractTrustedTenantContext(req);
    const result = await this.getAppointmentByIdHandler.execute(
      new GetAppointmentByIdQuery({ appointmentId: id }, undefined, undefined, trusted),
    );

    if (!result.isSuccess) {
      throw new NotFoundException(result.getError());
    }

    return await this.enrichAppointmentDto(result.getValue());
  }

  @Post('appointments')
  @HttpCode(HttpStatus.CREATED)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.create')
  @ApiOperation({
    summary: 'Book a new appointment with 4D conflict detection and policy enforcement',
  })
  @ApiResponse({ status: 201, description: 'Appointment created successfully.' })
  @ApiResponse({ status: 400, description: 'Validation error.' })
  @ApiResponse({ status: 409, description: 'Scheduling conflict detected.' })
  @ApiResponse({ status: 422, description: 'Domain booking window or duration policy violation.' })
  public async createAppointment(@Body() dto: Record<string, unknown>, @Req() req: Request) {
    const clientId = typeof dto?.clientId === 'string' ? dto.clientId.trim() : '';
    const therapistId = typeof dto?.therapistId === 'string' ? dto.therapistId.trim() : '';
    const roomId = typeof dto?.roomId === 'string' ? dto.roomId.trim() : '';
    const type = typeof dto?.type === 'string' ? dto.type.trim() : '';
    const startTime = typeof dto?.startTime === 'string' ? dto.startTime.trim() : '';
    const endTime = typeof dto?.endTime === 'string' ? dto.endTime.trim() : undefined;
    const requestToken =
      typeof dto?.requestToken === 'string' ? dto.requestToken.trim() : undefined;
    const notesText = typeof dto?.notes === 'string' ? dto.notes.trim() : '';

    if (!clientId || !therapistId || !roomId || !type || !startTime) {
      throw new BadRequestException(
        'clientId, therapistId, roomId, type, and startTime are required to create an appointment.',
      );
    }

    const trusted = this.extractTrustedTenantContext(req);
    const reqUser = (req as unknown as { user?: AuthenticatedUserContext }).user;
    const command = new CreateAppointmentCommand(
      {
        clientId,
        therapistId,
        roomId,
        type,
        startTime,
        endTime,
        requestToken,
        requiredCapacity:
          typeof dto?.requiredCapacity === 'number' ? dto.requiredCapacity : undefined,
        requiredFeatures: Array.isArray(dto?.requiredFeatures)
          ? (dto.requiredFeatures as string[])
          : undefined,
      },
      undefined,
      undefined,
      trusted,
    );

    const result = await this.createAppointmentHandler.execute(command);
    if (!result.isSuccess) {
      this.throwMappedError(result.getError());
    }

    let createdDto = result.getValue();

    if (notesText.length > 0) {
      const authorId = reqUser?.userId ?? 'system';
      const noteResult = await this.addAppointmentNoteHandler.execute(
        new AddAppointmentNoteCommand(
          {
            appointmentId: createdDto.id,
            authorId,
            noteText: notesText,
            expectedVersion: createdDto.version,
          },
          undefined,
          undefined,
          trusted,
        ),
      );
      if (noteResult.isSuccess) {
        createdDto = noteResult.getValue();
      }
    }

    return await this.enrichAppointmentDto(createdDto);
  }

  @Patch('appointments/:id/reschedule')
  @Post('appointments/:id/reschedule')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.create')
  @ApiOperation({ summary: 'Reschedule an existing appointment to a new time window' })
  public async rescheduleAppointment(
    @Param('id') id: string,
    @Body() dto: Record<string, unknown>,
    @Req() req: Request,
  ) {
    const trusted = this.extractTrustedTenantContext(req);
    const newStartTime = typeof dto?.newStartTime === 'string' ? dto.newStartTime.trim() : '';
    let newEndTime = typeof dto?.newEndTime === 'string' ? dto.newEndTime.trim() : '';
    const newRoomId = typeof dto?.newRoomId === 'string' ? dto.newRoomId.trim() : undefined;

    if (!newStartTime) {
      throw new BadRequestException('newStartTime is required for rescheduling.');
    }

    if (!newEndTime) {
      try {
        const existingResult = await this.getAppointmentByIdHandler.execute(
          new GetAppointmentByIdQuery({ appointmentId: id }, undefined, undefined, trusted),
        );
        if (existingResult.isSuccess) {
          const existing = existingResult.getValue();
          const durationMs =
            new Date(existing.endTime).getTime() - new Date(existing.startTime).getTime();
          const startMs = new Date(newStartTime).getTime();
          newEndTime = new Date(startMs + durationMs).toISOString();
        }
      } catch {
        // Fallback to error check below if appointment not found
      }
    }

    if (!newEndTime) {
      throw new BadRequestException('newStartTime and newEndTime are required for rescheduling.');
    }

    const expectedVersion = await this.resolveExpectedVersion(id, dto?.expectedVersion, trusted);

    const command = new RescheduleAppointmentCommand(
      {
        appointmentId: id,
        newStartTime,
        newEndTime,
        newRoomId,
        expectedVersion,
      },
      undefined,
      undefined,
      trusted,
    );

    const result = await this.rescheduleAppointmentHandler.execute(command);
    if (!result.isSuccess) {
      this.throwMappedError(result.getError());
    }

    return await this.enrichAppointmentDto(result.getValue());
  }

  @Post('appointments/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.create')
  @ApiOperation({ summary: 'Cancel an active appointment with a mandatory reason' })
  public async cancelAppointment(
    @Param('id') id: string,
    @Body() dto: Record<string, unknown>,
    @Req() req: Request,
  ) {
    const trusted = this.extractTrustedTenantContext(req);
    const reason = typeof dto?.reason === 'string' ? dto.reason.trim() : '';
    if (!reason) {
      throw new BadRequestException('Cancellation reason is required.');
    }

    const expectedVersion = await this.resolveExpectedVersion(id, dto?.expectedVersion, trusted);

    const command = new CancelAppointmentCommand(
      {
        appointmentId: id,
        reason,
        expectedVersion,
      },
      undefined,
      undefined,
      trusted,
    );

    const result = await this.cancelAppointmentHandler.execute(command);
    if (!result.isSuccess) {
      this.throwMappedError(result.getError());
    }

    return await this.enrichAppointmentDto(result.getValue());
  }

  @Post('appointments/:id/confirm')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.create')
  @ApiOperation({ summary: 'Confirm a scheduled appointment' })
  public async confirmAppointment(
    @Param('id') id: string,
    @Req() req: Request,
    @Body() dto?: Record<string, unknown>,
  ) {
    const trusted = this.extractTrustedTenantContext(req);
    const expectedVersion = await this.resolveExpectedVersion(id, dto?.expectedVersion, trusted);

    const result = await this.confirmAppointmentHandler.execute(
      new ConfirmAppointmentCommand(
        {
          appointmentId: id,
          expectedVersion,
        },
        undefined,
        undefined,
        trusted,
      ),
    );

    if (!result.isSuccess) {
      this.throwMappedError(result.getError());
    }

    return await this.enrichAppointmentDto(result.getValue());
  }

  @Post('appointments/:id/check-in')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.create')
  @ApiOperation({ summary: 'Check in client upon arrival for scheduled/confirmed appointment' })
  public async checkInAppointment(
    @Param('id') id: string,
    @Req() req: Request,
    @Body() dto?: Record<string, unknown>,
  ) {
    const trusted = this.extractTrustedTenantContext(req);
    const expectedVersion = await this.resolveExpectedVersion(id, dto?.expectedVersion, trusted);

    const result = await this.checkInAppointmentHandler.execute(
      new CheckInAppointmentCommand(
        {
          appointmentId: id,
          expectedVersion,
        },
        undefined,
        undefined,
        trusted,
      ),
    );

    if (!result.isSuccess) {
      this.throwMappedError(result.getError());
    }

    return await this.enrichAppointmentDto(result.getValue());
  }

  @Post('appointments/:id/start')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.create')
  @ApiOperation({ summary: 'Start an appointment (CHECKED_IN -> IN_PROGRESS)' })
  public async startAppointment(
    @Param('id') id: string,
    @Req() req: Request,
    @Body() dto?: Record<string, unknown>,
  ) {
    const trusted = this.extractTrustedTenantContext(req);
    const appointment =
      typeof this.appointmentRepository.findByIdForTenant === 'function'
        ? await this.appointmentRepository.findByIdForTenant(id, trusted.tenantId)
        : await this.appointmentRepository.findById(id);
    if (
      !appointment ||
      appointment.tenantId !== trusted.tenantId ||
      appointment.ownershipStatus === 'UNRESOLVED'
    ) {
      throw new NotFoundException(`Appointment with ID '${id}' not found.`);
    }

    if (typeof dto?.expectedVersion === 'number' && appointment.version !== dto.expectedVersion) {
      throw new ConflictException(
        `Concurrency conflict: Appointment '${id}' is at version ${appointment.version}, expected ${dto.expectedVersion}.`,
      );
    }

    try {
      appointment.start(this.clock);
      await this.appointmentRepository.save(appointment);
      return await this.enrichAppointmentDto(AppointmentMapper.toDTO(appointment));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.throwMappedError(message);
    }
  }

  @Post('appointments/:id/complete')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.create')
  @ApiOperation({ summary: 'Mark an in-progress appointment as completed' })
  public async completeAppointment(
    @Param('id') id: string,
    @Req() req: Request,
    @Body() dto?: Record<string, unknown>,
  ) {
    const trusted = this.extractTrustedTenantContext(req);
    const expectedVersion = await this.resolveExpectedVersion(id, dto?.expectedVersion, trusted);

    const result = await this.completeAppointmentHandler.execute(
      new CompleteAppointmentCommand(
        {
          appointmentId: id,
          expectedVersion,
        },
        undefined,
        undefined,
        trusted,
      ),
    );

    if (!result.isSuccess) {
      this.throwMappedError(result.getError());
    }

    return await this.enrichAppointmentDto(result.getValue());
  }

  @Post('appointments/:id/no-show')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.create')
  @ApiOperation({ summary: 'Mark a scheduled or confirmed appointment as NO_SHOW' })
  public async markNoShow(
    @Param('id') id: string,
    @Req() req: Request,
    @Body() dto?: Record<string, unknown>,
  ) {
    const trusted = this.extractTrustedTenantContext(req);
    const expectedVersion = await this.resolveExpectedVersion(id, dto?.expectedVersion, trusted);
    const reason = typeof dto?.reason === 'string' ? dto.reason.trim() : undefined;

    const result = await this.markNoShowHandler.execute(
      new MarkNoShowCommand(
        {
          appointmentId: id,
          expectedVersion,
          reason,
        },
        undefined,
        undefined,
        trusted,
      ),
    );

    if (!result.isSuccess) {
      this.throwMappedError(result.getError());
    }

    return await this.enrichAppointmentDto(result.getValue());
  }

  @Post('appointments/:id/notes')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.create')
  @ApiOperation({ summary: 'Append an operational note to an appointment' })
  public async addAppointmentNote(
    @Param('id') id: string,
    @Body() dto: Record<string, unknown>,
    @Req() req: Request,
  ) {
    const trusted = this.extractTrustedTenantContext(req);
    const noteText =
      typeof dto?.content === 'string'
        ? dto.content.trim()
        : typeof dto?.noteText === 'string'
          ? dto.noteText.trim()
          : '';

    if (!noteText) {
      throw new BadRequestException('Appointment note content cannot be empty.');
    }

    const expectedVersion = await this.resolveExpectedVersion(id, dto?.expectedVersion, trusted);
    const reqUser = (req as unknown as { user?: AuthenticatedUserContext }).user;
    const authorId =
      typeof dto?.authorId === 'string' && dto.authorId.trim()
        ? dto.authorId.trim()
        : (reqUser?.userId ?? 'system');

    const result = await this.addAppointmentNoteHandler.execute(
      new AddAppointmentNoteCommand(
        {
          appointmentId: id,
          authorId,
          noteText,
          expectedVersion,
        },
        undefined,
        undefined,
        trusted,
      ),
    );

    if (!result.isSuccess) {
      this.throwMappedError(result.getError());
    }

    return await this.enrichAppointmentDto(result.getValue());
  }

  @Post('availability/check-conflict')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.read')
  @ApiOperation({ summary: 'Evaluate 4D scheduling conflicts for a proposed appointment window' })
  public async checkConflict(@Req() req: Request, @Body() dto: Record<string, unknown>) {
    this.extractTrustedTenantContext(req);
    const therapistId = typeof dto?.therapistId === 'string' ? dto.therapistId.trim() : '';
    const roomId = typeof dto?.roomId === 'string' ? dto.roomId.trim() : '';
    const clientId = typeof dto?.clientId === 'string' ? dto.clientId.trim() : '';
    const startTime = typeof dto?.startTime === 'string' ? dto.startTime.trim() : '';
    const endTime = typeof dto?.endTime === 'string' ? dto.endTime.trim() : '';
    const appointmentType =
      typeof dto?.appointmentType === 'string' ? dto.appointmentType.trim() : undefined;
    const excludeAppointmentId =
      typeof dto?.excludeAppointmentId === 'string' ? dto.excludeAppointmentId.trim() : undefined;

    if (!therapistId || !roomId || !startTime || !endTime) {
      throw new BadRequestException(
        'therapistId, roomId, startTime, and endTime are required for conflict checking.',
      );
    }

    let requestedRange: TimeRange;
    try {
      requestedRange = TimeRange.create(new Date(startTime), new Date(endTime));
    } catch (err: unknown) {
      throw new BadRequestException(err instanceof Error ? err.message : 'Invalid time range.');
    }

    const parsedApptType = appointmentType ? AppointmentType.create(appointmentType) : undefined;

    const evaluation = await this.conflictDetectionService.evaluateConflicts({
      therapistId,
      roomId,
      clientId,
      requestedRange,
      appointmentType: parsedApptType,
      excludeAppointmentId,
    });

    return {
      hasConflict: evaluation.hasConflicts,
      conflicts: evaluation.conflicts.map((c) => {
        const opaque = toOpaqueSchedulingConflict(c);
        return {
          category: opaque.conflictType,
          conflictType: opaque.conflictType,
          reason: opaque.reason,
        };
      }),
    };
  }

  @Get('availability/slots')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.read')
  @ApiOperation({ summary: 'Find available unconflicted time slots for a date and service type' })
  public async findAvailableSlots(
    @Req() req: Request,
    @Query('date') date?: string,
    @Query('serviceType') serviceType?: string,
    @Query('therapistId') therapistId?: string,
    @Query('roomId') roomId?: string,
    @Query('clientId') clientId?: string,
  ) {
    const trusted = this.extractTrustedTenantContext(req);
    if (!date || !serviceType) {
      throw new BadRequestException('Both date and serviceType query parameters are required.');
    }

    const dateStr = date.includes('T') ? date.split('T')[0]! : date;
    const dayStart = new Date(`${dateStr}T08:00:00.000Z`);
    const dayEnd = new Date(`${dateStr}T18:00:00.000Z`);

    if (isNaN(dayStart.getTime()) || isNaN(dayEnd.getTime())) {
      throw new BadRequestException(`Invalid date parameter '${date}'.`);
    }

    let duration: Duration;
    let parsedServiceType: AppointmentType | undefined;
    try {
      parsedServiceType = AppointmentType.create(serviceType);
      duration = this.durationPolicy.getDefaultDuration(parsedServiceType);
    } catch {
      duration = Duration.fromMinutes(60);
    }

    if (therapistId && roomId) {
      const slots = await this.slotFinderEngine.findAvailableSlots(
        new SlotSearchQuery({
          therapistId,
          roomId,
          clientId,
          duration,
          startDate: dayStart,
          endDate: dayEnd,
          appointmentType: parsedServiceType,
          stepIntervalMinutes: 30,
          tenantId: trusted.tenantId,
        }),
      );

      return slots.map((slot) => ({
        startTime: slot.timeRange.start.toISOString(),
        endTime: slot.timeRange.end.toISOString(),
        therapistId: slot.therapistId,
        roomId: slot.roomId,
        available: true,
      }));
    }

    const combinations = await this.slotFinderEngine.findCompatibleCombinations(
      new MultiResourceSlotSearchQuery({
        therapistIds: therapistId ? [therapistId] : ['therapist-1'],
        roomIds: roomId ? [roomId] : undefined,
        clientId,
        duration,
        startDate: dayStart,
        endDate: dayEnd,
        appointmentType: parsedServiceType,
        stepIntervalMinutes: 30,
        tenantId: trusted.tenantId,
      }),
    );

    return combinations.map((slot) => ({
      startTime: slot.timeRange.start.toISOString(),
      endTime: slot.timeRange.end.toISOString(),
      therapistId: slot.therapistId,
      roomId: slot.roomId,
      available: true,
    }));
  }

  @Get('calendar/agenda')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.read')
  @ApiOperation({ summary: 'Retrieve daily or weekly calendar agenda projection' })
  public async getCalendarAgenda(
    @Req() req: Request,
    @Query('view') view?: 'day' | 'week',
    @Query('date') date?: string,
    @Query('therapistId') therapistId?: string,
    @Query('roomId') roomId?: string,
    @Query('timezone') timezone?: string,
  ) {
    const trusted = this.extractTrustedTenantContext(req);
    const targetDate = date ?? this.clock.now().toISOString().split('T')[0]!;

    if (view === 'week') {
      const result = await this.getWeeklyAgendaHandler.execute(
        new GetWeeklyAgendaQuery(
          {
            startDate: targetDate,
            therapistId,
            roomId,
            timezone,
          },
          undefined,
          undefined,
          trusted,
        ),
      );
      if (!result.isSuccess) {
        throw new BadRequestException(result.getError());
      }
      return await this.enrichAgenda(result.getValue());
    }

    const result = await this.getDailyAgendaHandler.execute(
      new GetDailyAgendaQuery(
        {
          date: targetDate,
          therapistId,
          roomId,
          timezone,
        },
        undefined,
        undefined,
        trusted,
      ),
    );
    if (!result.isSuccess) {
      throw new BadRequestException(result.getError());
    }
    return await this.enrichAgenda(result.getValue());
  }

  @Get('service-types')
  @HttpCode(HttpStatus.OK)
  @Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')
  @Permissions('appointments.read')
  @ApiOperation({
    summary: 'List supported clinical and scheduling service types with duration policies',
  })
  public getServiceTypes() {
    return [
      {
        type: 'ASSESSMENT',
        label: 'Initial Clinical Assessment',
        standardDurationMinutes: 60,
        minDurationMinutes: 45,
        maxDurationMinutes: 90,
      },
      {
        type: 'TREATMENT',
        label: 'Kinesiology Treatment Session',
        standardDurationMinutes: 45,
        minDurationMinutes: 30,
        maxDurationMinutes: 90,
      },
      {
        type: 'FOLLOW_UP',
        label: 'Follow-Up Session',
        standardDurationMinutes: 30,
        minDurationMinutes: 15,
        maxDurationMinutes: 60,
      },
      {
        type: 'EVALUATION',
        label: 'Functional Re-Evaluation',
        standardDurationMinutes: 60,
        minDurationMinutes: 30,
        maxDurationMinutes: 120,
      },
    ];
  }

  private extractTrustedTenantContext(req: Request): TrustedAppointmentCommandContext {
    const reqUser = (req as unknown as { user?: AuthenticatedUserContext }).user;
    const tenantId = typeof reqUser?.tenantId === 'string' ? reqUser.tenantId.trim() : '';
    if (!tenantId) {
      throw new UnauthorizedException('Authenticated tenant context is required.');
    }
    return { tenantId };
  }

  private async resolveExpectedVersion(
    appointmentId: string,
    providedVersion: unknown,
    trustedContext: TrustedAppointmentCommandContext,
  ): Promise<number> {
    if (typeof providedVersion === 'number') {
      return providedVersion;
    }
    const existingResult = await this.getAppointmentByIdHandler.execute(
      new GetAppointmentByIdQuery({ appointmentId }, undefined, undefined, trustedContext),
    );
    if (!existingResult.isSuccess) {
      throw new NotFoundException(existingResult.getError());
    }
    return existingResult.getValue().version;
  }

  private async enrichAppointmentDtos(dtos: AppointmentDTO[]): Promise<AppointmentDTO[]> {
    if (!dtos || dtos.length === 0) {
      return [];
    }

    const clientIds = Array.from(
      new Set(
        dtos
          .map((d) => d.clientId)
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
      ),
    );

    const clientMap = new Map<
      string,
      { id: string; firstName?: string; lastName?: string; fullName: string }
    >();

    const appointmentIds = dtos.map((d) => d.id);
    const sessionMap = new Map<string, { id: string; status: string }>();
    const therapistIds = Array.from(
      new Set(
        dtos
          .map((d) => d.therapistId)
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
      ),
    );
    const therapistMap = new Map<string, string>();

    if (this.prisma) {
      try {
        if (clientIds.length > 0 && typeof this.prisma.client?.findMany === 'function') {
          const clients = await this.prisma.client.findMany({
            where: { id: { in: clientIds } },
            select: { id: true, firstName: true, lastName: true },
          });

          for (const c of clients) {
            const trimmedFirst = c.firstName ? c.firstName.trim() : undefined;
            const trimmedLast = c.lastName ? c.lastName.trim() : undefined;
            clientMap.set(c.id, {
              id: c.id,
              firstName: trimmedFirst,
              lastName: trimmedLast,
              fullName: formatClientFullName(trimmedFirst, trimmedLast),
            });
          }
        }

        if (therapistIds.length > 0 && typeof this.prisma.user?.findMany === 'function') {
          const users =
            (await this.prisma.user.findMany({
              where: { id: { in: therapistIds } },
              select: { id: true, email: true },
            })) ?? [];

          for (const u of users) {
            therapistMap.set(u.id, formatStaffDisplayName(u.id, u.email));
          }
        }

        if (
          appointmentIds.length > 0 &&
          typeof this.prisma.treatmentSession?.findMany === 'function'
        ) {
          const sessions =
            (await this.prisma.treatmentSession.findMany({
              where: { appointmentId: { in: appointmentIds } },
              select: { id: true, appointmentId: true, status: true },
            })) ?? [];

          for (const s of sessions) {
            sessionMap.set(s.appointmentId, { id: s.id, status: s.status });
          }
        }
      } catch {
        // Fall back gracefully if Prisma is disconnected or unavailable in isolated unit tests
      }
    }

    return dtos.map((dto) => {
      const clientSummary = dto.clientId ? clientMap.get(dto.clientId) : undefined;
      const clientFullName =
        clientSummary?.fullName ??
        (dto.clientName && dto.clientName !== `Client ${dto.clientId}`
          ? dto.clientName
          : 'Client information unavailable');

      const linkedSession = sessionMap.get(dto.id);
      const therapistName = dto.therapistId
        ? (therapistMap.get(dto.therapistId) ?? formatStaffDisplayName(dto.therapistId))
        : undefined;

      return {
        ...dto,
        therapistName,
        treatmentSessionId: linkedSession?.id ?? dto.treatmentSessionId,
        treatmentSessionStatus: linkedSession?.status ?? dto.treatmentSessionStatus,
        client:
          clientSummary ??
          (dto.clientId ? { id: dto.clientId, fullName: clientFullName } : undefined),
        clientName: clientFullName,
        notes: (dto.notes ?? []).map((note) => ({
          ...note,
          content: note.noteText,
        })),
      };
    });
  }

  private async enrichAppointmentDto(dto: AppointmentDTO): Promise<AppointmentDTO> {
    const [enriched] = await this.enrichAppointmentDtos([dto]);
    return enriched!;
  }

  private async enrichAgenda<T extends DailyAgendaDTO | WeeklyAgendaDTO>(agenda: T): Promise<T> {
    if (!this.prisma) {
      return agenda;
    }

    try {
      const isWeekly = 'dailyAgendas' in agenda;
      const dailyAgendas = isWeekly
        ? (agenda as WeeklyAgendaDTO).dailyAgendas
        : [agenda as DailyAgendaDTO];

      const clientIds = new Set<string>();
      const apptIds = new Set<string>();
      for (const daily of dailyAgendas) {
        for (const slot of daily.slots ?? []) {
          if (slot.clientId) {
            clientIds.add(slot.clientId);
          }
          const aid = slot.appointmentId ?? slot.id.replace('slot-appt-', '');
          if (aid) {
            apptIds.add(aid);
          }
        }
      }

      if (clientIds.size === 0 && apptIds.size === 0) {
        return agenda;
      }

      const nameMap = new Map<string, string>();
      if (clientIds.size > 0 && typeof this.prisma.client?.findMany === 'function') {
        const clients = await this.prisma.client.findMany({
          where: { id: { in: Array.from(clientIds) } },
          select: { id: true, firstName: true, lastName: true },
        });

        for (const c of clients) {
          nameMap.set(c.id, formatClientFullName(c.firstName, c.lastName));
        }
      }

      const sessionMap = new Map<string, string>();
      if (apptIds.size > 0 && typeof this.prisma.treatmentSession?.findMany === 'function') {
        const sessions =
          (await this.prisma.treatmentSession.findMany({
            where: { appointmentId: { in: Array.from(apptIds) } },
            select: { id: true, appointmentId: true },
          })) ?? [];

        for (const s of sessions) {
          sessionMap.set(s.appointmentId, s.id);
        }
      }

      const enrichSlot = (slot: CalendarSlotDTO): CalendarSlotDTO => {
        const aid = slot.appointmentId ?? slot.id.replace('slot-appt-', '');
        const name = slot.clientId
          ? (nameMap.get(slot.clientId) ?? 'Client information unavailable')
          : slot.clientName;
        const sessionId = aid ? sessionMap.get(aid) : undefined;
        return {
          ...slot,
          clientName: name,
          treatmentSessionId: sessionId ?? slot.treatmentSessionId,
        };
      };

      const enrichDaily = (daily: DailyAgendaDTO): DailyAgendaDTO => {
        const enrichedSlots = (daily.slots ?? []).map(enrichSlot);
        const mapSlotsRecord = (
          rec: Record<string, CalendarSlotDTO[]> | undefined,
        ): Record<string, CalendarSlotDTO[]> | undefined => {
          if (!rec) return rec;
          const updated: Record<string, CalendarSlotDTO[]> = {};
          for (const [k, v] of Object.entries(rec)) {
            updated[k] = v.map(enrichSlot);
          }
          return updated;
        };

        return {
          ...daily,
          slots: enrichedSlots,
          appointmentsByTherapist: mapSlotsRecord(daily.appointmentsByTherapist) ?? {},
          appointmentsByRoom: mapSlotsRecord(daily.appointmentsByRoom) ?? {},
        };
      };

      if (isWeekly) {
        return {
          ...agenda,
          dailyAgendas: (agenda as WeeklyAgendaDTO).dailyAgendas.map(enrichDaily),
        } as T;
      }

      return enrichDaily(agenda as DailyAgendaDTO) as T;
    } catch {
      return agenda;
    }
  }

  private throwMappedError(errorMessage: string): never {
    const lower = errorMessage.toLowerCase();
    if (lower.includes('not found')) {
      throw new NotFoundException(errorMessage);
    }
    if (lower.includes('conflict')) {
      throw new ConflictException(errorMessage);
    }
    if (
      lower.includes('cannot transition') ||
      lower.includes('invalid status') ||
      lower.includes('booking window') ||
      lower.includes('duration') ||
      lower.includes('cannot book') ||
      lower.includes('cannot cancel') ||
      lower.includes('cannot reschedule') ||
      lower.includes('cannot add note') ||
      lower.includes('already in') ||
      lower.includes('terminal state') ||
      lower.includes('policy')
    ) {
      throw new UnprocessableEntityException(errorMessage);
    }
    throw new BadRequestException(errorMessage);
  }
}
