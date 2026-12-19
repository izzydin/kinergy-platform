import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Clock, Loader2, RefreshCw } from 'lucide-react';
import { Button } from '@kinergy-platform/ui';
import type {
  ProposalConfirmationInteraction,
  SchedulingOperationKind,
  SchedulingTurnActionMetadata,
} from '../types/scheduling-interaction.types';
import { AppointmentDetailCard } from './appointment-detail-card';

export interface SchedulingProposalConfirmationProps {
  readonly interaction: ProposalConfirmationInteraction;
  readonly isSubmittingAction?: boolean;
  readonly onAction?: (params: {
    readonly userPrompt: string;
    readonly action?: SchedulingTurnActionMetadata;
  }) => void;
  readonly onReconcile?: () => void;
}

const CONFIRM_LABELS: Readonly<Record<SchedulingOperationKind, string>> = {
  BOOK: 'Confirmar reserva',
  RESCHEDULE: 'Confirmar cambio',
  CANCEL: 'Confirmar cancelación',
};

const CONFIRMING_LABELS: Readonly<Record<SchedulingOperationKind, string>> = {
  BOOK: 'Confirmando reserva...',
  RESCHEDULE: 'Confirmando cambio...',
  CANCEL: 'Confirmando cancelación...',
};

const CONFIRM_PROMPTS: Readonly<Record<SchedulingOperationKind, string>> = {
  BOOK: 'Confirmo la reserva de la cita',
  RESCHEDULE: 'Confirmo la reprogramación de la cita',
  CANCEL: 'Confirmo la cancelación de la cita',
};

function isProposalExpiredByTime(expiresAtIso: string): boolean {
  const parsed = Date.parse(expiresAtIso);
  if (Number.isNaN(parsed)) {
    return false;
  }
  return parsed <= Date.now();
}

/**
 * Explicit, operation-specific confirmation card bound strictly to the
 * backend-provided `operationId` and `proposalHash`.
 *
 * Client-side disabling and expiry checks are usability safeguards only;
 * the backend remains authoritative for confirmation integrity and execution.
 */
export const SchedulingProposalConfirmation: React.FC<SchedulingProposalConfirmationProps> = ({
  interaction,
  isSubmittingAction = false,
  onAction,
  onReconcile,
}) => {
  const [pendingDecision, setPendingDecision] = useState<'CONFIRM' | 'REJECT' | null>(null);
  const inFlightLockRef = useRef<boolean>(false);

  // Reset local submission lock when a new or modified proposal arrives.
  useEffect(() => {
    setPendingDecision(null);
    inFlightLockRef.current = false;
  }, [interaction.operationId, interaction.proposalHash, interaction.status]);

  // Clear local lock once parent submission finishes and proposal stays awaiting (e.g. recoverable error).
  useEffect(() => {
    if (!isSubmittingAction) {
      inFlightLockRef.current = false;
      setPendingDecision(null);
    }
  }, [isSubmittingAction]);

  const isExpired =
    interaction.status === 'EXPIRED' ||
    (interaction.status === 'AWAITING_CONFIRMATION' &&
      isProposalExpiredByTime(interaction.expiresAtIso));

  const canRespond =
    interaction.status === 'AWAITING_CONFIRMATION' && !isExpired && Boolean(onAction);

  const isLocked = isSubmittingAction || pendingDecision !== null;

  const handleDecision = (decision: 'CONFIRM' | 'REJECT') => {
    if (!canRespond || isLocked || inFlightLockRef.current || !onAction) {
      return;
    }

    inFlightLockRef.current = true;
    setPendingDecision(decision);

    if (decision === 'CONFIRM') {
      onAction({
        userPrompt: CONFIRM_PROMPTS[interaction.operationType],
        action: {
          actionType: 'CONFIRM_OPERATION',
          operationId: interaction.operationId,
          proposalHash: interaction.proposalHash,
        },
      });
    } else {
      onAction({
        userPrompt: 'Rechazar operación',
        action: {
          actionType: 'REJECT_OPERATION',
          operationId: interaction.operationId,
          proposalHash: interaction.proposalHash,
        },
      });
    }
  };

  return (
    <AppointmentDetailCard interaction={interaction}>
      {interaction.status === 'AWAITING_CONFIRMATION' && !isExpired && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant={interaction.operationType === 'CANCEL' ? 'destructive' : 'default'}
            disabled={!canRespond || isLocked}
            onClick={() => handleDecision('CONFIRM')}
            className="h-7 text-xs"
          >
            {pendingDecision === 'CONFIRM' ? (
              <>
                <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
                {CONFIRMING_LABELS[interaction.operationType]}
              </>
            ) : (
              CONFIRM_LABELS[interaction.operationType]
            )}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!canRespond || isLocked}
            onClick={() => handleDecision('REJECT')}
            className="h-7 text-xs"
          >
            {pendingDecision === 'REJECT' ? 'Rechazando...' : 'Rechazar'}
          </Button>
        </div>
      )}

      {(interaction.status === 'EXECUTING' || interaction.status === 'CONFIRMED') && (
        <div
          data-testid="proposal-executing-notice"
          role="status"
          aria-live="polite"
          className="flex items-center gap-1.5 text-[11px] font-medium text-primary"
        >
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          <span>Ejecutando operación en Kynergy...</span>
        </div>
      )}

      {isExpired && (
        <div
          data-testid="proposal-expired-notice"
          role="status"
          className="flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/5 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-200"
        >
          <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>Esta propuesta expiró. Solicita una nueva propuesta para continuar.</span>
        </div>
      )}

      {interaction.status === 'OUTCOME_UNKNOWN' && (
        <div
          data-testid="proposal-unknown-outcome-notice"
          role="status"
          aria-live="polite"
          className="mt-1 flex flex-col gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-2.5 py-2 text-[11px] text-amber-800 dark:text-amber-200"
        >
          <div className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>
              El resultado aún está siendo verificado. No confirmes ni repitas la operación hasta
              verificar el estado.
            </span>
          </div>
          {onReconcile && (
            <div>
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
        </div>
      )}
    </AppointmentDetailCard>
  );
};
