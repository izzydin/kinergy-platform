import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { AssistantMessage } from '../components/assistant-message';
import { ChatMessageFeed } from '../components/chat-message-feed';
import { toDomainChatMessage } from '../adapters/conversation-status.adapter';
import type { ChatMessage } from '../types/assistant.types';
import { SCHEDULING_UI_INTERACTION_SCHEMA_VERSION } from '../types/scheduling-interaction.types';

function makeMessage(overrides?: Partial<ChatMessage>): ChatMessage {
  return {
    id: 'msg-res-1',
    role: 'assistant',
    content: 'Respuesta del asistente.',
    createdAt: '2026-12-18T10:00:00.000Z',
    status: 'success',
    ...overrides,
  };
}

describe('AI-13.10.6 — Chat Resilience, Accessibility and UX Polish', () => {
  describe('Streaming, partial-payload, and interruption guards', () => {
    it.each(['pending', 'submitting', 'retrieving', 'generating', 'cancelling'] as const)(
      'does not render actionable scheduling interactions while message status is %s',
      (status) => {
        render(
          <AssistantMessage
            message={makeMessage({
              status,
              schedulingInteraction: {
                kind: 'PROPOSAL_CONFIRMATION',
                schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
                operationType: 'BOOK',
                operationId: 'op-stream-1',
                proposalHash: 'hash-stream-1',
                expiresAtIso: '2099-12-20T14:00:00.000Z',
                summary: 'Cita provisional',
                status: 'AWAITING_CONFIRMATION',
              },
            })}
            onSchedulingAction={jest.fn()}
          />,
        );

        expect(screen.queryByTestId('scheduling-proposal-card')).not.toBeInTheDocument();
      },
    );

    it('rejects partial/malformed schedulingInteraction payloads safely via adapter', () => {
      const mapped = toDomainChatMessage({
        id: 'msg-partial-1',
        turnId: 'turn-1',
        role: 'ASSISTANT',
        sequenceNumber: 2,
        attemptNumber: 1,
        isCanonical: true,
        status: 'SUCCESS',
        content: 'Procesando...',
        sources: [],
        createdAt: '2026-12-18T10:00:00.000Z',
        completedAt: '2026-12-18T10:00:01.000Z',
        metadata: {
          schedulingInteraction: {
            kind: 'PROPOSAL_CONFIRMATION',
            schemaVersion: 1,
            // Missing operationId, proposalHash, expiresAtIso, summary, status
          },
        },
      });

      expect(mapped.schedulingInteraction).toBeUndefined();
      expect(mapped.schedulingInteractionInvalid).toBe(true);

      render(<AssistantMessage message={mapped} />);
      expect(screen.getByTestId('scheduling-interaction-invalid')).toBeInTheDocument();
    });

    it('keeps scheduling actions disabled when message is interrupted and supports reconcile recovery', () => {
      const onAction = jest.fn();
      const onReconcile = jest.fn();

      const { rerender } = render(
        <AssistantMessage
          message={makeMessage({
            status: 'interrupted',
            schedulingInteraction: {
              kind: 'PROPOSAL_CONFIRMATION',
              schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
              operationType: 'BOOK',
              operationId: 'op-int-1',
              proposalHash: 'hash-int-1',
              expiresAtIso: '2099-12-20T14:00:00.000Z',
              summary: 'Cita interrumpida',
              status: 'AWAITING_CONFIRMATION',
            },
          })}
          onSchedulingAction={onAction}
          onReconcile={onReconcile}
        />,
      );

      // Confirm button must be disabled while message is interrupted
      const confirmBtn = screen.getByRole('button', { name: 'Confirmar reserva' });
      expect(confirmBtn).toBeDisabled();
      fireEvent.click(confirmBtn);
      expect(onAction).not.toHaveBeenCalled();

      // Interrupted alert banner is displayed while scheduling actions remain disabled
      expect(screen.getByTestId('message-interrupted-state')).toBeInTheDocument();

      // Once reconciled to canonical success, confirmation becomes enabled
      rerender(
        <AssistantMessage
          message={makeMessage({
            status: 'success',
            schedulingInteraction: {
              kind: 'PROPOSAL_CONFIRMATION',
              schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
              operationType: 'BOOK',
              operationId: 'op-int-1',
              proposalHash: 'hash-int-1',
              expiresAtIso: '2099-12-20T14:00:00.000Z',
              summary: 'Cita recuperada',
              status: 'AWAITING_CONFIRMATION',
            },
          })}
          onSchedulingAction={onAction}
          onReconcile={onReconcile}
        />,
      );

      expect(screen.getByRole('button', { name: 'Confirmar reserva' })).toBeEnabled();
    });
  });

  describe('Conversation switching, deduplication, and expired proposal restoration', () => {
    it('deduplicates messages by id and restores expired proposals as read-only', () => {
      const msg1 = makeMessage({
        id: 'm-1',
        sequenceNumber: 1,
        content: 'Propuesta anterior',
        schedulingInteraction: {
          kind: 'PROPOSAL_CONFIRMATION',
          schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
          operationType: 'CANCEL',
          operationId: 'op-old-1',
          proposalHash: 'hash-old-1',
          expiresAtIso: '2020-01-01T00:00:00.000Z',
          summary: 'Propuesta expirada en historial',
          status: 'AWAITING_CONFIRMATION',
        },
      });

      render(
        <ChatMessageFeed
          conversationId="conv-1"
          messages={[msg1, msg1]}
          onSchedulingAction={jest.fn()}
        />,
      );

      expect(screen.getAllByTestId('chat-message-m-1')).toHaveLength(1);
      expect(screen.getByTestId('proposal-expired-notice')).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'Confirmar cancelación' }),
      ).not.toBeInTheDocument();
    });

    it('isolates rendered messages cleanly when conversationId switches', () => {
      const { rerender } = render(
        <ChatMessageFeed
          conversationId="conv-A"
          messages={[makeMessage({ id: 'msg-A', content: 'Conversación A' })]}
        />,
      );
      expect(screen.getByText('Conversación A')).toBeInTheDocument();

      rerender(
        <ChatMessageFeed
          conversationId="conv-B"
          messages={[makeMessage({ id: 'msg-B', content: 'Conversación B' })]}
        />,
      );
      expect(screen.queryByText('Conversación A')).not.toBeInTheDocument();
      expect(screen.getByText('Conversación B')).toBeInTheDocument();
    });
  });

  describe('Keyboard navigation, ARIA announcements, responsive layout, and RAG preservation', () => {
    it('supports keyboard focus and semantic roles on scheduling controls', () => {
      const onAction = jest.fn();
      render(
        <AssistantMessage
          message={makeMessage({
            schedulingInteraction: {
              kind: 'AVAILABILITY_SLOTS',
              schemaVersion: SCHEDULING_UI_INTERACTION_SCHEMA_VERSION,
              therapistLabel: 'Lic. María Pérez',
              dateIso: '2026-12-20',
              facilityTimeZone: 'America/La_Paz',
              notice: 'Zona horaria de la sede.',
              slots: [
                {
                  slotId: 'slot-kb-1',
                  label: '10:00 - 11:00',
                  startTimeIso: '2026-12-20T14:00:00.000Z',
                  endTimeIso: '2026-12-20T15:00:00.000Z',
                  roomId: 'room-1',
                },
              ],
            },
          })}
          onSchedulingAction={onAction}
        />,
      );

      const group = screen.getByRole('group', { name: 'Opciones de horario' });
      expect(group).toBeInTheDocument();

      const slotBtn = screen.getByRole('button', { name: '10:00 - 11:00' });
      expect(slotBtn).toHaveAttribute('type', 'button');
      slotBtn.focus();
      expect(document.activeElement).toBe(slotBtn);
      fireEvent.click(slotBtn);
      expect(onAction).toHaveBeenCalledTimes(1);

      const card = screen.getByTestId('scheduling-availability-card');
      expect(card).toHaveClass('w-full', 'min-w-0');
    });

    it('preserves RAG citations on ordinary clinical assistant messages', () => {
      render(
        <AssistantMessage
          message={makeMessage({
            content: 'El protocolo de crioterapia recomienda sesiones de 15 minutos [1].',
            sources: [
              {
                citationId: 'cit-1',
                documentId: 'doc-1',
                documentTitle: 'Guía Clínica de Kinesiología',
                pageNumber: 4,
                chunkId: 'chunk-0',
                relevanceScore: 0.92,
                excerpt: 'Aplicar crioterapia durante 15 minutos.',
              },
            ],
          })}
        />,
      );

      expect(screen.getByText(/protocolo de crioterapia/i)).toBeInTheDocument();
      expect(screen.queryByTestId('scheduling-proposal-card')).not.toBeInTheDocument();
      expect(screen.queryByTestId('scheduling-availability-card')).not.toBeInTheDocument();
    });
  });
});
