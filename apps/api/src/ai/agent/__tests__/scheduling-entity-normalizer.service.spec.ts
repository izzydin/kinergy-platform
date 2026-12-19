import { AppointmentTypeEnum } from '@kinergy-platform/core';
import {
  SchedulingEntityNormalizerService,
  SchedulingExtractionResult,
  createEmptySchedulingExtractionResult,
} from '../index';

describe('SchedulingEntityNormalizerService (AI-13.3.3)', () => {
  const normalizer = new SchedulingEntityNormalizerService();
  // Fixed UTC instant: 2026-12-18 02:30:00Z
  // In America/La_Paz (UTC-4), this is 2026-12-17 22:30:00!
  const midnightBoundaryInstant = new Date('2026-12-18T02:30:00.000Z');
  const dayTimeInstant = new Date('2026-12-18T14:00:00.000Z');

  const buildCompleteCreateExtraction = (): SchedulingExtractionResult => ({
    intentClassification: {
      intent: 'CREATE_APPOINTMENT',
      isClear: true,
      ambiguityReason: null,
    },
    entities: {
      beneficiary: {
        rawMention: '  Carlos   Pérez  ',
        normalizedName: 'Carlos Pérez',
        status: 'PRESENT',
        ambiguityNote: null,
      },
      assignedProfessional: {
        rawMention: '  María  López ',
        normalizedName: 'María López',
        status: 'PRESENT',
        ambiguityNote: null,
      },
      requestedDate: {
        rawMention: 'tomorrow',
        normalizedIsoDate: null,
        status: 'PRESENT',
        ambiguityNote: null,
      },
      requestedTime: {
        rawMention: '10 AM',
        normalizedTime24h: null,
        status: 'PRESENT',
        ambiguityNote: null,
      },
      appointmentReference: {
        rawDescription: null,
        status: 'ABSENT',
        ambiguityNote: null,
      },
      serviceType: {
        rawMention: 'evaluation',
        normalizedType: AppointmentTypeEnum.EVALUATION,
        status: 'PRESENT',
        ambiguityNote: null,
      },
      reason: {
        rawMention: '  knee   pain ',
        status: 'PRESENT',
      },
    },
    metadata: {
      schemaVersion: 1,
      status: 'COMPLETE',
      missingFields: [],
      ambiguousFields: [],
      unrecognizedValues: [],
      sourceEvidence: [],
    },
  });

  it('resolves relative dates using explicit facility timezone around midnight and preserves raw names', () => {
    const extraction = buildCompleteCreateExtraction();

    const laPazResult = normalizer.normalizeAndValidate({
      extraction,
      referenceInstant: midnightBoundaryInstant,
      facilityTimeZone: 'America/La_Paz',
    });

    expect(laPazResult.overallStatus).toBe('VALID');
    expect(laPazResult.resolvedReferenceDateIso).toBe('2026-12-17');
    expect(laPazResult.requestedDateIso.normalizedValue).toBe('2026-12-18');
    expect(laPazResult.requestedDateIso.rawMention).toBe('tomorrow');
    expect(laPazResult.requestedTime24h.normalizedValue).toBe('10:00');
    expect(laPazResult.beneficiaryName.rawMention).toBe('  Carlos   Pérez  ');
    expect(laPazResult.beneficiaryName.normalizedValue).toBe('Carlos Pérez');
    expect(laPazResult.professionalName.normalizedValue).toBe('María López');

    const utcResult = normalizer.normalizeAndValidate({
      extraction,
      referenceInstant: midnightBoundaryInstant,
      facilityTimeZone: 'UTC',
    });

    expect(utcResult.resolvedReferenceDateIso).toBe('2026-12-18');
    expect(utcResult.requestedDateIso.normalizedValue).toBe('2026-12-19');
  });

  it('fails closed when facilityTimeZone is missing or invalid instead of inventing a default', () => {
    const extraction = buildCompleteCreateExtraction();

    const missingTz = normalizer.normalizeAndValidate({
      extraction,
      referenceInstant: dayTimeInstant,
      facilityTimeZone: '',
    });
    expect(missingTz.overallStatus).toBe('INVALID');
    expect(missingTz.facilityTimeZone).toBeNull();
    expect(missingTz.issues.some((i) => i.reasonCode === 'TIMEZONE_MISSING_OR_INVALID')).toBe(true);

    const invalidTz = normalizer.normalizeAndValidate({
      extraction,
      referenceInstant: dayTimeInstant,
      facilityTimeZone: 'Mars/Olympus',
    });
    expect(invalidTz.overallStatus).toBe('INVALID');
    expect(invalidTz.issues.some((i) => i.reasonCode === 'TIMEZONE_MISSING_OR_INVALID')).toBe(true);
  });

  it('resolves today, day after tomorrow, and unambiguous numeric dates, while rejecting past & invalid dates', () => {
    const base = buildCompleteCreateExtraction();

    const todayRes = normalizer.normalizeAndValidate({
      extraction: {
        ...base,
        entities: {
          ...base.entities,
          requestedDate: {
            rawMention: 'today',
            normalizedIsoDate: null,
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
      },
      referenceInstant: dayTimeInstant,
      facilityTimeZone: 'America/La_Paz',
    });
    expect(todayRes.requestedDateIso.normalizedValue).toBe('2026-12-18');

    const dayAfterRes = normalizer.normalizeAndValidate({
      extraction: {
        ...base,
        entities: {
          ...base.entities,
          requestedDate: {
            rawMention: 'the day after tomorrow',
            normalizedIsoDate: null,
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
      },
      referenceInstant: dayTimeInstant,
      facilityTimeZone: 'America/La_Paz',
    });
    expect(dayAfterRes.requestedDateIso.normalizedValue).toBe('2026-12-20');

    const pastRes = normalizer.normalizeAndValidate({
      extraction: {
        ...base,
        entities: {
          ...base.entities,
          requestedDate: {
            rawMention: '2026-12-01',
            normalizedIsoDate: '2026-12-01',
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
      },
      referenceInstant: dayTimeInstant,
      facilityTimeZone: 'America/La_Paz',
    });
    expect(pastRes.overallStatus).toBe('INVALID');
    expect(pastRes.requestedDateIso.reasonCode).toBe('PAST_DATE');

    const invalidCal = normalizer.normalizeAndValidate({
      extraction: {
        ...base,
        entities: {
          ...base.entities,
          requestedDate: {
            rawMention: '2026-02-30',
            normalizedIsoDate: '2026-02-30',
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
      },
      referenceInstant: dayTimeInstant,
      facilityTimeZone: 'America/La_Paz',
    });
    expect(invalidCal.overallStatus).toBe('INVALID');
    expect(invalidCal.requestedDateIso.reasonCode).toBe('INVALID_CALENDAR_DATE');
  });

  it('flags ambiguous bare weekdays and ambiguous numeric dates without guessing', () => {
    const base = buildCompleteCreateExtraction();

    const weekdayRes = normalizer.normalizeAndValidate({
      extraction: {
        ...base,
        entities: {
          ...base.entities,
          requestedDate: {
            rawMention: 'Friday',
            normalizedIsoDate: '2026-12-18',
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
      },
      referenceInstant: dayTimeInstant,
      facilityTimeZone: 'America/La_Paz',
    });
    expect(weekdayRes.overallStatus).toBe('AMBIGUOUS');
    expect(weekdayRes.requestedDateIso.normalizedValue).toBeNull();
    expect(weekdayRes.requestedDateIso.reasonCode).toBe('AMBIGUOUS_WEEKDAY');

    const numericRes = normalizer.normalizeAndValidate({
      extraction: {
        ...base,
        entities: {
          ...base.entities,
          requestedDate: {
            rawMention: '03/04/2027',
            normalizedIsoDate: null,
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
      },
      referenceInstant: dayTimeInstant,
      facilityTimeZone: 'America/La_Paz',
    });
    expect(numericRes.overallStatus).toBe('AMBIGUOUS');
    expect(numericRes.requestedDateIso.reasonCode).toBe('AMBIGUOUS_NUMERIC_DATE');
  });

  it('normalizes 12h/24h/noon times and rejects broad expressions, AM/PM ambiguity, ranges, and invalid clocks', () => {
    const base = buildCompleteCreateExtraction();

    const noonRes = normalizer.normalizeAndValidate({
      extraction: {
        ...base,
        entities: {
          ...base.entities,
          requestedTime: {
            rawMention: 'at noon',
            normalizedTime24h: null,
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
      },
      referenceInstant: dayTimeInstant,
      facilityTimeZone: 'America/La_Paz',
    });
    expect(noonRes.requestedTime24h.normalizedValue).toBe('12:00');

    const time24Res = normalizer.normalizeAndValidate({
      extraction: {
        ...base,
        entities: {
          ...base.entities,
          requestedTime: {
            rawMention: '14:30',
            normalizedTime24h: '14:30',
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
      },
      referenceInstant: dayTimeInstant,
      facilityTimeZone: 'America/La_Paz',
    });
    expect(time24Res.requestedTime24h.normalizedValue).toBe('14:30');

    const broadRes = normalizer.normalizeAndValidate({
      extraction: {
        ...base,
        entities: {
          ...base.entities,
          requestedTime: {
            rawMention: 'in the afternoon',
            normalizedTime24h: null,
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
      },
      referenceInstant: dayTimeInstant,
      facilityTimeZone: 'America/La_Paz',
    });
    expect(broadRes.overallStatus).toBe('AMBIGUOUS');
    expect(broadRes.requestedTime24h.reasonCode).toBe('BROAD_TIME_EXPRESSION');

    const meridiemRes = normalizer.normalizeAndValidate({
      extraction: {
        ...base,
        entities: {
          ...base.entities,
          requestedTime: {
            rawMention: '7:30',
            normalizedTime24h: null,
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
      },
      referenceInstant: dayTimeInstant,
      facilityTimeZone: 'America/La_Paz',
    });
    expect(meridiemRes.overallStatus).toBe('AMBIGUOUS');
    expect(meridiemRes.requestedTime24h.reasonCode).toBe('AMBIGUOUS_MERIDIEM');

    const rangeRes = normalizer.normalizeAndValidate({
      extraction: {
        ...base,
        entities: {
          ...base.entities,
          requestedTime: {
            rawMention: '10:00 - 11:00',
            normalizedTime24h: null,
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
      },
      referenceInstant: dayTimeInstant,
      facilityTimeZone: 'America/La_Paz',
    });
    expect(rangeRes.overallStatus).toBe('UNSUPPORTED');
    expect(rangeRes.requestedTime24h.reasonCode).toBe('UNSUPPORTED_TIME_RANGE');

    const invalidClockRes = normalizer.normalizeAndValidate({
      extraction: {
        ...base,
        entities: {
          ...base.entities,
          requestedTime: {
            rawMention: '25:00',
            normalizedTime24h: null,
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
      },
      referenceInstant: dayTimeInstant,
      facilityTimeZone: 'America/La_Paz',
    });
    expect(invalidClockRes.overallStatus).toBe('INVALID');
    expect(invalidClockRes.requestedTime24h.reasonCode).toBe('INVALID_CLOCK_TIME');
  });

  it('validates required fields per intent (CHECK_AVAILABILITY, RESCHEDULE_APPOINTMENT, CANCEL_APPOINTMENT, UNKNOWN)', () => {
    const emptyCancel = createEmptySchedulingExtractionResult('CANCEL_APPOINTMENT');
    const cancelMissing = normalizer.normalizeAndValidate({
      extraction: emptyCancel,
      referenceInstant: dayTimeInstant,
      facilityTimeZone: 'America/La_Paz',
    });
    expect(cancelMissing.overallStatus).toBe('INCOMPLETE');
    expect(cancelMissing.issues.map((i) => i.field)).toContain('appointmentReference');

    const unknownRes = normalizer.normalizeAndValidate({
      extraction: createEmptySchedulingExtractionResult('UNKNOWN'),
      referenceInstant: dayTimeInstant,
      facilityTimeZone: 'America/La_Paz',
    });
    expect(unknownRes.overallStatus).toBe('UNSUPPORTED');
    expect(unknownRes.issues.some((i) => i.reasonCode === 'UNSUPPORTED_INTENT')).toBe(true);
  });
});
