import {
  Appointment as PrismaAppointmentModel,
  AppointmentStatus as PrismaAppointmentStatus,
  LegacyOwnershipStatus as PrismaLegacyOwnershipStatus,
} from '@prisma/client';
import { PrismaAppointmentMapper } from './prisma-appointment.mapper';
import { LegacyOwnershipStatus } from '../../../../domain/value-objects/legacy-ownership-status.enum';
import { AppointmentTypeEnum } from '../../../../domain/value-objects/appointment-type.vo';

describe('PrismaAppointmentMapper (PRO-05B.2)', () => {
  const baseRow: PrismaAppointmentModel = {
    id: 'appt_1794341641607_ngbjo5f',
    tenantId: 'tenant-kinergy-main',
    ownershipStatus: PrismaLegacyOwnershipStatus.VERIFIED,
    legacyPractitionerLabel: null,
    clientId: 'client-1',
    therapistId: 'usr-demo-therapist-001',
    roomId: 'room-1',
    type: AppointmentTypeEnum.TREATMENT,
    status: PrismaAppointmentStatus.SCHEDULED,
    startTime: new Date('2026-12-28T10:00:00.000Z'),
    endTime: new Date('2026-12-28T11:00:00.000Z'),
    seriesId: null,
    occurrenceIndex: null,
    isDetachedFromSeries: false,
    cancellationReason: null,
    version: 1,
    createdAt: new Date('2026-11-10T10:00:00.000Z'),
    updatedAt: new Date('2026-11-10T10:00:00.000Z'),
  };

  it('round-trips a VERIFIED appointment with null legacyPractitionerLabel', () => {
    const domain = PrismaAppointmentMapper.toDomain(baseRow);
    expect(domain.tenantId).toBe('tenant-kinergy-main');
    expect(domain.ownershipStatus).toBe(LegacyOwnershipStatus.VERIFIED);
    expect(domain.legacyPractitionerLabel).toBeNull();

    const persisted = PrismaAppointmentMapper.toPersistence(domain);
    expect(persisted.tenantId).toBe('tenant-kinergy-main');
    expect(persisted.ownershipStatus).toBe(PrismaLegacyOwnershipStatus.VERIFIED);
    expect(persisted.legacyPractitionerLabel).toBeNull();
  });

  it('round-trips an UNRESOLVED historical appointment without mapping legacyPractitionerLabel to therapistId', () => {
    const unresolvedRow: PrismaAppointmentModel = {
      ...baseRow,
      tenantId: null,
      ownershipStatus: PrismaLegacyOwnershipStatus.UNRESOLVED,
      legacyPractitionerLabel: 'Gio',
      therapistId: 'usr-other-or-legacy',
    };

    const domain = PrismaAppointmentMapper.toDomain(unresolvedRow);
    expect(domain.tenantId).toBeNull();
    expect(domain.ownershipStatus).toBe(LegacyOwnershipStatus.UNRESOLVED);
    expect(domain.legacyPractitionerLabel).toBe('Gio');
    expect(domain.therapistId).toBe('usr-other-or-legacy');

    const persisted = PrismaAppointmentMapper.toPersistence(domain);
    expect(persisted.tenantId).toBeNull();
    expect(persisted.ownershipStatus).toBe(PrismaLegacyOwnershipStatus.UNRESOLVED);
    expect(persisted.legacyPractitionerLabel).toBe('Gio');
    expect(persisted.therapistId).toBe('usr-other-or-legacy');
  });

  it('round-trips a RECONCILED appointment', () => {
    const reconciledRow: PrismaAppointmentModel = {
      ...baseRow,
      tenantId: 'tenant-kinergy-main',
      ownershipStatus: PrismaLegacyOwnershipStatus.RECONCILED,
      legacyPractitionerLabel: 'Gio',
      therapistId: 'Gio',
    };

    const domain = PrismaAppointmentMapper.toDomain(reconciledRow);
    expect(domain.tenantId).toBe('tenant-kinergy-main');
    expect(domain.ownershipStatus).toBe(LegacyOwnershipStatus.RECONCILED);
    expect(domain.legacyPractitionerLabel).toBe('Gio');
  });

  it('fails closed on invalid ownership combinations', () => {
    expect(() =>
      PrismaAppointmentMapper.toDomain({
        ...baseRow,
        tenantId: 'tenant-kinergy-main',
        ownershipStatus: PrismaLegacyOwnershipStatus.UNRESOLVED,
        legacyPractitionerLabel: 'Gio',
      }),
    ).toThrow('UNRESOLVED appointment must have null tenantId.');

    expect(() =>
      PrismaAppointmentMapper.toDomain({
        ...baseRow,
        tenantId: null,
        ownershipStatus: PrismaLegacyOwnershipStatus.VERIFIED,
      }),
    ).toThrow('VERIFIED appointment requires a non-empty tenantId.');
  });
});
