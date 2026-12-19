import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  AppointmentType,
  BookingWindowPolicy,
  Clock,
  DefaultAppointmentDurationPolicy,
  MultiResourceSlotSearchQuery,
  SlotFinderEngine,
  SlotSearchQuery,
  SystemClock,
} from '@kinergy-platform/core';
import { SCHEDULING_CLOCK_TOKEN } from '../../../scheduling/controllers';
import {
  AvailabilityCheckResult,
  AvailableSlotItem,
  CheckAppointmentAvailabilityInput,
  DEFAULT_AVAILABILITY_SLOTS_LIMIT,
  DEFAULT_AVAILABILITY_STEP_MINUTES,
  checkAppointmentAvailabilityInputSchema,
} from '../contracts/scheduling-availability.contract';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import type { ISchedulingAvailabilityPort } from '../ports/scheduling-availability.port';
import { TrustedExecutionContextService } from '../security/trusted-execution-context.service';

const STALE_AVAILABILITY_NOTICE =
  'Availability is point-in-time and will be re-verified before booking.';

/**
 * Read-only application service computing available kinesiology appointment slots
 * using Kynergy's authoritative SlotFinderEngine, DefaultAppointmentDurationPolicy,
 * and BookingWindowPolicy.
 */
@Injectable()
export class SchedulingAvailabilityService implements ISchedulingAvailabilityPort {
  private readonly logger = new Logger(SchedulingAvailabilityService.name);
  private readonly durationPolicy = new DefaultAppointmentDurationPolicy();
  private readonly bookingWindowPolicy = new BookingWindowPolicy();

  constructor(
    private readonly trustedContextService: TrustedExecutionContextService,
    @Optional()
    private readonly slotFinderEngine?: SlotFinderEngine,
    @Optional()
    @Inject(SCHEDULING_CLOCK_TOKEN)
    private readonly clock: Clock = new SystemClock(),
  ) {}

