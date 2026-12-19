import type { FacilityOperatingHours } from '../contracts/scheduling-availability.contract';

export type ParsedAvailabilityTimePreference =
  | { readonly kind: 'NONE' }
  | { readonly kind: 'EXACT_TIME'; readonly preferredTime24h: string }
  | {
      readonly kind: 'WINDOW';
      readonly operatingHours: FacilityOperatingHours;
      readonly label: string;
    }
  | { readonly kind: 'AMBIGUOUS'; readonly reason: string };

/**
 * Deterministically interprets read-only availability time preferences (morning,
 * afternoon, bounded ranges, "after X") into bounded FacilityOperatingHours
 * windows without guessing ambiguous expressions or mutating exact-time rules.
 */
export class SchedulingAvailabilityPreferenceParser {
  public parse(
    rawMention: string | null | undefined,
    normalizedTime24h?: string | null,
  ): ParsedAvailabilityTimePreference {
    const raw = (rawMention ?? '').trim();
    if (!raw) {
      if (normalizedTime24h) {
        return { kind: 'EXACT_TIME', preferredTime24h: normalizedTime24h };
      }
      return { kind: 'NONE' };
    }

    const lower = raw.toLowerCase();

    if (/\b(any\s*time|cualquier\s*hora(rio)?|todo\s*el\s*d[ií]a)\b/i.test(lower)) {
      return {
        kind: 'WINDOW',
        operatingHours: { startHour: 8, endHour: 20 },
        label: 'full day',
      };
    }

    if (
      /\b(in\s+the\s+morning|por\s+la\s+ma[ñn]ana|en\s+la\s+ma[ñn]ana|de\s+la\s+ma[ñn]ana|morning)\b/i.test(
        lower,
      )
    ) {
      return {
        kind: 'WINDOW',
        operatingHours: { startHour: 8, endHour: 12 },
        label: 'morning (08:00–12:00)',
      };
    }

    if (
      /\b(in\s+the\s+afternoon|por\s+la\s+tarde|en\s+la\s+tarde|durante\s+la\s+tarde|de\s+la\s+tarde|afternoon)\b/i.test(
        lower,
      )
    ) {
      return {
        kind: 'WINDOW',
        operatingHours: { startHour: 12, endHour: 18 },
        label: 'afternoon (12:00–18:00)',
      };
    }

    if (/\b(in\s+the\s+evening|por\s+la\s+noche|en\s+la\s+noche|evening|night)\b/i.test(lower)) {
      return {
        kind: 'WINDOW',
        operatingHours: { startHour: 18, endHour: 21 },
        label: 'evening (18:00–21:00)',
      };
    }

    // "después de las 15", "despues de las 3 pm", "after 10", "after 3 pm"
    const afterMatch =
      /\b(?:despu[eé]s\s+de\s+(?:las\s+)?|after\s+)(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(
        lower,
      );
    if (afterMatch) {
      const hour = this.resolveHour(Number(afterMatch[1]), afterMatch[3]);
      if (hour === null || hour >= 23) {
        return {
          kind: 'AMBIGUOUS',
          reason: `Could not unambiguously determine the start hour for "${raw}".`,
        };
      }
      return {
        kind: 'WINDOW',
        operatingHours: { startHour: hour, endHour: 20 },
        label: `from ${String(hour).padStart(2, '0')}:00`,
      };
    }

    // "entre las 9 y las 12", "between 9 and 12", "de 9 a 12", "9-12"
    const rangeMatch =
      /(?:entre\s+(?:las\s+)?|between\s+|de\s+)?(\d{1,2})(?::\d{2})?\s*(am|pm)?\s*(?:-|to|until|y\s+las|y|and|a\s+las|a|hasta)\s*(\d{1,2})(?::\d{2})?\s*(am|pm)?/i.exec(
        lower,
      );
    if (rangeMatch) {
      const startHour = this.resolveHour(Number(rangeMatch[1]), rangeMatch[2]);
      const endHour = this.resolveHour(Number(rangeMatch[3]), rangeMatch[4]);
      if (startHour === null || endHour === null || startHour >= endHour || endHour > 24) {
        return {
          kind: 'AMBIGUOUS',
          reason: `Could not unambiguously interpret the time range "${raw}".`,
        };
      }
      return {
        kind: 'WINDOW',
        operatingHours: { startHour, endHour },
        label: `${String(startHour).padStart(2, '0')}:00–${String(endHour).padStart(2, '0')}:00`,
      };
    }

    if (normalizedTime24h) {
      return { kind: 'EXACT_TIME', preferredTime24h: normalizedTime24h };
    }

    return { kind: 'NONE' };
  }

  private resolveHour(rawHour: number, meridiem?: string): number | null {
    if (!Number.isInteger(rawHour) || rawHour < 0 || rawHour > 24) {
      return null;
    }
    if (meridiem) {
      if (rawHour < 1 || rawHour > 12) {
        return null;
      }
      const lowerM = meridiem.toLowerCase();
      const base = rawHour % 12;
      return lowerM === 'pm' ? base + 12 : base;
    }
    return rawHour;
  }
}
