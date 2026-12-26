import { Injectable } from '@nestjs/common';
import {
  PrismaClient,
  Prisma,
  LegacyOwnershipStatus as PrismaLegacyOwnershipStatus,
} from '@prisma/client';
import { Appointment } from '../../../../domain/appointment/appointment.aggregate';
import { AppointmentId } from '../../../../domain/appointment/appointment-id.vo';
import { TimeRange } from '../../../../domain/value-objects/time-range.vo';
import {
  AppointmentRepository,
  FindAppointmentsOptions,
  SeriesScopedAppointmentRepository,
} from '../../../../domain/repositories/appointment.repository';
import { PrismaAppointmentMapper } from '../mappers/prisma-appointment.mapper';
import { OptimisticLockException } from '../../../../domain/exceptions/optimistic-lock.exception';
import { DuplicateOccurrenceException } from '../../../../domain/exceptions/duplicate-occurrence.exception';
import { PrismaSchedulingUnitOfWork } from '../services/prisma-scheduling-unit-of-work';

function isOccurrenceUniquenessViolation(error: Prisma.PrismaClientKnownRequestError): boolean {
  const meta = error.meta as { target?: unknown; constraint?: unknown } | undefined;
  const rawConstraint = typeof meta?.constraint === 'string' ? meta.constraint : '';
  if (
    rawConstraint === 'appointments_series_id_occurrence_index_key' ||
    rawConstraint === 'unique_series_occurrence_appointment'
  ) {
    return true;
  }

  const target = meta?.target;
  if (Array.isArray(target)) {
    const normalized = target.map((entry) => String(entry).trim());
    if (
      normalized.includes('appointments_series_id_occurrence_index_key') ||
      normalized.includes('unique_series_occurrence_appointment')
    ) {
      return true;
    }
    const hasSeries = normalized.includes('series_id') || normalized.includes('seriesId');
    const hasOccurrence =
      normalized.includes('occurrence_index') || normalized.includes('occurrenceIndex');
    return hasSeries && hasOccurrence && normalized.length === 2;
  }

  if (typeof target === 'string') {
    const trimmed = target.trim();
    return (
      trimmed === 'appointments_series_id_occurrence_index_key' ||
      trimmed === 'unique_series_occurrence_appointment'
    );
  }

  return false;
}

interface PrismaClientProvider {
  getClient?: () => PrismaClient;
}

