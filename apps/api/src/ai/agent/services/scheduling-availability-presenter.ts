import type {
  AvailabilityCheckResult,
  AvailableSlotItem,
} from '../contracts/scheduling-availability.contract';

export const MAX_PRESENTED_AVAILABILITY_SLOTS = 10 as const;

export interface AvailabilityPresentationContext {
  readonly professionalLabel?: string | null;
  readonly clientLabel?: string | null;
  readonly requestedDateIso?: string | null;
}

/**
 * Formats backend-validated availability results into concise, non-fabricating
 * user-facing responses that preserve exact timestamps, timezone, chronological
 * ordering, and non-reservation disclaimers (AI-13.5.4).
 */
export class SchedulingAvailabilityPresenter {
  public formatResult(
    result: AvailabilityCheckResult,
    context: AvailabilityPresentationContext = {},
  ): string {
    if (result.status === 'AVAILABLE' && result.slots.length > 0) {
      const sorted = [...result.slots].sort(
        (a, b) => new Date(a.startTimeIso).getTime() - new Date(b.startTimeIso).getTime(),
      );
      const displayed = sorted.slice(0, MAX_PRESENTED_AVAILABILITY_SLOTS);
      const timeZone = displayed[0]?.timeZone ?? 'facility timezone';
      const dateLabel = context.requestedDateIso ?? displayed[0]?.localStartTime.slice(0, 10) ?? '';

      const subjectParts: string[] = [];
      if (context.clientLabel) {
        subjectParts.push(`para ${context.clientLabel}`);
      }
      if (context.professionalLabel) {
        subjectParts.push(`con ${context.professionalLabel}`);
      }
      if (dateLabel) {
        subjectParts.push(`el ${dateLabel}`);
      }

      const header =
        subjectParts.length > 0
          ? `Hay disponibilidad ${subjectParts.join(' ')} (${timeZone}):`
          : `Horarios disponibles (${timeZone}):`;

      const lines = displayed.map((slot) => `- ${this.formatSlotRange(slot)}`);
      const truncatedNote =
        result.truncated || sorted.length > displayed.length
          ? `\nMostrando ${displayed.length} de ${result.totalFound} horarios encontrados.`
          : '';

      return [
        header,
        '',
        ...lines,
        truncatedNote,
        '',
        'Estos horarios son opciones disponibles al momento de la consulta. Todavía no se ha creado ni reservado ninguna cita.',
      ]
        .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
        .join('\n')
        .trim();
    }

    if (result.status === 'NO_SLOTS') {
      return 'No hay horarios disponibles para la fecha y preferencias indicadas. ¿Quieres que consultemos otra fecha o franja horaria?';
    }

    return this.formatFailure(result.status, result.message);
  }

  public formatFailure(statusOrCode: string, safeMessage?: string): string {
    switch (statusOrCode) {
      case 'UNAUTHORIZED':
      case 'TOOL_UNAUTHORIZED':
        return 'No tienes autorización para consultar la disponibilidad de citas en este ámbito.';
      case 'UNSUPPORTED_CONFIG':
        return 'La configuración de zona horaria o agenda de la sede no permite consultar disponibilidad en este momento.';
      case 'INVALID_QUERY':
      case 'TOOL_INPUT_INVALID':
        return (
          safeMessage ??
          'La consulta de disponibilidad no es válida. Por favor verifica la fecha y los datos ingresados.'
        );
      default:
        return 'No fue posible consultar la disponibilidad en este momento debido a una falla operativa temporal. Por favor intenta nuevamente más tarde.';
    }
  }

  private formatSlotRange(slot: AvailableSlotItem): string {
    const startHhMm = this.formatTimeInZone(slot.startTimeIso, slot.timeZone);
    const endHhMm = this.formatTimeInZone(slot.endTimeIso, slot.timeZone);
    return `${startHhMm}–${endHhMm}`;
  }

  private formatTimeInZone(isoInstant: string, timeZone: string): string {
    const date = new Date(isoInstant);
    try {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(date);
      const hour = parts.find((p) => p.type === 'hour')?.value ?? '00';
      const minute = parts.find((p) => p.type === 'minute')?.value ?? '00';
      return `${hour}:${minute}`;
    } catch {
      return isoInstant;
    }
  }
}
