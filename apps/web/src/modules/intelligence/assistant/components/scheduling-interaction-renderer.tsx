import React from 'react';
import { HelpCircle, UserCheck } from 'lucide-react';
import { Button } from '@kinergy-platform/ui';
import type {
  SchedulingTurnActionMetadata,
  SchedulingUiInteractionDto,
} from '../types/scheduling-interaction.types';
import { AvailabilitySlotSelector } from './availability-slot-selector';
import { SchedulingProposalConfirmation } from './scheduling-proposal-confirmation';
import { SchedulingOutcomeCard } from './scheduling-outcome-card';

export interface SchedulingInteractionRendererProps {
  readonly interaction?: SchedulingUiInteractionDto;
  readonly isInvalid?: boolean;
  readonly isSubmittingAction?: boolean;
  readonly onAction?: (params: {
    readonly userPrompt: string;
    readonly action?: SchedulingTurnActionMetadata;
  }) => void;
  readonly onReconcile?: () => void;
}

/**
 * Renders versioned structured scheduling UI interactions inline inside AssistantMessage.
 * Preserves prose and RAG citations while keeping scheduling state strictly backend-authoritative.
 */
export const SchedulingInteractionRenderer: React.FC<SchedulingInteractionRendererProps> = ({
  interaction,
  isInvalid,
  isSubmittingAction = false,
  onAction,
  onReconcile,
}) => {
  if (isInvalid) {
    return (
      <div
        data-testid="scheduling-interaction-invalid"
        role="note"
        className="mt-3 rounded-xl border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-muted-foreground"
      >
        No se pudo mostrar el detalle estructurado de la cita en esta versión.
      </div>
    );
  }

  if (!interaction) {
    return null;
  }

  switch (interaction.kind) {
    case 'SCHEDULING_CLARIFICATION':
      return (
        <section
          data-testid="scheduling-clarification-card"
          aria-label="Aclaración de cita"
          className="mt-3 w-full min-w-0 rounded-xl border border-border/70 bg-muted/30 p-3 text-xs"
        >
          <div className="flex items-start gap-2">
            <HelpCircle className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <div className="flex flex-col gap-2 min-w-0">
              <p className="font-medium text-foreground break-words">{interaction.prompt}</p>
              {interaction.candidateOptions.length > 0 && (
                <div
                  role="group"
                  aria-label="Opciones de aclaración"
                  className="flex flex-wrap gap-1.5"
                >
                  {interaction.candidateOptions.map((opt) => (
                    <Button
                      key={opt.id}
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={isSubmittingAction || !onAction}
                      onClick={() => onAction?.({ userPrompt: opt.label })}
                      className="h-7 text-xs focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-hidden"
                    >
                      {opt.label}
                    </Button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>
      );

    case 'IDENTITY_DISAMBIGUATION':
      return (
        <section
          data-testid="scheduling-disambiguation-card"
          aria-label="Selección de persona"
          className="mt-3 w-full min-w-0 rounded-xl border border-border/70 bg-muted/30 p-3 text-xs"
        >
          <div className="flex items-center gap-2 font-medium text-foreground mb-2">
            <UserCheck className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <span className="break-words">
              {interaction.entityRole === 'CLIENT'
                ? 'Selecciona el cliente correcto:'
                : 'Selecciona el profesional correcto:'}
            </span>
          </div>
          <div role="group" aria-label="Candidatos disponibles" className="flex flex-wrap gap-1.5">
            {interaction.candidates.map((cand) => (
              <Button
                key={cand.id}
                type="button"
                size="sm"
                variant="outline"
                disabled={isSubmittingAction || !onAction}
                onClick={() =>
                  onAction?.({
                    userPrompt: cand.label,
                    action: {
                      actionType: 'SELECT_CANDIDATE',
                      entityRole: interaction.entityRole,
                      candidateId: cand.id,
                    },
                  })
                }
                className="h-7 text-xs focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-hidden"
              >
                {cand.label}
              </Button>
            ))}
          </div>
        </section>
      );

    case 'AVAILABILITY_SLOTS':
      return (
        <AvailabilitySlotSelector
          interaction={interaction}
          isSubmittingAction={isSubmittingAction}
          onSelectSlot={onAction}
        />
      );

    case 'PROPOSAL_CONFIRMATION':
      return (
        <SchedulingProposalConfirmation
          interaction={interaction}
          isSubmittingAction={isSubmittingAction}
          onAction={onAction}
          onReconcile={onReconcile}
        />
      );

    case 'OPERATION_RESULT':
    case 'OPERATION_ERROR':
      return (
        <SchedulingOutcomeCard
          interaction={interaction}
          isSubmittingAction={isSubmittingAction}
          onReconcile={onReconcile}
        />
      );
  }
};
