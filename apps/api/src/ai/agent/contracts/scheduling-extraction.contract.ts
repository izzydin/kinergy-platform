import { AppointmentTypeEnum } from '@kinergy-platform/core';
import { z } from 'zod';
import {
  ProhibitedExtractionFieldException,
  SchedulingExtractionException,
  SemanticExtractionValidationException,
} from '../errors/scheduling-extraction.exceptions';
import {
  SCHEDULING_INTENT_DEFINITIONS,
  SchedulingIntent,
  schedulingIntentSchema,
} from './scheduling-intent.taxonomy';

export const SCHEDULING_EXTRACTION_SCHEMA_VERSION = 1 as const;

export const EXTRACTION_FIELD_STATUSES = [
  'PRESENT',
  'ABSENT',
  'AMBIGUOUS',
  'UNRECOGNIZED',
] as const;

export type ExtractionFieldStatus = (typeof EXTRACTION_FIELD_STATUSES)[number];

export const EXTRACTION_OVERALL_STATUSES = [
  'COMPLETE',
  'INCOMPLETE',
  'AMBIGUOUS',
  'UNSUPPORTED',
  'FAILED',
] as const;

export type ExtractionOverallStatus = (typeof EXTRACTION_OVERALL_STATUSES)[number];

export const PROFESSIONAL_PREFERENCE_MODES = [
  'SPECIFIC_PROFESSIONAL',
  'ROLE_PREFERENCE',
  'NO_PREFERENCE',
  'UNSPECIFIED',
] as const;

export type ProfessionalPreferenceMode = (typeof PROFESSIONAL_PREFERENCE_MODES)[number];

export const PROFESSIONAL_PREFERENCE_ROLES = ['THERAPIST', 'TRAINER'] as const;

export type ProfessionalPreferenceRole = (typeof PROFESSIONAL_PREFERENCE_ROLES)[number];

export const SCHEDULING_MISSING_INFO_CODES = [
  'MISSING_BENEFICIARY',
  'AMBIGUOUS_BENEFICIARY',
  'MISSING_PROFESSIONAL',
  'AMBIGUOUS_PROFESSIONAL',
  'MISSING_DATE',
  'AMBIGUOUS_DATE',
  'MISSING_TIME',
  'AMBIGUOUS_TIME',
  'MISSING_APPOINTMENT_REFERENCE',
  'UNCLEAR_OPERATION',
  'UNSUPPORTED_REQUEST',
] as const;

export type SchedulingMissingInfoCode = (typeof SCHEDULING_MISSING_INFO_CODES)[number];

/**
 * Identity, authorization, and canonical database identifier fields that an LLM
 * extraction contract must NEVER populate or override.
 */
export const PROHIBITED_EXTRACTION_FIELDS = [
  'actorId',
  'tenantId',
  'facilityId',
  'roles',
  'permissions',
  'clientId',
  'professionalId',
  'therapistId',
  'appointmentId',
] as const;

/**
 * Mentioned + deterministically normalized entity name (never a canonical Kynergy ID).
 */
export interface MentionedEntityField {
  readonly rawMention: string | null;
  readonly normalizedName: string | null;
  readonly status: ExtractionFieldStatus;
  readonly ambiguityNote: string | null;
}

/**
 * Mentioned + deterministically normalized date field (YYYY-MM-DD).
 */
export interface ExtractedDateField {
  readonly rawMention: string | null;
  readonly normalizedIsoDate: string | null;
  readonly status: ExtractionFieldStatus;
  readonly ambiguityNote: string | null;
}

/**
 * Mentioned + deterministically normalized time field (HH:mm in 24h format).
 */
export interface ExtractedTimeField {
  readonly rawMention: string | null;
  readonly normalizedTime24h: string | null;
  readonly status: ExtractionFieldStatus;
  readonly ambiguityNote: string | null;
}

/**
 * Conversational description of an existing appointment (never a canonical appointmentId).
 */
export interface MentionedAppointmentReferenceField {
  readonly rawDescription: string | null;
  readonly status: ExtractionFieldStatus;
  readonly ambiguityNote: string | null;
}

export interface ExtractedServiceTypeField {
  readonly rawMention: string | null;
  readonly normalizedType: AppointmentTypeEnum | null;
  readonly status: ExtractionFieldStatus;
  readonly ambiguityNote: string | null;
}

