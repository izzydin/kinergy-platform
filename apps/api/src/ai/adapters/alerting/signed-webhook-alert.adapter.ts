import { createHmac } from 'crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  AiAlertNotificationDeliveryResult,
  AiAlertNotificationPayload,
  IAiAlertNotificationChannelPort,
} from '../../alerting/ai-alert-notification.types';

export const SIGNED_WEBHOOK_OPTIONS = Symbol('SignedWebhookAlertOptions');

export interface SignedWebhookAlertOptions {
  readonly webhookUrl?: string;
  readonly signingSecret?: string;
  readonly timeoutMs?: number;
  readonly fetchFn?: typeof fetch;
}

const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000;

export function validateWebhookDestination(
  rawUrl: string | undefined,
  nodeEnv = process.env.NODE_ENV ?? 'development',
):
  { readonly valid: true; readonly url: URL } | { readonly valid: false; readonly reason: string } {
  if (!rawUrl || rawUrl.trim().length === 0) {
    return { valid: false, reason: 'WEBHOOK_NOT_CONFIGURED' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, reason: 'INVALID_WEBHOOK_URL' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, reason: 'WEBHOOK_EMBEDDED_CREDENTIALS_FORBIDDEN' };
  }

  const host = parsed.hostname.toLowerCase();
  if (host === '169.254.169.254' || host === 'metadata.google.internal') {
    return { valid: false, reason: 'WEBHOOK_FORBIDDEN_METADATA_HOST' };
  }

  const isLocalhost = host === 'localhost' || host === '127.0.0.1';
  if (nodeEnv === 'production') {
    if (parsed.protocol !== 'https:') {
      return { valid: false, reason: 'WEBHOOK_HTTPS_REQUIRED_IN_PRODUCTION' };
    }
  } else if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost)) {
    return { valid: false, reason: 'WEBHOOK_INVALID_PROTOCOL' };
  }

  return { valid: true, url: parsed };
}

@Injectable()
export class SignedWebhookAlertChannelAdapter implements IAiAlertNotificationChannelPort {
  public readonly channel = 'SIGNED_WEBHOOK' as const;
  private readonly webhookUrl?: string;
  private readonly signingSecret?: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(
    @Optional()
    @Inject(SIGNED_WEBHOOK_OPTIONS)
    options?: SignedWebhookAlertOptions,
  ) {
    this.webhookUrl = options?.webhookUrl ?? process.env.AI_ALERT_WEBHOOK_URL;
    this.signingSecret = options?.signingSecret ?? process.env.AI_ALERT_WEBHOOK_SECRET;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
    this.fetchFn = options?.fetchFn ?? fetch;
  }

  public isConfigured(): boolean {
    return Boolean(this.webhookUrl && this.webhookUrl.trim().length > 0);
  }

  public async deliver(
    payload: AiAlertNotificationPayload,
  ): Promise<AiAlertNotificationDeliveryResult> {
    const validation = validateWebhookDestination(this.webhookUrl);
    if (!validation.valid) {
      return {
        status: 'TERMINAL_FAILED',
        errorCategory: validation.reason,
        retryable: false,
      };
    }

    const body = JSON.stringify(payload);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Kinergy-Notification-Id': payload.notificationId,
      'X-Kinergy-Correlation-Id': payload.correlationRef,
    };

    if (this.signingSecret && this.signingSecret.trim().length > 0) {
      const signature = createHmac('sha256', this.signingSecret.trim()).update(body).digest('hex');
      headers['X-Kinergy-Signature'] = `sha256=${signature}`;
    }

    try {
      const response = await this.fetchFn(validation.url.toString(), {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (response.ok) {
        return {
          status: 'SENT',
          errorCategory: null,
          retryable: false,
          httpStatus: response.status,
        };
      }

      if (response.status === 429 || response.status >= 500) {
        return {
          status: 'RETRYABLE_FAILED',
          errorCategory: `HTTP_${response.status}`,
          retryable: true,
          httpStatus: response.status,
        };
      }

      return {
        status: 'TERMINAL_FAILED',
        errorCategory: `HTTP_${response.status}`,
        retryable: false,
        httpStatus: response.status,
      };
    } catch (err: unknown) {
      const isTimeout =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      return {
        status: 'RETRYABLE_FAILED',
        errorCategory: isTimeout ? 'WEBHOOK_TIMEOUT' : 'WEBHOOK_NETWORK_ERROR',
        retryable: true,
      };
    }
  }
}
