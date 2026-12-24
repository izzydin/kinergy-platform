import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  AppointmentDTO,
  Clock,
  FindAppointmentsByRangeHandler,
  FindAppointmentsByRangeQuery,
  GetAppointmentByIdHandler,
  GetAppointmentByIdQuery,
  SystemClock,
} from '@kinergy-platform/core';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import {
  ALL_APPOINTMENT_STATUSES,
  AppointmentDiscoveryCandidateOption,
  AppointmentDiscoveryQuery,
  AppointmentDiscoveryResult,
  AppointmentStatusCode,
  DEFAULT_APPOINTMENT_DISCOVERY_LIMIT,
  DiscoveredAppointmentSummary,
  MAX_APPOINTMENT_DISCOVERY_LIMIT,
  MAX_APPOINTMENT_DISCOVERY_RANGE_DAYS,
  MODIFIABLE_APPOINTMENT_STATUSES,
  appointmentDiscoveryQuerySchema,
} from '../contracts/scheduling-appointment-discovery.contract';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import type { ISchedulingAppointmentDiscoveryPort } from '../ports/scheduling-appointment-discovery.port';
import {
  ISchedulingClientLookupPort,
  ISchedulingProfessionalLookupPort,
  SCHEDULING_CLIENT_LOOKUP_PORT,
  SCHEDULING_PROFESSIONAL_LOOKUP_PORT,
} from '../ports/scheduling-identity-lookup.port';
import { SCHEDULING_CLOCK_TOKEN } from '../../../scheduling/controllers/appointments.controller';

const SERVICE_DISPLAY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  INITIAL_EVALUATION: 'Evaluación Inicial',
  FOLLOW_UP: 'Sesión de Seguimiento',
  KINESIOLOGY_SESSION: 'Sesión de Kinesiología',
  REHABILITATION: 'Rehabilitación',
  MASSAGE_THERAPY: 'Masoterapia',
  GROUP_CLASS: 'Clase Grupal',
});

@Injectable()
export class SchedulingAppointmentDiscoveryService implements ISchedulingAppointmentDiscoveryPort {
  private readonly clock: Clock;

  constructor(
    @Optional()
    private readonly getAppointmentByIdHandler?: GetAppointmentByIdHandler,
    @Optional()
    private readonly findAppointmentsByRangeHandler?: FindAppointmentsByRangeHandler,
    @Optional()
    @Inject(SCHEDULING_CLIENT_LOOKUP_PORT)
    private readonly clientLookup?: ISchedulingClientLookupPort,
    @Optional()
    @Inject(SCHEDULING_PROFESSIONAL_LOOKUP_PORT)
    private readonly professionalLookup?: ISchedulingProfessionalLookupPort,
    @Optional()
    @Inject(SCHEDULING_CLOCK_TOKEN)
    clock?: Clock,
  ) {
    this.clock = clock ?? new SystemClock();
  }

  public async discoverAppointments(params: {
    readonly query: AppointmentDiscoveryQuery;
    readonly trustedContext: TrustedGraphExecutionContext;
  }): Promise<AppointmentDiscoveryResult> {
    const { trustedContext } = params;
    if (!this.hasReadPermission(trustedContext)) {
      return {
        outcome: 'UNAUTHORIZED',
        appointments: [],
        totalMatched: 0,
        truncated: false,
        hasMore: false,
        message: 'Actor is not authorized to discover appointments in this scope.',
        errorCode: 'UNAUTHORIZED',
      };
    }

    const parsedQuery = appointmentDiscoveryQuerySchema.safeParse(params.query);
    if (!parsedQuery.success) {
      return {
        outcome: 'INVALID_QUERY',
        appointments: [],
        totalMatched: 0,
        truncated: false,
        hasMore: false,
        message: 'Invalid appointment discovery query parameters.',
        errorCode: 'INVALID_QUERY',
      };
    }

    const q = parsedQuery.data;
    if (!q.appointmentId && !q.clientId && !q.therapistId && !(q.startDateIso && q.endDateIso)) {
      return {
        outcome: 'INVALID_QUERY',
        appointments: [],
        totalMatched: 0,
        truncated: false,
        hasMore: false,
        message:
          'At least one resolved client, professional, appointment ID, or bounded date range is required.',
        errorCode: 'INSUFFICIENT_QUERY_FILTERS',
      };
    }

    try {
      if (q.appointmentId) {
        return await this.discoverByAppointmentId(q.appointmentId, q.statuses, trustedContext);
      }

      return await this.discoverByRange(q, trustedContext);
    } catch {
      return {
        outcome: 'OPERATIONAL_FAILURE',
        appointments: [],
        totalMatched: 0,
        truncated: false,
        hasMore: false,
        message: 'Unable to retrieve appointments right now.',
        errorCode: 'DISCOVERY_FAILED',
      };
    }
  }