export interface ExtractedReasonField {
  readonly rawMention: string | null;
  readonly status: ExtractionFieldStatus;
}

export interface ExtractedProfessionalPreferenceField {
  readonly mode: ProfessionalPreferenceMode;
  readonly requestedRole: ProfessionalPreferenceRole | null;
  readonly rawMention: string | null;
  readonly ambiguityNote: string | null;
}

export interface ExtractedIntentClassification {
  readonly intent: SchedulingIntent;
  readonly isClear: boolean;
  readonly ambiguityReason: string | null;
}

export interface ExtractedSchedulingEntities {
  readonly beneficiary: MentionedEntityField;
  readonly assignedProfessional: MentionedEntityField;
  readonly professionalPreference?: ExtractedProfessionalPreferenceField;
  readonly requestedDate: ExtractedDateField;
  readonly requestedTime: ExtractedTimeField;
  readonly appointmentReference: MentionedAppointmentReferenceField;
  readonly serviceType: ExtractedServiceTypeField;
  readonly reason: ExtractedReasonField;
}

export interface UnrecognizedExtractedValue {
  readonly field: string;
  readonly rawValue: string;
  readonly reason: string;
}

export interface ExtractionSourceEvidence {
  readonly field: string;
  readonly excerpt: string;
}

export interface SchedulingExtractionMetadata {
  readonly schemaVersion: typeof SCHEDULING_EXTRACTION_SCHEMA_VERSION;
  readonly status: ExtractionOverallStatus;
  readonly missingFields: readonly SchedulingMissingInfoCode[];
  readonly ambiguousFields: readonly SchedulingMissingInfoCode[];
  readonly unrecognizedValues: readonly UnrecognizedExtractedValue[];
  readonly sourceEvidence: readonly ExtractionSourceEvidence[];
}

/**
 * Strongly typed, LangGraph-independent extraction result produced before entity resolution
 * and deterministic domain validation.
 */
export interface SchedulingExtractionResult {
  readonly intentClassification: ExtractedIntentClassification;
  readonly entities: ExtractedSchedulingEntities;
  readonly metadata: SchedulingExtractionMetadata;
}

const nonEmptyNullableString = z.string().trim().min(1).nullable();
const extractionFieldStatusSchema = z.enum(EXTRACTION_FIELD_STATUSES);
const missingInfoCodeSchema = z.enum(SCHEDULING_MISSING_INFO_CODES);

export const mentionedEntityFieldSchema = z
  .object({
    rawMention: nonEmptyNullableString,
    normalizedName: nonEmptyNullableString,
    status: extractionFieldStatusSchema,
    ambiguityNote: nonEmptyNullableString,
  })
  .strict();

export const extractedDateFieldSchema = z
  .object({
    rawMention: nonEmptyNullableString,
    normalizedIsoDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'normalizedIsoDate must be YYYY-MM-DD')
      .nullable(),
    status: extractionFieldStatusSchema,
    ambiguityNote: nonEmptyNullableString,
  })
  .strict();

export const extractedTimeFieldSchema = z
  .object({
    rawMention: nonEmptyNullableString,
    normalizedTime24h: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'normalizedTime24h must be HH:mm (24h)')
      .nullable(),
    status: extractionFieldStatusSchema,
    ambiguityNote: nonEmptyNullableString,
  })
  .strict();

export const mentionedAppointmentReferenceFieldSchema = z
  .object({
    rawDescription: nonEmptyNullableString,
    status: extractionFieldStatusSchema,
    ambiguityNote: nonEmptyNullableString,
  })
  .strict();

export const extractedServiceTypeFieldSchema = z
  .object({
    rawMention: nonEmptyNullableString,
    normalizedType: z.nativeEnum(AppointmentTypeEnum).nullable(),
    status: extractionFieldStatusSchema,
    ambiguityNote: nonEmptyNullableString,
  })
  .strict();

export const extractedReasonFieldSchema = z
  .object({
    rawMention: nonEmptyNullableString,
    status: extractionFieldStatusSchema,
  })
  .strict();

export const extractedProfessionalPreferenceFieldSchema = z
  .object({
    mode: z.enum(PROFESSIONAL_PREFERENCE_MODES),
    requestedRole: z.enum(PROFESSIONAL_PREFERENCE_ROLES).nullable(),
    rawMention: nonEmptyNullableString,
    ambiguityNote: nonEmptyNullableString,
  })
  .strict();

