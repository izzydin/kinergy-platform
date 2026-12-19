import type { DiscoveredAppointmentSummary } from '../contracts/scheduling-appointment-discovery.contract';
import type { AvailableSlotItem } from '../contracts/scheduling-availability.contract';
import type {
  PendingCancelOperation,
  PendingRescheduleOperation,
} from '../contracts/scheduling-modification-operation.contract';

const SERVICE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  INITIAL_EVALUATION: 'Evaluación Inicial',
  FOLLOW_UP: 'Sesión de Seguimiento',
  KINESIOLOGY_SESSION: 'Sesión de Kinesiología',
  REHABILITATION: 'Rehabilitación',
  MASSAGE_THERAPY: 'Masoterapia',
  GROUP_CLASS: 'Clase Grupal',
});

export class SchedulingModificationPresenter {
  public formatRescheduleConfirmationSummary(operation: PendingRescheduleOperation): string {
    const orig = operation.originalAppointment;
    const prop = operation.proposedChanges;
    const tz = orig.facilityTimeZone;

    const origDate = this.formatDateInTimeZone(orig.startTimeIso, tz);
    const origStart = this.formatTimeInTimeZone(orig.startTimeIso, tz);
    const origEnd = this.formatTimeInTimeZone(orig.endTimeIso, tz);

    const newDate = this.formatDateInTimeZone(prop.newStartTimeIso, tz);
    const newStart = this.formatTimeInTimeZone(prop.newStartTimeIso, tz);
    const newEnd = this.formatTimeInTimeZone(prop.newEndTimeIso, tz);

    const serviceLabel = SERVICE_LABELS[orig.serviceType] ?? orig.serviceType;

    const lines = [
      '¿Confirmas el cambio de horario de esta cita?',
      '',
      'Cita actual:',
      `Cliente: ${orig.clientDisplayLabel}`,
      `Profesional: ${orig.therapistDisplayLabel}`,
      `Servicio: ${serviceLabel}`,
      `Fecha: ${origDate}`,
      `Horario: ${origStart}–${origEnd}`,
      '',
      'Nuevo horario:',
      `Fecha: ${newDate}`,
      `Horario: ${newStart}–${newEnd}`,
      `Sala: ${prop.newRoomId}`,
      '',
      'La cita actual permanecerá sin cambios hasta confirmar y ejecutar el cambio.',
      '¿Confirmas esta reprogramación?',
    ];

    return lines.join('\n');
  }

  public formatCancelConfirmationSummary(operation: PendingCancelOperation): string {
    const orig = operation.originalAppointment;
    const tz = orig.facilityTimeZone;

    const origDate = this.formatDateInTimeZone(orig.startTimeIso, tz);
    const origStart = this.formatTimeInTimeZone(orig.startTimeIso, tz);
    const origEnd = this.formatTimeInTimeZone(orig.endTimeIso, tz);
    const serviceLabel = SERVICE_LABELS[orig.serviceType] ?? orig.serviceType;

    const lines = [
      '¿Confirmas la cancelación de esta cita?',
      '',
      `Cliente: ${orig.clientDisplayLabel}`,
      `Profesional: ${orig.therapistDisplayLabel}`,
      `Servicio: ${serviceLabel}`,
      `Fecha: ${origDate}`,
      `Horario: ${origStart}–${origEnd}`,
      `Estado actual: ${orig.status}`,
      `Motivo: ${operation.reason}`,
      '',
      'La cita permanecerá activa hasta confirmar y ejecutar la cancelación.',
      '¿Confirmas que deseas cancelar esta cita?',
    ];

    return lines.join('\n');
  }

  public formatAppointmentDisambiguationPrompt(
    appointments: readonly DiscoveredAppointmentSummary[],
    timeZone: string,
    actionVerb: 'reprogramar' | 'cancelar' = 'reprogramar',
  ): string {
    const lines = [
      `Encontré varias citas que coinciden. ¿Cuál deseas ${actionVerb}? (Indica el número, fecha u horario):`,
    ];
    appointments.slice(0, 5).forEach((appt, idx) => {
      const date = this.formatDateInTimeZone(appt.startTimeIso, timeZone);
      const start = this.formatTimeInTimeZone(appt.startTimeIso, timeZone);
      const end = this.formatTimeInTimeZone(appt.endTimeIso, timeZone);
      lines.push(
        `${idx + 1}. ${appt.clientDisplayLabel} con ${appt.therapistDisplayLabel} — ${date} ${start}–${end} (${appt.status})`,
      );
    });
    return lines.join('\n');
  }

  public formatUnavailableRescheduleAlternatives(
    requestedTime24h: string,
    requestedDateIso: string,
    alternatives: readonly AvailableSlotItem[],
  ): string {
    if (alternatives.length === 0) {
      return `El horario ${requestedTime24h} del ${requestedDateIso} no está disponible y no hay otros horarios libres ese día. ¿Qué otra fecha te gustaría consultar?`;
    }
    const formatted = alternatives
      .slice(0, 5)
      .map((s) => s.localStartTime.slice(11, 16))
      .join(', ');
    return `El horario ${requestedTime24h} del ${requestedDateIso} no está disponible. Horarios disponibles ese día: ${formatted}. ¿Cuál prefieres?`;
  }

  private formatDateInTimeZone(iso: string, timeZone: string): string {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(iso));
    const y = parts.find((p) => p.type === 'year')?.value ?? '0000';
    const m = parts.find((p) => p.type === 'month')?.value ?? '01';
    const d = parts.find((p) => p.type === 'day')?.value ?? '01';
    return `${y}-${m}-${d}`;
  }

  private formatTimeInTimeZone(iso: string, timeZone: string): string {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(iso));
    const h = parts.find((p) => p.type === 'hour')?.value ?? '00';
    const m = parts.find((p) => p.type === 'minute')?.value ?? '00';
    return `${h}:${m}`;
  }
}
