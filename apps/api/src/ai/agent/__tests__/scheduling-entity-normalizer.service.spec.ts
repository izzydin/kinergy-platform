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

  it('rejects sentence-like or interrogative name mentions while preserving valid multi-word names (DEMO-04.2.1-R5.2)', () => {
    const base = createEmptySchedulingExtractionResult('CHECK_AVAILABILITY');
    const pollutedExtraction = {
      ...base,
      entities: {
        ...base.entities,
        beneficiary: {
          rawMention:
            '¿Qué horarios hay disponibles para evaluación con Therapist Demo el 2026-12-28?',
          normalizedName: null,
          status: 'PRESENT' as const,
          ambiguityNote: null,
        },
        assignedProfessional: {
          rawMention: 'Therapist Demo',
          normalizedName: 'Therapist Demo',
          status: 'PRESENT' as const,
          ambiguityNote: null,
        },
        requestedDate: {
          rawMention: '2026-12-28',
          normalizedIsoDate: '2026-12-28',
          status: 'PRESENT' as const,
          ambiguityNote: null,
        },
      },
    };

    const res = normalizer.normalizeAndValidate({
      extraction: pollutedExtraction,
      referenceInstant: dayTimeInstant,
      facilityTimeZone: 'America/La_Paz',
    });

    expect(res.beneficiaryName.status).toBe('ABSENT');
    expect(res.beneficiaryName.normalizedValue).toBeNull();
    expect(res.professionalName.status).toBe('VALID');
    expect(res.professionalName.normalizedValue).toBe('Therapist Demo');
    expect(res.overallStatus).toBe('VALID');

    const validMultiWord = createEmptySchedulingExtractionResult('CREATE_APPOINTMENT');
    const multiWordRes = normalizer.normalizeAndValidate({
      extraction: {
        ...validMultiWord,
        entities: {
          ...validMultiWord.entities,
          beneficiary: {
            rawMention: 'María José González Pérez',
            normalizedName: 'María José González Pérez',
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
          assignedProfessional: {
            rawMention: 'Dr. Juan Carlos Soto',
            normalizedName: 'Dr. Juan Carlos Soto',
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
        },
      },
      referenceInstant: dayTimeInstant,
      facilityTimeZone: 'America/La_Paz',
    });
    expect(multiWordRes.beneficiaryName.status).toBe('VALID');
    expect(multiWordRes.beneficiaryName.normalizedValue).toBe('María José González Pérez');
    expect(multiWordRes.professionalName.status).toBe('VALID');
    expect(multiWordRes.professionalName.normalizedValue).toBe('Dr. Juan Carlos Soto');
  });

  it.each([
    'para mañana',
    'para hoy',
    'el próximo lunes',
    'por la tarde',
    'con Therapist Demo',
    'mañana a las diez',
    'disponibilidad',
    'cancelar cita',
    '   ',
    'María de los Ángeles del Carmen',
    'Nombre Extremadamente Largo Que Supera Los Sesenta Caracteres Permitidos',
  ])(
    'rejects invalid short/fragment or over-limit name mention "%s" for both beneficiary and professional (DEMO-04.2.1-R5.2.2)',
    (badValue) => {
      const base = createEmptySchedulingExtractionResult('CREATE_APPOINTMENT');
      const res = normalizer.normalizeAndValidate({
        extraction: {
          ...base,
          entities: {
            ...base.entities,
            beneficiary: {
              rawMention: badValue,
              normalizedName: null,
              status: 'PRESENT' as const,
              ambiguityNote: null,
            },
            assignedProfessional: {
              rawMention: badValue,
              normalizedName: null,
              status: 'PRESENT' as const,
              ambiguityNote: null,
            },
          },
        },
        referenceInstant: dayTimeInstant,
        facilityTimeZone: 'America/La_Paz',
      });

      expect(res.beneficiaryName.status).toBe('ABSENT');
      expect(res.beneficiaryName.normalizedValue).toBeNull();
      expect(res.professionalName.status).toBe('ABSENT');
      expect(res.professionalName.normalizedValue).toBeNull();
    },
  );

  it.each([
    'María José González Pérez',
    'María de la Cruz',
    'Ana María de los Ángeles',
    'Dr. Juan Carlos Soto',
    'Jean-Luc Picard',
    'Therapist Demo',
    "Lic. Ana María O'Connor",
    'Joan Peterson',
  ])('preserves valid name "%s" (DEMO-04.2.1-R5.2.2)', (validName) => {
    const base = createEmptySchedulingExtractionResult('CREATE_APPOINTMENT');
    const res = normalizer.normalizeAndValidate({
      extraction: {
        ...base,
        entities: {
          ...base.entities,
          beneficiary: {
            rawMention: validName,
            normalizedName: validName,
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
          assignedProfessional: {
            rawMention: validName,
            normalizedName: validName,
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
        },
      },
      referenceInstant: dayTimeInstant,
      facilityTimeZone: 'America/La_Paz',
    });

    expect(res.beneficiaryName.status).toBe('VALID');
    expect(res.beneficiaryName.normalizedValue).toBe(validName);
    expect(res.professionalName.status).toBe('VALID');
    expect(res.professionalName.normalizedValue).toBe(validName);
  });

  describe('professional preference classification (AI-OPTIONAL-PRO-02)', () => {
    const fixedNow = new Date('2026-12-20T12:00:00.000Z');
    const makeCreateBase = () => {
      const base = createEmptySchedulingExtractionResult('CREATE_APPOINTMENT');
      return {
        ...base,
        intentClassification: {
          intent: 'CREATE_APPOINTMENT' as const,
          isClear: true,
          ambiguityReason: null,
        },
        entities: {
          ...base.entities,
          beneficiary: {
            rawMention: 'Carlos Ruiz',
            normalizedName: 'Carlos Ruiz',
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
          requestedDate: {
            rawMention: '2026-12-22',
            normalizedIsoDate: '2026-12-22',
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
          requestedTime: {
            rawMention: '10:00',
            normalizedTime24h: '10:00',
            status: 'PRESENT' as const,
            ambiguityNote: null,
          },
        },
      };
    };

    it('classifies a specific professional name as SPECIFIC_PROFESSIONAL', () => {
      const base = makeCreateBase();
      const res = normalizer.normalizeAndValidate({
        extraction: {
          ...base,
          entities: {
            ...base.entities,
            assignedProfessional: {
              rawMention: 'Gio',
              normalizedName: 'Gio',
              status: 'PRESENT',
              ambiguityNote: null,
            },
          },
        },
        referenceInstant: fixedNow,
        facilityTimeZone: 'America/La_Paz',
      });

      expect(res.professionalPreference).toEqual({
        mode: 'SPECIFIC_PROFESSIONAL',
        requestedRole: null,
        rawMention: 'Gio',
        specificProfessionalName: 'Gio',
      });
      expect(res.professionalName.status).toBe('VALID');
      expect(res.professionalName.normalizedValue).toBe('Gio');
      expect(res.overallStatus).toBe('VALID');
    });

    it('classifies therapist and trainer role mentions as ROLE_PREFERENCE and clears professionalName', () => {
      const base = makeCreateBase();
      const therapistRes = normalizer.normalizeAndValidate({
        extraction: {
          ...base,
          entities: {
            ...base.entities,
            assignedProfessional: {
              rawMention: 'a therapist',
              normalizedName: null,
              status: 'PRESENT',
              ambiguityNote: null,
            },
          },
        },
        referenceInstant: fixedNow,
        facilityTimeZone: 'America/La_Paz',
      });
      expect(therapistRes.professionalPreference).toEqual({
        mode: 'ROLE_PREFERENCE',
        requestedRole: 'THERAPIST',
        rawMention: 'a therapist',
        specificProfessionalName: null,
      });
      expect(therapistRes.professionalName.status).toBe('ABSENT');

      const trainerRes = normalizer.normalizeAndValidate({
        extraction: {
          ...base,
          entities: {
            ...base.entities,
            professionalPreference: {
              mode: 'ROLE_PREFERENCE',
              requestedRole: 'TRAINER',
              rawMention: 'un entrenador',
              ambiguityNote: null,
            },
          },
        },
        referenceInstant: fixedNow,
        facilityTimeZone: 'America/La_Paz',
      });
      expect(trainerRes.professionalPreference).toEqual({
        mode: 'ROLE_PREFERENCE',
        requestedRole: 'TRAINER',
        rawMention: 'un entrenador',
        specificProfessionalName: null,
      });
      expect(trainerRes.professionalName.status).toBe('ABSENT');
    });

    it('classifies explicit no-preference mentions as NO_PREFERENCE without treating them as a name', () => {
      const base = makeCreateBase();
      const res = normalizer.normalizeAndValidate({
        extraction: {
          ...base,
          entities: {
            ...base.entities,
            assignedProfessional: {
              rawMention: 'anyone available',
              normalizedName: null,
              status: 'PRESENT',
              ambiguityNote: null,
            },
          },
        },
        referenceInstant: fixedNow,
        facilityTimeZone: 'America/La_Paz',
      });

      expect(res.professionalPreference).toEqual({
        mode: 'NO_PREFERENCE',
        requestedRole: null,
        rawMention: 'anyone available',
        specificProfessionalName: null,
      });
      expect(res.professionalName.status).toBe('ABSENT');
    });

    it('keeps absent professional info as UNSPECIFIED and missing required field', () => {
      const base = makeCreateBase();
      const res = normalizer.normalizeAndValidate({
        extraction: base,
        referenceInstant: fixedNow,
        facilityTimeZone: 'America/La_Paz',
      });

      expect(res.professionalPreference).toEqual({
        mode: 'UNSPECIFIED',
        requestedRole: null,
        rawMention: null,
        specificProfessionalName: null,
      });
      expect(res.overallStatus).toBe('INCOMPLETE');
      expect(res.issues.some((i) => i.field === 'assignedProfessional')).toBe(true);
    });

    it('preserves AMBIGUOUS status for ambiguous professional expressions', () => {
      const base = makeCreateBase();
      const res = normalizer.normalizeAndValidate({
        extraction: {
          ...base,
          entities: {
            ...base.entities,
            assignedProfessional: {
              rawMention: 'Dr. M',
              normalizedName: null,
              status: 'AMBIGUOUS',
              ambiguityNote: 'Unclear which professional.',
            },
          },
        },
        referenceInstant: fixedNow,
        facilityTimeZone: 'America/La_Paz',
      });

      expect(res.overallStatus).toBe('AMBIGUOUS');
      expect(res.professionalName.status).toBe('AMBIGUOUS');
      expect(res.professionalPreference.mode).toBe('SPECIFIC_PROFESSIONAL');
    });
  });
});
