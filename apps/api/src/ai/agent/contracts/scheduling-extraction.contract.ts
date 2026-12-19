import { AppointmentTypeEnum } from '@kinergy-platform/core';
import { z } from 'zod';
import { SchedulingIntent, schedulingIntentSchema } from './scheduling-intent.taxonomy';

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

export interface ExtractedIntentClassification {
  readonly intent: SchedulingIntent;
  readonly isClear: boolean;
  readonly ambiguityReason: string | null;
}

export interface ExtractedSchedulingEntities {
  readonly beneficiary: MentionedEntityField;
  readonly assignedProfessional: MentionedEntityField;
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
      status: 'INCOMPLETE',
      missingFields: [],
      ambiguousFields: [],
      unrecognizedValues: [],
      sourceEvidence: [],
    },
  };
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
      throw new Error(
        `SchedulingExtractionResult must not contain prohibited identity or canonical ID field '${field}' at ${path}.`,
      );
    }
  }
  for (const [key, value] of Object.entries(record)) {
    assertNoProhibitedFields(value, `${path}.${key}`);
  }
}

/**
 * Validates runtime shape, schema version, non-empty absent semantics, and absence
 * of any prohibited identity, authorization, or canonical ID fields.
 */
export function validateSchedulingExtractionResult(candidate: unknown): SchedulingExtractionResult {
  assertNoProhibitedFields(candidate);
  return schedulingExtractionResultSchema.parse(candidate) as SchedulingExtractionResult;
}
