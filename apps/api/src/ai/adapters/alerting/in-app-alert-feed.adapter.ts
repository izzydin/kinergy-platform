import { Injectable } from '@nestjs/common';
import {
  AiAlertNotificationDeliveryResult,
  AiAlertNotificationPayload,
  IAiAlertNotificationChannelPort,
} from '../../alerting/ai-alert-notification.types';

/**
 * Built-in operational alert feed channel.
 * Transitions and notification attempts are persisted in PostgreSQL and surfaced
 * to authorized administrators in /admin/ai-operations.
 */
@Injectable()
export class InAppAlertFeedChannelAdapter implements IAiAlertNotificationChannelPort {
  public readonly channel = 'IN_APP_FEED' as const;

  public isConfigured(): boolean {
    return true;
  }

  public async deliver(
    _payload: AiAlertNotificationPayload,
  ): Promise<AiAlertNotificationDeliveryResult> {
    return {
      status: 'SENT',
      errorCategory: null,
      retryable: false,
    };
  }
}
