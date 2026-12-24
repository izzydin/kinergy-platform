import { Injectable } from '@nestjs/common';
import { AppointmentTypeEnum } from '@kinergy-platform/core';
import type {
  ExtractedDateField,
  ExtractedReasonField,
  ExtractedServiceTypeField,
  ExtractedTimeField,
  MentionedAppointmentReferenceField,
  MentionedEntityField,
  ProfessionalPreferenceRole,
  SchedulingExtractionResult,
} from '../contracts/scheduling-extraction.contract';
import { SCHEDULING_INTENT_DEFINITIONS } from '../contracts/scheduling-intent.taxonomy';
import type {
  NormalizationOverallStatus,
  NormalizationReasonCode,
  NormalizedFieldOutcome,
  NormalizedProfessionalPreference,
  SchedulingNormalizationIssue,
  SchedulingNormalizationRequest,
  SchedulingNormalizationResult,
} from '../contracts/scheduling-normalization.contract';

const WEEKDAY_NAMES = new Set([
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'domingo',
  'lunes',
  'martes',
  'miércoles',
  'miercoles',
  'jueves',
  'viernes',
  'sábado',
  'sabado',
]);

const BROAD_TIME_PATTERN = /\b(morning|afternoon|evening|night|mañana|tarde|noche|early|late)\b/i;

const TIME_RANGE_PATTERN =
  /(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:-|to|until|a|hasta)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i;

const THERAPIST_ROLE_PATTERN =
  /^(?:a|an|any|some|the|un|una|cualquier|el|la)?\s*(?:therapist|therapists|terapeuta|terapeutas|kinesiologist|kinesiologists|kines[ií]ologo|kines[ií]ologa|fisioterapeuta|fisio)\b$/i;

const TRAINER_ROLE_PATTERN =
  /^(?:a|an|any|some|the|un|una|cualquier|el|la)?\s*(?:(?:personal\s+)?trainer|trainers|entrenador|entrenadora|coach)\b$/i;

