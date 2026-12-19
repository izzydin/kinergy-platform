import { httpClient } from '../../../../shared/api/http-client';
import { toDomainChatMessage } from '../adapters/conversation-status.adapter';
import { conversationApi } from '../api/conversation.api';
import { parseSchedulingUiInteractionSafe } from '../schemas/scheduling-interaction.schemas';
import type { MessageResponse } from '../types/conversation-contract.types';

function makeMessage(metadata?: Record<string, unknown> | null): MessageResponse {
  return {
    id: 'msg-1',
    turnId: 'turn-1',
    role: 'ASSISTANT',
    sequenceNumber: 2,
    attemptNumber: 1,
    isCanonical: true,
    status: 'SUCCESS',
    content: 'Aquí tienes las opciones disponibles.',
    sources: null,
    metadata: metadata ?? null,
    createdAt: '2026-12-18T10:00:00.000Z',
    completedAt: '2026-12-18T10:00:01.000Z',
  };
}

describe('AI-13.10.2 Scheduling Interaction Frontend Contracts', () => {
  it('maps ordinary assistant text without schedulingInteraction', () => {
    const domain = toDomainChatMessage(makeMessage(null));
    expect(domain.schedulingInteraction).toBeUndefined();
    expect(domain.schedulingInteractionInvalid).toBeUndefined();
  });

  it('validates and maps all 6 SchedulingUiInteractionDto variants safely', () => {
    const variants = [
      {
        kind: 'SCHEDULING_CLARIFICATION',
        schemaVersion: 1,
        field: 'requestedDate',
        prompt: '¿Para qué fecha deseas agendar?',
        candidateOptions: [{ id: '2026-12-19', label: 'Mañana' }],
      },
      {
        kind: 'IDENTITY_DISAMBIGUATION',
        schemaVersion: 1,
        entityRole: 'CLIENT',
        candidates: [
          { id: 'c1', label: 'Carlos Perez' },
          { id: 'c2', label: 'Carlos Gomez' },
        ],
      },
      {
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
        notice: 'Los horarios se revalidan al confirmar.',
      },
      {
        kind: 'PROPOSAL_CONFIRMATION',
        schemaVersion: 1,
        operationType: 'BOOK',
        operationId: 'op-1',
        proposalHash: 'hash-1',
        expiresAtIso: '2026-12-18T10:10:00.000Z',
        summary: 'Cita para Carlos con María mañana a las 10:00.',
        status: 'AWAITING_CONFIRMATION',
      },
      {
        kind: 'OPERATION_RESULT',
        schemaVersion: 1,
        operationType: 'BOOK',
        operationId: 'op-1',
        outcome: 'CREATED',
        appointmentId: 'appt-1',
        summary: 'Cita creada exitosamente.',
      },
      {
        kind: 'OPERATION_ERROR',
        schemaVersion: 1,
        operationType: 'BOOK',
        operationId: 'op-1',
        errorCode: 'OUTCOME_UNKNOWN',
        message: 'No pudimos confirmar si la cita se creó.',
        retryable: false,
        reconcilable: true,
      },
    ];

    for (const variant of variants) {
      const parsed = parseSchedulingUiInteractionSafe(variant);
      expect(parsed.ok).toBe(true);
      const msg = toDomainChatMessage(makeMessage({ schedulingInteraction: variant }));
      expect(msg.schedulingInteraction?.kind).toBe(variant.kind);
      expect(msg.schedulingInteractionInvalid).toBeUndefined();
    }
  });

  it('fails safely on unknown types, unsupported versions, and malformed timestamps without breaking the message', () => {
    const unknownKind = toDomainChatMessage(
      makeMessage({ schedulingInteraction: { kind: 'UNKNOWN_FUTURE_CARD', schemaVersion: 1 } }),
    );
    expect(unknownKind.schedulingInteraction).toBeUndefined();
    expect(unknownKind.schedulingInteractionInvalid).toBe(true);
    expect(unknownKind.content).toBe('Aquí tienes las opciones disponibles.');

    const unsupportedVersion = parseSchedulingUiInteractionSafe({
      kind: 'PROPOSAL_CONFIRMATION',
      schemaVersion: 99,
    });
    expect(unsupportedVersion.ok).toBe(false);

    const malformedDate = parseSchedulingUiInteractionSafe({
      kind: 'AVAILABILITY_SLOTS',
      schemaVersion: 1,
      therapistLabel: 'María',
      dateIso: 'not-a-date',
      facilityTimeZone: 'America/La_Paz',
      slots: [],
      notice: 'Aviso',
    });
    expect(malformedDate.ok).toBe(false);
  });

  it('submits structured scheduling actions via conversationApi.submitSchedulingActionTurn', async () => {
    const postSpy = jest.spyOn(httpClient, 'post').mockResolvedValueOnce({
      conversationId: 'conv-1',
      turnId: 'turn-2',
      clientTurnId: 'ct-123',
      turnIndex: 2,
      userMessageId: 'msg-u2',
      assistantAttemptId: 'msg-a2',
      turnStatus: 'PENDING',
      isIdempotentReplay: false,
      idempotencyOutcome: 'CREATED',
      createdAt: '2026-12-18T10:00:00.000Z',
    });

    const res = await conversationApi.submitSchedulingActionTurn('conv-1', {
      clientTurnId: 'ct-123',
      userPrompt: 'Sí, confirmo',
      action: {
        actionType: 'CONFIRM_OPERATION',
        operationId: 'op-1',
        proposalHash: 'hash-1',
      },
    });

    expect(res.clientTurnId).toBe('ct-123');
    expect(postSpy).toHaveBeenCalledTimes(1);
    postSpy.mockRestore();
  });
});
