import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { AssistantMessage } from '../components/assistant-message';
import type { ChatMessage } from '../types/assistant.types';

function makeBaseMessage(overrides?: Partial<ChatMessage>): ChatMessage {
  return {
    id: 'msg-render-1',
    turnId: 'turn-1',
    role: 'assistant',
    content: 'Aquí tienes la información de tu cita.',
    createdAt: '2026-12-18T10:00:00.000Z',
    status: 'success',
    ...overrides,
  };
}

describe('AI-13.10.3 Structured Scheduling Message Rendering', () => {
  it('renders clarification, disambiguation, and availability slots inline with prose', () => {
    const onAction = jest.fn();

    const { rerender } = render(
      <AssistantMessage
        message={makeBaseMessage({
          schedulingInteraction: {
            kind: 'SCHEDULING_CLARIFICATION',
            schemaVersion: 1,
            field: 'requestedDate',
            prompt: '¿Para qué fecha deseas agendar?',
            candidateOptions: [{ id: 'tomorrow', label: 'Mañana' }],
          },
        })}
        onSchedulingAction={onAction}
      />,
    );
    expect(screen.getByTestId('scheduling-clarification-card')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Mañana' }));
    expect(onAction).toHaveBeenCalledWith({ userPrompt: 'Mañana' });

    rerender(
      <AssistantMessage
        message={makeBaseMessage({
          schedulingInteraction: {
            kind: 'IDENTITY_DISAMBIGUATION',
            schemaVersion: 1,
            entityRole: 'CLIENT',
            candidates: [{ id: 'c-1', label: 'Carlos Perez' }],
          },
        })}
        onSchedulingAction={onAction}
      />,
    );
    expect(screen.getByTestId('scheduling-disambiguation-card')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Carlos Perez' }));
    expect(onAction).toHaveBeenCalledWith({
      userPrompt: 'Carlos Perez',
      action: {
        actionType: 'SELECT_CANDIDATE',
        entityRole: 'CLIENT',
        candidateId: 'c-1',
      },
    });

    rerender(
      <AssistantMessage
        message={makeBaseMessage({
          schedulingInteraction: {
            kind: 'AVAILABILITY_SLOTS',
            schemaVersion: 1,
            therapistLabel: 'María Gómez',
            dateIso: '2026-12-19',
            facilityTimeZone: 'America/La_Paz',
            slots: [
              {
                slotId: 'slot-1',
                startTimeIso: '2026-12-19T14:00:00.000Z',
                endTimeIso: '2026-12-19T14:45:00.000Z',
                roomId: 'room-1',
                label: '10:00 - 10:45',
              },
            ],
            notice: 'Disponibilidad sujeta a confirmación.',
          },
        })}
        onSchedulingAction={onAction}
      />,
    );
    expect(screen.getByTestId('scheduling-availability-card')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '10:00 - 10:45' }));
    expect(onAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: expect.objectContaining({ actionType: 'SELECT_SLOT', slotId: 'slot-1' }),
      }),
    );
  });

  it('renders proposal confirmation, authoritative result, error card, and invalid fallback safely', () => {
    const onAction = jest.fn();
    const onReconcile = jest.fn();

    const { rerender } = render(
      <AssistantMessage
        message={makeBaseMessage({
          schedulingInteraction: {
            kind: 'PROPOSAL_CONFIRMATION',
            schemaVersion: 1,
            operationType: 'BOOK',
            operationId: 'op-1',
            proposalHash: 'hash-1',
            expiresAtIso: '2099-12-18T10:10:00.000Z',
            summary: 'Cita para Carlos con María a las 10:00.',
            status: 'AWAITING_CONFIRMATION',
          },
        })}
        onSchedulingAction={onAction}
      />,
    );
    expect(screen.getByTestId('scheduling-proposal-card')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar reserva' }));
    expect(onAction).toHaveBeenCalledWith({
      userPrompt: 'Confirmo la reserva de la cita',
      action: { actionType: 'CONFIRM_OPERATION', operationId: 'op-1', proposalHash: 'hash-1' },
    });

    rerender(
      <AssistantMessage
        message={makeBaseMessage({
          schedulingInteraction: {
            kind: 'OPERATION_RESULT',
            schemaVersion: 1,
            operationType: 'RESCHEDULE',
            operationId: 'op-2',
            outcome: 'RESCHEDULED',
            appointmentId: 'appt-1',
            summary: 'Reprogramada para el viernes 15:00.',
          },
        })}
      />,
    );
    expect(screen.getByTestId('scheduling-result-card')).toHaveTextContent('Cita reprogramada');

    rerender(
      <AssistantMessage
        message={makeBaseMessage({
          schedulingInteraction: {
            kind: 'OPERATION_ERROR',
            schemaVersion: 1,
            operationType: 'BOOK',
            operationId: 'op-3',
            errorCode: 'OUTCOME_UNKNOWN',
            message: 'Estado pendiente de verificación.',
            retryable: false,
            reconcilable: true,
          },
        })}
        onReconcile={onReconcile}
      />,
    );
    expect(screen.getByTestId('scheduling-error-card')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Verificar estado' }));
    expect(onReconcile).toHaveBeenCalledTimes(1);

    rerender(
      <AssistantMessage
        message={makeBaseMessage({
          schedulingInteractionInvalid: true,
        })}
      />,
    );
    expect(screen.getByTestId('scheduling-interaction-invalid')).toBeInTheDocument();
  });

  it('preserves existing RAG citations rendering alongside ordinary assistant text', () => {
    render(
      <AssistantMessage
        message={makeBaseMessage({
          grounded: true,
          sources: [
            {
              citationId: 'cit-1',
              documentId: 'doc-1',
              documentTitle: 'Protocolo Kinesiología',
              chunkId: 'chunk-1',
              relevanceScore: 0.92,
              excerpt: 'Evaluación inicial de 45 minutos.',
            },
          ],
        })}
      />,
    );
    expect(screen.getByText('Aquí tienes la información de tu cita.')).toBeInTheDocument();
    expect(screen.queryByTestId('scheduling-proposal-card')).not.toBeInTheDocument();
  });
});
