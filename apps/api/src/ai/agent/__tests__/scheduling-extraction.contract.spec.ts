import { AppointmentTypeEnum } from '@kinergy-platform/core';
import {
  PROHIBITED_EXTRACTION_FIELDS,
  SCHEDULING_EXTRACTION_SCHEMA_VERSION,
  SCHEDULING_INTENTS,
  SCHEDULING_INTENT_DEFINITIONS,
  SchedulingExtractionResult,
  createEmptySchedulingExtractionResult,
  toUntrustedSchedulingExtraction,
  validateSchedulingExtractionResult,
} from '../index';

describe('Intent Taxonomy & Extraction Contracts (AI-13.3.1)', () => {
  it('defines all canonical kinesiology scheduling intents and their metadata', () => {
    expect(SCHEDULING_INTENTS).toEqual([
      'CHECK_AVAILABILITY',
      'CREATE_APPOINTMENT',
      'RESCHEDULE_APPOINTMENT',
      'CANCEL_APPOINTMENT',
      'UNKNOWN',
    ]);

    for (const intent of SCHEDULING_INTENTS) {
      const def = SCHEDULING_INTENT_DEFINITIONS[intent];
      expect(def.intent).toBe(intent);
      expect(def.description.length).toBeGreaterThan(10);
    }

    expect(SCHEDULING_INTENT_DEFINITIONS.CHECK_AVAILABILITY.isMutating).toBe(false);
    expect(SCHEDULING_INTENT_DEFINITIONS.UNKNOWN.isMutating).toBe(false);
    expect(SCHEDULING_INTENT_DEFINITIONS.CREATE_APPOINTMENT.isMutating).toBe(true);
    expect(SCHEDULING_INTENT_DEFINITIONS.RESCHEDULE_APPOINTMENT.isMutating).toBe(true);
    expect(SCHEDULING_INTENT_DEFINITIONS.CANCEL_APPOINTMENT.isMutating).toBe(true);
  });

  it('creates an empty extraction result with null absent fields and no fabricated defaults', () => {
    const empty = createEmptySchedulingExtractionResult('UNKNOWN');
    const validated = validateSchedulingExtractionResult(empty);

    expect(validated.intentClassification.intent).toBe('UNKNOWN');
    expect(validated.intentClassification.isClear).toBe(false);
    expect(validated.entities.beneficiary.rawMention).toBeNull();
    expect(validated.entities.beneficiary.normalizedName).toBeNull();
    expect(validated.entities.beneficiary.status).toBe('ABSENT');
    expect(validated.entities.requestedDate.normalizedIsoDate).toBeNull();
    expect(validated.entities.requestedTime.normalizedTime24h).toBeNull();
    expect(validated.entities.appointmentReference.rawDescription).toBeNull();
    expect(validated.metadata.schemaVersion).toBe(SCHEDULING_EXTRACTION_SCHEMA_VERSION);
  });

  it('validates complete CREATE_APPOINTMENT extraction and projects cleanly to UntrustedSchedulingExtraction', () => {
    const payload: SchedulingExtractionResult = {
      intentClassification: {
        intent: 'CREATE_APPOINTMENT',
        isClear: true,
        ambiguityReason: null,
      },
      entities: {
        beneficiary: {
          rawMention: 'Carlos',
          normalizedName: 'Carlos',
          status: 'PRESENT',
          ambiguityNote: null,
        },
        assignedProfessional: {
          rawMention: 'María',
          normalizedName: 'María',
          status: 'PRESENT',
          ambiguityNote: null,
        },
        requestedDate: {
          rawMention: 'tomorrow',
          normalizedIsoDate: '2026-12-19',
          status: 'PRESENT',
          ambiguityNote: null,
        },
        requestedTime: {
          rawMention: '10 AM',
          normalizedTime24h: '10:00',
          status: 'PRESENT',
          ambiguityNote: null,
        },
        appointmentReference: {
          rawDescription: null,
          status: 'ABSENT',
          ambiguityNote: null,
        },
        serviceType: {
          rawMention: 'kinesiología evaluación',
          normalizedType: AppointmentTypeEnum.EVALUATION,
          status: 'PRESENT',
          ambiguityNote: null,
        },
        reason: {
          rawMention: 'lower back pain',
          status: 'PRESENT',
        },
      },
      metadata: {
        schemaVersion: SCHEDULING_EXTRACTION_SCHEMA_VERSION,
        status: 'COMPLETE',
        missingFields: [],
        ambiguousFields: [],
        unrecognizedValues: [],
        sourceEvidence: [{ field: 'beneficiary', excerpt: 'for Carlos' }],
      },
    };

    const roundTripped = JSON.parse(JSON.stringify(payload)) as unknown;
    const validated = validateSchedulingExtractionResult(roundTripped);
    expect(validated).toEqual(payload);

    const projected = toUntrustedSchedulingExtraction(validated);
    expect(projected).toEqual({
      rawClientQuery: 'Carlos',
      rawProfessionalQuery: 'María',
      rawDateText: 'tomorrow',
      rawTimeText: '10 AM',
      rawServiceTypeText: 'kinesiología evaluación',
      rawReasonText: 'lower back pain',
    });
  });

  it('represents missing and ambiguous entities explicitly without inventing values', () => {
    const ambiguous = createEmptySchedulingExtractionResult('RESCHEDULE_APPOINTMENT');
    const candidate: SchedulingExtractionResult = {
      ...ambiguous,
      intentClassification: {
        intent: 'RESCHEDULE_APPOINTMENT',
        isClear: true,
        ambiguityReason: null,
      },
      entities: {
        ...ambiguous.entities,
        beneficiary: {
          rawMention: 'Carlos',
          normalizedName: 'Carlos',
          status: 'AMBIGUOUS',
          ambiguityNote: 'Multiple clients named Carlos may exist.',
        },
        appointmentReference: {
          rawDescription: 'the Friday session',
          status: 'AMBIGUOUS',
          ambiguityNote: 'Needs date disambiguation.',
        },
      },
      metadata: {
        schemaVersion: 1,
        status: 'AMBIGUOUS',
        missingFields: ['MISSING_TIME'],
        ambiguousFields: ['AMBIGUOUS_BENEFICIARY', 'AMBIGUOUS_DATE'],
        unrecognizedValues: [],
        sourceEvidence: [],
      },
    };

    const validated = validateSchedulingExtractionResult(candidate);
    expect(validated.metadata.status).toBe('AMBIGUOUS');
    expect(validated.metadata.missingFields).toEqual(['MISSING_TIME']);
    expect(validated.metadata.ambiguousFields).toEqual(['AMBIGUOUS_BENEFICIARY', 'AMBIGUOUS_DATE']);
  });

  it('rejects empty strings, invalid dates/times, invalid service types, and unsupported schema versions', () => {
    const base = createEmptySchedulingExtractionResult('CHECK_AVAILABILITY');

    // Empty string instead of null
    expect(() =>
      validateSchedulingExtractionResult({
        ...base,
        entities: {
          ...base.entities,
          beneficiary: { ...base.entities.beneficiary, rawMention: '' },
        },
      }),
    ).toThrow();

    // Invalid ISO date format
    expect(() =>
      validateSchedulingExtractionResult({
        ...base,
        entities: {
          ...base.entities,
          requestedDate: {
            rawMention: '19/12/2026',
            normalizedIsoDate: '19/12/2026',
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
      }),
    ).toThrow();

    // Invalid 24h time format
    expect(() =>
      validateSchedulingExtractionResult({
        ...base,
        entities: {
          ...base.entities,
          requestedTime: {
            rawMention: '25:00',
            normalizedTime24h: '25:00',
            status: 'PRESENT',
            ambiguityNote: null,
          },
        },
      }),
    ).toThrow();

    // Invalid AppointmentTypeEnum
    expect(() =>
      validateSchedulingExtractionResult({
        ...base,
        entities: {
          ...base.entities,
          serviceType: {
            rawMention: 'massage',
            normalizedType: 'MASSAGE',
            status: 'UNRECOGNIZED',
            ambiguityNote: null,
          },
        },
      }),
    ).toThrow();

    // Unsupported schemaVersion
    expect(() =>
      validateSchedulingExtractionResult({
        ...base,
        metadata: {
          ...base.metadata,
          schemaVersion: 2,
        },
      }),
    ).toThrow();
  });

  it('rejects any prohibited identity, authorization, or canonical ID field anywhere in extraction output', () => {
    const base = createEmptySchedulingExtractionResult('CANCEL_APPOINTMENT');

    for (const prohibitedField of PROHIBITED_EXTRACTION_FIELDS) {
      expect(() =>
        validateSchedulingExtractionResult({
          ...base,
          [prohibitedField]: 'injected-value',
        }),
      ).toThrow(/prohibited identity or canonical ID field/i);

      expect(() =>
        validateSchedulingExtractionResult({
          ...base,
          entities: {
            ...base.entities,
            [prohibitedField]: 'injected-nested',
          },
        }),
      ).toThrow(/prohibited identity or canonical ID field/i);
    }
  });
});
