import { AppointmentTypeEnum } from '@kinergy-platform/core';
import { z } from 'zod';
import {
  EXTRACTION_FIELD_STATUSES,
  EXTRACTION_OVERALL_STATUSES,
  PROHIBITED_EXTRACTION_FIELDS,
  ProhibitedExtractionFieldException,
  SCHEDULING_EXTRACTION_SCHEMA_VERSION,
  SCHEDULING_EXTRACTION_TOOL_DEFINITION,
  SCHEDULING_INTENTS,
  SCHEDULING_INTENT_DEFINITIONS,
  SCHEDULING_MISSING_INFO_CODES,
  SchedulingExtractionException,
  SchedulingExtractionResult,
  SemanticExtractionValidationException,
  buildSchedulingExtractionMessages,
  createEmptySchedulingExtractionResult,
  deriveSchedulingExtractionMetadataStatus,
  normalizeSchedulingExtractionCandidate,
  schedulingExtractionResultSchema,
  toUntrustedSchedulingExtraction,
  validateSchedulingExtractionResult,
  validateSchedulingExtractionSemantics,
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

    // Empty string when status is PRESENT must be rejected (not normalized to null)
    expect(() =>
      validateSchedulingExtractionResult({
        ...base,
        entities: {
          ...base.entities,
          beneficiary: { ...base.entities.beneficiary, status: 'PRESENT', rawMention: '' },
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
      ).toThrow(ProhibitedExtractionFieldException);

      expect(() =>
        validateSchedulingExtractionResult({
          ...base,
          entities: {
            ...base.entities,
            [prohibitedField]: 'injected-nested',
          },
        }),
      ).toThrow(ProhibitedExtractionFieldException);
    }
  });

  describe('ProhibitedExtractionFieldException (R5.6.2-R6.1 Task 1.1)', () => {
    it('extends SchedulingExtractionException, preserves external error code, and omits candidate values', () => {
      const secretCandidateValue = 'secret-tenant-xyz-999';
      let caught: unknown;
      try {
        validateSchedulingExtractionResult({
          ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT'),
          entities: {
            ...createEmptySchedulingExtractionResult('CREATE_APPOINTMENT').entities,
            beneficiary: {
              rawMention: null,
              normalizedName: null,
              status: 'ABSENT',
              ambiguityNote: null,
              clientId: secretCandidateValue,
            },
          },
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(SchedulingExtractionException);
      expect(caught).toBeInstanceOf(ProhibitedExtractionFieldException);
      const typed = caught as ProhibitedExtractionFieldException;
      expect(typed.code).toBe('EXTRACTION_SCHEMA_VALIDATION_FAILED');
      expect(typed.field).toBe('clientId');
      expect(typed.path).toBe('root.entities.beneficiary');
      expect(typed.message).not.toContain(secretCandidateValue);
    });

    it('rejects tenantId, clientId, and appointmentId at arbitrary nesting depth before normalization', () => {
      const base = createEmptySchedulingExtractionResult('CANCEL_APPOINTMENT');
      const withProhibitedAndEmpty = {
        ...base,
        intentClassification: {
          ...base.intentClassification,
          ambiguityReason: '',
        },
        metadata: {
          ...base.metadata,
          sourceEvidence: [
            { field: 'appointmentReference', excerpt: 'my session', appointmentId: 'appt-1' },
          ],
        },
      };

      expect(() => validateSchedulingExtractionResult(withProhibitedAndEmpty)).toThrow(
        ProhibitedExtractionFieldException,
      );
      expect(() => validateSchedulingExtractionResult({ ...base, tenantId: 't-1' })).toThrow(
        ProhibitedExtractionFieldException,
      );
      expect(() => validateSchedulingExtractionResult({ ...base, clientId: 'c-1' })).toThrow(
        ProhibitedExtractionFieldException,
      );
    });
  });

  describe('normalizeSchedulingExtractionCandidate (R5.6.2-R6.1 Task 1.2)', () => {
    it('normalizes empty and whitespace-only strings to null only for allowlisted status/property pairs without mutating input', () => {
      const raw = {
        intentClassification: {
          intent: 'CREATE_APPOINTMENT',
          isClear: false,
          ambiguityReason: '   ',
        },
        entities: {
          beneficiary: {
            rawMention: '',
            normalizedName: '  ',
            status: 'ABSENT',
            ambiguityNote: '',
          },
          assignedProfessional: {
            rawMention: '  ',
            normalizedName: '',
            status: 'ABSENT',
            ambiguityNote: '   ',
          },
          requestedDate: {
            rawMention: 'mañana',
            normalizedIsoDate: '',
            status: 'AMBIGUOUS',
            ambiguityNote: '  ',
          },
          requestedTime: {
            rawMention: 'en la tarde',
            normalizedTime24h: '   ',
            status: 'UNRECOGNIZED',
            ambiguityNote: '',
          },
          appointmentReference: {
            rawDescription: '  ',
            status: 'ABSENT',
            ambiguityNote: '',
          },
          serviceType: {
            rawMention: 'kine',
            normalizedType: '',
            status: 'AMBIGUOUS',
            ambiguityNote: ' ',
          },
          reason: {
            rawMention: '   ',
            status: 'ABSENT',
          },
        },
        metadata: {
          schemaVersion: 1,
          status: 'AMBIGUOUS',
          missingFields: [],
          ambiguousFields: ['AMBIGUOUS_DATE'],
          unrecognizedValues: [],
          sourceEvidence: [{ field: 'requestedDate', excerpt: 'mañana' }],
        },
      };
      const snapshot = JSON.parse(JSON.stringify(raw)) as unknown;

      const validated = validateSchedulingExtractionResult(raw);

      expect(raw).toEqual(snapshot);
      expect(validated.intentClassification.ambiguityReason).toBeNull();
      expect(validated.entities.beneficiary).toEqual({
        rawMention: null,
        normalizedName: null,
        status: 'ABSENT',
        ambiguityNote: null,
      });
      expect(validated.entities.assignedProfessional).toEqual({
        rawMention: null,
        normalizedName: null,
        status: 'ABSENT',
        ambiguityNote: null,
      });
      expect(validated.entities.requestedDate).toEqual({
        rawMention: 'mañana',
        normalizedIsoDate: null,
        status: 'AMBIGUOUS',
        ambiguityNote: null,
      });
      expect(validated.entities.requestedTime).toEqual({
        rawMention: 'en la tarde',
        normalizedTime24h: null,
        status: 'UNRECOGNIZED',
        ambiguityNote: null,
      });
      expect(validated.entities.appointmentReference).toEqual({
        rawDescription: null,
        status: 'ABSENT',
        ambiguityNote: null,
      });
      expect(validated.entities.serviceType).toEqual({
        rawMention: 'kine',
        normalizedType: null,
        status: 'AMBIGUOUS',
        ambiguityNote: null,
      });
      expect(validated.entities.reason).toEqual({
        rawMention: null,
        status: 'ABSENT',
      });
    });

    it('never normalizes PRESENT/AMBIGUOUS/UNRECOGNIZED raw mentions, evidence strings, unknown fields, invalid dates/times, or malformed nested objects', () => {
      const base = createEmptySchedulingExtractionResult('CREATE_APPOINTMENT');

      // PRESENT with empty rawMention must NOT become null (must be rejected)
      expect(() =>
        validateSchedulingExtractionResult({
          ...base,
          entities: {
            ...base.entities,
            beneficiary: {
              rawMention: '',
              normalizedName: 'Carlos',
              status: 'PRESENT',
              ambiguityNote: null,
            },
          },
        }),
      ).toThrow();

      // AMBIGUOUS/UNRECOGNIZED rawMention must NOT become null
      const ambigNormalized = normalizeSchedulingExtractionCandidate({
        ...base,
        entities: {
          ...base.entities,
          beneficiary: {
            rawMention: '   ',
            normalizedName: null,
            status: 'AMBIGUOUS',
            ambiguityNote: null,
          },
        },
      }) as SchedulingExtractionResult;
      expect(ambigNormalized.entities.beneficiary.rawMention).toBe('   ');

      // Required evidence strings remain untouched and fail Zod when blank
      expect(() =>
        validateSchedulingExtractionResult({
          ...base,
          metadata: {
            ...base.metadata,
            sourceEvidence: [{ field: 'beneficiary', excerpt: '   ' }],
          },
        }),
      ).toThrow();

      // Unknown fields remain untouched and are rejected by strict Zod schema
      expect(() =>
        validateSchedulingExtractionResult({
          ...base,
          extraModelField: 'should-fail-strict',
        }),
      ).toThrow();

      // Invalid non-empty date/time values are not changed and fail Zod
      expect(() =>
        validateSchedulingExtractionResult({
          ...base,
          entities: {
            ...base.entities,
            requestedDate: {
              rawMention: 'tomorrow',
              normalizedIsoDate: 'tomorrow',
              status: 'AMBIGUOUS',
              ambiguityNote: null,
            },
          },
        }),
      ).toThrow();

      // Malformed nested entity and missing objects are not repaired
      expect(normalizeSchedulingExtractionCandidate({ entities: { beneficiary: 'bad' } })).toEqual({
        entities: { beneficiary: 'bad' },
      });
      expect(() =>
        validateSchedulingExtractionResult({ entities: { beneficiary: 'bad' } }),
      ).toThrow();
    });
  });

  describe('validateSchedulingExtractionSemantics (R5.6.2-R6.1 Task 1.3)', () => {
    const entityCases: ReadonlyArray<{
      name: keyof SchedulingExtractionResult['entities'];
      rawKey: 'rawMention' | 'rawDescription';
      normalizedKey?: string;
      sampleNormalized?: unknown;
      hasAmbiguityNote: boolean;
    }> = [
      {
        name: 'beneficiary',
        rawKey: 'rawMention',
        normalizedKey: 'normalizedName',
        sampleNormalized: 'Carlos',
        hasAmbiguityNote: true,
      },
      {
        name: 'assignedProfessional',
        rawKey: 'rawMention',
        normalizedKey: 'normalizedName',
        sampleNormalized: 'Therapist Demo',
        hasAmbiguityNote: true,
      },
      {
        name: 'requestedDate',
        rawKey: 'rawMention',
        normalizedKey: 'normalizedIsoDate',
        sampleNormalized: '2026-12-29',
        hasAmbiguityNote: true,
      },
      {
        name: 'requestedTime',
        rawKey: 'rawMention',
        normalizedKey: 'normalizedTime24h',
        sampleNormalized: '10:00',
        hasAmbiguityNote: true,
      },
      {
        name: 'appointmentReference',
        rawKey: 'rawDescription',
        hasAmbiguityNote: true,
      },
      {
        name: 'serviceType',
        rawKey: 'rawMention',
        normalizedKey: 'normalizedType',
        sampleNormalized: AppointmentTypeEnum.EVALUATION,
        hasAmbiguityNote: true,
      },
      {
        name: 'reason',
        rawKey: 'rawMention',
        hasAmbiguityNote: false,
      },
    ];

    it.each(entityCases)(
      'enforces ABSENT, PRESENT, AMBIGUOUS, and UNRECOGNIZED semantics for $name',
      ({ name, rawKey, normalizedKey, sampleNormalized, hasAmbiguityNote }) => {
        const makeResult = (patch: Record<string, unknown>): SchedulingExtractionResult => {
          const base = createEmptySchedulingExtractionResult('CREATE_APPOINTMENT');
          return {
            ...base,
            entities: {
              ...base.entities,
              [name]: {
                ...base.entities[name],
                ...patch,
              },
            },
          };
        };

        // Valid ABSENT
        expect(() =>
          validateSchedulingExtractionSemantics(makeResult({ status: 'ABSENT' })),
        ).not.toThrow();

        // Invalid ABSENT with retained raw value -> SemanticExtractionValidationException
        let absentCaught: unknown;
        try {
          validateSchedulingExtractionSemantics(
            makeResult({ status: 'ABSENT', [rawKey]: 'some text' }),
          );
        } catch (err) {
          absentCaught = err;
        }
        expect(absentCaught).toBeInstanceOf(SchedulingExtractionException);
        expect(absentCaught).toBeInstanceOf(SemanticExtractionValidationException);
        expect(absentCaught).toMatchObject({
          code: 'EXTRACTION_SCHEMA_VALIDATION_FAILED',
          path: `entities.${name}`,
          semanticCode: 'ABSENT_WITH_NON_NULL_RAW_VALUE',
        });

        // Invalid ABSENT with ambiguityNote (non-allowlisted semantic error)
        if (hasAmbiguityNote) {
          let noteCaught: unknown;
          try {
            validateSchedulingExtractionSemantics(
              makeResult({ status: 'ABSENT', ambiguityNote: 'note' }),
            );
          } catch (err) {
            noteCaught = err;
          }
          expect(noteCaught).toBeInstanceOf(SchedulingExtractionException);
          expect(noteCaught).not.toBeInstanceOf(SemanticExtractionValidationException);

          // Combined ABSENT: non-null rawValue + non-null ambiguityNote -> non-retryable
          let combinedNoteCaught: unknown;
          try {
            validateSchedulingExtractionSemantics(
              makeResult({ status: 'ABSENT', [rawKey]: 'some text', ambiguityNote: 'note' }),
            );
          } catch (err) {
            combinedNoteCaught = err;
          }
          expect(combinedNoteCaught).toBeInstanceOf(SchedulingExtractionException);
          expect(combinedNoteCaught).not.toBeInstanceOf(SemanticExtractionValidationException);
        }

        if (normalizedKey) {
          // Invalid ABSENT with null rawValue + non-null normalizedValue -> non-retryable
          let normOnlyCaught: unknown;
          try {
            validateSchedulingExtractionSemantics(
              makeResult({ status: 'ABSENT', [normalizedKey]: sampleNormalized }),
            );
          } catch (err) {
            normOnlyCaught = err;
          }
          expect(normOnlyCaught).toBeInstanceOf(SchedulingExtractionException);
          expect(normOnlyCaught).not.toBeInstanceOf(SemanticExtractionValidationException);

          // Combined ABSENT: non-null rawValue + non-null normalizedValue -> non-retryable
          let combinedNormCaught: unknown;
          try {
            validateSchedulingExtractionSemantics(
              makeResult({
                status: 'ABSENT',
                [rawKey]: 'some text',
                [normalizedKey]: sampleNormalized,
              }),
            );
          } catch (err) {
            combinedNormCaught = err;
          }
          expect(combinedNormCaught).toBeInstanceOf(SchedulingExtractionException);
          expect(combinedNormCaught).not.toBeInstanceOf(SemanticExtractionValidationException);

          if (hasAmbiguityNote) {
            // Combined ABSENT: non-null rawValue + non-null normalizedValue + non-null ambiguityNote -> non-retryable
            let allThreeCaught: unknown;
            try {
              validateSchedulingExtractionSemantics(
                makeResult({
                  status: 'ABSENT',
                  [rawKey]: 'some text',
                  [normalizedKey]: sampleNormalized,
                  ambiguityNote: 'note',
                }),
              );
            } catch (err) {
              allThreeCaught = err;
            }
            expect(allThreeCaught).toBeInstanceOf(SchedulingExtractionException);
            expect(allThreeCaught).not.toBeInstanceOf(SemanticExtractionValidationException);
          }
        }

        // Valid PRESENT (with unresolved normalized value)
        expect(() =>
          validateSchedulingExtractionSemantics(
            makeResult({ status: 'PRESENT', [rawKey]: 'mention' }),
          ),
        ).not.toThrow();

        // Invalid PRESENT with null raw value
        expect(() =>
          validateSchedulingExtractionSemantics(
            makeResult({
              status: 'PRESENT',
              [rawKey]: null,
              ...(normalizedKey ? { [normalizedKey]: sampleNormalized } : {}),
            }),
          ),
        ).toThrow(SchedulingExtractionException);

        // Valid AMBIGUOUS (with null normalized value)
        expect(() =>
          validateSchedulingExtractionSemantics(
            makeResult({
              status: 'AMBIGUOUS',
              [rawKey]: 'ambiguous mention',
              ...(hasAmbiguityNote ? { ambiguityNote: 'multiple matches' } : {}),
            }),
          ),
        ).not.toThrow();

        // Invalid AMBIGUOUS with null raw value
        expect(() =>
          validateSchedulingExtractionSemantics(
            makeResult({ status: 'AMBIGUOUS', [rawKey]: null }),
          ),
        ).toThrow(SchedulingExtractionException);

        // Valid UNRECOGNIZED
        expect(() =>
          validateSchedulingExtractionSemantics(
            makeResult({ status: 'UNRECOGNIZED', [rawKey]: 'unknown phrase' }),
          ),
        ).not.toThrow();

        // Invalid UNRECOGNIZED with null raw value
        expect(() =>
          validateSchedulingExtractionSemantics(
            makeResult({ status: 'UNRECOGNIZED', [rawKey]: null }),
          ),
        ).toThrow(SchedulingExtractionException);

        // Invalid UNRECOGNIZED with non-null normalized value
        if (normalizedKey) {
          expect(() =>
            validateSchedulingExtractionSemantics(
              makeResult({
                status: 'UNRECOGNIZED',
                [rawKey]: 'unknown phrase',
                [normalizedKey]: sampleNormalized,
              }),
            ),
          ).toThrow(SchedulingExtractionException);
        }
      },
    );

    it('accepts UNKNOWN intent with isClear === false and null or non-null ambiguityReason', () => {
      const base = createEmptySchedulingExtractionResult('UNKNOWN');
      expect(() => validateSchedulingExtractionResult(base)).not.toThrow();
      expect(() =>
        validateSchedulingExtractionResult({
          ...base,
          intentClassification: {
            intent: 'UNKNOWN',
            isClear: false,
            ambiguityReason: 'Request does not specify a scheduling action.',
          },
        }),
      ).not.toThrow();
    });

    it('executes pipeline in order: raw prohibited check -> normalization -> Zod -> semantic validation', () => {
      const parseSpy = jest.spyOn(schedulingExtractionResultSchema, 'parse');
      const base = createEmptySchedulingExtractionResult('CREATE_APPOINTMENT');

      // 1. Semantic contradiction still reaches Zod and is rejected after Zod parsing
      expect(() =>
        validateSchedulingExtractionResult({
          ...base,
          entities: {
            ...base.entities,
            beneficiary: {
              rawMention: null,
              normalizedName: null,
              status: 'PRESENT',
              ambiguityNote: null,
            },
          },
        }),
      ).toThrow(SchedulingExtractionException);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      // 2. Valid candidate with allowed empty string is normalized before Zod and returned
      const normalizedOut = validateSchedulingExtractionResult({
        ...base,
        intentClassification: {
          ...base.intentClassification,
          ambiguityReason: '  ',
        },
      });
      expect(normalizedOut.intentClassification.ambiguityReason).toBeNull();
      expect(parseSpy).toHaveBeenCalledTimes(2);

      parseSpy.mockRestore();
    });
  });

  describe('JSON Schema / Zod 9-Dimension Parity & Prompt Alignment (R5.6.2-R6.1 Task 2)', () => {
    type JsonSchemaNode = Record<string, unknown>;

    const assertRecursiveParity = (
      zodNode: z.ZodTypeAny,
      jsonNode: JsonSchemaNode,
      path: string,
    ): void => {
      if (zodNode instanceof z.ZodReadonly) {
        assertRecursiveParity(zodNode.unwrap(), jsonNode, path);
        return;
      }

      if (zodNode instanceof z.ZodObject) {
        expect({ path, type: jsonNode['type'] }).toEqual({ path, type: 'object' });
        expect({ path, additionalProperties: jsonNode['additionalProperties'] }).toEqual({
          path,
          additionalProperties: false,
        });

        const shape = zodNode.shape as Record<string, z.ZodTypeAny>;
        const zodKeys = Object.keys(shape).sort();
        const jsonProps = (jsonNode['properties'] ?? {}) as Record<string, JsonSchemaNode>;
        const jsonKeys = Object.keys(jsonProps).sort();
        expect({ path, keys: jsonKeys }).toEqual({ path, keys: zodKeys });

        const expectedRequired = zodKeys
          .filter((key) => !(shape[key] instanceof z.ZodOptional))
          .sort();
        const actualRequired = [...((jsonNode['required'] as string[]) ?? [])].sort();
        expect({ path, required: actualRequired }).toEqual({ path, required: expectedRequired });

        for (const key of zodKeys) {
          assertRecursiveParity(shape[key]!, jsonProps[key]!, `${path}.${key}`);
        }
        return;
      }

      if (zodNode instanceof z.ZodArray) {
        expect({ path, type: jsonNode['type'] }).toEqual({ path, type: 'array' });
        expect(jsonNode['items']).toBeDefined();
        assertRecursiveParity(zodNode.element, jsonNode['items'] as JsonSchemaNode, `${path}[]`);
        return;
      }

      if (zodNode instanceof z.ZodOptional) {
        assertRecursiveParity(zodNode.unwrap(), jsonNode, path);
        return;
      }

      if (zodNode instanceof z.ZodNullable) {
        const inner = zodNode.unwrap();
        if (inner instanceof z.ZodEnum) {
          expect({ path, type: jsonNode['type'] }).toEqual({ path, type: ['string', 'null'] });
          const expectedEnum = [...(inner._def.values as readonly string[]), null].sort();
          const actualEnum = [...((jsonNode['enum'] as Array<string | null>) ?? [])].sort();
          expect({ path, enum: actualEnum }).toEqual({ path, enum: expectedEnum });
          return;
        }
        if (inner instanceof z.ZodString) {
          expect({ path, type: jsonNode['type'] }).toEqual({ path, type: ['string', 'null'] });
          const hasMinOne = inner._def.checks.some(
            (check) => check.kind === 'min' && check.value === 1,
          );
          if (hasMinOne) {
            expect({ path, minLength: jsonNode['minLength'] }).toEqual({ path, minLength: 1 });
          }
          const regexCheck = inner._def.checks.find((check) => check.kind === 'regex');
          if (regexCheck && regexCheck.kind === 'regex') {
            expect({ path, pattern: jsonNode['pattern'] }).toEqual({
              path,
              pattern: regexCheck.regex.source,
            });
          }
          return;
        }
        if (inner instanceof z.ZodNativeEnum) {
          expect({ path, type: jsonNode['type'] }).toEqual({ path, type: ['string', 'null'] });
          const expectedEnum = [
            ...Object.values(inner._def.values as Record<string, string>),
            null,
          ].sort();
          const actualEnum = [...((jsonNode['enum'] as Array<string | null>) ?? [])].sort();
          expect({ path, enum: actualEnum }).toEqual({ path, enum: expectedEnum });
          return;
        }
      }

      if (zodNode instanceof z.ZodString) {
        expect({ path, type: jsonNode['type'] }).toEqual({ path, type: 'string' });
        const hasMinOne = zodNode._def.checks.some(
          (check) => check.kind === 'min' && check.value === 1,
        );
        if (hasMinOne) {
          expect({ path, minLength: jsonNode['minLength'] }).toEqual({ path, minLength: 1 });
        }
        return;
      }

      if (zodNode instanceof z.ZodBoolean) {
        expect({ path, type: jsonNode['type'] }).toEqual({ path, type: 'boolean' });
        return;
      }

      if (zodNode instanceof z.ZodEnum) {
        expect({ path, type: jsonNode['type'] }).toEqual({ path, type: 'string' });
        const expectedEnum = [...(zodNode._def.values as readonly string[])].sort();
        const actualEnum = [...((jsonNode['enum'] as string[]) ?? [])].sort();
        expect({ path, enum: actualEnum }).toEqual({ path, enum: expectedEnum });
        return;
      }

      if (zodNode instanceof z.ZodLiteral) {
        expect({ path, type: jsonNode['type'], enum: jsonNode['enum'] }).toEqual({
          path,
          type: 'integer',
          enum: [zodNode._def.value],
        });
        return;
      }

      throw new Error(`Unhandled Zod node type at ${path}`);
    };

    it('maintains recursive 9-dimension structural parity between Zod and SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters', () => {
      const jsonRoot = SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters as JsonSchemaNode;
      assertRecursiveParity(schedulingExtractionResultSchema, jsonRoot, 'root');

      // Explicit targeted checks for key constraints
      const entitiesProps = (jsonRoot['properties'] as Record<string, JsonSchemaNode>)['entities']![
        'properties'
      ] as Record<string, JsonSchemaNode>;
      const requestedDateProps = entitiesProps['requestedDate']!['properties'] as Record<
        string,
        JsonSchemaNode
      >;
      const requestedTimeProps = entitiesProps['requestedTime']!['properties'] as Record<
        string,
        JsonSchemaNode
      >;
      const metadataProps = (jsonRoot['properties'] as Record<string, JsonSchemaNode>)['metadata']![
        'properties'
      ] as Record<string, JsonSchemaNode>;

      expect(requestedDateProps['normalizedIsoDate']).toEqual({
        type: ['string', 'null'],
        pattern: '^\\d{4}-\\d{2}-\\d{2}$',
      });
      expect(requestedTimeProps['normalizedTime24h']).toEqual({
        type: ['string', 'null'],
        pattern: '^([01]\\d|2[0-3]):[0-5]\\d$',
      });
      expect(metadataProps['schemaVersion']).toEqual({
        type: 'integer',
        enum: [SCHEDULING_EXTRACTION_SCHEMA_VERSION],
      });

      // Enum checks independent of ordering
      const intentProps = (jsonRoot['properties'] as Record<string, JsonSchemaNode>)[
        'intentClassification'
      ]!['properties'] as Record<string, JsonSchemaNode>;
      expect((intentProps['intent']!['enum'] as string[]).slice().sort()).toEqual(
        [...SCHEDULING_INTENTS].sort(),
      );
      expect((metadataProps['status']!['enum'] as string[]).slice().sort()).toEqual(
        [...EXTRACTION_OVERALL_STATUSES].sort(),
      );
      expect(
        (((metadataProps['missingFields']!['items'] as JsonSchemaNode)['enum'] as string[]) ?? [])
          .slice()
          .sort(),
      ).toEqual([...SCHEDULING_MISSING_INFO_CODES].sort());
      expect(
        (((metadataProps['ambiguousFields']!['items'] as JsonSchemaNode)['enum'] as string[]) ?? [])
          .slice()
          .sort(),
      ).toEqual([...SCHEDULING_MISSING_INFO_CODES].sort());
      expect(
        (
          (entitiesProps['beneficiary']!['properties'] as Record<string, JsonSchemaNode>)[
            'status'
          ]!['enum'] as string[]
        )
          .slice()
          .sort(),
      ).toEqual([...EXTRACTION_FIELD_STATUSES].sort());
    });

    it('aligns buildSchedulingExtractionMessages() with JSON-schema format mode without tool-call instructions', () => {
      const messages = buildSchedulingExtractionMessages({
        currentMessage: 'Quiero agendar una cita para Joan Peterson el 2026-12-29',
        referenceDateIso: '2026-12-22',
      });

      const systemContent = messages[0]?.content ?? '';
      expect(systemContent).toContain('return ONLY a single valid JSON object');
      expect(systemContent).toContain('no Markdown fences, no explanatory prose');
      expect(systemContent).toContain(
        `Schema version MUST be ${SCHEDULING_EXTRACTION_SCHEMA_VERSION}`,
      );
      expect(systemContent).not.toContain('record_scheduling_extraction');
      expect(systemContent).not.toContain('Call `');
      expect(systemContent).toContain('NEVER invent, guess, or fabricate missing values');
      expect(systemContent).toContain('PRESENT:');
      expect(systemContent).toContain('ABSENT:');
      expect(systemContent).toContain('AMBIGUOUS:');
      expect(systemContent).toContain('UNRECOGNIZED:');
      expect(systemContent).toContain(
        'beneficiary, assignedProfessional, requestedDate, requestedTime, appointmentReference, serviceType, reason',
      );
      expect(systemContent).toContain('NEVER combine ABSENT with a non-null raw mention');
      expect(systemContent).toContain('Metadata Status Rules (business-information completeness');
      expect(systemContent).toContain('1. UNSUPPORTED:');
      expect(systemContent).toContain('2. AMBIGUOUS:');
      expect(systemContent).toContain('3. INCOMPLETE:');
      expect(systemContent).toContain('4. COMPLETE:');
      expect(systemContent).toContain('5. FAILED:');
      expect(systemContent).toContain(
        'Missing optionalSignals do NOT make an extraction INCOMPLETE',
      );
      expect(systemContent).toContain('NEVER use COMPLETE merely because JSON extraction finished');
      for (const intent of SCHEDULING_INTENTS) {
        const def = SCHEDULING_INTENT_DEFINITIONS[intent];
        const expectedRequired =
          def.requiredSignals.length > 0 ? def.requiredSignals.join(', ') : '(none)';
        expect(systemContent).toContain(`- ${intent}: required=[${expectedRequired}]`);
      }
      expect(systemContent).toContain('CHECK_AVAILABILITY');
      expect(systemContent).toContain('CREATE_APPOINTMENT');
    });
  });

  describe('deriveSchedulingExtractionMetadataStatus (R5.6.2-R6.1 T4.4.5)', () => {
    const makePresentEntity = (name: keyof SchedulingExtractionResult['entities']) => {
      switch (name) {
        case 'beneficiary':
        case 'assignedProfessional':
          return {
            rawMention: 'Nombre',
            normalizedName: 'Nombre',
            status: 'PRESENT' as const,
            ambiguityNote: null,
          };
        case 'requestedDate':
          return {
            rawMention: '2026-12-29',
            normalizedIsoDate: '2026-12-29',
            status: 'PRESENT' as const,
            ambiguityNote: null,
          };
        case 'requestedTime':
          return {
            rawMention: '10:00',
            normalizedTime24h: '10:00',
            status: 'PRESENT' as const,
            ambiguityNote: null,
          };
        case 'appointmentReference':
          return {
            rawDescription: 'mi cita',
            status: 'PRESENT' as const,
            ambiguityNote: null,
          };
        case 'serviceType':
          return {
            rawMention: 'tratamiento',
            normalizedType: AppointmentTypeEnum.TREATMENT,
            status: 'PRESENT' as const,
            ambiguityNote: null,
          };
        case 'reason':
          return {
            rawMention: 'dolor',
            status: 'PRESENT' as const,
          };
        case 'professionalPreference':
          return {
            mode: 'SPECIFIC_PROFESSIONAL' as const,
            requestedRole: null,
            rawMention: 'Nombre',
            ambiguityNote: null,
          };
      }
    };

    const makeCompleteForIntent = (
      intent: Exclude<(typeof SCHEDULING_INTENTS)[number], 'UNKNOWN'>,
    ): SchedulingExtractionResult => {
      const base = createEmptySchedulingExtractionResult(intent);
      const def = SCHEDULING_INTENT_DEFINITIONS[intent];
      const entities = { ...base.entities } as Record<string, unknown>;
      for (const req of def.requiredSignals) {
        entities[req] = makePresentEntity(req as keyof SchedulingExtractionResult['entities']);
      }
      return {
        ...base,
        intentClassification: { intent, isClear: true, ambiguityReason: null },
        entities: entities as unknown as SchedulingExtractionResult['entities'],
      };
    };

    it('derives COMPLETE when all requiredSignals are PRESENT and INCOMPLETE when any requiredSignal is ABSENT across all supported intents (A)', () => {
      for (const intent of SCHEDULING_INTENTS) {
        if (intent === 'UNKNOWN') {
          const unknownEmpty = createEmptySchedulingExtractionResult('UNKNOWN');
          expect(unknownEmpty.metadata.status).toBe('UNSUPPORTED');
          expect(deriveSchedulingExtractionMetadataStatus(unknownEmpty)).toBe('UNSUPPORTED');
          continue;
        }

        const emptySupported = createEmptySchedulingExtractionResult(intent);
        expect(emptySupported.metadata.status).toBe('INCOMPLETE');
        expect(
          deriveSchedulingExtractionMetadataStatus({
            ...emptySupported,
            intentClassification: { intent, isClear: true, ambiguityReason: null },
          }),
        ).toBe('INCOMPLETE');

        const complete = makeCompleteForIntent(intent);
        expect(deriveSchedulingExtractionMetadataStatus(complete)).toBe('COMPLETE');
      }
    });

    it('covers all 9 completeness and precedence cases (B)', () => {
      const baseComplete = makeCompleteForIntent('CREATE_APPOINTMENT');

      // 1. All required signals PRESENT -> COMPLETE
      expect(deriveSchedulingExtractionMetadataStatus(baseComplete)).toBe('COMPLETE');

      // 2. One required signal ABSENT -> INCOMPLETE
      expect(
        deriveSchedulingExtractionMetadataStatus({
          ...baseComplete,
          entities: {
            ...baseComplete.entities,
            requestedTime: {
              rawMention: null,
              normalizedTime24h: null,
              status: 'ABSENT',
              ambiguityNote: null,
            },
          },
        }),
      ).toBe('INCOMPLETE');

      // 3. One required signal UNRECOGNIZED -> INCOMPLETE
      expect(
        deriveSchedulingExtractionMetadataStatus({
          ...baseComplete,
          entities: {
            ...baseComplete.entities,
            requestedDate: {
              rawMention: 'algún día',
              normalizedIsoDate: null,
              status: 'UNRECOGNIZED',
              ambiguityNote: null,
            },
          },
        }),
      ).toBe('INCOMPLETE');

      // 4. Optional signal ABSENT -> COMPLETE
      expect(baseComplete.entities.serviceType.status).toBe('ABSENT');
      expect(deriveSchedulingExtractionMetadataStatus(baseComplete)).toBe('COMPLETE');

      // 5. Optional signal UNRECOGNIZED -> COMPLETE
      expect(
        deriveSchedulingExtractionMetadataStatus({
          ...baseComplete,
          entities: {
            ...baseComplete.entities,
            serviceType: {
              rawMention: 'masaje especial',
              normalizedType: null,
              status: 'UNRECOGNIZED',
              ambiguityNote: null,
            },
          },
        }),
      ).toBe('COMPLETE');

      // 6. Required signal AMBIGUOUS -> AMBIGUOUS
      expect(
        deriveSchedulingExtractionMetadataStatus({
          ...baseComplete,
          entities: {
            ...baseComplete.entities,
            beneficiary: {
              rawMention: 'Carlos',
              normalizedName: null,
              status: 'AMBIGUOUS',
              ambiguityNote: 'Multiple matches',
            },
          },
        }),
      ).toBe('AMBIGUOUS');

      // 7. Optional signal AMBIGUOUS -> AMBIGUOUS
      expect(
        deriveSchedulingExtractionMetadataStatus({
          ...baseComplete,
          entities: {
            ...baseComplete.entities,
            serviceType: {
              rawMention: 'sesión',
              normalizedType: null,
              status: 'AMBIGUOUS',
              ambiguityNote: 'Evaluation or treatment?',
            },
          },
        }),
      ).toBe('AMBIGUOUS');

      // 8. isClear === false -> AMBIGUOUS
      expect(
        deriveSchedulingExtractionMetadataStatus({
          ...baseComplete,
          intentClassification: {
            intent: 'CREATE_APPOINTMENT',
            isClear: false,
            ambiguityReason: 'Unclear intent',
          },
        }),
      ).toBe('AMBIGUOUS');

      // 9. UNKNOWN intent -> UNSUPPORTED
      expect(
        deriveSchedulingExtractionMetadataStatus(createEmptySchedulingExtractionResult('UNKNOWN')),
      ).toBe('UNSUPPORTED');
    });

    it('overrides contradictory model-provided metadata.status deterministically without altering other metadata (C)', () => {
      const incompleteCreate = createEmptySchedulingExtractionResult('CREATE_APPOINTMENT');
      const withModelComplete = {
        ...incompleteCreate,
        intentClassification: {
          intent: 'CREATE_APPOINTMENT' as const,
          isClear: true,
          ambiguityReason: null,
        },
        entities: {
          ...incompleteCreate.entities,
          beneficiary: makePresentEntity('beneficiary'),
          requestedDate: makePresentEntity('requestedDate'),
        },
        metadata: {
          ...incompleteCreate.metadata,
          status: 'COMPLETE' as const,
          missingFields: ['MISSING_PROFESSIONAL', 'MISSING_TIME'] as const,
        },
      };

      const res1 = validateSchedulingExtractionResult(withModelComplete);
      expect(res1.metadata.status).toBe('INCOMPLETE');
      expect(res1.metadata.missingFields).toEqual(['MISSING_PROFESSIONAL', 'MISSING_TIME']);

      const completeCreate = makeCompleteForIntent('CREATE_APPOINTMENT');
      const res2 = validateSchedulingExtractionResult({
        ...completeCreate,
        metadata: { ...completeCreate.metadata, status: 'INCOMPLETE' as const },
      });
      expect(res2.metadata.status).toBe('COMPLETE');

      const res3 = validateSchedulingExtractionResult({
        ...completeCreate,
        intentClassification: {
          intent: 'CREATE_APPOINTMENT' as const,
          isClear: false,
          ambiguityReason: 'Ambiguous',
        },
        metadata: { ...completeCreate.metadata, status: 'COMPLETE' as const },
      });
      expect(res3.metadata.status).toBe('AMBIGUOUS');

      const res4 = validateSchedulingExtractionResult({
        ...createEmptySchedulingExtractionResult('UNKNOWN'),
        metadata: {
          ...createEmptySchedulingExtractionResult('UNKNOWN').metadata,
          status: 'AMBIGUOUS' as const,
        },
      });
      expect(res4.metadata.status).toBe('UNSUPPORTED');
    });

    it('preserves prohibited-field, schema, and semantic failure rejection before status derivation (D, E)', () => {
      const base = createEmptySchedulingExtractionResult('CREATE_APPOINTMENT');
      expect(() => validateSchedulingExtractionResult({ ...base, tenantId: 'hijack' })).toThrow(
        ProhibitedExtractionFieldException,
      );
      expect(() => validateSchedulingExtractionResult({ ...base, extraProp: true })).toThrow();
      expect(() =>
        validateSchedulingExtractionResult({
          ...base,
          entities: {
            ...base.entities,
            beneficiary: {
              rawMention: null,
              normalizedName: null,
              status: 'PRESENT',
              ambiguityNote: null,
            },
          },
        }),
      ).toThrow(SchedulingExtractionException);
    });
  });

  describe('professionalPreference extraction contract (AI-OPTIONAL-PRO-02)', () => {
    it('accepts valid SPECIFIC_PROFESSIONAL, ROLE_PREFERENCE, NO_PREFERENCE, and UNSPECIFIED modes', () => {
      const base = createEmptySchedulingExtractionResult('CREATE_APPOINTMENT');

      const rolePref = validateSchedulingExtractionResult({
        ...base,
        intentClassification: {
          intent: 'CREATE_APPOINTMENT',
          isClear: true,
          ambiguityReason: null,
        },
        entities: {
          ...base.entities,
          professionalPreference: {
            mode: 'ROLE_PREFERENCE',
            requestedRole: 'THERAPIST',
            rawMention: 'a therapist',
            ambiguityNote: null,
          },
        },
      });
      expect(rolePref.entities.professionalPreference).toEqual({
        mode: 'ROLE_PREFERENCE',
        requestedRole: 'THERAPIST',
        rawMention: 'a therapist',
        ambiguityNote: null,
      });

      const noPref = validateSchedulingExtractionResult({
        ...base,
        intentClassification: {
          intent: 'CREATE_APPOINTMENT',
          isClear: true,
          ambiguityReason: null,
        },
        entities: {
          ...base.entities,
          professionalPreference: {
            mode: 'NO_PREFERENCE',
            requestedRole: null,
            rawMention: 'anyone available',
            ambiguityNote: null,
          },
        },
      });
      expect(noPref.entities.professionalPreference?.mode).toBe('NO_PREFERENCE');

      const unspecified = validateSchedulingExtractionResult({
        ...base,
        intentClassification: {
          intent: 'CREATE_APPOINTMENT',
          isClear: true,
          ambiguityReason: null,
        },
        entities: {
          ...base.entities,
          professionalPreference: {
            mode: 'UNSPECIFIED',
            requestedRole: null,
            rawMention: null,
            ambiguityNote: null,
          },
        },
      });
      expect(unspecified.entities.professionalPreference?.mode).toBe('UNSPECIFIED');
    });

    it('rejects invalid or semantically inconsistent model-produced preference values', () => {
      const base = createEmptySchedulingExtractionResult('CREATE_APPOINTMENT');

      expect(() =>
        validateSchedulingExtractionResult({
          ...base,
          entities: {
            ...base.entities,
            professionalPreference: {
              mode: 'AUTO_ASSIGN_ANYBODY',
              requestedRole: null,
              rawMention: 'anyone',
              ambiguityNote: null,
            },
          },
        }),
      ).toThrow();

      expect(() =>
        validateSchedulingExtractionResult({
          ...base,
          entities: {
            ...base.entities,
            professionalPreference: {
              mode: 'ROLE_PREFERENCE',
              requestedRole: 'DOCTOR',
              rawMention: 'a doctor',
              ambiguityNote: null,
            },
          },
        }),
      ).toThrow();

      expect(() =>
        validateSchedulingExtractionResult({
          ...base,
          entities: {
            ...base.entities,
            professionalPreference: {
              mode: 'ROLE_PREFERENCE',
              requestedRole: null,
              rawMention: 'a therapist',
              ambiguityNote: null,
            },
          },
        }),
      ).toThrow(SchedulingExtractionException);

      expect(() =>
        validateSchedulingExtractionResult({
          ...base,
          entities: {
            ...base.entities,
            professionalPreference: {
              mode: 'NO_PREFERENCE',
              requestedRole: 'THERAPIST',
              rawMention: 'anyone',
              ambiguityNote: null,
            },
          },
        }),
      ).toThrow(SchedulingExtractionException);
    });
  });
});