  public async checkAvailability(params: {
    readonly input: CheckAppointmentAvailabilityInput;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<AvailabilityCheckResult> {
    const { input, trustedContext } = params;

    if (!trustedContext || !trustedContext.actorId?.trim() || !trustedContext.tenantId?.trim()) {
      return this.failureResult('UNAUTHORIZED', 'Authenticated actor and tenant context required.');
    }

    try {
      this.trustedContextService.assertPermissionsAuthorized(trustedContext, ['appointments.read']);
    } catch {
      return this.failureResult(
        'UNAUTHORIZED',
        'Actor lacks appointments.read permission to query availability.',
      );
    }

    if (!this.isValidIanaTimeZone(input?.facilityTimeZone)) {
      return this.failureResult(
        'UNSUPPORTED_CONFIG',
        'A valid IANA facilityTimeZone is required to compute availability.',
      );
    }

    const parsed = checkAppointmentAvailabilityInputSchema.safeParse(input);
    if (!parsed.success) {
      return this.failureResult(
        'INVALID_QUERY',
        'Invalid availability query parameters. Provide therapistId, requestedDateIso (YYYY-MM-DD), facilityTimeZone, and serviceType.',
      );
    }

    const validInput = parsed.data;
    if (!this.isValidCalendarDate(validInput.requestedDateIso)) {
      return this.failureResult(
        'INVALID_QUERY',
        `Calendar date '${validInput.requestedDateIso}' does not exist.`,
      );
    }

    if (!this.slotFinderEngine) {
      return this.failureResult(
        'UNSUPPORTED_CONFIG',
        'Scheduling SlotFinderEngine is not configured in this runtime.',
      );
    }

    const startHour = validInput.operatingHours?.startHour ?? 8;
    const endHour = validInput.operatingHours?.endHour ?? 18;
    const stepMinutes = validInput.stepIntervalMinutes ?? DEFAULT_AVAILABILITY_STEP_MINUTES;
    const maxSlots = validInput.maxSlots ?? DEFAULT_AVAILABILITY_SLOTS_LIMIT;

    const windowStartUtc = this.localDateTimeToUtc(
      validInput.requestedDateIso,
      startHour,
      0,
      validInput.facilityTimeZone,
    );
    const windowEndUtc = this.localDateTimeToUtc(
      validInput.requestedDateIso,
      endHour,
      0,
      validInput.facilityTimeZone,
    );

    if (windowStartUtc.getTime() >= windowEndUtc.getTime()) {
      return this.failureResult(
        'INVALID_QUERY',
        'Availability search window end must follow start.',
      );
    }

    const appointmentType = AppointmentType.create(validInput.serviceType);
    const duration = this.durationPolicy.getDefaultDuration(appointmentType);

    try {
      const rawSlots = validInput.roomId
        ? await this.slotFinderEngine.findAvailableSlots(
            new SlotSearchQuery({
              therapistId: validInput.therapistId,
              roomId: validInput.roomId,
              clientId: validInput.clientId,
              duration,
              startDate: windowStartUtc,
              endDate: windowEndUtc,
              appointmentType,
              stepIntervalMinutes: stepMinutes,
              excludeAppointmentId: validInput.excludeAppointmentId,
            }),
          )
        : await this.slotFinderEngine.findCompatibleCombinations(
            new MultiResourceSlotSearchQuery({
              therapistIds: [validInput.therapistId],
              clientId: validInput.clientId,
              duration,
              startDate: windowStartUtc,
              endDate: windowEndUtc,
              appointmentType,
              stepIntervalMinutes: stepMinutes,
              excludeAppointmentId: validInput.excludeAppointmentId,
            }),
          );

      // Enforce domain BookingWindowPolicy (min notice & max advance horizon)
      const windowValidSlots = rawSlots.filter(
        (slot) =>
          this.bookingWindowPolicy.validateBookingWindow(slot.timeRange.start, this.clock).isValid,
      );

      let mapped: AvailableSlotItem[] = windowValidSlots
        .map((slot) => ({
          startTimeIso: slot.timeRange.start.toISOString(),
          endTimeIso: slot.timeRange.end.toISOString(),
          timeZone: validInput.facilityTimeZone,
          localStartTime: this.formatLocalDateTime(
            slot.timeRange.start,
            validInput.facilityTimeZone,
          ),
          therapistId: slot.therapistId,
          roomId: slot.roomId,
          serviceType: validInput.serviceType,
        }))
        .sort((a, b) => a.startTimeIso.localeCompare(b.startTimeIso));

      if (validInput.preferredTime24h) {
        const preferredMatches = mapped.filter((s) =>
          s.localStartTime.endsWith(`T${validInput.preferredTime24h}`),
        );
        if (preferredMatches.length > 0) {
          mapped = preferredMatches;
        }
      }

      const totalFound = mapped.length;
      if (totalFound === 0) {
        return {
          status: 'NO_SLOTS',
          slots: [],
          totalFound: 0,
          truncated: false,
          staleNotice: STALE_AVAILABILITY_NOTICE,
          message: `No open slots available on ${validInput.requestedDateIso} (${validInput.facilityTimeZone}).`,
        };
      }

      const bounded = mapped.slice(0, maxSlots);
      return {
        status: 'AVAILABLE',
        slots: bounded,
        totalFound,
        truncated: totalFound > bounded.length,
        staleNotice: STALE_AVAILABILITY_NOTICE,
        message: `Found ${totalFound} available slot(s) on ${validInput.requestedDateIso}.`,
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      this.logger.warn(
        `Availability query failed: conversationId=${trustedContext.conversationId} executionId=${trustedContext.executionId} reason=${msg}`,
      );
      return this.failureResult(
        'OPERATIONAL_FAILURE',
        'Unable to check appointment availability due to a temporary scheduling service error.',
      );
    }
  }

  private failureResult(
    status: AvailabilityCheckResult['status'],
    message: string,
  ): AvailabilityCheckResult {
    return {
      status,
      slots: [],
      totalFound: 0,
      truncated: false,
      staleNotice: STALE_AVAILABILITY_NOTICE,
      message,
    };
  }

  private isValidIanaTimeZone(tz: unknown): tz is string {
    if (typeof tz !== 'string' || tz.trim().length === 0) {
      return false;
    }
    try {
      Intl.DateTimeFormat('en-CA', { timeZone: tz.trim() });
      return true;
    } catch {
      return false;
    }
  }

  private isValidCalendarDate(isoDate: string): boolean {
    const [y, m, d] = isoDate.split('-').map(Number);
    if (!y || !m || !d) {
      return false;
    }
    const candidate = new Date(Date.UTC(y, m - 1, d));
    return (
      candidate.getUTCFullYear() === y &&
      candidate.getUTCMonth() === m - 1 &&
      candidate.getUTCDate() === d
    );
  }

  private localDateTimeToUtc(
    isoDate: string,
    hour: number,
    minute: number,
    timeZone: string,
  ): Date {
    const [y, m, d] = isoDate.split('-').map(Number);
    const targetUtcBase = Date.UTC(y!, m! - 1, d!, hour, minute, 0, 0);

    let candidate = new Date(targetUtcBase);
    for (let i = 0; i < 2; i += 1) {
      const rendered = this.extractLocalParts(candidate, timeZone);
      const renderedAsUtc = Date.UTC(
        rendered.year,
        rendered.month - 1,
        rendered.day,
        rendered.hour,
        rendered.minute,
        0,
        0,
      );
      const diffMs = targetUtcBase - renderedAsUtc;
      if (diffMs === 0) {
        break;
      }
      candidate = new Date(candidate.getTime() + diffMs);
    }
    return candidate;
  }

  private formatLocalDateTime(instant: Date, timeZone: string): string {
    const p = this.extractLocalParts(instant, timeZone);
    return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}T${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
  }

  private extractLocalParts(
    instant: Date,
    timeZone: string,
  ): { year: number; month: number; day: number; hour: number; minute: number } {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(instant);

    const num = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
    return {
      year: num('year'),
      month: num('month'),
      day: num('day'),
      hour: num('hour') % 24,
      minute: num('minute'),
    };
  }
}
