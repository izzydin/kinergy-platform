import {
  CreateConversationWithInitialTurnResult,
  ReserveConversationTurnResult,
  ConversationDetailDto,
  ListConversationsResult,
  MessageHistoryResultDto,
  UpdateConversationTitleResult,
  ArchiveConversationResult,
  PrivilegedInspectConversationResult,
  CancelConversationTurnResult,
  AiSourceAttributionService,
  MessageFeedbackDto,
  RevokeMessageFeedbackResult,
  RegenerateTurnResult,
} from '@kinergy-platform/core';
import {
  CreateConversationResponseDto,
  ReserveTurnResponseDto,
  ConversationDetailResponseDto,
  ListConversationsResponseDto,
  MessageHistoryResponseDto,
  UpdateTitleResponseDto,
  ArchiveConversationResponseDto,
  AuditInspectResponseDto,
  TurnSummaryResponseDto,
  MessageResponseDto,
  CancelTurnResponseDto,
  MessageFeedbackResponseDto,
  RevokeFeedbackResponseDto,
  RegenerateTurnResponseDto,
} from '../dtos/ai-conversation.dtos';
import { schedulingUiInteractionSchema } from '../contracts/scheduling-conversation-interaction.contract';

/**
 * Pure mapping functions translating application-level use case results into API response DTOs.
 *
 * Guarantees:
 * - Internal fields (payload hashes, lease tokens, transaction IDs, audit records) are strictly excluded.
 * - Date and timestamp fields are normalized to ISO 8601 strings.
 * - Response structures remain decoupled from internal domain entities and Prisma records.
 */
export class AiConversationResponseMapper {
  public static toCreateConversationResponse(
    result: CreateConversationWithInitialTurnResult,
  ): CreateConversationResponseDto {
    const dto = new CreateConversationResponseDto();
    dto.conversationId = result.conversationId;
    dto.turnId = result.turnId;
    dto.clientTurnId = result.clientTurnId;
    dto.turnIndex = result.turnIndex;
    dto.userMessageId = result.userMessageId;
    dto.assistantAttemptId = result.assistantAttemptId;
    dto.title = result.title;
    dto.turnStatus = result.turnStatus;
    dto.isIdempotentReplay = result.isIdempotentReplay;
    dto.idempotencyOutcome = result.idempotencyOutcome;
    dto.createdAt = result.createdAt;
    return dto;
  }

  public static toReserveTurnResponse(
    result: ReserveConversationTurnResult,
  ): ReserveTurnResponseDto {
    const dto = new ReserveTurnResponseDto();
    dto.conversationId = result.conversationId;
    dto.turnId = result.turnId;
    dto.clientTurnId = result.clientTurnId;
    dto.turnIndex = result.turnIndex;
    dto.userMessageId = result.userMessageId;
    dto.assistantAttemptId = result.assistantAttemptId;
    dto.turnStatus = result.turnStatus;
    dto.isIdempotentReplay = result.isIdempotentReplay;
    dto.idempotencyOutcome = result.idempotencyOutcome;
    dto.createdAt = result.createdAt;
    return dto;
  }

  public static toConversationDetailResponse(
    detail: ConversationDetailDto,
  ): ConversationDetailResponseDto {
    const dto = new ConversationDetailResponseDto();
    dto.id = detail.id;
    dto.title = detail.title;
    dto.turnCounter = detail.turnCounter;
    dto.messageCounter = detail.messageCounter;
    dto.lastActivityAt = detail.lastActivityAt;
    dto.createdAt = detail.createdAt;
    dto.updatedAt = detail.updatedAt;
    dto.isArchived = detail.isArchived;
    dto.activeTurnId = detail.activeTurnId ?? null;

    if (detail.turns) {
      dto.turns = detail.turns.map((turn) => {
        const turnDto = new TurnSummaryResponseDto();
        turnDto.id = turn.id;
        turnDto.turnIndex = turn.turnIndex;
        turnDto.status = turn.status;
        turnDto.clientTurnId = turn.clientTurnId;
        turnDto.activeAttemptId = turn.activeAttemptId;
        turnDto.activeAttemptNumber = turn.activeAttemptNumber;
        turnDto.createdAt = turn.createdAt;
        turnDto.completedAt = turn.completedAt;
        return turnDto;
      });
    }

    return dto;
  }

  public static toListConversationsResponse(
    result: ListConversationsResult,
  ): ListConversationsResponseDto {
    const dto = new ListConversationsResponseDto();
    dto.items = result.items.map((item) => ({
      id: item.id,
      title: item.title,
      turnCounter: item.turnCounter,
      lastActivityAt: item.lastActivityAt,
      createdAt: item.createdAt,
      isArchived: item.isArchived,
    }));
    dto.nextCursor = result.nextCursor;
    dto.hasMore = result.hasMore;
    return dto;
  }

