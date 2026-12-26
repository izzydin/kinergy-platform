import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import {
  SchedulingInteractionRenderer,
  SchedulingOutcomeCard,
  SchedulingProposalConfirmation,
} from '../components';
import {
  SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
  type OperationErrorInteraction,
  type OperationResultInteraction,
  type ProposalConfirmationInteraction,
} from '../types/scheduling-interaction.types';

function makeProposal(
  overrides?: Partial<ProposalConfirmationInteraction>,
): ProposalConfirmationInteraction {
  return {
    kind: 'PROPOSAL_CONFIRMATION',
    schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
    operationType: 'BOOK',
    operationId: 'op-book-1',
    proposalHash: 'hash-book-1',
    expiresAtIso: '2099-12-20T14:30:00.000Z',
    summary: 'Nueva cita para Carlos López con Lic. María Pérez el 2026-12-20 de 10:00 a 11:00.',
    status: 'AWAITING_CONFIRMATION',
    ...overrides,
  };
}

describe('AI-13.10.5 — Confirmation and Mutation Interaction Lifecycle', () => {
  describe('Operation-specific confirmation and rejection', () => {
    it('confirms booking with operation-specific button and exact operationId + proposalHash', () => {
      const onAction = jest.fn();
      render(
        <SchedulingProposalConfirmation
          interaction={makeProposal({
            operationType: 'BOOK',
            details: {
              beneficiaryLabel: 'Carlos López',
              professionalLabel: 'Lic. María Pérez',
              serviceLabel: 'Kinesiología',
              facilityLabel: 'Sede Central',
              slotLabel: '2026-12-20 · 10:00 - 11:00',
            },
          })}
          onAction={onAction}
        />,
      );

      expect(screen.getByTestId('proposal-consequence-notice')).toHaveTextContent(
        'Se creará una nueva cita',
      );
      expect(screen.getByTestId('proposal-structured-details')).toHaveTextContent('Carlos López');
      expect(screen.getByTestId('proposal-structured-details')).toHaveTextContent('Sede Central');

      const confirmBtn = screen.getByRole('button', { name: 'Confirmar reserva' });
      fireEvent.click(confirmBtn);

      expect(onAction).toHaveBeenCalledTimes(1);
      expect(onAction).toHaveBeenCalledWith({
        userPrompt: 'Confirmo la reserva de la cita',
        action: {
          actionType: 'CONFIRM_OPERATION',
          operationId: 'op-book-1',
          proposalHash: 'hash-book-1',
        },
      });
    });

    it('confirms rescheduling with existing vs proposed details and "Confirmar cambio"', () => {
      const onAction = jest.fn();
      render(
        <SchedulingProposalConfirmation
          interaction={makeProposal({
            operationType: 'RESCHEDULE',
            operationId: 'op-resched-1',
            proposalHash: 'hash-resched-1',
            details: {
              existingAppointmentLabel: '2026-12-20 · 10:00 - 11:00',
              proposedSlotLabel: '2026-12-21 · 15:00 - 16:00',
            },
          })}
          onAction={onAction}
        />,
      );

      expect(screen.getByTestId('proposal-consequence-notice')).toHaveTextContent(
        'Se modificará la cita existente',
      );
      expect(screen.getByTestId('proposal-structured-details')).toHaveTextContent(
        '2026-12-20 · 10:00 - 11:00',
      );
      expect(screen.getByTestId('proposal-structured-details')).toHaveTextContent(
        '2026-12-21 · 15:00 - 16:00',
      );

      fireEvent.click(screen.getByRole('button', { name: 'Confirmar cambio' }));
      expect(onAction).toHaveBeenCalledWith({
        userPrompt: 'Confirmo la reprogramación de la cita',
        action: {
          actionType: 'CONFIRM_OPERATION',
          operationId: 'op-resched-1',
          proposalHash: 'hash-resched-1',
        },
      });
    });

    it('confirms cancellation with "Confirmar cancelación"', () => {
      const onAction = jest.fn();
      render(
        <SchedulingProposalConfirmation
          interaction={makeProposal({
            operationType: 'CANCEL',
            operationId: 'op-cancel-1',
            proposalHash: 'hash-cancel-1',
            details: {
              existingAppointmentLabel: '2026-12-20 · 10:00 - 11:00 con Lic. María Pérez',
            },
          })}
          onAction={onAction}
        />,
      );

      expect(screen.getByTestId('proposal-consequence-notice')).toHaveTextContent(
        'Se cancelará la siguiente cita',
      );
      fireEvent.click(screen.getByRole('button', { name: 'Confirmar cancelación' }));
      expect(onAction).toHaveBeenCalledWith({
        userPrompt: 'Confirmo la cancelación de la cita',
        action: {
          actionType: 'CONFIRM_OPERATION',
          operationId: 'op-cancel-1',
          proposalHash: 'hash-cancel-1',
        },
      });
    });

    it.each(['BOOK', 'RESCHEDULE', 'CANCEL'] as const)(
      'rejects %s operation with REJECT_OPERATION bound to operationId + proposalHash',
      (operationType) => {
        const onAction = jest.fn();
        render(
          <SchedulingProposalConfirmation
            interaction={makeProposal({
              operationType,
              operationId: `op-${operationType}`,
              proposalHash: `hash-${operationType}`,
            })}
            onAction={onAction}
          />,
        );

        fireEvent.click(screen.getByRole('button', { name: 'Rechazar' }));
        expect(onAction).toHaveBeenCalledTimes(1);
        expect(onAction).toHaveBeenCalledWith({
          userPrompt: 'Rechazar operación',
          action: {
            actionType: 'REJECT_OPERATION',
            operationId: `op-${operationType}`,
            proposalHash: `hash-${operationType}`,
          },
        });
      },
    );
  });

  describe('Duplicate-click, expiry, modification, and lifecycle states', () => {
    it('prevents duplicate submissions on repeated clicks and shows pending state', () => {
      const onAction = jest.fn();
      render(
        <SchedulingProposalConfirmation
          interaction={makeProposal()}
          isSubmittingAction={false}
          onAction={onAction}
        />,
      );

      const confirmBtn = screen.getByRole('button', { name: 'Confirmar reserva' });
      const rejectBtn = screen.getByRole('button', { name: 'Rechazar' });

      fireEvent.click(confirmBtn);
      fireEvent.click(confirmBtn);
      fireEvent.click(rejectBtn);

      expect(onAction).toHaveBeenCalledTimes(1);
      expect(confirmBtn).toBeDisabled();
      expect(rejectBtn).toBeDisabled();
      expect(confirmBtn).toHaveTextContent('Confirmando reserva...');
    });

    it('disables controls and renders expiry notice when status is EXPIRED or expiresAtIso is in the past', () => {
      const { rerender } = render(
        <SchedulingProposalConfirmation
          interaction={makeProposal({ status: 'EXPIRED' })}
          onAction={jest.fn()}
        />,
      );

      expect(screen.queryByRole('button', { name: 'Confirmar reserva' })).not.toBeInTheDocument();
      expect(screen.getByTestId('proposal-expired-notice')).toHaveTextContent(
        'Esta propuesta expiró',
      );

      rerender(
        <SchedulingProposalConfirmation
          interaction={makeProposal({
            status: 'AWAITING_CONFIRMATION',
            expiresAtIso: '2020-01-01T00:00:00.000Z',
          })}
          onAction={jest.fn()}
        />,
      );

      expect(screen.queryByRole('button', { name: 'Confirmar reserva' })).not.toBeInTheDocument();
      expect(screen.getByTestId('proposal-expired-notice')).toBeInTheDocument();
    });

    it('resets local lock when proposalHash changes for a modified proposal and requires new confirmation', () => {
      const onAction = jest.fn();
      const { rerender } = render(
        <SchedulingProposalConfirmation
          interaction={makeProposal({ proposalHash: 'hash-v1' })}
          isSubmittingAction={true}
          onAction={onAction}
        />,
      );

      rerender(
        <SchedulingProposalConfirmation
          interaction={makeProposal({
            proposalHash: 'hash-v2',
            summary: 'Horario actualizado a 11:00 - 12:00',
          })}
          isSubmittingAction={false}
          onAction={onAction}
        />,
      );

      const confirmBtn = screen.getByRole('button', { name: 'Confirmar reserva' });
      expect(confirmBtn).toBeEnabled();
      fireEvent.click(confirmBtn);

      expect(onAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: {
            actionType: 'CONFIRM_OPERATION',
            operationId: 'op-book-1',
            proposalHash: 'hash-v2',
          },
        }),
      );
    });

    it('does not render confirmation buttons for already-consumed or executing operations', () => {
      const { rerender } = render(
        <SchedulingProposalConfirmation
          interaction={makeProposal({ status: 'EXECUTING' })}
          onAction={jest.fn()}
        />,
      );

      expect(screen.getByTestId('proposal-executing-notice')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Confirmar reserva' })).not.toBeInTheDocument();

      rerender(
        <SchedulingProposalConfirmation
          interaction={makeProposal({ status: 'SUCCEEDED' })}
          onAction={jest.fn()}
        />,
      );

      expect(screen.queryByRole('button', { name: 'Confirmar reserva' })).not.toBeInTheDocument();
    });
  });

  describe('Authoritative outcomes, errors, and unknown-outcome reconciliation', () => {
    it('renders UNAUTHORIZED error cleanly without exposing internal details', () => {
      const err: OperationErrorInteraction = {
        kind: 'OPERATION_ERROR',
        schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
        operationType: 'CANCEL',
        operationId: 'op-cancel-1',
        errorCode: 'UNAUTHORIZED',
        message: 'Permisos insuficientes para cancelar citas en esta sede.',
        retryable: false,
        reconcilable: false,
      };

      render(<SchedulingOutcomeCard interaction={err} />);
      expect(screen.getByTestId('scheduling-error-card')).toHaveTextContent('UNAUTHORIZED');
      expect(screen.getByTestId('scheduling-error-card')).toHaveTextContent(
        'No tienes autorización actual',
      );
    });

    it('presents OUTCOME_UNKNOWN without claiming success or failure and reconciles to authoritative result', () => {
      const onReconcile = jest.fn();
      const unknownErr: OperationErrorInteraction = {
        kind: 'OPERATION_ERROR',
        schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
        operationType: 'BOOK',
        operationId: 'op-book-1',
        errorCode: 'OUTCOME_UNKNOWN',
        message: 'Tiempo de espera agotado durante la confirmación.',
        retryable: false,
        reconcilable: true,
      };

      const { rerender } = render(
        <SchedulingInteractionRenderer interaction={unknownErr} onReconcile={onReconcile} />,
      );

      const errorCard = screen.getByTestId('scheduling-error-card');
      expect(errorCard).toHaveTextContent('Resultado pendiente de verificación (OUTCOME_UNKNOWN)');
      expect(errorCard).not.toHaveTextContent('Cita agendada');

      fireEvent.click(screen.getByRole('button', { name: 'Verificar estado' }));
      expect(onReconcile).toHaveBeenCalledTimes(1);

      const recoveredResult: OperationResultInteraction = {
        kind: 'OPERATION_RESULT',
        schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
        operationType: 'BOOK',
        operationId: 'op-book-1',
        outcome: 'ALREADY_COMPLETED',
        appointmentId: 'appt-999',
        summary: 'La cita ya fue registrada correctamente.',
      };

      rerender(<SchedulingInteractionRenderer interaction={recoveredResult} />);
      expect(screen.getByTestId('scheduling-result-card')).toHaveTextContent(
        'Operación ya completada',
      );
      expect(screen.getByTestId('scheduling-result-card')).toHaveTextContent(
        'La cita ya fue registrada correctamente.',
      );
    });

    it('supports reconciliation from PROPOSAL_CONFIRMATION in OUTCOME_UNKNOWN status', () => {
      const onReconcile = jest.fn();
      render(
        <SchedulingProposalConfirmation
          interaction={makeProposal({ status: 'OUTCOME_UNKNOWN' })}
          onAction={jest.fn()}
          onReconcile={onReconcile}
        />,
      );

      expect(screen.getByTestId('proposal-unknown-outcome-notice')).toHaveTextContent(
        'El resultado aún está siendo verificado',
      );
      fireEvent.click(screen.getByRole('button', { name: 'Verificar estado' }));
      expect(onReconcile).toHaveBeenCalledTimes(1);
    });

    it('renders "Ver en calendario" only for CREATED outcomes and navigates to /scheduling', () => {
      const createdResult: OperationResultInteraction = {
        kind: 'OPERATION_RESULT',
        schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
        operationType: 'BOOK',
        operationId: 'op-book-nav',
        outcome: 'CREATED',
        appointmentId: 'appt-nav-1',
        summary: 'Cita creada correctamente.',
      };

      render(
        <MemoryRouter initialEntries={['/intelligence/chat/conv-1']}>
          <Routes>
            <Route
              path="/intelligence/chat/:id"
              element={<SchedulingOutcomeCard interaction={createdResult} />}
            />
            <Route
              path="/scheduling"
              element={<div data-testid="calendar-destination">Calendario</div>}
            />
          </Routes>
        </MemoryRouter>,
      );

      const navButton = screen.getByRole('button', { name: /Ver en calendario/i });
      expect(navButton).toBeInTheDocument();
      fireEvent.click(navButton);
      expect(screen.getByTestId('calendar-destination')).toBeInTheDocument();
    });

    it('does not render "Ver en calendario" for failed or rescheduled outcomes', () => {
      const err: OperationErrorInteraction = {
        kind: 'OPERATION_ERROR',
        schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
        operationType: 'BOOK',
        errorCode: 'SLOT_CONFLICT',
        message: 'Conflicto de horario.',
        retryable: true,
        reconcilable: false,
      };
      const rescheduled: OperationResultInteraction = {
        kind: 'OPERATION_RESULT',
        schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
        operationType: 'RESCHEDULE',
        operationId: 'op-resched-nav',
        outcome: 'RESCHEDULED',
        appointmentId: 'appt-nav-2',
        summary: 'Cita reprogramada.',
      };

      render(
        <MemoryRouter>
          <SchedulingOutcomeCard interaction={err} />
          <SchedulingOutcomeCard interaction={rescheduled} />
        </MemoryRouter>,
      );

      expect(screen.queryByRole('button', { name: /Ver en calendario/i })).toBeNull();
    });
  });
});
