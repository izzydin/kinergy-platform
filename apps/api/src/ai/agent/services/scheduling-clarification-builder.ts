import type { SchedulingClarificationPrompt } from '../state/scheduling-agent-state.types';
import type {
  SchedulingNormalizationIssue,
  SchedulingNormalizationResult,
} from '../contracts/scheduling-normalization.contract';

const FIELD_LABELS: Readonly<Record<string, string>> = {
  beneficiaryName: 'client/beneficiary name',
  beneficiary: 'client/beneficiary name',
  professionalName: 'assigned professional',
  assignedProfessional: 'assigned professional',
  requestedDateIso: 'appointment date',
  requestedDate: 'appointment date',
  requestedTime24h: 'appointment time',
  requestedTime: 'appointment time',
  appointmentDescription: 'which existing appointment you are referring to',
  appointmentReference: 'which existing appointment you are referring to',
  facilityTimeZone: 'facility timezone configuration',
};

/**
 * Deterministically builds concise, non-fabricating clarification prompts from
 * normalized scheduling validation issues without calling an LLM.
 */
export class SchedulingClarificationBuilder {
  public build(normalization: SchedulingNormalizationResult): SchedulingClarificationPrompt | null {
    if (normalization.overallStatus === 'VALID') {
      return null;
    }

    if (normalization.intent === 'UNKNOWN') {
      return {
        field: 'intent',
        prompt:
          'I can help check availability, book, reschedule, or cancel kinesiology appointments. Could you clarify what you would like to do?',
        candidateOptions: [],
      };
    }

    const firstIssue = normalization.issues[0];
    if (!firstIssue) {
      return {
        field: 'general',
        prompt: 'Could you clarify the details for this kinesiology appointment request?',
        candidateOptions: [],
      };
    }

    if (firstIssue.reasonCode === 'TIMEZONE_MISSING_OR_INVALID') {
      return {
        field: 'facilityTimeZone',
        prompt:
          'A valid facility timezone is required before dates can be interpreted. Please confirm the facility timezone.',
        candidateOptions: [],
      };
    }

    // Prioritize specific ambiguous/invalid issues before listing missing fields
    const nonMissingIssue = normalization.issues.find((i) => i.status !== 'ABSENT');
    if (nonMissingIssue) {
      return {
        field: nonMissingIssue.field,
        prompt: this.formatSpecificIssue(nonMissingIssue),
        candidateOptions: [],
      };
    }

    const missingLabels = normalization.issues
      .filter((i) => i.status === 'ABSENT')
      .map((i) => FIELD_LABELS[i.field] ?? i.field);
    const uniqueLabels = [...new Set(missingLabels)];

    const joined =
      uniqueLabels.length === 1
        ? uniqueLabels[0]
        : `${uniqueLabels.slice(0, -1).join(', ')} and ${uniqueLabels[uniqueLabels.length - 1]}`;

    return {
      field: firstIssue.field,
      prompt: `To continue with this request, please provide the ${joined}.`,
      candidateOptions: [],
    };
  }

  private formatSpecificIssue(issue: SchedulingNormalizationIssue): string {
    const raw = issue.rawMention ?? '';
    switch (issue.reasonCode) {
      case 'AMBIGUOUS_MERIDIEM':
        return `Could you clarify whether "${raw}" is AM or PM?`;
      case 'BROAD_TIME_EXPRESSION':
        return `Could you provide a specific clock time (for example, 10:00 AM) instead of "${raw}"?`;
      case 'UNSUPPORTED_TIME_RANGE':
        return `Please provide a single start time rather than a range ("${raw}").`;
      case 'INVALID_CLOCK_TIME':
        return `"${raw}" is not a valid clock time. Please provide a valid time.`;
      case 'AMBIGUOUS_WEEKDAY':
        return `Could you specify the exact calendar date you mean for "${raw}"?`;
      case 'AMBIGUOUS_NUMERIC_DATE':
        return `Could you clarify the month and day for "${raw}"?`;
      case 'PAST_DATE':
        return `"${raw}" appears to be in the past. Please provide a current or upcoming date.`;
      case 'INVALID_CALENDAR_DATE':
        return `"${raw}" is not a valid calendar date. Please provide a valid date.`;
      case 'UNRECOGNIZED_DATE_EXPRESSION':
        return `I could not interpret the date "${raw}". Could you provide a specific date?`;
      case 'UNRECOGNIZED_TIME_EXPRESSION':
        return `I could not interpret the time "${raw}". Could you provide a specific time?`;
      default:
        return issue.message;
    }
  }
}