export const schedulingExtractionResultSchema = z
  .object({
    intentClassification: z
      .object({
        intent: schedulingIntentSchema,
        isClear: z.boolean(),
        ambiguityReason: nonEmptyNullableString,
      })
      .strict(),
    entities: z
      .object({
        beneficiary: mentionedEntityFieldSchema,
        assignedProfessional: mentionedEntityFieldSchema,
        professionalPreference: extractedProfessionalPreferenceFieldSchema.optional(),
        requestedDate: extractedDateFieldSchema,
        requestedTime: extractedTimeFieldSchema,
        appointmentReference: mentionedAppointmentReferenceFieldSchema,
        serviceType: extractedServiceTypeFieldSchema,
        reason: extractedReasonFieldSchema,
      })
      .strict(),
    metadata: z
      .object({
        schemaVersion: z.literal(SCHEDULING_EXTRACTION_SCHEMA_VERSION),
        status: z.enum(EXTRACTION_OVERALL_STATUSES),
        missingFields: z.array(missingInfoCodeSchema).readonly(),
        ambiguousFields: z.array(missingInfoCodeSchema).readonly(),
        unrecognizedValues: z
          .array(
            z
              .object({
                field: z.string().trim().min(1),
                rawValue: z.string().trim().min(1),
                reason: z.string().trim().min(1),
              })
              .strict(),
          )
          .readonly(),
        sourceEvidence: z
          .array(
            z
              .object({
                field: z.string().trim().min(1),
                excerpt: z.string().trim().min(1),
              })
              .strict(),
          )
          .readonly(),
      })
      .strict(),
  })
  .strict();

export function createEmptySchedulingExtractionResult(
  intent: SchedulingIntent = 'UNKNOWN',
): SchedulingExtractionResult {
  return {
    intentClassification: {
      intent,
      isClear: false,
      ambiguityReason: null,
    },
    entities: {
      beneficiary: {
        rawMention: null,
        normalizedName: null,
        status: 'ABSENT',
        ambiguityNote: null,
      },
      assignedProfessional: {
        rawMention: null,
        normalizedName: null,
        status: 'ABSENT',
        ambiguityNote: null,
      },
      requestedDate: {
        rawMention: null,
        normalizedIsoDate: null,
        status: 'ABSENT',
        ambiguityNote: null,
      },
      requestedTime: {
        rawMention: null,
        normalizedTime24h: null,
        status: 'ABSENT',
        ambiguityNote: null,
      },
      appointmentReference: { rawDescription: null, status: 'ABSENT', ambiguityNote: null },
      serviceType: {
        rawMention: null,
        normalizedType: null,
        status: 'ABSENT',
        ambiguityNote: null,
      },
      reason: { rawMention: null, status: 'ABSENT' },
    },
    metadata: {
      schemaVersion: SCHEDULING_EXTRACTION_SCHEMA_VERSION,
      status: intent === 'UNKNOWN' ? 'UNSUPPORTED' : 'INCOMPLETE',
      missingFields: [],
      ambiguousFields: [],
      unrecognizedValues: [],
      sourceEvidence: [],
    },
  };
}

