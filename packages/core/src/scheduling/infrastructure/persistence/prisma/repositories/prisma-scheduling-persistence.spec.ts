import { PrismaClient, Prisma } from '@prisma/client';
import { PrismaAppointmentRepository } from './prisma-appointment.repository';
import { PrismaRecurrenceSeriesRepository } from './prisma-recurrence-series.repository';
import { Appointment } from '../../../../domain/appointment/appointment.aggregate';
import { AppointmentId } from '../../../../domain/appointment/appointment-id.vo';
import {
  AppointmentType,
  AppointmentTypeEnum,
} from '../../../../domain/value-objects/appointment-type.vo';
import { AppointmentStatus } from '../../../../domain/value-objects/appointment-status.enum';
import { TimeRange } from '../../../../domain/value-objects/time-range.vo';
import { RecurrenceSeries } from '../../../../domain/recurrence/recurrence-series.aggregate';
import { RecurrenceSeriesId } from '../../../../domain/recurrence/value-objects/recurrence-series-id.vo';
import { RecurrencePattern } from '../../../../domain/recurrence/value-objects/recurrence-pattern.vo';
import { RecurrenceFrequency } from '../../../../domain/recurrence/value-objects/recurrence-frequency.enum';
import { SeriesStatus } from '../../../../domain/recurrence/value-objects/series-status.enum';
import { RecurrenceOwnershipStatus } from '../../../../domain/value-objects/recurrence-ownership-status.enum';
import { TestClock } from '../../../../domain/shared/clock';
import { OptimisticLockException } from '../../../../domain/exceptions/optimistic-lock.exception';
import { DuplicateOccurrenceException } from '../../../../domain/exceptions/duplicate-occurrence.exception';