  private async discoverByAppointmentId(
    appointmentId: string,
    allowedStatuses: readonly AppointmentStatusCode[] | undefined,
    trustedContext: TrustedGraphExecutionContext,
  ): Promise<AppointmentDiscoveryResult> {
    if (!this.getAppointmentByIdHandler || !this.clientLookup) {
      return {
        outcome: 'OPERATIONAL_FAILURE',
        appointments: [],
        totalMatched: 0,
        truncated: false,
        hasMore: false,
        message: 'Appointment discovery handler is not configured.',
        errorCode: 'DISCOVERY_NOT_CONFIGURED',
      };
    }

    const result = await this.getAppointmentByIdHandler.execute(
      new GetAppointmentByIdQuery({ appointmentId }, undefined, undefined, {
        tenantId: trustedContext.tenantId,
      }),
    );
    if (!result.isSuccess) {
      return {
        outcome: 'NO_MATCH',
        appointments: [],
        totalMatched: 0,
        truncated: false,
        hasMore: false,
        message: 'No matching appointment was found in the authorized scope.',
      };
    }

    const dto = result.getValue();
    const statusFilter = allowedStatuses ?? ALL_APPOINTMENT_STATUSES;
    if (!statusFilter.includes(dto.status as AppointmentStatusCode)) {
      return {
        outcome: 'NO_MATCH',
        appointments: [],
        totalMatched: 0,
        truncated: false,
        hasMore: false,
        message: 'No matching appointment with the requested status was found.',
      };
    }

    const summary = await this.toAuthorizedSummary(dto, trustedContext);
    if (!summary) {
      return {
        outcome: 'UNAUTHORIZED',
        appointments: [],
        totalMatched: 0,
        truncated: false,
        hasMore: false,
        message: 'Appointment is outside the authorized tenant or facility scope.',
        errorCode: 'OUT_OF_SCOPE',
      };
    }

    return {
      outcome: 'UNIQUE_MATCH',
      appointments: [summary],
      totalMatched: 1,
      truncated: false,
      hasMore: false,
      message: 'Found 1 matching appointment.',
    };
  }

  private async discoverByRange(
    q: AppointmentDiscoveryQuery,
    trustedContext: TrustedGraphExecutionContext,
  ): Promise<AppointmentDiscoveryResult> {
    const now = this.clock.now();
    const startIso = q.startDateIso ?? new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const endIso = q.endDateIso ?? new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();

    const startMs = Date.parse(startIso);
    const endMs = Date.parse(endIso);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      return {
        outcome: 'INVALID_QUERY',
        appointments: [],
        totalMatched: 0,
        truncated: false,
        hasMore: false,
        message: 'endDateIso must be strictly after startDateIso.',
        errorCode: 'INVALID_DATE_RANGE',
      };
    }

    const rangeDays = (endMs - startMs) / (24 * 60 * 60 * 1000);
    if (rangeDays > MAX_APPOINTMENT_DISCOVERY_RANGE_DAYS) {
      return {
        outcome: 'INVALID_QUERY',
        appointments: [],
        totalMatched: 0,
        truncated: false,
        hasMore: false,
        message: `Date range cannot exceed ${MAX_APPOINTMENT_DISCOVERY_RANGE_DAYS} days.`,
        errorCode: 'RANGE_TOO_WIDE',
      };
    }

    if (!this.findAppointmentsByRangeHandler || !this.clientLookup) {
      return {
        outcome: 'OPERATIONAL_FAILURE',
        appointments: [],
        totalMatched: 0,
        truncated: false,
        hasMore: false,
        message: 'Appointment discovery handler is not configured.',
        errorCode: 'DISCOVERY_NOT_CONFIGURED',
      };
    }

    if (q.clientId) {
      const authorizedClient = await this.clientLookup.getClientById({
        clientId: q.clientId,
        trustedContext,
      });
      if (!authorizedClient) {
        return {
          outcome: 'NO_MATCH',
          appointments: [],
          totalMatched: 0,
          truncated: false,
          hasMore: false,
          message: 'No matching appointments were found in the authorized scope.',
        };
      }
    }

