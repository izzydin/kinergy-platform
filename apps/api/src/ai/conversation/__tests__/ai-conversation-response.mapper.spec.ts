import { ConversationRole, GenerationStatus } from '@kinergy-platform/core';
import { AiConversationResponseMapper } from '../mappers/ai-conversation-response.mapper';

describe('AiConversationResponseMapper — Canonical Metadata Preservation', () => {
  it('preserves assistant generation metadata (qwen3:4b, latencyMs, retrievalCount, isGrounded) on MessageResponseDto', () => {
    const result = AiConversationResponseMapper.toMessageHistoryResponse({
      messages: [
        {
          id: 'msg_u_1',
          turnId: 'turn_1',
          role: ConversationRole.USER,
          sequenceNumber: 1,
          attemptNumber: 1,
          isCanonical: false,
          status: GenerationStatus.SUCCESS,
          content: 'Protocolo de crioterapia',
          sources: null,
          metadata: null,
          createdAt: '2026-12-05T10:00:00.000Z',
          completedAt: '2026-12-05T10:00:00.000Z',
        },
        {
          id: 'msg_a_1',
          turnId: 'turn_1',
          role: ConversationRole.ASSISTANT,
          sequenceNumber: 2,
          attemptNumber: 1,
          isCanonical: true,
          status: GenerationStatus.SUCCESS,
          content: 'Aplicar frío local durante 15 minutos.',
          sources: [],
          metadata: {
            model: 'qwen3:4b',
            retrievalCount: 2,
            latencyMs: 315,
            isGrounded: true,
            internalRoutingNode: 'rag-worker-01',
            promptHash: 'abc1234',
          },
          createdAt: '2026-12-05T10:00:00.000Z',
          completedAt: '2026-12-05T10:00:01.000Z',
        },
      ],
      nextCursor: null,
      hasMore: false,
    });

    expect(result.messages).toHaveLength(2);
    expect(result.messages[0]?.metadata).toBeUndefined();
    expect(result.messages[1]?.metadata).toEqual({
      model: 'qwen3:4b',
      retrievalCount: 2,
      latencyMs: 315,
      isGrounded: true,
    });
  });
});
