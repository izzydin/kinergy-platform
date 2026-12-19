import React from 'react';
import { UserMessage } from './user-message';
import { AssistantMessage } from './assistant-message';
import type { ChatMessage } from '../types/assistant.types';
import type { SchedulingTurnActionMetadata } from '../types/scheduling-interaction.types';

export interface ChatMessageItemProps {
  message: ChatMessage;
  conversationId?: string;
  onRetry?: (messageId: string) => void;
  onReconcile?: (messageId: string) => void;
  onRegenerate?: (messageId: string) => void;
  isRegenerating?: boolean;
  isSchedulingActionPending?: boolean;
  onSchedulingAction?: (params: {
    readonly userPrompt: string;
    readonly action?: SchedulingTurnActionMetadata;
  }) => void;
  onPreviewDocument?: (
    documentId: string,
    pageNumber?: number | null,
    citationId?: string | null,
    messageId?: string | null,
  ) => void;
}

/**
 * Chat Message Item Dispatcher Component.
 *
 * Dispatches to specialized UserMessage or AssistantMessage components,
 * decoupling user input rendering from complex assistant markdown/telemetry logic.
 */
export const ChatMessageItem: React.FC<ChatMessageItemProps> = React.memo(
  ({
    message,
    conversationId,
    onRetry,
    onReconcile,
    onRegenerate,
    isRegenerating,
    isSchedulingActionPending,
    onSchedulingAction,
    onPreviewDocument,
  }) => {
    const handleRetry = React.useCallback(() => {
      onRetry?.(message.id);
    }, [onRetry, message.id]);

    const handleReconcile = React.useCallback(() => {
      onReconcile?.(message.id);
    }, [onReconcile, message.id]);

    const handleRegenerate = React.useCallback(() => {
      onRegenerate?.(message.id);
    }, [onRegenerate, message.id]);

    if (message.role === 'user') {
      return <UserMessage message={message} />;
    }

    return (
      <AssistantMessage
        message={message}
        conversationId={conversationId}
        onRetry={onRetry ? handleRetry : undefined}
        onReconcile={onReconcile ? handleReconcile : undefined}
        onRegenerate={onRegenerate ? handleRegenerate : undefined}
        isRegenerating={isRegenerating}
        isSchedulingActionPending={isSchedulingActionPending}
        onSchedulingAction={onSchedulingAction}
        onPreviewDocument={onPreviewDocument}
      />
    );
  },
);
