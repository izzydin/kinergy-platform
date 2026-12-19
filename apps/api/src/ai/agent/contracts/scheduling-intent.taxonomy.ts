import { z } from 'zod';

/**
 * Canonical intent taxonomy for the Kynergy kinesiology scheduling agent (AI-13.3.1).
 *
 * Scope is strictly restricted to kinesiology appointment workflows.
 * An identified intent never grants authorization to perform the operation.
 */
export const SCHEDULING_INTENTS = [
  'CHECK_AVAILABILITY',
  'CREATE_APPOINTMENT',
  'RESCHEDULE_APPOINTMENT',
  'CANCEL_APPOINTMENT',
  'UNKNOWN',
] as const;

export type SchedulingIntent = (typeof SCHEDULING_INTENTS)[number];

export const schedulingIntentSchema = z.enum(SCHEDULING_INTENTS);

export interface SchedulingIntentDefinition {
  readonly intent: SchedulingIntent;
  readonly description: string;
  readonly requiredSignals: readonly string[];
  readonly optionalSignals: readonly string[];
  readonly isMutating: boolean;
}

export const SCHEDULING_INTENT_DEFINITIONS: Readonly<
  Record<SchedulingIntent, SchedulingIntentDefinition>
> = Object.freeze({
  CHECK_AVAILABILITY: {
    intent: 'CHECK_AVAILABILITY',
    description:
      'Query open kinesiology appointment slots for a professional, date, or time window without mutating state.',
    requiredSignals: ['requestedDate'],
    optionalSignals: ['assignedProfessional', 'requestedTime', 'serviceType', 'beneficiary'],
    isMutating: false,
  },
  CREATE_APPOINTMENT: {
    intent: 'CREATE_APPOINTMENT',
    description:
      'Book a new kinesiology appointment on behalf of a client/beneficiary with an assigned professional.',
    requiredSignals: ['beneficiary', 'assignedProfessional', 'requestedDate', 'requestedTime'],
    optionalSignals: ['serviceType', 'reason'],
    isMutating: true,
  },
  RESCHEDULE_APPOINTMENT: {
    intent: 'RESCHEDULE_APPOINTMENT',
    description: 'Move an existing kinesiology appointment to a new requested date and time.',
    requiredSignals: ['appointmentReference', 'requestedDate', 'requestedTime'],
    optionalSignals: ['beneficiary', 'assignedProfessional', 'reason'],
    isMutating: true,
  },
  CANCEL_APPOINTMENT: {
    intent: 'CANCEL_APPOINTMENT',
    description: 'Cancel an existing kinesiology appointment with an optional cancellation reason.',
    requiredSignals: ['appointmentReference'],
    optionalSignals: ['beneficiary', 'requestedDate', 'requestedTime', 'reason'],
    isMutating: true,
  },
  UNKNOWN: {
    intent: 'UNKNOWN',
    description:
      'The user message does not clearly map to a supported kinesiology scheduling workflow or is out of scope.',
    requiredSignals: [],
    optionalSignals: [],
    isMutating: false,
  },
});
