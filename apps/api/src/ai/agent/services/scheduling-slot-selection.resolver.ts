import type {
  AvailabilityCheckResult,
  AvailableSlotItem,
} from '../contracts/scheduling-availability.contract';

export type SlotSelectionResolution =
  | { readonly kind: 'NOT_A_SLOT_SELECTION' }
  | { readonly kind: 'NO_ACTIVE_SLOTS' }
  | { readonly kind: 'MATCHED'; readonly slot: AvailableSlotItem }
  | {
      readonly kind: 'AMBIGUOUS';
      readonly matchingSlots: readonly AvailableSlotItem[];
      readonly prompt: string;
    }
  | {
      readonly kind: 'NO_MATCH';
      readonly reason: 'OUT_OF_RANGE' | 'NO_MATCHING_SLOT' | 'EXPIRED_SLOTS';
      readonly prompt: string;
    };

const NEW_AVAILABILITY_OR_CHANGE_PATTERN =
  /\b(otro dia|otra fecha|otro profesional|otro terapeuta|cambiar (?:de )?(?:fecha|dia|profesional)|disponibilidad (?:para|el|en)|que horarios hay|tienen disponibilidad|hay horarios|para el (?:proximo|siguiente)|check availability|what about)\b/i;

const EXPLICIT_ORDINAL_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly index: number;
}> = [
  { pattern: /\b(primer|primero|primera|1ro|1ra|1°|opcion 1|numero 1)\b/i, index: 0 },
  { pattern: /\b(segundo|segunda|2do|2da|2°|opcion 2|numero 2)\b/i, index: 1 },
  { pattern: /\b(tercero|tercera|tercer|3ro|3ra|3°|opcion 3|numero 3)\b/i, index: 2 },
  { pattern: /\b(cuarto|cuarta|4to|4ta|4°|opcion 4|numero 4)\b/i, index: 3 },
  { pattern: /\b(quinto|quinta|5to|5ta|5°|opcion 5|numero 5)\b/i, index: 4 },
  { pattern: /\b(sexto|sexta|6to|6ta|6°|opcion 6|numero 6)\b/i, index: 5 },
  { pattern: /\b(septimo|septima|7mo|7ma|7°|opcion 7|numero 7)\b/i, index: 6 },
  { pattern: /\b(octavo|octava|8vo|8ma|8°|opcion 8|numero 8)\b/i, index: 7 },
  { pattern: /\b(noveno|novena|9no|9na|9°|opcion 9|numero 9)\b/i, index: 8 },
  { pattern: /\b(decimo|decima|10mo|10ma|10°|opcion 10|numero 10)\b/i, index: 9 },
];

const SPANISH_HOUR_WORDS: Readonly<Record<string, number>> = {
  una: 1,
  uno: 1,
  dos: 2,
  tres: 3,
  cuatro: 4,
  cinco: 5,
  seis: 6,
  siete: 7,
  ocho: 8,
  nueve: 9,
  diez: 10,
  once: 11,
  doce: 12,
};

const WEEKDAY_NAME_TO_INDEX: Readonly<Record<string, number>> = {
  domingo: 0,
  lunes: 1,
  martes: 2,
  miercoles: 3,
  jueves: 4,
  viernes: 5,
  sabado: 6,
};

function stripDiacritics(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function getLocalSlotParts(
  slot: AvailableSlotItem,
  facilityTimeZone: string,
): { dateIso: string; hour: number; minute: number; weekday: number } {
  const tz = slot.timeZone || facilityTimeZone;
  const date = new Date(slot.startTimeIso);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hour12: false,
  }).formatToParts(date);

  const getPart = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const year = getPart('year');
  const month = getPart('month');
  const day = getPart('day');
  let hour = Number(getPart('hour'));
  if (hour === 24) hour = 0;
  const minute = Number(getPart('minute'));

  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  const weekday = weekdayMap[getPart('weekday')] ?? date.getUTCDay();

  return {
    dateIso: `${year}-${month}-${day}`,
    hour,
    minute,
    weekday,
  };
}

