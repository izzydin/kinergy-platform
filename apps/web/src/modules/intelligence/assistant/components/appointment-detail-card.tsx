import React from 'react';
import { ArrowRightLeft, CalendarCheck2, CalendarX2 } from 'lucide-react';
import type {
  ProposalConfirmationInteraction,
  SchedulingOperationKind,
} from '../types/scheduling-interaction.types';

export interface AppointmentDetailCardProps {
  readonly interaction: ProposalConfirmationInteraction;
  readonly children?: React.ReactNode;
}

const OPERATION_TITLES: Readonly<Record<SchedulingOperationKind, string>> = {
  BOOK: 'Confirmar nueva cita',
  RESCHEDULE: 'Confirmar reprogramación de cita',
  CANCEL: 'Confirmar cancelación de cita',
};

const STATUS_BADGE_LABELS: Readonly<Record<ProposalConfirmationInteraction['status'], string>> = {
  AWAITING_CONFIRMATION: 'Pendiente de confirmación',
  EXECUTING: 'Ejecutando',
  CONFIRMED: 'Confirmada',
  SUCCEEDED: 'Completada',
  REJECTED: 'Rechazada',
  EXPIRED: 'Expirada',
  FAILED: 'No completada',
  OUTCOME_UNKNOWN: 'Pendiente de verificación',
};

const CONSEQUENCE_STATEMENTS: Readonly<Record<SchedulingOperationKind, string>> = {
  BOOK: 'Se creará una nueva cita con los siguientes datos:',
  RESCHEDULE: 'Se modificará la cita existente con el siguiente cambio:',
  CANCEL: 'Se cancelará la siguiente cita:',
};

function OperationIcon({ type }: { readonly type: SchedulingOperationKind }) {
  if (type === 'RESCHEDULE') {
    return <ArrowRightLeft className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />;
  }
  if (type === 'CANCEL') {
    return <CalendarX2 className="h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />;
  }
  return <CalendarCheck2 className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />;
}

/**
 * Reusable, responsive appointment proposal & detail card for booking,
 * rescheduling, and cancellation confirmation flows.
 */
export const AppointmentDetailCard: React.FC<AppointmentDetailCardProps> = ({
  interaction,
  children,
}) => {
  return (
    <section
      data-testid="scheduling-proposal-card"
      aria-label={OPERATION_TITLES[interaction.operationType]}
      className="mt-3 w-full min-w-0 rounded-xl border border-primary/30 bg-card p-3 text-xs shadow-2xs"
    >
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-semibold text-foreground">
          <OperationIcon type={interaction.operationType} />
          <span className="break-words">{OPERATION_TITLES[interaction.operationType]}</span>
        </div>
        <span
          data-testid="proposal-status-badge"
          className="shrink-0 rounded-md bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
        >
          {STATUS_BADGE_LABELS[interaction.status]} ({interaction.status})
        </span>
      </div>

      <p
        data-testid="proposal-consequence-notice"
        className="mb-1.5 text-[11px] font-medium text-muted-foreground"
      >
        {CONSEQUENCE_STATEMENTS[interaction.operationType]}
      </p>

      {interaction.details && (
        <dl
          data-testid="proposal-structured-details"
          className="mb-2.5 grid grid-cols-1 gap-1 rounded-lg border border-border/60 bg-muted/30 p-2 text-[11px] sm:grid-cols-2"
        >
          {interaction.details.beneficiaryLabel && (
            <div>
              <dt className="text-muted-foreground">Cliente</dt>
              <dd className="font-medium text-foreground break-words">
                {interaction.details.beneficiaryLabel}
              </dd>
            </div>
          )}
          {interaction.details.professionalLabel && (
            <div>
              <dt className="text-muted-foreground">Profesional</dt>
              <dd className="font-medium text-foreground break-words">
                {interaction.details.professionalLabel}
              </dd>
            </div>
          )}
          {interaction.details.serviceLabel && (
            <div>
              <dt className="text-muted-foreground">Servicio</dt>
              <dd className="font-medium text-foreground break-words">
                {interaction.details.serviceLabel}
              </dd>
            </div>
          )}
          {interaction.details.facilityLabel && (
            <div>
              <dt className="text-muted-foreground">Sede</dt>
              <dd className="font-medium text-foreground break-words">
                {interaction.details.facilityLabel}
              </dd>
            </div>
          )}
          {interaction.details.slotLabel && (
            <div className="sm:col-span-2">
              <dt className="text-muted-foreground">Horario seleccionado</dt>
              <dd className="font-medium text-foreground break-words">
                {interaction.details.slotLabel}
              </dd>
            </div>
          )}
          {interaction.details.existingAppointmentLabel && (
            <div className="sm:col-span-2">
              <dt className="text-muted-foreground">Cita actual</dt>
              <dd className="font-medium text-foreground break-words">
                {interaction.details.existingAppointmentLabel}
              </dd>
            </div>
          )}
          {interaction.details.proposedSlotLabel && (
            <div className="sm:col-span-2">
              <dt className="text-muted-foreground">Nuevo horario propuesto</dt>
              <dd className="font-medium text-primary break-words">
                {interaction.details.proposedSlotLabel}
              </dd>
            </div>
          )}
          {interaction.details.cancellationReasonPrompt && (
            <div className="sm:col-span-2">
              <dt className="text-muted-foreground">Detalle requerido</dt>
              <dd className="font-medium text-foreground break-words">
                {interaction.details.cancellationReasonPrompt}
              </dd>
            </div>
          )}
        </dl>
      )}

      <p className="mb-3 break-words leading-relaxed text-foreground">{interaction.summary}</p>

      {children}
    </section>
  );
};