    const result = await this.findAppointmentsByRangeHandler.execute(
      new FindAppointmentsByRangeQuery(
        {
          startTime: startIso,
          endTime: endIso,
          clientId: q.clientId,
          therapistId: q.therapistId,
        },
        undefined,
        undefined,
        { tenantId: trustedContext.tenantId },
      ),
    );

    if (!result.isSuccess) {
      return {
        outcome: 'OPERATIONAL_FAILURE',
        appointments: [],
        totalMatched: 0,
        truncated: false,
        hasMore: false,
        message: 'Unable to query appointments.',
        errorCode: 'QUERY_FAILED',
      };
    }

    const allowedStatuses = new Set<string>(q.statuses ?? MODIFIABLE_APPOINTMENT_STATUSES);
    const filteredDtos = result.getValue().filter((dto) => allowedStatuses.has(dto.status));

    const authorizedSummaries: DiscoveredAppointmentSummary[] = [];
    for (const dto of filteredDtos) {
      const summary = await this.toAuthorizedSummary(dto, trustedContext);
      if (summary) {
        authorizedSummaries.push(summary);
      }
    }

    authorizedSummaries.sort((a, b) => a.startTimeIso.localeCompare(b.startTimeIso));

    const totalMatched = authorizedSummaries.length;
    if (totalMatched === 0) {
      return {
        outcome: 'NO_MATCH',
        appointments: [],
        totalMatched: 0,
        truncated: false,
        hasMore: false,
        message: 'No matching appointments were found.',
      };
    }

    const offset = q.offset ?? 0;
    const limit = Math.min(
      Math.max(1, q.limit ?? DEFAULT_APPOINTMENT_DISCOVERY_LIMIT),
      MAX_APPOINTMENT_DISCOVERY_LIMIT,
    );
    const page = authorizedSummaries.slice(offset, offset + limit);
    const hasMore = offset + page.length < totalMatched;
    const truncated = page.length < totalMatched;

    if (totalMatched === 1 && page.length === 1) {
      return {
        outcome: 'UNIQUE_MATCH',
        appointments: page,
        totalMatched,
        truncated: false,
        hasMore: false,
        message: 'Found 1 matching appointment.',
      };
    }

    const candidateOptions: AppointmentDiscoveryCandidateOption[] = page.map((appt) => ({
      appointmentId: appt.appointmentId,
      label: `${appt.clientDisplayLabel} — ${appt.serviceDisplayLabel} (${appt.therapistDisplayLabel}, ${appt.startTimeIso})`,
      startTimeIso: appt.startTimeIso,
      endTimeIso: appt.endTimeIso,
      status: appt.status,
      version: appt.version,
    }));

    return {
      outcome: 'MULTIPLE_MATCHES',
      appointments: page,
      totalMatched,
      truncated,
      hasMore,
      message: `Found ${totalMatched} matching appointments. Clarification is required before selecting one.`,
      candidateOptions,
    };
  }

  private async toAuthorizedSummary(
    dto: AppointmentDTO,
    trustedContext: TrustedGraphExecutionContext,
  ): Promise<DiscoveredAppointmentSummary | null> {
    if (!this.clientLookup) {
      return null;
    }

    const client = await this.clientLookup.getClientById({
      clientId: dto.clientId,
      trustedContext,
    });
    if (!client) {
      return null;
    }

    const professional = this.professionalLookup
      ? await this.professionalLookup.getProfessionalById({
          professionalId: dto.therapistId,
          trustedContext,
        })
      : null;

    const facilityTimeZone = 'UTC';
    const serviceDisplayLabel = SERVICE_DISPLAY_LABELS[dto.type] ?? dto.type;

    return {
      appointmentId: dto.id,
      status: dto.status as AppointmentStatusCode,
      serviceType: dto.type,
      serviceDisplayLabel,
      clientId: dto.clientId,
      clientDisplayLabel: client.fullName,
      therapistId: dto.therapistId,
      therapistDisplayLabel: professional?.displayName ?? dto.therapistId,
      roomId: dto.roomId,
      facilityId: trustedContext.facilityId ?? null,
      facilityTimeZone,
      startTimeIso: new Date(dto.startTime).toISOString(),
      endTimeIso: new Date(dto.endTime).toISOString(),
      durationMinutes: dto.durationMinutes,
      version: dto.version,
    };
  }

  private hasReadPermission(trustedContext: TrustedGraphExecutionContext): boolean {
    if (!trustedContext.actorId?.trim() || !trustedContext.tenantId?.trim()) {
      return false;
    }
    if (trustedContext.permissions.includes('*')) {
      return true;
    }
    return trustedContext.permissions.includes(PERMISSIONS.APPOINTMENTS.READ);
  }
}