const NO_PREFERENCE_PATTERN =
  /^(?:any|anyone|anybody|any\s+(?:available\s+)?(?:professional|specialist|one)|anyone\s+available|anybody\s+available|no\s+preference|doesn['’]?t\s+matter|whoever(?:\s+is)?\s+available|cualquiera|cualquier\s+(?:profesional|disponible)|sin\s+preferencia|el\s+que\s+sea|quien\s+sea|me\s+da\s+igual)$/i;

const ABSENT_NAME_OUTCOME: NormalizedFieldOutcome<string> = {
  rawMention: null,
  normalizedValue: null,
  status: 'ABSENT',
  reasonCode: null,
  message: null,
};

/**
 * Deterministically normalizes and validates extracted scheduling candidates using an
 * explicit reference instant and facility IANA timezone. Never guesses ambiguous values,
 * never defaults missing timezones, and never resolves canonical Kynergy IDs.
 */
@Injectable()
export class SchedulingEntityNormalizerService {
  public normalizeAndValidate(
    request: SchedulingNormalizationRequest,
  ): SchedulingNormalizationResult {
    const { extraction, referenceInstant, facilityTimeZone } = request;
    const intent = extraction.intentClassification.intent;
    const issues: SchedulingNormalizationIssue[] = [];

    const tzValid = this.isValidIanaTimeZone(facilityTimeZone);
    const resolvedReferenceDateIso = tzValid
      ? this.formatIsoDateInTimeZone(referenceInstant, facilityTimeZone.trim())
      : null;

    if (!tzValid) {
      issues.push({
        field: 'facilityTimeZone',
        status: 'INVALID',
        reasonCode: 'TIMEZONE_MISSING_OR_INVALID',
        message: 'Facility timezone is missing or invalid; cannot resolve temporal expressions.',
        rawMention: facilityTimeZone || null,
      });
    }

    const beneficiaryName = this.normalizeNameField(
      'beneficiaryName',
      extraction.entities.beneficiary,
      issues,
    );
    const rawProfessionalOutcome = this.normalizeNameField(
      'professionalName',
      extraction.entities.assignedProfessional,
      issues,
    );
    const { professionalName, professionalPreference } = this.normalizeProfessionalPreference(
      extraction,
      rawProfessionalOutcome,
      issues,
    );
    const appointmentDescription = this.normalizeReferenceField(
      extraction.entities.appointmentReference,
      issues,
    );
    const requestedDateIso = this.normalizeDateField(
      extraction.entities.requestedDate,
      resolvedReferenceDateIso,
      issues,
    );
    const requestedTime24h = this.normalizeTimeField(extraction.entities.requestedTime, issues);
    const serviceType = this.normalizeServiceTypeField(extraction.entities.serviceType, issues);
    const reason = this.normalizeReasonField(extraction.entities.reason);

    if (intent === 'UNKNOWN') {
      issues.push({
        field: 'intent',
        status: 'UNSUPPORTED',
        reasonCode: 'UNSUPPORTED_INTENT',
        message:
          extraction.intentClassification.ambiguityReason ??
          'Request does not map to a supported kinesiology scheduling intent.',
        rawMention: null,
      });
    } else {
      this.checkRequiredSignalsForIntent(
        intent,
        {
          beneficiary: beneficiaryName,
          assignedProfessional: professionalName,
          requestedDate: requestedDateIso,
          requestedTime: requestedTime24h,
          appointmentReference: appointmentDescription,
        },
        professionalPreference,
        issues,
      );
    }

    const overallStatus = this.deriveOverallStatus(intent, issues);

    return {
      overallStatus,
      intent,
      facilityTimeZone: tzValid ? facilityTimeZone.trim() : null,
      resolvedReferenceDateIso,
      beneficiaryName,
      professionalName,
      professionalPreference,
      requestedDateIso,
      requestedTime24h,
      appointmentDescription,
      serviceType,
      reason,
      issues,
    };
  }

  private isValidIanaTimeZone(tz: string): boolean {
    if (!tz || typeof tz !== 'string' || tz.trim().length === 0) {
      return false;
    }
    try {
      Intl.DateTimeFormat('en-CA', { timeZone: tz.trim() });
      return true;
    } catch {
      return false;
    }
  }

  private formatIsoDateInTimeZone(instant: Date, timeZone: string): string {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(instant);

    const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
    const month = parts.find((p) => p.type === 'month')?.value ?? '01';
    const day = parts.find((p) => p.type === 'day')?.value ?? '01';
    return `${year}-${month}-${day}`;
  }

  private addDaysToIsoDate(isoDate: string, days: number): string {
    const [y, m, d] = isoDate.split('-').map(Number);
    const utc = new Date(Date.UTC(y!, m! - 1, d! + days));
    const yy = utc.getUTCFullYear();
    const mm = String(utc.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(utc.getUTCDate()).padStart(2, '0');
    return `${yy}-${mm}-${dd}`;
  }

  private isValidCalendarDate(year: number, month: number, day: number): boolean {
    if (month < 1 || month > 12 || day < 1 || day > 31) {
      return false;
    }
    const candidate = new Date(Date.UTC(year, month - 1, day));
    return (
      candidate.getUTCFullYear() === year &&
      candidate.getUTCMonth() === month - 1 &&
      candidate.getUTCDate() === day
    );
  }

  private normalizeNameField(
    fieldName: string,
    field: MentionedEntityField,
    issues: SchedulingNormalizationIssue[],
  ): NormalizedFieldOutcome<string> {
    if (field.status === 'ABSENT' || !field.rawMention) {
      return {
        rawMention: null,
        normalizedValue: null,
        status: 'ABSENT',
        reasonCode: null,
        message: null,
      };
    }

    const collapsed = field.rawMention.trim().replace(/\s+/g, ' ');
    if (!this.isPlausibleNameMention(collapsed)) {
      return {
        rawMention: null,
        normalizedValue: null,
        status: 'ABSENT',
        reasonCode: null,
        message: null,
      };
    }

    if (field.status === 'AMBIGUOUS') {
      const message =
        field.ambiguityNote ?? `${fieldName} is ambiguous and requires clarification.`;
      issues.push({
        field: fieldName,
        status: 'AMBIGUOUS',
        reasonCode: 'MISSING_REQUIRED_FIELD',
        message,
        rawMention: field.rawMention,
      });
      return {
        rawMention: field.rawMention,
        normalizedValue: collapsed,
        status: 'AMBIGUOUS',
        reasonCode: null,
        message,
      };
    }

    return {
      rawMention: field.rawMention,
      normalizedValue: collapsed,
      status: 'VALID',
      reasonCode: null,
      message: null,
    };
  }

  public isPlausibleNameMention(collapsed: string): boolean {
    const trimmed = collapsed.trim().replace(/\s+/g, ' ');
    if (!trimmed) {
      return false;
    }
    // Strip candidate-selection status suffix if present (e.g., "Joan Peterson (ACTIVE)")
    const withoutStatusSuffix = trimmed
      .replace(/\s*\((?:ACTIVE|INACTIVE|PENDING)\)\s*$/i, '')
      .trim();
    if (!withoutStatusSuffix || withoutStatusSuffix.length > 60) {
      return false;
    }
    if (/[?¿!¡]/.test(withoutStatusSuffix)) {
      return false;
    }
    if (/\b\d{4}-\d{2}-\d{2}\b/.test(withoutStatusSuffix)) {
      return false;
    }
    // Reject leading prepositions, articles, or temporal/scheduling starters
    if (
      /^(?:para|por|con|sin|sobre|hasta|desde|hacia|entre|segun|según|el|la|los|las|un|una|unos|unas|al|del|en)\b/i.test(
        withoutStatusSuffix,
      )
    ) {
      return false;
    }
    // Reject scheduling/temporal vocabulary
    if (
      /\b(horarios?|disponibles?|disponibilidad|agendar|reservar|reprogramar|cancelar|cancela|reprograma|agenda|reserva|cambia|mueve|cita|citas|sesion|sesiones|turno|turnos|evaluacion|evaluación|tratamiento|seguimiento|mañana|manana|hoy|ayer|proximo|próximo|proxima|próxima|tarde|noche|mediodia|mediodía|cuales?|cuánta|cuanta|anticipacion|anticipación)\b/i.test(
        withoutStatusSuffix,
      )
    ) {
      return false;
    }
    const words = withoutStatusSuffix.split(/\s+/);
    if (words.length > 5) {
      return false;
    }
    return true;
  }

  private normalizeReferenceField(
    field: MentionedAppointmentReferenceField,
    issues: SchedulingNormalizationIssue[],
  ): NormalizedFieldOutcome<string> {
    if (field.status === 'ABSENT' || !field.rawDescription) {
      return {
        rawMention: null,
        normalizedValue: null,
        status: 'ABSENT',
        reasonCode: null,
        message: null,
      };
    }

    const collapsed = field.rawDescription.trim().replace(/\s+/g, ' ');
    if (field.status === 'AMBIGUOUS') {
      const message =
        field.ambiguityNote ?? 'Appointment reference is ambiguous and needs clarification.';
      issues.push({
        field: 'appointmentDescription',
        status: 'AMBIGUOUS',
        reasonCode: 'MISSING_REQUIRED_FIELD',
        message,
        rawMention: field.rawDescription,
      });
      return {
        rawMention: field.rawDescription,
        normalizedValue: collapsed,
        status: 'AMBIGUOUS',
        reasonCode: null,
        message,
      };
    }

    return {
      rawMention: field.rawDescription,
      normalizedValue: collapsed,
      status: 'VALID',
      reasonCode: null,
      message: null,
    };
  }

  private normalizeDateField(
    field: ExtractedDateField,
    referenceIsoDate: string | null,
    issues: SchedulingNormalizationIssue[],
  ): NormalizedFieldOutcome<string> {
    if (field.status === 'ABSENT' || (!field.rawMention && !field.normalizedIsoDate)) {
      return {
        rawMention: null,
        normalizedValue: null,
        status: 'ABSENT',
        reasonCode: null,
        message: null,
      };
    }

    const raw = field.rawMention ?? field.normalizedIsoDate;
    const lowered = (field.rawMention ?? '').trim().toLowerCase();

    // Check bare weekday ambiguity before accepting model-proposed normalizedIsoDate
    if (WEEKDAY_NAMES.has(lowered)) {
      return this.recordDateIssue(
        raw,
        'AMBIGUOUS',
        'AMBIGUOUS_WEEKDAY',
        `Weekday '${raw}' is ambiguous without specifying this week or next week.`,
        issues,
      );
    }

    // Check ambiguous numeric slash/dash dates like 03/04/2026
    const numericMatch = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(lowered);
    if (numericMatch) {
      const first = Number(numericMatch[1]);
      const second = Number(numericMatch[2]);
      const year = Number(numericMatch[3]);
      if (first <= 12 && second <= 12 && first !== second) {
        return this.recordDateIssue(
          raw,
          'AMBIGUOUS',
          'AMBIGUOUS_NUMERIC_DATE',
          `Numeric date '${raw}' is ambiguous between DD/MM/YYYY and MM/DD/YYYY.`,
          issues,
        );
      }
      const month = first > 12 ? second : first;
      const day = first > 12 ? first : second;
      if (!this.isValidCalendarDate(year, month, day)) {
        return this.recordDateIssue(
          raw,
          'INVALID',
          'INVALID_CALENDAR_DATE',
          `Calendar date '${raw}' does not exist.`,
          issues,
        );
      }
      const parsedIso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      return this.validateResolvedIsoDate(raw, parsedIso, referenceIsoDate, issues);
    }

    // Relative dates require a valid facility reference date
    if (/^(today|hoy)$/i.test(lowered)) {
      if (!referenceIsoDate) {
        return this.recordDateIssue(
          raw,
          'INVALID',
          'TIMEZONE_MISSING_OR_INVALID',
          'Cannot resolve relative date without a valid facility timezone.',
          issues,
        );
      }
      return this.validateResolvedIsoDate(raw, referenceIsoDate, referenceIsoDate, issues);
    }

    if (/^(tomorrow|mañana|manana)$/i.test(lowered)) {
      if (!referenceIsoDate) {
        return this.recordDateIssue(
          raw,
          'INVALID',
          'TIMEZONE_MISSING_OR_INVALID',
          'Cannot resolve relative date without a valid facility timezone.',
          issues,
        );
      }
      return this.validateResolvedIsoDate(
        raw,
        this.addDaysToIsoDate(referenceIsoDate, 1),
        referenceIsoDate,
        issues,
      );
    }

    if (
      /^(the day after tomorrow|day after tomorrow|pasado mañana|pasado manana)$/i.test(lowered)
    ) {
      if (!referenceIsoDate) {
        return this.recordDateIssue(
          raw,
          'INVALID',
          'TIMEZONE_MISSING_OR_INVALID',
          'Cannot resolve relative date without a valid facility timezone.',
          issues,
        );
      }
      return this.validateResolvedIsoDate(
        raw,
        this.addDaysToIsoDate(referenceIsoDate, 2),
        referenceIsoDate,
        issues,
      );
    }

    // Explicit ISO date (either raw or normalized)
    const isoCandidate = /^\d{4}-\d{2}-\d{2}$/.test(lowered) ? lowered : field.normalizedIsoDate;

    if (isoCandidate && /^\d{4}-\d{2}-\d{2}$/.test(isoCandidate)) {
      const [y, m, d] = isoCandidate.split('-').map(Number);
      if (!this.isValidCalendarDate(y!, m!, d!)) {
        return this.recordDateIssue(
          raw,
          'INVALID',
          'INVALID_CALENDAR_DATE',
          `Calendar date '${isoCandidate}' is invalid.`,
          issues,
        );
      }
      return this.validateResolvedIsoDate(raw, isoCandidate, referenceIsoDate, issues);
    }

    return this.recordDateIssue(
      raw,
      'UNSUPPORTED',
      'UNRECOGNIZED_DATE_EXPRESSION',
      `Could not deterministically interpret date expression '${raw}'.`,
      issues,
    );
  }

  private validateResolvedIsoDate(
    rawMention: string | null,
    isoDate: string,
    referenceIsoDate: string | null,
    issues: SchedulingNormalizationIssue[],
  ): NormalizedFieldOutcome<string> {
    if (referenceIsoDate && isoDate < referenceIsoDate) {
      return this.recordDateIssue(
        rawMention,
        'INVALID',
        'PAST_DATE',
        `Requested date '${isoDate}' is in the past relative to '${referenceIsoDate}'.`,
        issues,
      );
    }

    return {
      rawMention,
      normalizedValue: isoDate,
      status: 'VALID',
      reasonCode: null,
      message: null,
    };
  }

  private recordDateIssue(
    rawMention: string | null,
    status: 'AMBIGUOUS' | 'INVALID' | 'UNSUPPORTED',
    reasonCode: NormalizationReasonCode,
    message: string,
    issues: SchedulingNormalizationIssue[],
  ): NormalizedFieldOutcome<string> {
    issues.push({
      field: 'requestedDateIso',
      status,
      reasonCode,
      message,
      rawMention,
    });
    return {
      rawMention,
      normalizedValue: null,
      status,
      reasonCode,
      message,
    };
  }

  private normalizeTimeField(
    field: ExtractedTimeField,
    issues: SchedulingNormalizationIssue[],
  ): NormalizedFieldOutcome<string> {
    if (field.status === 'ABSENT' || (!field.rawMention && !field.normalizedTime24h)) {
      return {
        rawMention: null,
        normalizedValue: null,
        status: 'ABSENT',
        reasonCode: null,
        message: null,
      };
    }

    const raw = field.rawMention ?? field.normalizedTime24h ?? '';
    const trimmed = raw.trim().toLowerCase();

    if (TIME_RANGE_PATTERN.test(trimmed)) {
      return this.recordTimeIssue(
        raw,
        'UNSUPPORTED',
        'UNSUPPORTED_TIME_RANGE',
        `Time ranges such as '${raw}' are not supported; provide a single start time.`,
        issues,
      );
    }

    if (BROAD_TIME_PATTERN.test(trimmed)) {
      return this.recordTimeIssue(
        raw,
        'AMBIGUOUS',
        'BROAD_TIME_EXPRESSION',
        `Broad time expression '${raw}' requires an exact clock time.`,
        issues,
      );
    }

    if (/^(at\s+)?(noon|midday|mediod[ií]a)$/i.test(trimmed)) {
      return {
        rawMention: raw,
        normalizedValue: '12:00',
        status: 'VALID',
        reasonCode: null,
        message: null,
      };
    }

    if (/^(at\s+)?(midnight|medianoche)$/i.test(trimmed)) {
      return {
        rawMention: raw,
        normalizedValue: '00:00',
        status: 'VALID',
        reasonCode: null,
        message: null,
      };
    }

    // 12-hour with explicit AM/PM: e.g. "10 AM", "2:30pm", "at 10:15 pm"
    const amPmMatch = /^(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i.exec(trimmed);
    if (amPmMatch) {
      const hour12 = Number(amPmMatch[1]);
      const minute = amPmMatch[2] ? Number(amPmMatch[2]) : 0;
      const meridiem = amPmMatch[3]!.toLowerCase();

      if (hour12 < 1 || hour12 > 12 || minute < 0 || minute > 59) {
        return this.recordTimeIssue(
          raw,
          'INVALID',
          'INVALID_CLOCK_TIME',
          `Invalid 12-hour clock time '${raw}'.`,
          issues,
        );
      }

      let hour24 = hour12 % 12;
      if (meridiem === 'pm') {
        hour24 += 12;
      }

      return {
        rawMention: raw,
        normalizedValue: `${String(hour24).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
        status: 'VALID',
        reasonCode: null,
        message: null,
      };
    }

    // 24-hour HH:mm (only unambiguous when 2 digits for hour or hour >= 13 or hour === 0)
    const time24Match = /^(?:at\s+)?(\d{1,2}):(\d{2})$/.exec(trimmed);
    if (time24Match) {
      const hourStr = time24Match[1]!;
      const hour = Number(hourStr);
      const minute = Number(time24Match[2]!);

      if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
        return this.recordTimeIssue(
          raw,
          'INVALID',
          'INVALID_CLOCK_TIME',
          `Invalid clock time '${raw}'.`,
          issues,
        );
      }

      // e.g. "7:30" or "10:00" without leading 0 or AM/PM -> ambiguous meridiem for 1..12
      if (hour >= 1 && hour <= 12 && hourStr.length === 1) {
        return this.recordTimeIssue(
          raw,
          'AMBIGUOUS',
          'AMBIGUOUS_MERIDIEM',
          `Time '${raw}' is ambiguous without AM/PM or 24-hour format.`,
          issues,
        );
      }

      return {
        rawMention: raw,
        normalizedValue: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
        status: 'VALID',
        reasonCode: null,
        message: null,
      };
    }

    // Bare hour without AM/PM e.g. "at 10" or "10"
    const bareHourMatch = /^(?:at\s+)?(\d{1,2})$/.exec(trimmed);
    if (bareHourMatch) {
      const hour = Number(bareHourMatch[1]);
      if (hour > 23) {
        return this.recordTimeIssue(
          raw,
          'INVALID',
          'INVALID_CLOCK_TIME',
          `Invalid clock hour '${raw}'.`,
          issues,
        );
      }
      if (hour >= 1 && hour <= 12) {
        return this.recordTimeIssue(
          raw,
          'AMBIGUOUS',
          'AMBIGUOUS_MERIDIEM',
          `Hour '${raw}' is ambiguous without AM/PM.`,
          issues,
        );
      }
      return {
        rawMention: raw,
        normalizedValue: `${String(hour).padStart(2, '0')}:00`,
        status: 'VALID',
        reasonCode: null,
        message: null,
      };
    }

    if (field.normalizedTime24h && /^([01]\d|2[0-3]):[0-5]\d$/.test(field.normalizedTime24h)) {
      return {
        rawMention: raw,
        normalizedValue: field.normalizedTime24h,
        status: 'VALID',
        reasonCode: null,
        message: null,
      };
    }

    return this.recordTimeIssue(
      raw,
      'UNSUPPORTED',
      'UNRECOGNIZED_TIME_EXPRESSION',
      `Could not deterministically interpret time expression '${raw}'.`,
      issues,
    );
  }

  private recordTimeIssue(
    rawMention: string | null,
    status: 'AMBIGUOUS' | 'INVALID' | 'UNSUPPORTED',
    reasonCode: NormalizationReasonCode,
    message: string,
    issues: SchedulingNormalizationIssue[],
  ): NormalizedFieldOutcome<string> {
    issues.push({
      field: 'requestedTime24h',
      status,
      reasonCode,
      message,
      rawMention,
    });
    return {
      rawMention,
      normalizedValue: null,
      status,
      reasonCode,
      message,
    };
  }

  private normalizeServiceTypeField(
    field: ExtractedServiceTypeField,
    issues: SchedulingNormalizationIssue[],
  ): NormalizedFieldOutcome<AppointmentTypeEnum> {
    if (field.status === 'ABSENT' || (!field.rawMention && !field.normalizedType)) {
      return {
        rawMention: null,
        normalizedValue: null,
        status: 'ABSENT',
        reasonCode: null,
        message: null,
      };
    }

    if (field.normalizedType) {
      return {
        rawMention: field.rawMention,
        normalizedValue: field.normalizedType,
        status: 'VALID',
        reasonCode: null,
        message: null,
      };
    }

    const message = `Service type '${field.rawMention ?? ''}' is not a supported kinesiology AppointmentTypeEnum.`;
    issues.push({
      field: 'serviceType',
      status: 'UNSUPPORTED',
      reasonCode: 'UNSUPPORTED_SERVICE_TYPE',
      message,
      rawMention: field.rawMention,
    });
    return {
      rawMention: field.rawMention,
      normalizedValue: null,
      status: 'UNSUPPORTED',
      reasonCode: 'UNSUPPORTED_SERVICE_TYPE',
      message,
    };
  }

  private normalizeReasonField(field: ExtractedReasonField): NormalizedFieldOutcome<string> {
    if (field.status === 'ABSENT' || !field.rawMention) {
      return {
        rawMention: null,
        normalizedValue: null,
        status: 'ABSENT',
        reasonCode: null,
        message: null,
      };
    }
    return {
      rawMention: field.rawMention,
      normalizedValue: field.rawMention.trim().replace(/\s+/g, ' '),
      status: 'VALID',
      reasonCode: null,
      message: null,
    };
  }

  private checkRequiredSignalsForIntent(
    intent: keyof typeof SCHEDULING_INTENT_DEFINITIONS,
    outcomes: Record<string, NormalizedFieldOutcome<unknown>>,
    professionalPreference: NormalizedProfessionalPreference,
    issues: SchedulingNormalizationIssue[],
  ): void {
    const def = SCHEDULING_INTENT_DEFINITIONS[intent];
    for (const signal of def.requiredSignals) {
      if (
        signal === 'assignedProfessional' &&
        (professionalPreference.mode === 'ROLE_PREFERENCE' ||
          professionalPreference.mode === 'NO_PREFERENCE')
      ) {
        continue;
      }
      const outcome = outcomes[signal];
      if (!outcome || outcome.status === 'ABSENT') {
        issues.push({
          field: signal,
          status: 'ABSENT',
          reasonCode: 'MISSING_REQUIRED_FIELD',
          message: `Required field '${signal}' is missing for intent '${intent}'.`,
          rawMention: null,
        });
      }
    }
  }

  public detectRoleFromMention(raw: string): ProfessionalPreferenceRole | null {
    const collapsed = raw.trim().replace(/\s+/g, ' ');
    if (!collapsed) {
      return null;
    }
    if (THERAPIST_ROLE_PATTERN.test(collapsed)) {
      return 'THERAPIST';
    }
    if (TRAINER_ROLE_PATTERN.test(collapsed)) {
      return 'TRAINER';
    }
    return null;
  }

  public isNoPreferenceMention(raw: string): boolean {
    const collapsed = raw.trim().replace(/\s+/g, ' ');
    if (!collapsed) {
      return false;
    }
    return NO_PREFERENCE_PATTERN.test(collapsed);
  }

  private normalizeProfessionalPreference(
    extraction: SchedulingExtractionResult,
    rawProfessionalOutcome: NormalizedFieldOutcome<string>,
    issues: SchedulingNormalizationIssue[],
  ): {
    professionalName: NormalizedFieldOutcome<string>;
    professionalPreference: NormalizedProfessionalPreference;
  } {
    const extractedPref = extraction.entities.professionalPreference;
    const rawMention = extractedPref?.rawMention ?? rawProfessionalOutcome.rawMention ?? null;

    if (extractedPref) {
      if (extractedPref.mode === 'ROLE_PREFERENCE') {
        const detectedRole =
          extractedPref.requestedRole ??
          (rawMention ? this.detectRoleFromMention(rawMention) : null);
        if (detectedRole) {
          this.removeProfessionalAmbiguousIssueIfOverridden(issues);
          return {
            professionalName: ABSENT_NAME_OUTCOME,
            professionalPreference: {
              mode: 'ROLE_PREFERENCE',
              requestedRole: detectedRole,
              rawMention,
              specificProfessionalName: null,
            },
          };
        }
        return {
          professionalName: ABSENT_NAME_OUTCOME,
          professionalPreference: {
            mode: 'UNSPECIFIED',
            requestedRole: null,
            rawMention: null,
            specificProfessionalName: null,
          },
        };
      }

      if (extractedPref.mode === 'NO_PREFERENCE') {
        this.removeProfessionalAmbiguousIssueIfOverridden(issues);
        return {
          professionalName: ABSENT_NAME_OUTCOME,
          professionalPreference: {
            mode: 'NO_PREFERENCE',
            requestedRole: null,
            rawMention,
            specificProfessionalName: null,
          },
        };
      }

      if (extractedPref.mode === 'UNSPECIFIED') {
        if (
          rawProfessionalOutcome.status === 'VALID' ||
          rawProfessionalOutcome.status === 'AMBIGUOUS'
        ) {
          return this.classifyMentionedProfessional(rawProfessionalOutcome, issues);
        }
        return {
          professionalName: ABSENT_NAME_OUTCOME,
          professionalPreference: {
            mode: 'UNSPECIFIED',
            requestedRole: null,
            rawMention: null,
            specificProfessionalName: null,
          },
        };
      }

      // extractedPref.mode === 'SPECIFIC_PROFESSIONAL'
      return this.classifyMentionedProfessional(rawProfessionalOutcome, issues);
    }

    return this.classifyMentionedProfessional(rawProfessionalOutcome, issues);
  }

  private classifyMentionedProfessional(
    rawProfessionalOutcome: NormalizedFieldOutcome<string>,
    issues: SchedulingNormalizationIssue[],
  ): {
    professionalName: NormalizedFieldOutcome<string>;
    professionalPreference: NormalizedProfessionalPreference;
  } {
    const raw = rawProfessionalOutcome.rawMention;
    if (rawProfessionalOutcome.status === 'ABSENT' || !raw) {
      return {
        professionalName: ABSENT_NAME_OUTCOME,
        professionalPreference: {
          mode: 'UNSPECIFIED',
          requestedRole: null,
          rawMention: null,
          specificProfessionalName: null,
        },
      };
    }

    const detectedRole = this.detectRoleFromMention(raw);
    if (detectedRole) {
      this.removeProfessionalAmbiguousIssueIfOverridden(issues);
      return {
        professionalName: ABSENT_NAME_OUTCOME,
        professionalPreference: {
          mode: 'ROLE_PREFERENCE',
          requestedRole: detectedRole,
          rawMention: raw,
          specificProfessionalName: null,
        },
      };
    }

    if (this.isNoPreferenceMention(raw)) {
      this.removeProfessionalAmbiguousIssueIfOverridden(issues);
      return {
        professionalName: ABSENT_NAME_OUTCOME,
        professionalPreference: {
          mode: 'NO_PREFERENCE',
          requestedRole: null,
          rawMention: raw,
          specificProfessionalName: null,
        },
      };
    }

    return {
      professionalName: rawProfessionalOutcome,
      professionalPreference: {
        mode: 'SPECIFIC_PROFESSIONAL',
        requestedRole: null,
        rawMention: raw,
        specificProfessionalName: rawProfessionalOutcome.normalizedValue,
      },
    };
  }

  private removeProfessionalAmbiguousIssueIfOverridden(
    issues: SchedulingNormalizationIssue[],
  ): void {
    for (let idx = issues.length - 1; idx >= 0; idx -= 1) {
      if (issues[idx]?.field === 'professionalName') {
        issues.splice(idx, 1);
      }
    }
  }

  private deriveOverallStatus(
    intent: keyof typeof SCHEDULING_INTENT_DEFINITIONS,
    issues: readonly SchedulingNormalizationIssue[],
  ): NormalizationOverallStatus {
    if (intent === 'UNKNOWN') {
      return 'UNSUPPORTED';
    }
    if (issues.some((i) => i.status === 'INVALID')) {
      return 'INVALID';
    }
    if (issues.some((i) => i.status === 'UNSUPPORTED')) {
      return 'UNSUPPORTED';
    }
    if (issues.some((i) => i.status === 'AMBIGUOUS')) {
      return 'AMBIGUOUS';
    }
    if (issues.some((i) => i.status === 'ABSENT')) {
      return 'INCOMPLETE';
    }
    return 'VALID';
  }
}
