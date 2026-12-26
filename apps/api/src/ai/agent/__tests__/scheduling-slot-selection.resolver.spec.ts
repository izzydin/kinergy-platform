import { AppointmentTypeEnum } from '@kinergy-platform/core';
import type { AvailabilityCheckResult } from '../contracts/scheduling-availability.contract';
import { SchedulingSlotSelectionResolver } from '../services/scheduling-slot-selection.resolver';

describe('DEMO-05.3 — SchedulingSlotSelectionResolver Unit Tests', () => {
  const resolver = new SchedulingSlotSelectionResolver();
  const tz = 'America/La_Paz';
  // Reference time before all offered slots (2026-12-28 is Monday, 2026-12-29 is Tuesday)
  const referenceNow = new Date('2026-12-27T12:00:00.000Z');

  const availability: AvailabilityCheckResult = {
    status: 'AVAILABLE',
    totalFound: 4,
    truncated: false,
    staleNotice: 'Point-in-time.',
    message: '4 slots found',
    slots: [
      {
        // Monday 2026-12-28 09:00 America/La_Paz (UTC-4)
        startTimeIso: '2026-12-28T13:00:00.000Z',
        endTimeIso: '2026-12-28T14:00:00.000Z',
        timeZone: tz,
        localStartTime: '2026-12-28T09:00',
        therapistId: 'therapist-1',
        roomId: 'room-1',
        serviceType: AppointmentTypeEnum.TREATMENT,
      },
      {
        // Tuesday 2026-12-29 10:00 America/La_Paz (UTC-4)
        startTimeIso: '2026-12-29T14:00:00.000Z',
        endTimeIso: '2026-12-29T15:00:00.000Z',
        timeZone: tz,
        localStartTime: '2026-12-29T10:00',
        therapistId: 'therapist-1',
        roomId: 'room-1',
        serviceType: AppointmentTypeEnum.TREATMENT,
      },
      {
        // Tuesday 2026-12-29 14:30 America/La_Paz (UTC-4)
        startTimeIso: '2026-12-29T18:30:00.000Z',
        endTimeIso: '2026-12-29T19:30:00.000Z',
        timeZone: tz,
        localStartTime: '2026-12-29T14:30',
        therapistId: 'therapist-1',
        roomId: 'room-1',
        serviceType: AppointmentTypeEnum.TREATMENT,
      },
      {
        // Tuesday 2026-12-29 15:00 America/La_Paz (UTC-4)
        startTimeIso: '2026-12-29T19:00:00.000Z',
        endTimeIso: '2026-12-29T20:00:00.000Z',
        timeZone: tz,
        localStartTime: '2026-12-29T15:00',
        therapistId: 'therapist-1',
        roomId: 'room-1',
        serviceType: AppointmentTypeEnum.TREATMENT,
      },
    ],
  };

  it('resolves Spanish ordinal selections ("Quiero el primero.", "Me sirve el segundo horario.")', () => {
    const first = resolver.resolve({
      utterance: 'Quiero el primero.',
      availabilityResult: availability,
      facilityTimeZone: tz,
      referenceNow,
    });
    expect(first).toEqual({ kind: 'MATCHED', slot: availability.slots[0] });

    const second = resolver.resolve({
      utterance: 'Me sirve el segundo horario.',
      availabilityResult: availability,
      facilityTimeZone: tz,
      referenceNow,
    });
    expect(second).toEqual({ kind: 'MATCHED', slot: availability.slots[1] });
  });

  it('resolves Spanish word-time and weekday+time selections ("Prefiero el de las diez.", "El martes a las 10:00.")', () => {
    const tenWord = resolver.resolve({
      utterance: 'Prefiero el de las diez.',
      availabilityResult: availability,
      facilityTimeZone: tz,
      referenceNow,
    });
    expect(tenWord).toEqual({ kind: 'MATCHED', slot: availability.slots[1] });

    const tuesdayTen = resolver.resolve({
      utterance: 'El martes a las 10:00.',
      availabilityResult: availability,
      facilityTimeZone: tz,
      referenceNow,
    });
    expect(tuesdayTen).toEqual({ kind: 'MATCHED', slot: availability.slots[1] });
  });

  it('resolves unique descriptive period selection and flags ambiguous period with multiple matches', () => {
    const singleAfternoonAvail: AvailabilityCheckResult = {
      ...availability,
      totalFound: 2,
      slots: [availability.slots[0]!, availability.slots[3]!], // 09:00 and 15:00
    };

    const uniqueAfternoon = resolver.resolve({
      utterance: 'Quiero el horario de la tarde.',
      availabilityResult: singleAfternoonAvail,
      facilityTimeZone: tz,
      referenceNow,
    });
    expect(uniqueAfternoon).toEqual({ kind: 'MATCHED', slot: availability.slots[3] });

    const ambiguousAfternoon = resolver.resolve({
      utterance: 'Quiero el horario de la tarde.',
      availabilityResult: availability, // 14:30 and 15:00 both match
      facilityTimeZone: tz,
      referenceNow,
    });
    expect(ambiguousAfternoon.kind).toBe('AMBIGUOUS');
    if (ambiguousAfternoon.kind === 'AMBIGUOUS') {
      expect(ambiguousAfternoon.matchingSlots).toHaveLength(2);
    }
  });

  it('rejects out-of-range ordinals, non-matching times, and stale/empty/expired availability safely', () => {
    const outOfRange = resolver.resolve({
      utterance: 'Quiero el quinto horario.',
      availabilityResult: availability,
      facilityTimeZone: tz,
      referenceNow,
    });
    expect(outOfRange.kind).toBe('NO_MATCH');
    if (outOfRange.kind === 'NO_MATCH') {
      expect(outOfRange.reason).toBe('OUT_OF_RANGE');
    }

    const noMatchTime = resolver.resolve({
      utterance: 'Prefiero a las 17:00.',
      availabilityResult: availability,
      facilityTimeZone: tz,
      referenceNow,
    });
    expect(noMatchTime.kind).toBe('NO_MATCH');
    if (noMatchTime.kind === 'NO_MATCH') {
      expect(noMatchTime.reason).toBe('NO_MATCHING_SLOT');
    }

    const expired = resolver.resolve({
      utterance: 'Quiero el primero.',
      availabilityResult: availability,
      facilityTimeZone: tz,
      referenceNow: new Date('2026-12-30T12:00:00.000Z'),
    });
    expect(expired.kind).toBe('NO_MATCH');
    if (expired.kind === 'NO_MATCH') {
      expect(expired.reason).toBe('EXPIRED_SLOTS');
    }

    const empty = resolver.resolve({
      utterance: 'Quiero el primero.',
      availabilityResult: null,
      facilityTimeZone: tz,
      referenceNow,
    });
    expect(empty.kind).toBe('NO_ACTIVE_SLOTS');
  });

  it('does not treat new availability requests as slot selections', () => {
    const newAvail = resolver.resolve({
      utterance: '¿Qué horarios hay para el viernes?',
      availabilityResult: availability,
      facilityTimeZone: tz,
      referenceNow,
    });
    expect(newAvail.kind).toBe('NOT_A_SLOT_SELECTION');
    expect(resolver.looksLikeSlotSelection('¿Y para otro día?')).toBe(false);
  });
});