describe('Prisma Scheduling Persistence & Concurrency Guarantees', () => {
  let mockPrisma: jest.Mocked<PrismaClient>;
  let apptRepo: PrismaAppointmentRepository;
  let seriesRepo: PrismaRecurrenceSeriesRepository;
  let testClock: TestClock;

  beforeEach(() => {
    testClock = new TestClock(new Date('2026-08-01T08:00:00.000Z'), 'UTC');

    mockPrisma = {
      appointment: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        upsert: jest.fn().mockResolvedValue({ id: 'appt_1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      appointmentNote: {
        upsert: jest.fn().mockResolvedValue({ id: 'note_1' }),
      },
      recurrenceSeries: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        upsert: jest.fn().mockResolvedValue({ id: 'series_1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      recurrenceException: {
        upsert: jest.fn().mockResolvedValue({ id: 'exc_1' }),
      },
      $transaction: jest.fn().mockImplementation(async (callback) => {
        return callback(mockPrisma);
      }),
    } as unknown as jest.Mocked<PrismaClient>;

    apptRepo = new PrismaAppointmentRepository(mockPrisma);
    seriesRepo = new PrismaRecurrenceSeriesRepository(mockPrisma);
  });

  describe('Unique Occurrence Identity & Duplicate Prevention', () => {
    it('persists a new recurring appointment with seriesId and occurrenceIndex', async () => {
      const appt = Appointment.create(
        {
          tenantId: 'tenant-1',
          clientId: 'c1',
          therapistId: 't1',
          roomId: 'r1',
          type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
          timeRange: TimeRange.create(
            new Date('2026-08-01T10:00:00.000Z'),
            new Date('2026-08-01T11:00:00.000Z'),
          ),
          seriesId: 'series_db_1',
          occurrenceIndex: 0,
        },
        testClock,
      );

      (mockPrisma.appointment.upsert as jest.Mock).mockResolvedValueOnce({
        id: appt.id.getValue(),
      });

      await apptRepo.save(appt);

      expect(mockPrisma.appointment.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: appt.id.getValue() },
          create: expect.objectContaining({
            seriesId: 'series_db_1',
            occurrenceIndex: 0,
            version: 1,
          }),
        }),
      );
    });

    it('translates actual occurrence unique constraint P2002 into DuplicateOccurrenceException with metadata and cause', async () => {
      const appt = Appointment.create(
        {
          tenantId: 'tenant-1',
          clientId: 'c1',
          therapistId: 't1',
          roomId: 'r1',
          type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
          timeRange: TimeRange.create(
            new Date('2026-08-01T10:00:00.000Z'),
            new Date('2026-08-01T11:00:00.000Z'),
          ),
          seriesId: 'series_race_1',
          occurrenceIndex: 2,
        },
        testClock,
      );

      const p2002Error = new Prisma.PrismaClientKnownRequestError(
        'Unique constraint failed on the fields: (`series_id`,`occurrence_index`)',
        {
          code: 'P2002',
          clientVersion: '6.19.3',
          meta: { target: ['series_id', 'occurrence_index'] },
        },
      );

      (mockPrisma.appointment.upsert as jest.Mock).mockRejectedValueOnce(p2002Error);

      let caught: unknown;
      try {
        await apptRepo.save(appt);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(DuplicateOccurrenceException);
      const dupErr = caught as DuplicateOccurrenceException;
      expect(dupErr.code).toBe('DUPLICATE_RECURRENCE_OCCURRENCE');
      expect(dupErr.seriesId).toBe('series_race_1');
      expect(dupErr.occurrenceIndex).toBe(2);
      expect((dupErr as Error & { cause?: unknown }).cause).toBe(p2002Error);
    });

    it('does not misclassify primary-key, unrelated unique, or non-P2002 Prisma errors as DuplicateOccurrenceException', async () => {
      const appt = Appointment.create(
        {
          tenantId: 'tenant-1',
          clientId: 'c1',
          therapistId: 't1',
          roomId: 'r1',
          type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
          timeRange: TimeRange.create(
            new Date('2026-08-01T10:00:00.000Z'),
            new Date('2026-08-01T11:00:00.000Z'),
          ),
          seriesId: 'series_race_1',
          occurrenceIndex: 2,
        },
        testClock,
      );

      const pkP2002 = new Prisma.PrismaClientKnownRequestError(
        'Unique constraint failed on the fields: (`id`)',
        { code: 'P2002', clientVersion: '6.19.3', meta: { target: ['id'] } },
      );
      (mockPrisma.appointment.upsert as jest.Mock).mockRejectedValueOnce(pkP2002);
      await expect(apptRepo.save(appt)).rejects.toBe(pkP2002);

      const otherP2002 = new Prisma.PrismaClientKnownRequestError(
        'Unique constraint failed on the fields: (`external_ref`)',
        { code: 'P2002', clientVersion: '6.19.3', meta: { target: ['external_ref'] } },
      );
      (mockPrisma.appointment.upsert as jest.Mock).mockRejectedValueOnce(otherP2002);
      await expect(apptRepo.save(appt)).rejects.toBe(otherP2002);

      const fkP2003 = new Prisma.PrismaClientKnownRequestError('Foreign key constraint failed', {
        code: 'P2003',
        clientVersion: '6.19.3',
        meta: { field_name: 'appointments_series_id_fkey' },
      });
      (mockPrisma.appointment.upsert as jest.Mock).mockRejectedValueOnce(fkP2003);
      await expect(apptRepo.save(appt)).rejects.toBe(fkP2003);
    });

    it('findBySeriesId queries all persisted appointments for a series including CANCELLED and detached rows', async () => {
      (mockPrisma.appointment.findMany as jest.Mock).mockResolvedValueOnce([]);

      await apptRepo.findBySeriesId('series_occ_all');

      expect(mockPrisma.appointment.findMany).toHaveBeenCalledWith({
        where: { seriesId: 'series_occ_all' },
        include: { notes: true },
        orderBy: { startTime: 'asc' },
      });
    });
  });

  describe('Optimistic Concurrency Control', () => {
    it('enforces optimistic locking on Appointment updates and throws OptimisticLockException when count === 0', async () => {
      const appt = Appointment.reconstitute({
        tenantId: 'tenant-1',
        ownershipStatus: 'VERIFIED' as any,
        legacyPractitionerLabel: null,
        id: AppointmentId.create('appt_concurrency'),
        clientId: 'c1',
        therapistId: 't1',
        roomId: 'r1',
        type: AppointmentType.create(AppointmentTypeEnum.TREATMENT),
        status: AppointmentStatus.SCHEDULED,
        timeRange: TimeRange.create(
          new Date('2026-08-01T10:00:00.000Z'),
          new Date('2026-08-01T11:00:00.000Z'),
        ),
        notes: [],
        version: 3, // Mutated from version 2
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      // Mock updateMany returning 0 rows updated (stale version conflict)
      (mockPrisma.appointment.updateMany as jest.Mock).mockResolvedValueOnce({ count: 0 });

      await expect(apptRepo.save(appt)).rejects.toThrow(OptimisticLockException);
      expect(mockPrisma.appointment.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'appt_concurrency',
          version: 2,
          ownershipStatus: 'VERIFIED',
          tenantId: 'tenant-1',
        },
        data: expect.any(Object),
      });
    });

    it('enforces optimistic locking on RecurrenceSeries updates and throws OptimisticLockException when count === 0', async () => {
      const pattern = RecurrencePattern.create({
        frequency: RecurrenceFrequency.WEEKLY,
        startDate: new Date('2026-08-01T10:00:00.000Z'),
        localStartTime: { hour: 10, minute: 0 },
        durationMinutes: 60,
      });

      const series = RecurrenceSeries.create(
        {
          tenantId: 'tenant-1',
          pattern,
          clientId: 'c_opt',
          therapistId: 't_opt',
          roomId: 'r_opt',
          serviceType: 'TREATMENT',
        },
        testClock,
      );

      // Mutate series version to 2
      series.cancel('Testing concurrency', testClock);

      (mockPrisma.recurrenceSeries.updateMany as jest.Mock).mockResolvedValueOnce({ count: 0 });

      await expect(seriesRepo.save(series)).rejects.toThrow(OptimisticLockException);
    });
  });

  describe('Recurrence Series & Exceptions Persistence', () => {
    it('persists RecurrenceSeries aggregate with skipped exceptions in an atomic transaction', async () => {
      const pattern = RecurrencePattern.create({
        frequency: RecurrenceFrequency.WEEKLY,
        startDate: new Date('2026-08-01T10:00:00.000Z'),
        localStartTime: { hour: 10, minute: 0 },
        durationMinutes: 60,
        maxOccurrences: 4,
      });

      const series = RecurrenceSeries.create(
        {
          tenantId: 'tenant-1',
          pattern,
          clientId: 'client_atomic',
          therapistId: 'therapist_atomic',
          roomId: 'room_atomic',
          serviceType: 'TREATMENT',
        },
        testClock,
      );

      series.skipOccurrence(
        1,
        new Date('2026-08-08T10:00:00.000Z'),
        'Patient travelling',
        testClock,
      );

      (mockPrisma.recurrenceSeries.upsert as jest.Mock).mockResolvedValueOnce({
        id: series.id.toString(),
      });
      (mockPrisma.recurrenceException.upsert as jest.Mock).mockResolvedValueOnce({
        id: 'exc_1',
      });

      await seriesRepo.save(series);

      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
      expect(mockPrisma.recurrenceException.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            unique_series_occurrence_exception: {
              seriesId: series.id.toString(),
              occurrenceIndex: 1,
            },
          },
          create: expect.objectContaining({
            seriesId: series.id.toString(),
            occurrenceIndex: 1,
            type: 'SKIPPED',
            reason: 'Patient travelling',
          }),
        }),
      );
    });

    it('loads and reconstitutes RecurrenceSeries aggregate with all normalized fields and exceptions', async () => {
      (mockPrisma.recurrenceSeries.findUnique as jest.Mock).mockResolvedValueOnce({
        id: 'series_loaded_1',
        tenantId: 'tenant-1',
        ownershipStatus: 'VERIFIED',
        createdBy: null,
        clientId: 'client_reconst',
        therapistId: 'therapist_reconst',
        roomId: 'room_reconst',
        serviceType: 'TREATMENT',
        frequency: 'WEEKLY',
        startDate: new Date('2026-08-01T10:00:00.000Z'),
        endDate: null,
        maxOccurrences: 8,
        localStartHour: 10,
        localStartMinute: 0,
        durationMinutes: 60,
        timezone: 'UTC',
        status: 'ACTIVE',
        cancellationReason: null,
        version: 2,
        createdAt: new Date('2026-08-01T08:00:00.000Z'),
        updatedAt: new Date('2026-08-01T08:00:00.000Z'),
        exceptions: [
          {
            id: 'exc_db_1',
            seriesId: 'series_loaded_1',
            occurrenceIndex: 2,
            date: new Date('2026-08-15T10:00:00.000Z'),
            type: 'SKIPPED',
            reason: 'Holiday',
            createdAt: new Date(),
          },
        ],
      });

      const loaded = await seriesRepo.findById('series_loaded_1');

      expect(loaded).toBeDefined();
      expect(loaded!.clientId).toBe('client_reconst');
      expect(loaded!.pattern.frequency).toBe('WEEKLY');
      expect(loaded!.exceptions).toHaveLength(1);
      expect(loaded!.exceptions[0]!.occurrenceIndex).toBe(2);
      expect(loaded!.exceptions[0]!.type).toBe('SKIPPED');
    });
  });

  describe('Legacy Ownership Persistence & Tenant-Scoped Lookup (PRO-05B.2)', () => {
    it('findByIdForTenant excludes UNRESOLVED and cross-tenant rows while findById preserves UNRESOLVED state', async () => {
      (mockPrisma.appointment.findFirst as jest.Mock).mockResolvedValueOnce(null);
      const hidden = await apptRepo.findByIdForTenant('appt-unresolved-1', 'tenant-1');
      expect(hidden).toBeNull();
      expect(mockPrisma.appointment.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: 'appt-unresolved-1',
            tenantId: 'tenant-1',
            ownershipStatus: { in: ['VERIFIED', 'RECONCILED'] },
          },
        }),
      );

      (mockPrisma.appointment.findUnique as jest.Mock).mockResolvedValueOnce({
        id: 'appt-unresolved-1',
        tenantId: null,
        ownershipStatus: 'UNRESOLVED',
        legacyPractitionerLabel: 'Gio',
        clientId: 'c1',
        therapistId: 'Gio',
        roomId: 'r1',
        type: AppointmentTypeEnum.ASSESSMENT,
        status: 'COMPLETED',
        startTime: new Date('2026-11-11T17:00:00.000Z'),
        endTime: new Date('2026-11-11T18:00:00.000Z'),
        seriesId: null,
        occurrenceIndex: null,
        isDetachedFromSeries: false,
        cancellationReason: null,
        version: 1,
        createdAt: new Date('2026-11-10T20:14:01.608Z'),
        updatedAt: new Date('2026-11-10T20:14:01.608Z'),
        notes: [],
      });

      const rawLoaded = await apptRepo.findById('appt-unresolved-1');
      expect(rawLoaded).not.toBeNull();
      expect(rawLoaded!.tenantId).toBeNull();
      expect(rawLoaded!.ownershipStatus).toBe('UNRESOLVED');
      expect(rawLoaded!.legacyPractitionerLabel).toBe('Gio');
    });
  });

  describe('RecurrenceSeries Tenant-Scoped Repository & Save Guards (PRO-05B.4.2)', () => {
    it('findByIdForTenant and findByClientIdForTenant filter by exact tenantId and VERIFIED|RECONCILED', async () => {
      (mockPrisma.recurrenceSeries.findFirst as jest.Mock).mockResolvedValueOnce(null);
      expect(await seriesRepo.findByIdForTenant('series_unresolved', 'tenant-1')).toBeNull();
      expect(await seriesRepo.findByIdForTenant('series_unresolved', '   ')).toBeNull();

      expect(mockPrisma.recurrenceSeries.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: 'series_unresolved',
            tenantId: 'tenant-1',
            ownershipStatus: { in: ['VERIFIED', 'RECONCILED'] },
          },
          include: { exceptions: true },
        }),
      );

      (mockPrisma.recurrenceSeries.findMany as jest.Mock).mockResolvedValueOnce([]);
      expect(await seriesRepo.findByClientIdForTenant('client_1', 'tenant-1')).toEqual([]);
      expect(await seriesRepo.findByClientIdForTenant('client_1', '')).toEqual([]);

      expect(mockPrisma.recurrenceSeries.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            clientId: 'client_1',
            tenantId: 'tenant-1',
            ownershipStatus: { in: ['VERIFIED', 'RECONCILED'] },
          },
          include: { exceptions: true },
        }),
      );
    });

    it('save() enforces tenantId, version, and ownershipStatus on updateMany and rejects UNRESOLVED/RECONCILIATION_REQUIRED', async () => {
      const pattern = RecurrencePattern.create({
        frequency: RecurrenceFrequency.WEEKLY,
        startDate: new Date('2026-08-01T10:00:00.000Z'),
        localStartTime: { hour: 10, minute: 0 },
        durationMinutes: 60,
      });

      const unresolvedSeries = RecurrenceSeries.reconstitute({
        id: RecurrenceSeriesId.create('series_unresolved_save'),
        tenantId: null,
        ownershipStatus: RecurrenceOwnershipStatus.UNRESOLVED,
        createdBy: null,
        pattern,
        clientId: 'c1',
        therapistId: 't1',
        roomId: 'r1',
        serviceType: 'TREATMENT',
        status: SeriesStatus.ACTIVE,
        version: 1,
        createdAt: testClock.now(),
        updatedAt: testClock.now(),
      });

      await expect(seriesRepo.save(unresolvedSeries)).rejects.toThrow(
        /Cannot persist RecurrenceSeries/,
      );
      expect(mockPrisma.recurrenceSeries.upsert).not.toHaveBeenCalled();

      const verifiedSeries = RecurrenceSeries.create(
        {
          tenantId: 'tenant-1',
          createdBy: 'usr_1',
          pattern,
          clientId: 'c1',
          therapistId: 't1',
          roomId: 'r1',
          serviceType: 'TREATMENT',
        },
        testClock,
      );

      await seriesRepo.save(verifiedSeries);
      expect(mockPrisma.recurrenceSeries.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            tenantId: 'tenant-1',
            ownershipStatus: 'VERIFIED',
            createdBy: 'usr_1',
          }),
        }),
      );

      verifiedSeries.cancel('Cancelled', testClock);
      (mockPrisma.recurrenceSeries.updateMany as jest.Mock).mockResolvedValueOnce({ count: 0 });
      await expect(seriesRepo.save(verifiedSeries)).rejects.toThrow(OptimisticLockException);
      expect(mockPrisma.recurrenceSeries.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: verifiedSeries.id.toString(),
            version: 1,
            tenantId: 'tenant-1',
            ownershipStatus: { in: ['VERIFIED', 'RECONCILED'] },
          },
        }),
      );
    });
  });
});