const ABSENT_ONLY_STATUSES: ReadonlySet<string> = new Set(['ABSENT']);
const UNRESOLVED_NORMALIZATION_STATUSES: ReadonlySet<string> = new Set([
  'ABSENT',
  'AMBIGUOUS',
  'UNRECOGNIZED',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length === 0;
}

function normalizeEntityCandidate(
  entityRaw: unknown,
  rawKey: 'rawMention' | 'rawDescription',
  normalizedKey: string | null,
  normalizedStatuses: ReadonlySet<string>,
  hasAmbiguityNote: boolean,
): unknown {
  if (!isPlainRecord(entityRaw)) {
    return entityRaw;
  }

  const status = entityRaw['status'];
  let copy: Record<string, unknown> | null = null;
  const ensureCopy = (): Record<string, unknown> => {
    if (!copy) {
      copy = { ...entityRaw };
    }
    return copy;
  };

  if (status === 'ABSENT' && isBlankString(entityRaw[rawKey])) {
    ensureCopy()[rawKey] = null;
  }

  if (
    normalizedKey !== null &&
    typeof status === 'string' &&
    normalizedStatuses.has(status) &&
    isBlankString(entityRaw[normalizedKey])
  ) {
    ensureCopy()[normalizedKey] = null;
  }

  if (hasAmbiguityNote && isBlankString(entityRaw['ambiguityNote'])) {
    ensureCopy()['ambiguityNote'] = null;
  }

  return copy ?? entityRaw;
}

/**
 * Conservatively normalizes explicitly allowlisted empty/whitespace-only nullable
 * strings to null according to field-specific status rules, without mutating input
 * or repairing missing/malformed structures.
 */
export function normalizeSchedulingExtractionCandidate(candidate: unknown): unknown {
  if (!isPlainRecord(candidate)) {
    return candidate;
  }

  let rootCopy: Record<string, unknown> | null = null;
  const ensureRootCopy = (): Record<string, unknown> => {
    if (!rootCopy) {
      rootCopy = { ...candidate };
    }
    return rootCopy;
  };

  const rawIntent = candidate['intentClassification'];
  if (isPlainRecord(rawIntent) && isBlankString(rawIntent['ambiguityReason'])) {
    ensureRootCopy()['intentClassification'] = {
      ...rawIntent,
      ambiguityReason: null,
    };
  }

  const rawEntities = candidate['entities'];
  if (isPlainRecord(rawEntities)) {
    const normalizedEntities: Record<string, unknown> = { ...rawEntities };
    let entitiesChanged = false;

    const specs: ReadonlyArray<{
      key: keyof ExtractedSchedulingEntities;
      rawKey: 'rawMention' | 'rawDescription';
      normalizedKey: string | null;
      normalizedStatuses: ReadonlySet<string>;
      hasAmbiguityNote: boolean;
    }> = [
      {
        key: 'beneficiary',
        rawKey: 'rawMention',
        normalizedKey: 'normalizedName',
        normalizedStatuses: ABSENT_ONLY_STATUSES,
        hasAmbiguityNote: true,
      },
      {
        key: 'assignedProfessional',
        rawKey: 'rawMention',
        normalizedKey: 'normalizedName',
        normalizedStatuses: ABSENT_ONLY_STATUSES,
        hasAmbiguityNote: true,
      },
      {
        key: 'requestedDate',
        rawKey: 'rawMention',
        normalizedKey: 'normalizedIsoDate',
        normalizedStatuses: UNRESOLVED_NORMALIZATION_STATUSES,
        hasAmbiguityNote: true,
      },
      {
        key: 'requestedTime',
        rawKey: 'rawMention',
        normalizedKey: 'normalizedTime24h',
        normalizedStatuses: UNRESOLVED_NORMALIZATION_STATUSES,
        hasAmbiguityNote: true,
      },
      {
        key: 'appointmentReference',
        rawKey: 'rawDescription',
        normalizedKey: null,
        normalizedStatuses: ABSENT_ONLY_STATUSES,
        hasAmbiguityNote: true,
      },
      {
        key: 'serviceType',
        rawKey: 'rawMention',
        normalizedKey: 'normalizedType',
        normalizedStatuses: UNRESOLVED_NORMALIZATION_STATUSES,
        hasAmbiguityNote: true,
      },
      {
        key: 'reason',
        rawKey: 'rawMention',
        normalizedKey: null,
        normalizedStatuses: ABSENT_ONLY_STATUSES,
        hasAmbiguityNote: false,
      },
    ];

    for (const spec of specs) {
      if (spec.key in rawEntities) {
        const before = rawEntities[spec.key];
        const after = normalizeEntityCandidate(
          before,
          spec.rawKey,
          spec.normalizedKey,
          spec.normalizedStatuses,
          spec.hasAmbiguityNote,
        );
        if (after !== before) {
          normalizedEntities[spec.key] = after;
          entitiesChanged = true;
        }
      }
    }

    if (
      'professionalPreference' in rawEntities &&
      isPlainRecord(rawEntities['professionalPreference'])
    ) {
      const pref = rawEntities['professionalPreference'];
      let prefCopy: Record<string, unknown> | null = null;
      const ensurePrefCopy = (): Record<string, unknown> => {
        if (!prefCopy) {
          prefCopy = { ...pref };
        }
        return prefCopy;
      };
      if (isBlankString(pref['rawMention'])) {
        ensurePrefCopy()['rawMention'] = null;
      }
      if (isBlankString(pref['ambiguityNote'])) {
        ensurePrefCopy()['ambiguityNote'] = null;
      }
      if (isBlankString(pref['requestedRole'])) {
        ensurePrefCopy()['requestedRole'] = null;
      }
      if (prefCopy) {
        normalizedEntities['professionalPreference'] = prefCopy;
        entitiesChanged = true;
      }
    }

    if (entitiesChanged) {
      ensureRootCopy()['entities'] = normalizedEntities;
    }
  }

  return rootCopy ?? candidate;
}

function validateEntitySemantics(
  path: string,
  status: ExtractionFieldStatus,
  rawValue: string | null,
  normalizedValue?: unknown,
  ambiguityNote?: string | null,
): void {
  switch (status) {
    case 'ABSENT':
      if (normalizedValue !== undefined && normalizedValue !== null) {
        throw new SchedulingExtractionException(
          'EXTRACTION_SCHEMA_VALIDATION_FAILED',
          `Semantic validation failed at ${path}: status ABSENT requires normalized value to be null.`,
        );
      }
      if (ambiguityNote !== undefined && ambiguityNote !== null) {
        throw new SchedulingExtractionException(
          'EXTRACTION_SCHEMA_VALIDATION_FAILED',
          `Semantic validation failed at ${path}: status ABSENT requires ambiguityNote to be null.`,
        );
      }
      if (rawValue !== null) {
        throw new SemanticExtractionValidationException(
          path,
          'ABSENT_WITH_NON_NULL_RAW_VALUE',
          `Semantic validation failed at ${path}: status ABSENT requires raw value to be null.`,
        );
      }
      return;
    case 'PRESENT':
      if (rawValue === null) {
        throw new SchedulingExtractionException(
          'EXTRACTION_SCHEMA_VALIDATION_FAILED',
          `Semantic validation failed at ${path}: status PRESENT requires a non-null raw value.`,
        );
      }
      return;
    case 'AMBIGUOUS':
      if (rawValue === null) {
        throw new SchedulingExtractionException(
          'EXTRACTION_SCHEMA_VALIDATION_FAILED',
          `Semantic validation failed at ${path}: status AMBIGUOUS requires a non-null raw value.`,
        );
      }
      return;
    case 'UNRECOGNIZED':
      if (rawValue === null) {
        throw new SchedulingExtractionException(
          'EXTRACTION_SCHEMA_VALIDATION_FAILED',
          `Semantic validation failed at ${path}: status UNRECOGNIZED requires a non-null raw value.`,
        );
      }
      if (normalizedValue !== undefined && normalizedValue !== null) {
        throw new SchedulingExtractionException(
          'EXTRACTION_SCHEMA_VALIDATION_FAILED',
          `Semantic validation failed at ${path}: status UNRECOGNIZED requires normalized value to be null.`,
        );
      }
      return;
  }
}

/**
 * Deterministically validates semantic consistency between entity statuses and
 * extracted values after structural Zod validation.
 */
export function validateSchedulingExtractionSemantics(result: SchedulingExtractionResult): void {
  const { entities } = result;
  validateEntitySemantics(
    'entities.beneficiary',
    entities.beneficiary.status,
    entities.beneficiary.rawMention,
    entities.beneficiary.normalizedName,
    entities.beneficiary.ambiguityNote,
  );
  validateEntitySemantics(
    'entities.assignedProfessional',
    entities.assignedProfessional.status,
    entities.assignedProfessional.rawMention,
    entities.assignedProfessional.normalizedName,
    entities.assignedProfessional.ambiguityNote,
  );
  validateEntitySemantics(
    'entities.requestedDate',
    entities.requestedDate.status,
    entities.requestedDate.rawMention,
    entities.requestedDate.normalizedIsoDate,
    entities.requestedDate.ambiguityNote,
  );
  validateEntitySemantics(
    'entities.requestedTime',
    entities.requestedTime.status,
    entities.requestedTime.rawMention,
    entities.requestedTime.normalizedTime24h,
    entities.requestedTime.ambiguityNote,
  );
  validateEntitySemantics(
    'entities.appointmentReference',
    entities.appointmentReference.status,
    entities.appointmentReference.rawDescription,
    undefined,
    entities.appointmentReference.ambiguityNote,
  );
  validateEntitySemantics(
    'entities.serviceType',
    entities.serviceType.status,
    entities.serviceType.rawMention,
    entities.serviceType.normalizedType,
    entities.serviceType.ambiguityNote,
  );
  validateEntitySemantics('entities.reason', entities.reason.status, entities.reason.rawMention);

  const pref = entities.professionalPreference;
  if (pref) {
    if (pref.mode === 'ROLE_PREFERENCE' && pref.requestedRole === null) {
      throw new SchedulingExtractionException(
        'EXTRACTION_SCHEMA_VALIDATION_FAILED',
        'Semantic validation failed at entities.professionalPreference: ROLE_PREFERENCE requires a non-null requestedRole.',
      );
    }
    if (pref.mode !== 'ROLE_PREFERENCE' && pref.requestedRole !== null) {
      throw new SchedulingExtractionException(
        'EXTRACTION_SCHEMA_VALIDATION_FAILED',
        `Semantic validation failed at entities.professionalPreference: mode ${pref.mode} requires requestedRole to be null.`,
      );
    }
    if (pref.mode === 'UNSPECIFIED' && pref.rawMention !== null) {
      throw new SemanticExtractionValidationException(
        'entities.professionalPreference',
        'ABSENT_WITH_NON_NULL_RAW_VALUE',
        'Semantic validation failed at entities.professionalPreference: mode UNSPECIFIED requires rawMention to be null.',
      );
    }
    if (
      pref.mode === 'SPECIFIC_PROFESSIONAL' &&
      entities.assignedProfessional.status === 'ABSENT'
    ) {
      throw new SchedulingExtractionException(
        'EXTRACTION_SCHEMA_VALIDATION_FAILED',
        'Semantic validation failed at entities.professionalPreference: SPECIFIC_PROFESSIONAL requires assignedProfessional not to be ABSENT.',
      );
    }
  }
}

function assertNoProhibitedFields(node: unknown, path = 'root'): void {
  if (!node || typeof node !== 'object') {
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((item, index) => assertNoProhibitedFields(item, `${path}[${index}]`));
    return;
  }
  const record = node as Record<string, unknown>;
  for (const field of PROHIBITED_EXTRACTION_FIELDS) {
    if (field in record) {
      throw new ProhibitedExtractionFieldException(field, path);
    }
  }
  for (const [key, value] of Object.entries(record)) {
    assertNoProhibitedFields(value, `${path}.${key}`);
  }
}

/**
 * Deterministically derives authoritative metadata.status from the validated intent,
 * clarity flag, taxonomy required/optional signals, and entity statuses.
 */
export function deriveSchedulingExtractionMetadataStatus(
  result: SchedulingExtractionResult,
): ExtractionOverallStatus {
  const { intent, isClear } = result.intentClassification;
  if (intent === 'UNKNOWN') {
    return 'UNSUPPORTED';
  }
  if (!isClear) {
    return 'AMBIGUOUS';
  }

  const definition = SCHEDULING_INTENT_DEFINITIONS[intent];
  const entityMap = result.entities as unknown as Record<
    string,
    { readonly status: ExtractionFieldStatus } | undefined
  >;
  const relevantSignals = [...definition.requiredSignals, ...definition.optionalSignals];

  if (relevantSignals.some((signal) => entityMap[signal]?.status === 'AMBIGUOUS')) {
    return 'AMBIGUOUS';
  }
  if (definition.requiredSignals.some((signal) => entityMap[signal]?.status !== 'PRESENT')) {
    return 'INCOMPLETE';
  }
  return 'COMPLETE';
}

/**
 * Validates prohibited-field boundaries, field-specific normalization, runtime shape,
 * schema version, non-empty absent semantics, deterministic semantic consistency,
 * and authoritative taxonomy-driven metadata.status derivation.
 */
export function validateSchedulingExtractionResult(candidate: unknown): SchedulingExtractionResult {
  assertNoProhibitedFields(candidate);
  const normalizedCandidate = normalizeSchedulingExtractionCandidate(candidate);
  assertNoProhibitedFields(normalizedCandidate);
  const result = schedulingExtractionResultSchema.parse(
    normalizedCandidate,
  ) as SchedulingExtractionResult;
  validateSchedulingExtractionSemantics(result);
  const derivedStatus = deriveSchedulingExtractionMetadataStatus(result);
  if (result.metadata.status === derivedStatus) {
    return result;
  }
  return {
    ...result,
    metadata: {
      ...result.metadata,
      status: derivedStatus,
    },
  };
}
