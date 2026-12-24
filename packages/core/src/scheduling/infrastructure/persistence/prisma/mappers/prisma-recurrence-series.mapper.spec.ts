import {
  RecurrenceFrequency as PrismaRecurrenceFrequency,
  RecurrenceOwnershipStatus as PrismaRecurrenceOwnershipStatus,
  SeriesStatus as PrismaSeriesStatus,
} from '@prisma/client';
import { PrismaRecurrenceSeriesMapper } from './prisma-recurrence-series.mapper';
import { RecurrenceOwnershipStatus } from '../../../../domain/value-objects/recurrence-ownership-status.enum';

describe('PrismaRecurrenceSeriesMapper', () => {
  const baseRaw = {
    id: 'series_1',
    clientId: 'client_1',
    therapistId: 'therapist_1',
    roomId: 'room_1',
    serviceType: 'TREATMENT',
    frequency: PrismaRecurrenceFrequency.WEEKLY,
    startDate: new Date('2026-10-01T10:00:00.000Z'),
    endDate: null,
    maxOccurrences: 4,
    localStartHour: 10,
    localStartMinute: 0,
    durationMinutes: 60,
    timezone: 'UTC',
    status: PrismaSeriesStatus.ACTIVE,
    cancellationReason: null,
    version: 1,
    createdAt: new Date('2026-10-01T08:00:00.000Z'),
    updatedAt: new Date('2026-10-01T08:00:00.000Z'),
    exceptions: [],
  };

  it('round-trips VERIFIED and RECONCILED series with tenantId and createdBy preserved', () => {
    for (const status of [
      PrismaRecurrenceOwnershipStatus.VERIFIED,
      PrismaRecurrenceOwnershipStatus.RECONCILED,
    ]) {
      const domain = PrismaRecurrenceSeriesMapper.toDomain({
        ...baseRaw,
        tenantId: 'tenant-1',
        ownershipStatus: status,
        createdBy: 'usr_admin_1',
      });

      expect(domain.tenantId).toBe('tenant-1');
      expect(domain.ownershipStatus).toBe(status);
      expect(domain.createdBy).toBe('usr_admin_1');

      const persisted = PrismaRecurrenceSeriesMapper.toPersistence(domain);
      expect(persisted.tenantId).toBe('tenant-1');
      expect(persisted.ownershipStatus).toBe(status);
      expect(persisted.createdBy).toBe('usr_admin_1');
    }
  });

  it('round-trips UNRESOLVED and RECONCILIATION_REQUIRED series with null tenantId and null createdBy', () => {
    for (const status of [
      PrismaRecurrenceOwnershipStatus.UNRESOLVED,
      PrismaRecurrenceOwnershipStatus.RECONCILIATION_REQUIRED,
    ]) {
      const domain = PrismaRecurrenceSeriesMapper.toDomain({
        ...baseRaw,
        tenantId: null,
        ownershipStatus: status,
        createdBy: null,
      });

      expect(domain.tenantId).toBeNull();
      expect(domain.ownershipStatus).toBe(status);
      expect(domain.createdBy).toBeNull();

      const persisted = PrismaRecurrenceSeriesMapper.toPersistence(domain);
      expect(persisted.tenantId).toBeNull();
      expect(persisted.ownershipStatus).toBe(status);
      expect(persisted.createdBy).toBeNull();
    }
  });

  it('fails visibly on invalid persisted ownership combinations without inference or fallback', () => {
    expect(() =>
      PrismaRecurrenceSeriesMapper.toDomain({
        ...baseRaw,
        tenantId: null,
        ownershipStatus: PrismaRecurrenceOwnershipStatus.VERIFIED,
        createdBy: null,
      }),
    ).toThrow();

    expect(() =>
      PrismaRecurrenceSeriesMapper.toDomain({
        ...baseRaw,
        tenantId: 'tenant-1',
        ownershipStatus: PrismaRecurrenceOwnershipStatus.UNRESOLVED,
        createdBy: null,
      }),
    ).toThrow();

    expect(() =>
      PrismaRecurrenceSeriesMapper.toDomain({
        ...baseRaw,
        tenantId: 'tenant-1',
        ownershipStatus: PrismaRecurrenceOwnershipStatus.RECONCILIATION_REQUIRED,
        createdBy: null,
      }),
    ).toThrow();

    expect(() =>
      PrismaRecurrenceSeriesMapper.toDomain({
        ...baseRaw,
        tenantId: 'tenant-1',
        ownershipStatus: 'INVALID_STATUS' as unknown as PrismaRecurrenceOwnershipStatus,
        createdBy: null,
      }),
    ).toThrow();

    expect(RecurrenceOwnershipStatus.RECONCILIATION_REQUIRED).toBe('RECONCILIATION_REQUIRED');
  });
});