@Injectable()
export class PrismaAppointmentRepository
  implements AppointmentRepository, SeriesScopedAppointmentRepository
{
  constructor(private readonly prisma: PrismaClient) {}

  private get db(): PrismaClient {
    const activeTx = PrismaSchedulingUnitOfWork.getCurrentTransactionClient();
    if (activeTx) {
      return activeTx as PrismaClient;
    }
    const provider = this.prisma as unknown as PrismaClientProvider;
    if (typeof provider.getClient === 'function') {
      return provider.getClient() as PrismaClient;
    }
    return this.prisma;
  }

  public async findById(id: AppointmentId | string): Promise<Appointment | null> {
    const key = typeof id === 'string' ? id : id.getValue();
    const raw = await this.db.appointment.findUnique({
      where: { id: key },
      include: { notes: true },
    });

    if (!raw) return null;
    return PrismaAppointmentMapper.toDomain(raw);
  }

  public async findByIdForTenant(
    id: AppointmentId | string,
    tenantId: string,
  ): Promise<Appointment | null> {
    const normalizedTenant = tenantId.trim();
    if (!normalizedTenant) {
      return null;
    }
    const key = typeof id === 'string' ? id : id.getValue();
    const raw = await this.db.appointment.findFirst({
      where: {
        id: key,
        tenantId: normalizedTenant,
        ownershipStatus: {
          in: [PrismaLegacyOwnershipStatus.VERIFIED, PrismaLegacyOwnershipStatus.RECONCILED],
        },
      },
      include: { notes: true },
    });

    if (!raw) return null;
    return PrismaAppointmentMapper.toDomain(raw);
  }

  public async findBySeriesId(seriesId: string): Promise<Appointment[]> {
    const rawList = await this.db.appointment.findMany({
      where: {
        seriesId,
      },
      include: { notes: true },
      orderBy: { startTime: 'asc' },
    });

    return rawList.map((raw) => PrismaAppointmentMapper.toDomain(raw));
  }

  public async findConflictingAppointments(
    therapistId: string,
    roomId: string,
    clientId: string,
    range: TimeRange,
    excludeAppointmentId?: string,
  ): Promise<Appointment[]> {
    const rawList = await this.db.appointment.findMany({
      where: {
        status: { not: 'CANCELLED' },
        ...(excludeAppointmentId ? { id: { not: excludeAppointmentId } } : {}),
        startTime: { lt: range.end },
        endTime: { gt: range.start },
        OR: [{ therapistId }, { roomId }, { clientId }],
      },
      include: { notes: true },
    });

    return rawList.map((raw) => PrismaAppointmentMapper.toDomain(raw));
  }

  public async findAppointmentsForTherapist(
    therapistId: string,
    range: TimeRange,
  ): Promise<Appointment[]> {
    const rawList = await this.db.appointment.findMany({
      where: {
        therapistId,
        startTime: { lt: range.end },
        endTime: { gt: range.start },
      },
      include: { notes: true },
      orderBy: { startTime: 'asc' },
    });

    return rawList.map((raw) => PrismaAppointmentMapper.toDomain(raw));
  }

  public async findAppointmentsForRoom(roomId: string, range: TimeRange): Promise<Appointment[]> {
    const rawList = await this.db.appointment.findMany({
      where: {
        roomId,
        startTime: { lt: range.end },
        endTime: { gt: range.start },
      },
      include: { notes: true },
      orderBy: { startTime: 'asc' },
    });

    return rawList.map((raw) => PrismaAppointmentMapper.toDomain(raw));
  }

  public async findAppointmentsForClient(
    clientId: string,
    range: TimeRange,
  ): Promise<Appointment[]> {
    const rawList = await this.db.appointment.findMany({
      where: {
        clientId,
        startTime: { lt: range.end },
        endTime: { gt: range.start },
      },
      include: { notes: true },
      orderBy: { startTime: 'asc' },
    });

    return rawList.map((raw) => PrismaAppointmentMapper.toDomain(raw));
  }

  public async findAppointmentsByRangeForTenant(
    range: TimeRange,
    tenantId: string,
    options?: FindAppointmentsOptions,
  ): Promise<Appointment[]> {
    const normalizedTenant = tenantId.trim();
    if (!normalizedTenant) {
      return [];
    }

    const where: Prisma.AppointmentWhereInput = {
      tenantId: normalizedTenant,
      ownershipStatus: {
        in: [PrismaLegacyOwnershipStatus.VERIFIED, PrismaLegacyOwnershipStatus.RECONCILED],
      },
      startTime: { lt: range.end },
      endTime: { gt: range.start },
    };

    if (options?.therapistId) where.therapistId = options.therapistId;
    if (options?.roomId) where.roomId = options.roomId;
    if (options?.clientId) where.clientId = options.clientId;
    if (options?.seriesId) where.seriesId = options.seriesId;
    if (options?.status)
      where.status = options.status as Prisma.EnumAppointmentStatusFilter<'Appointment'>;

    const rawList = await this.db.appointment.findMany({
      where,
      include: { notes: true },
      orderBy: { startTime: 'asc' },
    });

    return rawList.map((raw) => PrismaAppointmentMapper.toDomain(raw));
  }

  public async findAppointmentsByRange(
    range: TimeRange,
    options?: FindAppointmentsOptions,
  ): Promise<Appointment[]> {
    const where: Prisma.AppointmentWhereInput = {
      startTime: { lt: range.end },
      endTime: { gt: range.start },
    };

    if (options?.therapistId) where.therapistId = options.therapistId;
    if (options?.roomId) where.roomId = options.roomId;
    if (options?.clientId) where.clientId = options.clientId;
    if (options?.seriesId) where.seriesId = options.seriesId;
    if (options?.status)
      where.status = options.status as Prisma.EnumAppointmentStatusFilter<'Appointment'>;

    const rawList = await this.db.appointment.findMany({
      where,
      include: { notes: true },
      orderBy: { startTime: 'asc' },
    });

    return rawList.map((raw) => PrismaAppointmentMapper.toDomain(raw));
  }

  public async save(appointment: Appointment): Promise<void> {
    const data = PrismaAppointmentMapper.toPersistence(appointment);

    if (appointment.version === 1) {
      try {
        await this.db.appointment.upsert({
          where: { id: appointment.id.getValue() },
          create: data,
          update: data,
        });
      } catch (error: unknown) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002' &&
          isOccurrenceUniquenessViolation(error)
        ) {
          throw new DuplicateOccurrenceException(
            appointment.seriesId,
            appointment.occurrenceIndex,
            error,
          );
        }
        throw error;
      }
    } else {
      const priorVersion = appointment.version - 1;
      const result = await this.db.appointment.updateMany({
        where: {
          id: appointment.id.getValue(),
          version: priorVersion,
          ownershipStatus: appointment.ownershipStatus as unknown as PrismaLegacyOwnershipStatus,
          ...(appointment.tenantId ? { tenantId: appointment.tenantId } : {}),
        },
        data,
      });

      if (result.count === 0) {
        throw new OptimisticLockException('Appointment', appointment.id.getValue(), priorVersion);
      }
    }

    // Synchronize Appointment Notes
    for (const note of appointment.notes) {
      await this.db.appointmentNote.upsert({
        where: { id: note.id },
        create: {
          id: note.id,
          appointmentId: appointment.id.getValue(),
          authorId: note.authorId,
          noteText: note.noteText,
          createdAt: note.createdAt,
        },
        update: {
          noteText: note.noteText,
        },
      });
    }
  }
}