  public static toMessageHistoryResponse(
    result: MessageHistoryResultDto,
  ): MessageHistoryResponseDto {
    const dto = new MessageHistoryResponseDto();
    dto.messages = result.messages.map((m) => {
      const msgDto = new MessageResponseDto();
      msgDto.id = m.id;
      msgDto.turnId = m.turnId;
      msgDto.role = m.role;
      msgDto.sequenceNumber = m.sequenceNumber;
      msgDto.attemptNumber = m.attemptNumber;
      msgDto.isCanonical = m.isCanonical;
      msgDto.status = m.status;
      msgDto.content = m.content;
      msgDto.sources = AiSourceAttributionService.mapToResponseDto(m.sources);
      if (m.role === 'ASSISTANT' && m.metadata) {
        const safeMeta: Record<string, unknown> = {};
        if (typeof m.metadata['model'] === 'string') {
          safeMeta['model'] = m.metadata['model'];
        }
        if (typeof m.metadata['latencyMs'] === 'number') {
          safeMeta['latencyMs'] = m.metadata['latencyMs'];
        }
        if (typeof m.metadata['retrievalCount'] === 'number') {
          safeMeta['retrievalCount'] = m.metadata['retrievalCount'];
        }
        if (typeof m.metadata['finishReason'] === 'string') {
          safeMeta['finishReason'] = m.metadata['finishReason'];
        }
        if (typeof m.metadata['isGrounded'] === 'boolean') {
          safeMeta['isGrounded'] = m.metadata['isGrounded'];
        }
        if (m.metadata['schedulingInteraction'] !== undefined) {
          const parsedScheduling = schedulingUiInteractionSchema.safeParse(
            m.metadata['schedulingInteraction'],
          );
          if (parsedScheduling.success) {
            safeMeta['schedulingInteraction'] = parsedScheduling.data;
          }
        }
        if (Object.keys(safeMeta).length > 0) {
          msgDto.metadata = safeMeta;
        }
      }
      msgDto.createdAt = m.createdAt;
      msgDto.completedAt = m.completedAt ?? null;
      return msgDto;
    });
    dto.nextCursor = result.nextCursor;
    dto.hasMore = result.hasMore;
    return dto;
  }

  public static toUpdateTitleResponse(
    result: UpdateConversationTitleResult,
  ): UpdateTitleResponseDto {
    const dto = new UpdateTitleResponseDto();
    dto.conversationId = result.conversationId;
    dto.title = result.title;
    dto.updatedAt = result.updatedAt;
    return dto;
  }

  public static toArchiveConversationResponse(
    result: ArchiveConversationResult,
  ): ArchiveConversationResponseDto {
    const dto = new ArchiveConversationResponseDto();
    dto.conversationId = result.conversationId;
    dto.isArchived = result.isArchived;
    dto.archivedAt = result.archivedAt;
    return dto;
  }

  public static toAuditInspectResponse(
    result: PrivilegedInspectConversationResult,
  ): AuditInspectResponseDto {
    const dto = new AuditInspectResponseDto();
    dto.auditLogId = result.auditLogId;
    dto.conversation = this.toConversationDetailResponse(result.conversation);
    dto.messages = this.toMessageHistoryResponse({
      messages: result.messages,
      nextCursor: null,
      hasMore: false,
    }).messages;
    dto.inspectedAt = result.inspectedAt;
    return dto;
  }

  public static toCancelTurnResponse(result: CancelConversationTurnResult): CancelTurnResponseDto {
    const dto = new CancelTurnResponseDto();
    dto.conversationId = result.conversationId;
    dto.turnId = result.turnId;
    dto.turnStatus = result.turnStatus;
    dto.assistantMessageId = result.assistantMessageId;
    dto.isAlreadyCancelled = result.isAlreadyCancelled;
    dto.cancelledAt = result.cancelledAt;
    return dto;
  }

  public static toMessageFeedbackResponse(
    feedback: MessageFeedbackDto,
  ): MessageFeedbackResponseDto {
    const dto = new MessageFeedbackResponseDto();
    dto.id = feedback.id;
    dto.messageId = feedback.messageId;
    dto.conversationId = feedback.conversationId;
    dto.userId = feedback.userId;
    dto.rating = feedback.rating;
    dto.explanation = feedback.explanation;
    dto.category = feedback.category;
    dto.createdAt = feedback.createdAt;
    dto.updatedAt = feedback.updatedAt;
    return dto;
  }

  public static toRevokeFeedbackResponse(
    result: RevokeMessageFeedbackResult,
  ): RevokeFeedbackResponseDto {
    const dto = new RevokeFeedbackResponseDto();
    dto.revoked = result.revoked;
    dto.messageId = result.messageId;
    return dto;
  }

  public static toRegenerateTurnResponse(result: RegenerateTurnResult): RegenerateTurnResponseDto {
    const dto = new RegenerateTurnResponseDto();
    dto.conversationId = result.conversationId;
    dto.turnId = result.turnId;
    dto.turnIndex = result.turnIndex;
    dto.attemptNumber = result.attemptNumber;
    dto.assistantMessageId = result.assistantMessageId;
    dto.status = result.status;
    dto.userPrompt = result.userPrompt;
    return dto;
  }
}
