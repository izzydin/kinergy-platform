import React from 'react';
import { AlertTriangle, Calendar, CheckCircle2, RefreshCw, XCircle } from 'lucide-react';
import { useInRouterContext, useNavigate } from 'react-router-dom';
import { Button } from '@kinergy-platform/ui';
import type {
  OperationErrorInteraction,
  OperationResultInteraction,
  SchedulingOperationErrorCode,
  SchedulingOperationOutcomeCode,
} from '../types/scheduling-interaction.types';

export interface SchedulingOutcomeCardProps {
  readonly interaction: OperationResultInteraction | OperationErrorInteraction;
  readonly isSubmittingAction?: boolean;
  readonly onReconcile?: () => void;
}

const RESULT_LABELS: Readonly<Record<SchedulingOperationOutcomeCode, string>> = {
  CREATED: 'Cita agendada',
  RESCHEDULED: 'Cita reprogramada',
  CANCELLED: 'Cita cancelada',
  ALREADY_COMPLETED: 'Operación ya completada',
};

const ERROR_GUIDANCE: Readonly<Record<SchedulingOperationErrorCode, string>> = {
  UNAUTHORIZED: 'No tienes autorización actual para realizar esta operación.',
  SLOT_CONFLICT: 'El horario seleccionado ya no está disponible. Elige otro horario.',
  STALE_APPOINTMENT_STATE:
    'La cita cambió antes de confirmar. Solicita una actualización para continuar.',
  EXPIRED: 'La propuesta expiró. Solicita una nueva propuesta para continuar.',
  OUTCOME_UNKNOWN:
    'No se pudo confirmar si la operación se completó en el servidor. Verifica el estado antes de reintentar.',
  VALIDATION_FAILED: 'Los datos de la operación no superaron la validación del servidor.',
};

const CalendarNavigationButton: React.FC = () => {
  const navigate = useNavigate();
  return (
    <div className="mt-2 flex gap-2">
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => navigate('/scheduling')}
        className="h-7 text-xs"
      >
        <Calendar className="mr-1 h-3 w-3" aria-hidden="true" />
        Ver en calendario
      </Button>
    </div>
  );
};

/**
 * Authoritative outcome & reconciliation card for scheduling mutations.
 *
 * - Displays success ONLY when the backend emits `OPERATION_RESULT`.
 * - For `OUTCOME_UNKNOWN`, never claims success or failure and surfaces `Verificar estado`.
 */
export const SchedulingOutcomeCard: React.FC<SchedulingOutcomeCardProps> = ({
  interaction,
  isSubmittingAction = false,
  onReconcile,
}) => {
  const inRouterContext = useInRouterContext();

  if (interaction.kind === 'OPERATION_RESULT') {
    return (
      <section
        data-testid="scheduling-result-card"
        role="status"
        aria-live="polite"
        className="mt-3 rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-3 text-xs"
      >
        <div className="mb-1 flex items-center gap-2 font-semibold text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{RESULT_LABELS[interaction.outcome]}</span>
        </div>
        <p className="break-words leading-relaxed text-foreground">{interaction.summary}</p>
        {inRouterContext && interaction.outcome === 'CREATED' && <CalendarNavigationButton />}
      </section>
    );
  }

  const isUnknownOutcome = interaction.errorCode === 'OUTCOME_UNKNOWN';

  return (
    <section
      data-testid="scheduling-error-card"
      role="alert"
      className={
        isUnknownOutcome
          ? 'mt-3 rounded-xl border border-amber-500/40 bg-amber-500/5 p-3 text-xs'
          : 'mt-3 rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-xs'
      }
    >
      <div
        className={
          isUnknownOutcome
            ? 'mb-1 flex items-center gap-2 font-semibold text-amber-800 dark:text-amber-200'
            : 'mb-1 flex items-center gap-2 font-semibold text-destructive'
        }
      >
        {isUnknownOutcome ? (
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
        ) : (
          <XCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
        )}
        <span>
          {isUnknownOutcome
            ? `Resultado pendiente de verificación (${interaction.errorCode})`
            : `No se pudo completar la operación (${interaction.errorCode})`}
        </span>
      </div>
      <p className="break-words leading-relaxed text-muted-foreground">{interaction.message}</p>
      <p className="mt-1 text-[11px] text-muted-foreground">
        {ERROR_GUIDANCE[interaction.errorCode]}
      </p>
      {interaction.reconcilable && onReconcile && (
        <div className="mt-2 flex gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={isSubmittingAction}
            onClick={onReconcile}
            className="h-7 text-xs"
          >
            <RefreshCw className="mr-1 h-3 w-3" aria-hidden="true" />
            Verificar estado
          </Button>
        </div>
      )}
    </section>
  );
};
