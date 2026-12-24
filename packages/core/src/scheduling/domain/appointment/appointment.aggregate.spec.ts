import { Appointment } from './appointment.aggregate';
import { AppointmentId } from './appointment-id.vo';
import { AppointmentStatus } from '../value-objects/appointment-status.enum';
import { LegacyOwnershipStatus } from '../value-objects/legacy-ownership-status.enum';
import { AppointmentType, AppointmentTypeEnum } from '../value-objects/appointment-type.vo';
import { TimeRange } from '../value-objects/time-range.vo';
import { TestClock } from '../shared/clock';
import { InvalidAppointmentTransitionException } from '../exceptions/invalid-appointment-transition.exception';
import {
  AppointmentCreatedEvent,
  AppointmentCancelledEvent,
  AppointmentRescheduledEvent,
  AppointmentCheckedInEvent,
  AppointmentCompletedEvent,
  AppointmentNoShowEvent,
  RoomAssignedEvent,
  TherapistAssignedEvent,
} from '../events';

describe('Appointment Aggregate Root', () => {
  const clock = new TestClock(new Date('2026-08-03T10:00:00.000Z'));
  const initialTimeRange = TimeRange.create(
    new Date('2026-08-03T11:00:00.000Z'),
    new Date('2026-08-03T12:00:00.000Z'),
  );
  const apptType = AppointmentType.create(AppointmentTypeEnum.TREATMENT);

  const createDefaultProps = () => ({
    tenantId: 'tenant-1',
    clientId: 'client_100',
    therapistId: 'therapist_200',
    roomId: 'room_300',
    type: apptType,
    timeRange: initialTimeRange,
  });

  describe('Creation & Reconstitution', () => {
    it('should create a new Appointment aggregate with SCHEDULED status and version 1', () => {
      const appt = Appointment.create(createDefaultProps(), clock);

      expect(appt.id).toBeInstanceOf(AppointmentId);
      expect(appt.version).toBe(1);
      expect(appt.status).toBe(AppointmentStatus.SCHEDULED);
      expect(appt.clientId).toBe('client_100');
      expect(appt.therapistId).toBe('therapist_200');
      expect(appt.roomId).toBe('room_300');

      const events = appt.getUncommittedEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toBeInstanceOf(AppointmentCreatedEvent);
    });

    it('should reconstitute an existing Appointment without generating uncommitted events', () => {
      const apptId = AppointmentId.create('appt_existing_123');
      const appt = Appointment.reconstitute({
        tenantId: 'tenant-1',
        ownershipStatus: 'VERIFIED' as any,
        legacyPractitionerLabel: null,
        id: apptId,
        version: 5,
        status: AppointmentStatus.CONFIRMED,
        type: apptType,
        clientId: 'client_100',
        therapistId: 'therapist_200',
        roomId: 'room_300',
        timeRange: initialTimeRange,
        createdAt: new Date('2026-08-01T00:00:00.000Z'),
        updatedAt: new Date('2026-08-02T00:00:00.000Z'),
      });

      expect(appt.id.getValue()).toBe('appt_existing_123');
      expect(appt.version).toBe(5);
      expect(appt.status).toBe(AppointmentStatus.CONFIRMED);
      expect(appt.getUncommittedEvents()).toHaveLength(0);
    });
  });

  describe('Happy Path State Machine Flow', () => {
    it('should transition through SCHEDULED -> CONFIRMED -> CHECKED_IN -> IN_PROGRESS -> COMPLETED', () => {
      const appt = Appointment.create(createDefaultProps(), clock);
      expect(appt.version).toBe(1);

      // Confirm
      clock.advanceBy(60_000);
      appt.confirm(clock);
      expect(appt.status).toBe(AppointmentStatus.CONFIRMED);
      expect(appt.version).toBe(2);

      // Check In
      clock.advanceBy(60_000);
      appt.checkIn(clock);
      expect(appt.status).toBe(AppointmentStatus.CHECKED_IN);
      expect(appt.version).toBe(3);

      // Start
      clock.advanceBy(60_000);
      appt.start(clock);
      expect(appt.status).toBe(AppointmentStatus.IN_PROGRESS);
      expect(appt.version).toBe(4);

      // Complete
      clock.advanceBy(60_000);
      appt.complete(clock);
      expect(appt.status).toBe(AppointmentStatus.COMPLETED);
      expect(appt.version).toBe(5);

      const events = appt.pullEvents();
      expect(events.some((e) => e instanceof AppointmentCheckedInEvent)).toBe(true);
      expect(events.some((e) => e instanceof AppointmentCompletedEvent)).toBe(true);
    });

    it('should allow direct CHECKED_IN transition from SCHEDULED status', () => {
      const appt = Appointment.create(createDefaultProps(), clock);
      appt.checkIn(clock);
      expect(appt.status).toBe(AppointmentStatus.CHECKED_IN);
    });
  });

  describe('NO_SHOW Lifecycle', () => {
    it('should mark SCHEDULED appointment as NO_SHOW and emit AppointmentNoShowEvent', () => {
      const appt = Appointment.create(createDefaultProps(), clock);
      appt.pullEvents();

      appt.markNoShow('Client arrived 45 mins late', clock);

      expect(appt.status).toBe(AppointmentStatus.NO_SHOW);
      expect(appt.cancellationReason).toBe('Client arrived 45 mins late');
      expect(appt.version).toBe(2);

      const events = appt.pullEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toBeInstanceOf(AppointmentNoShowEvent);
    });
  });

  describe('Appointment Notes Management', () => {
    it('should append note to active appointment and bump version', () => {
      const appt = Appointment.create(createDefaultProps(), clock);
      expect(appt.notes).toHaveLength(0);

      appt.addNote('user_admin', 'Client prefers quiet room', clock);

      expect(appt.notes).toHaveLength(1);
      expect(appt.notes[0]?.authorId).toBe('user_admin');
      expect(appt.notes[0]?.noteText).toBe('Client prefers quiet room');
      expect(appt.version).toBe(2);
    });

    it('should throw error when adding note to COMPLETED or CANCELLED appointment', () => {
      const appt = Appointment.create(createDefaultProps(), clock);
      appt.cancel('Client sick', clock);

      expect(() => appt.addNote('user_admin', 'Follow up note', clock)).toThrow(
        InvalidAppointmentTransitionException,
      );
    });
  });

  describe('Illegal State Transitions', () => {
    it('should throw InvalidAppointmentTransitionException on invalid transitions', () => {
      const appt = Appointment.create(createDefaultProps(), clock);

      // Cannot start directly from SCHEDULED
      expect(() => appt.start(clock)).toThrow(InvalidAppointmentTransitionException);

      // Cannot complete directly from SCHEDULED
      expect(() => appt.complete(clock)).toThrow(InvalidAppointmentTransitionException);
    });

    it('should throw InvalidAppointmentTransitionException when modifying COMPLETED appointment', () => {
      const appt = Appointment.create(createDefaultProps(), clock);
      appt.confirm(clock);
      appt.checkIn(clock);
      appt.start(clock);
      appt.complete(clock);

      expect(() => appt.confirm(clock)).toThrow(InvalidAppointmentTransitionException);
      expect(() => appt.cancel('Client request', clock)).toThrow(
        InvalidAppointmentTransitionException,
      );
      expect(() => appt.markNoShow('Did not show', clock)).toThrow(
        InvalidAppointmentTransitionException,
      );
    });
  });

  describe('Cancellation & Rescheduling', () => {
    it('should cancel appointment and emit AppointmentCancelledEvent', () => {
      const appt = Appointment.create(createDefaultProps(), clock);
      appt.pullEvents();

      clock.advanceBy(300_000);
      appt.cancel('Client sick', clock);

      expect(appt.status).toBe(AppointmentStatus.CANCELLED);
      expect(appt.cancellationReason).toBe('Client sick');
      expect(appt.version).toBe(2);

      const events = appt.pullEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toBeInstanceOf(AppointmentCancelledEvent);
    });

    it('should reschedule SCHEDULED appointment and emit AppointmentRescheduledEvent', () => {
      const appt = Appointment.create(createDefaultProps(), clock);
      appt.pullEvents();

      const newTimeRange = TimeRange.create(
        new Date('2026-08-04T14:00:00.000Z'),
        new Date('2026-08-04T15:00:00.000Z'),
      );

      clock.advanceBy(600_000);
      appt.reschedule(newTimeRange, clock);

      expect(appt.status).toBe(AppointmentStatus.RESCHEDULED);
      expect(appt.timeRange.equals(newTimeRange)).toBe(true);
      expect(appt.version).toBe(2);

      const events = appt.pullEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toBeInstanceOf(AppointmentRescheduledEvent);
    });

    it('should allow rescheduling an already RESCHEDULED appointment again', () => {
      const appt = Appointment.create(createDefaultProps(), clock);
      const range1 = TimeRange.create(
        new Date('2026-08-04T14:00:00.000Z'),
        new Date('2026-08-04T15:00:00.000Z'),
      );
      appt.reschedule(range1, clock);
      expect(appt.status).toBe(AppointmentStatus.RESCHEDULED);
      expect(appt.version).toBe(2);

      const range2 = TimeRange.create(
        new Date('2026-08-05T10:00:00.000Z'),
        new Date('2026-08-05T11:00:00.000Z'),
      );
      appt.pullEvents();
      appt.reschedule(range2, clock);

      expect(appt.status).toBe(AppointmentStatus.RESCHEDULED);
      expect(appt.timeRange.equals(range2)).toBe(true);
      expect(appt.version).toBe(3);

      const events = appt.pullEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toBeInstanceOf(AppointmentRescheduledEvent);
    });

    it('should allow cancelling a RESCHEDULED appointment', () => {
      const appt = Appointment.create(createDefaultProps(), clock);
      const range = TimeRange.create(
        new Date('2026-08-04T14:00:00.000Z'),
        new Date('2026-08-04T15:00:00.000Z'),
      );
      appt.reschedule(range, clock);
      expect(appt.status).toBe(AppointmentStatus.RESCHEDULED);

      appt.pullEvents();
      appt.cancel('Client unable to attend rescheduled slot', clock);

      expect(appt.status).toBe(AppointmentStatus.CANCELLED);
      expect(appt.cancellationReason).toBe('Client unable to attend rescheduled slot');
      expect(appt.version).toBe(3);

      const events = appt.pullEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toBeInstanceOf(AppointmentCancelledEvent);
    });

    it('should allow marking a RESCHEDULED appointment as NO_SHOW', () => {
      const appt = Appointment.create(createDefaultProps(), clock);
      const range = TimeRange.create(
        new Date('2026-08-04T14:00:00.000Z'),
        new Date('2026-08-04T15:00:00.000Z'),
      );
      appt.reschedule(range, clock);
      expect(appt.status).toBe(AppointmentStatus.RESCHEDULED);

      appt.pullEvents();
      appt.markNoShow('Client absent from rescheduled appointment', clock);

      expect(appt.status).toBe(AppointmentStatus.NO_SHOW);
      expect(appt.cancellationReason).toBe('Client absent from rescheduled appointment');
      expect(appt.version).toBe(3);

      const events = appt.pullEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toBeInstanceOf(AppointmentNoShowEvent);
    });

    it('should reject rescheduling when appointment is IN_PROGRESS', () => {
      const appt = Appointment.create(createDefaultProps(), clock);
      appt.checkIn(clock);
      appt.start(clock);
      expect(appt.status).toBe(AppointmentStatus.IN_PROGRESS);

      const range = TimeRange.create(
        new Date('2026-08-04T14:00:00.000Z'),
        new Date('2026-08-04T15:00:00.000Z'),
      );
      expect(() => appt.reschedule(range, clock)).toThrow(InvalidAppointmentTransitionException);
    });

    it('should reject marking NO_SHOW when appointment is IN_PROGRESS', () => {
      const appt = Appointment.create(createDefaultProps(), clock);
      appt.checkIn(clock);
      appt.start(clock);
      expect(appt.status).toBe(AppointmentStatus.IN_PROGRESS);

      expect(() => appt.markNoShow('Client walked out', clock)).toThrow(
        InvalidAppointmentTransitionException,
      );
    });
  });

  describe('Room and Therapist Assignments', () => {
    it('should reassign room and emit RoomAssignedEvent', () => {
      const appt = Appointment.create(createDefaultProps(), clock);
      appt.pullEvents();

      appt.assignRoom('room_999', clock);

      expect(appt.roomId).toBe('room_999');
      expect(appt.version).toBe(2);

      const events = appt.pullEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toBeInstanceOf(RoomAssignedEvent);
    });

    it('should reassign therapist and emit TherapistAssignedEvent', () => {
      const appt = Appointment.create(createDefaultProps(), clock);
      appt.pullEvents();

      appt.assignTherapist('therapist_888', clock);

      expect(appt.therapistId).toBe('therapist_888');
      expect(appt.version).toBe(2);

      const events = appt.pullEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toBeInstanceOf(TherapistAssignedEvent);
    });
  });

  describe('Legacy Tenant Ownership Invariants (PRO-05B.2)', () => {
    it('sets VERIFIED status, tenantId, and null legacyPractitionerLabel on creation and rejects empty tenantId', () => {
      const appt = Appointment.create(createDefaultProps(), clock);
      expect(appt.tenantId).toBe('tenant-1');
      expect(appt.ownershipStatus).toBe(LegacyOwnershipStatus.VERIFIED);
      expect(appt.legacyPractitionerLabel).toBeNull();

      expect(() => Appointment.create({ ...createDefaultProps(), tenantId: '' }, clock)).toThrow(
        'Tenant ID cannot be empty.',
      );
      expect(() => Appointment.create({ ...createDefaultProps(), tenantId: '   ' }, clock)).toThrow(
        'Tenant ID cannot be empty.',
      );
    });

    it('reconstitutes VERIFIED, UNRESOLVED, and RECONCILED appointments and rejects invalid combinations', () => {
      const base = {
        id: AppointmentId.create('appt-legacy-1'),
        version: 1,
        status: AppointmentStatus.SCHEDULED,
        type: apptType,
        clientId: 'client_100',
        therapistId: 'Gio',
        roomId: 'room_300',
        timeRange: initialTimeRange,
        createdAt: new Date('2026-11-10T10:00:00.000Z'),
        updatedAt: new Date('2026-11-10T10:00:00.000Z'),
      };

      const unresolved = Appointment.reconstitute({
        ...base,
        tenantId: null,
        ownershipStatus: LegacyOwnershipStatus.UNRESOLVED,
        legacyPractitionerLabel: 'Gio',
      });
      expect(unresolved.tenantId).toBeNull();
      expect(unresolved.ownershipStatus).toBe(LegacyOwnershipStatus.UNRESOLVED);
      expect(unresolved.legacyPractitionerLabel).toBe('Gio');
      expect(unresolved.therapistId).toBe('Gio');

      const reconciled = Appointment.reconstitute({
        ...base,
        tenantId: 'tenant-1',
        ownershipStatus: LegacyOwnershipStatus.RECONCILED,
        legacyPractitionerLabel: 'Gio',
      });
      expect(reconciled.tenantId).toBe('tenant-1');
      expect(reconciled.ownershipStatus).toBe(LegacyOwnershipStatus.RECONCILED);

      expect(() =>
        Appointment.reconstitute({
          ...base,
          tenantId: 'tenant-1',
          ownershipStatus: LegacyOwnershipStatus.UNRESOLVED,
          legacyPractitionerLabel: 'Gio',
        }),
      ).toThrow('UNRESOLVED appointment must have null tenantId.');

      expect(() =>
        Appointment.reconstitute({
          ...base,
          tenantId: null,
          ownershipStatus: LegacyOwnershipStatus.VERIFIED,
          legacyPractitionerLabel: null,
        }),
      ).toThrow('VERIFIED appointment requires a non-empty tenantId.');

      expect(() =>
        Appointment.reconstitute({
          ...base,
          tenantId: '   ',
          ownershipStatus: LegacyOwnershipStatus.RECONCILED,
          legacyPractitionerLabel: 'Gio',
        }),
      ).toThrow('RECONCILED appointment requires a non-empty tenantId.');
    });

    it('blocks ordinary lifecycle mutations on UNRESOLVED appointments', () => {
      const unresolved = Appointment.reconstitute({
        id: AppointmentId.create('appt-unresolved-1'),
        version: 1,
        status: AppointmentStatus.SCHEDULED,
        type: apptType,
        tenantId: null,
        ownershipStatus: LegacyOwnershipStatus.UNRESOLVED,
        legacyPractitionerLabel: 'Gio',
        clientId: 'client_100',
        therapistId: 'Gio',
        roomId: 'room_300',
        timeRange: initialTimeRange,
        createdAt: new Date('2026-11-10T10:00:00.000Z'),
        updatedAt: new Date('2026-11-10T10:00:00.000Z'),
      });

      expect(() => unresolved.confirm(clock)).toThrow(InvalidAppointmentTransitionException);
      expect(() => unresolved.checkIn(clock)).toThrow(InvalidAppointmentTransitionException);
      expect(() => unresolved.cancel('reason', clock)).toThrow(
        InvalidAppointmentTransitionException,
      );
      expect(() => unresolved.assignTherapist('usr-1', clock)).toThrow(
        InvalidAppointmentTransitionException,
      );
      expect(() => unresolved.addNote('usr-1', 'note', clock)).toThrow(
        InvalidAppointmentTransitionException,
      );
    });
  });
});