function formatSlotTimeShort(slot: AvailableSlotItem, facilityTimeZone: string): string {
  const { hour, minute } = getLocalSlotParts(slot, facilityTimeZone);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/**
 * Pure deterministic resolver for natural-language appointment slot selections
 * against an active, non-expired `AvailabilityCheckResult`.
 *
 * Never invents slots, never confirms or creates appointments, and never accesses persistence.
 */
export class SchedulingSlotSelectionResolver {
  public looksLikeSlotSelection(utterance: string): boolean {
    const normalized = stripDiacritics(utterance.trim().toLowerCase());
    if (!normalized || NEW_AVAILABILITY_OR_CHANGE_PATTERN.test(normalized)) {
      return false;
    }

    if (EXPLICIT_ORDINAL_PATTERNS.some((entry) => entry.pattern.test(normalized))) {
      return true;
    }
    if (/\b(ultimo|ultima|mas temprano|mas tarde)\b/i.test(normalized)) {
      return true;
    }
    if (
      /\b(de la manana|en la manana|por la manana|de la tarde|en la tarde|por la tarde|de la noche|en la noche)\b/i.test(
        normalized,
      )
    ) {
      return true;
    }
    if (this.extractTimeCandidate(normalized) !== null) {
      return true;
    }
    return false;
  }

  public resolve(params: {
    readonly utterance: string;
    readonly availabilityResult: AvailabilityCheckResult | null | undefined;
    readonly facilityTimeZone: string;
    readonly referenceNow?: Date;
  }): SlotSelectionResolution {
    const { utterance, availabilityResult, facilityTimeZone, referenceNow } = params;
    if (
      !availabilityResult ||
      availabilityResult.status !== 'AVAILABLE' ||
      availabilityResult.slots.length === 0
    ) {
      return { kind: 'NO_ACTIVE_SLOTS' };
    }

    const normalized = stripDiacritics(utterance.trim().toLowerCase());
    if (!normalized || NEW_AVAILABILITY_OR_CHANGE_PATTERN.test(normalized)) {
      return { kind: 'NOT_A_SLOT_SELECTION' };
    }

    const nowMs = (referenceNow ?? new Date()).getTime();
    const activeSlots = availabilityResult.slots.filter(
      (s) => new Date(s.startTimeIso).getTime() > nowMs,
    );
    if (activeSlots.length === 0) {
      return {
        kind: 'NO_MATCH',
        reason: 'EXPIRED_SLOTS',
        prompt:
          'Los horarios mostrados anteriormente ya vencieron. Por favor solicita una nueva consulta de disponibilidad.',
      };
    }

    // 1. Ordinal selection (against the offered list in order)
    for (const entry of EXPLICIT_ORDINAL_PATTERNS) {
      if (entry.pattern.test(normalized)) {
        if (entry.index >= activeSlots.length) {
          return {
            kind: 'NO_MATCH',
            reason: 'OUT_OF_RANGE',
            prompt: `Solo hay ${activeSlots.length} horario(s) disponible(s) en la lista (${this.formatSlotListSummary(activeSlots, facilityTimeZone)}). ¿Cuál prefieres?`,
          };
        }
        return { kind: 'MATCHED', slot: activeSlots[entry.index]! };
      }
    }

    if (/\b(ultimo|ultima|el mas tarde|mas tarde)\b/i.test(normalized)) {
      return { kind: 'MATCHED', slot: activeSlots[activeSlots.length - 1]! };
    }

    if (/\b(el mas temprano|mas temprano)\b/i.test(normalized)) {
      return { kind: 'MATCHED', slot: activeSlots[0]! };
    }

    // 2. Date / weekday filter (if mentioned)
    const dateFilter = this.extractDateFilter(normalized);
    let candidatePool = activeSlots;
    if (dateFilter !== null) {
      candidatePool = activeSlots.filter((slot) => {
        const parts = getLocalSlotParts(slot, facilityTimeZone);
        if (dateFilter.isoDate) {
          return parts.dateIso === dateFilter.isoDate;
        }
        if (dateFilter.weekday !== undefined) {
          return parts.weekday === dateFilter.weekday;
        }
        return true;
      });

      if (candidatePool.length === 0) {
        return { kind: 'NOT_A_SLOT_SELECTION' };
      }
    }

    // 3. Exact time selection (e.g., "10:00", "las diez", "las 3 de la tarde")
    const timeCandidate = this.extractTimeCandidate(normalized);
    if (timeCandidate !== null) {
      const matching = candidatePool.filter((slot) => {
        const parts = getLocalSlotParts(slot, facilityTimeZone);
        if (parts.minute !== timeCandidate.minute) {
          return false;
        }
        if (timeCandidate.meridiem === 'AM') {
          const expectedHour = timeCandidate.hour === 12 ? 0 : timeCandidate.hour;
          return parts.hour === expectedHour;
        }
        if (timeCandidate.meridiem === 'PM') {
          const expectedHour =
            timeCandidate.hour < 12 ? timeCandidate.hour + 12 : timeCandidate.hour;
          return parts.hour === expectedHour;
        }
        // Unqualified 12h/24h number: match exact hour or +12 for daytime hours (1..11)
        return (
          parts.hour === timeCandidate.hour ||
          (timeCandidate.hour >= 1 &&
            timeCandidate.hour <= 11 &&
            parts.hour === timeCandidate.hour + 12)
        );
      });

      if (matching.length === 1) {
        return { kind: 'MATCHED', slot: matching[0]! };
      }
      if (matching.length > 1) {
        return {
          kind: 'AMBIGUOUS',
          matchingSlots: matching,
          prompt: `Encontré ${matching.length} horarios que coinciden (${this.formatSlotListSummary(matching, facilityTimeZone)}). ¿Cuál prefieres?`,
        };
      }
      return {
        kind: 'NO_MATCH',
        reason: 'NO_MATCHING_SLOT',
        prompt: `El horario solicitado no está entre las opciones disponibles (${this.formatSlotListSummary(activeSlots, facilityTimeZone)}). ¿Cuál prefieres?`,
      };
    }

    // 4. Period-of-day selection (e.g., "de la mañana", "de la tarde", "de la noche")
    const period = this.extractPeriodFilter(normalized);
    if (period !== null) {
      const matching = candidatePool.filter((slot) => {
        const { hour } = getLocalSlotParts(slot, facilityTimeZone);
        if (period === 'MORNING') return hour < 12;
        if (period === 'AFTERNOON') return hour >= 12 && hour < 18;
        return hour >= 18;
      });

      if (matching.length === 1) {
        return { kind: 'MATCHED', slot: matching[0]! };
      }
      if (matching.length > 1) {
        return {
          kind: 'AMBIGUOUS',
          matchingSlots: matching,
          prompt: `Hay ${matching.length} horarios disponibles en ese bloque (${this.formatSlotListSummary(matching, facilityTimeZone)}). ¿Cuál prefieres?`,
        };
      }
      return {
        kind: 'NO_MATCH',
        reason: 'NO_MATCHING_SLOT',
        prompt: `No hay horarios disponibles en ese bloque. Las opciones ofrecidas son: ${this.formatSlotListSummary(activeSlots, facilityTimeZone)}. ¿Cuál prefieres?`,
      };
    }

    // Date-only match (e.g. "El martes")
    if (dateFilter !== null) {
      if (candidatePool.length === 1) {
        return { kind: 'MATCHED', slot: candidatePool[0]! };
      }
      return {
        kind: 'AMBIGUOUS',
        matchingSlots: candidatePool,
        prompt: `Hay ${candidatePool.length} horarios disponibles ese día (${this.formatSlotListSummary(candidatePool, facilityTimeZone)}). ¿Cuál prefieres?`,
      };
    }

    return { kind: 'NOT_A_SLOT_SELECTION' };
  }

  private extractDateFilter(
    normalized: string,
  ): { readonly isoDate?: string; readonly weekday?: number } | null {
    const isoMatch = normalized.match(/\b(\d{4}-\d{2}-\d{2})\b/);
    if (isoMatch?.[1]) {
      return { isoDate: isoMatch[1] };
    }
    for (const [name, weekday] of Object.entries(WEEKDAY_NAME_TO_INDEX)) {
      if (new RegExp(`\\b${name}\\b`, 'i').test(normalized)) {
        return { weekday };
      }
    }
    return null;
  }

  private extractPeriodFilter(normalized: string): 'MORNING' | 'AFTERNOON' | 'EVENING' | null {
    if (/\b(de la manana|en la manana|por la manana)\b/i.test(normalized)) {
      return 'MORNING';
    }
    if (/\b(de la tarde|en la tarde|por la tarde)\b/i.test(normalized)) {
      return 'AFTERNOON';
    }
    if (/\b(de la noche|en la noche|por la noche)\b/i.test(normalized)) {
      return 'EVENING';
    }
    return null;
  }

  private extractTimeCandidate(normalized: string): {
    readonly hour: number;
    readonly minute: number;
    readonly meridiem: 'AM' | 'PM' | null;
  } | null {
    // 1. Numeric HH:mm or H[:mm] am/pm or "las H[:mm]"
    const numericMatch = normalized.match(
      /(?:\b(?:a\s+)?las?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.|de la manana|de la tarde|de la noche)?\b/i,
    );
    if (numericMatch && numericMatch[1]) {
      const hasTimeSignal =
        Boolean(numericMatch[2]) ||
        Boolean(numericMatch[3]) ||
        /\b(?:a\s+)?las?\s+\d{1,2}\b/i.test(normalized);
      if (hasTimeSignal) {
        const hour = Number(numericMatch[1]);
        const minute = numericMatch[2] ? Number(numericMatch[2]) : 0;
        if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
          const qual = (numericMatch[3] ?? '').toLowerCase();
          const meridiem =
            qual.includes('am') || qual.includes('a.m') || qual.includes('manana')
              ? 'AM'
              : qual.includes('pm') ||
                  qual.includes('p.m') ||
                  qual.includes('tarde') ||
                  qual.includes('noche')
                ? 'PM'
                : null;
          return { hour, minute, meridiem };
        }
      }
    }

    // 2. Spanish hour words: "a las diez", "de las diez y media", "las tres de la tarde"
    const wordKeys = Object.keys(SPANISH_HOUR_WORDS).join('|');
    const wordMatch = normalized.match(
      new RegExp(
        `\\b(?:a\\s+|de\\s+)?las?\\s+(${wordKeys})(?:\\s+y\\s+(media|cuarto))?(?:\\s+(de la manana|de la tarde|de la noche|am|pm))?\\b`,
        'i',
      ),
    );
    if (wordMatch && wordMatch[1]) {
      const hour = SPANISH_HOUR_WORDS[wordMatch[1].toLowerCase()];
      if (hour !== undefined) {
        const minuteWord = wordMatch[2]?.toLowerCase();
        const minute = minuteWord === 'media' ? 30 : minuteWord === 'cuarto' ? 15 : 0;
        const qual = (wordMatch[3] ?? '').toLowerCase();
        const meridiem =
          qual.includes('am') || qual.includes('manana')
            ? 'AM'
            : qual.includes('pm') || qual.includes('tarde') || qual.includes('noche')
              ? 'PM'
              : null;
        return { hour, minute, meridiem };
      }
    }

    return null;
  }

  private formatSlotListSummary(
    slots: readonly AvailableSlotItem[],
    facilityTimeZone: string,
  ): string {
    return slots.map((s) => formatSlotTimeShort(s, facilityTimeZone)).join(', ');
  }
}
