import type { AvailableSlotItem } from '../contracts/scheduling-availability.contract';
import type { PendingBookingOperation } from '../contracts/scheduling-booking-operation.contract';

/**
 * Deterministically formats booking confirmation summaries and slot-selection
 * prompts from backend-validated data without fabricating availability or
 * implying that an appointment has already been created (AI-13.6.3).
 */
export class SchedulingBookingPresenter {
  public formatConfirmationSummary(operation: PendingBookingOperation): string {
    const { snapshot } = operation;
    const startHhMm = this.formatTimeInZone(snapshot.startTimeIso, snapshot.facilityTimeZone);
    const endHhMm = this.formatTimeInZone(snapshot.endTimeIso, snapshot.facilityTimeZone);
    const dateIso = this.formatDateInZone(snapshot.startTimeIso, snapshot.facilityTimeZone);

    const lines = [
      'Por favor confirma los detalles de la cita propuesta:',
      '',
      `Cliente: ${snapshot.clientDisplayLabel}`,
      `Profesional: ${snapshot.therapistDisplayLabel}`,
      `Servicio: ${snapshot.serviceType}`,
      `Fecha: ${dateIso}`,
      `Horario: ${startHhMm}–${endHhMm} (${snapshot.facilityTimeZone})`,
    ];

    if (snapshot.facilityId) {
      lines.push(`Sede: ${snapshot.facilityId}`);
    }

    lines.push('', 'Todavía no se ha creado ninguna cita. ¿Confirmas la creación de esta cita?');
    return lines.join('\n');
  }

  public formatSlotOptionsPrompt(
    slots: readonly AvailableSlotItem[],
    unavailableRequestedTime?: string | null,
  ): string {
    const timeZone = slots[0]?.timeZone ?? 'facility timezone';
    const options = slots
      .slice(0, 8)
      .map(
        (s) =>
          `- ${this.formatTimeInZone(s.startTimeIso, s.timeZone)}–${this.formatTimeInZone(s.endTimeIso, s.timeZone)}`,
      )
      .join('\n');

    if (unavailableRequestedTime) {
      return `El horario ${unavailableRequestedTime} ya no está disponible. Horarios disponibles actualmente (${timeZone}):\n\n${options}\n\n¿Cuál de estos horarios prefieres?`;
    }

    return `Estos son los horarios disponibles actualmente (${timeZone}):\n\n${options}\n\n¿Qué horario prefieres para la cita?`;
  }

  private formatTimeInZone(isoInstant: string, timeZone: string): string {
    try {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(new Date(isoInstant));
      const hour = parts.find((p) => p.type === 'hour')?.value ?? '00';
      const minute = parts.find((p) => p.type === 'minute')?.value ?? '00';
      return `${hour}:${minute}`;
    } catch {
      return isoInstant;
    }
  }

  private formatDateInZone(isoInstant: string, timeZone: string): string {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(new Date(isoInstant));
      const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
      const month = parts.find((p) => p.type === 'month')?.value ?? '01';
      const day = parts.find((p) => p.type === 'day')?.value ?? '01';
      return `${year}-${month}-${day}`;
    } catch {
      return isoInstant.slice(0, 10);
    }
  }
}
