import { AiAlertLifecycleState } from '@kinergy-platform/core';
import { AiAlertNotificationChannel, AiAlertSeverity } from './ai-alert-rule.types';

export const AI_ALERT_NOTIFICATION_CHANNELS_PORT = Symbol('AiAlertNotificationChannels');

export interface AiAlertNotificationPayload {
  readonly notificationId: string;
  readonly transitionId: string;
  readonly alertInstanceId: string;
  readonly fingerprint: string;
  readonly ruleId: string;
  readonly alertName: string;
  readonly severity: AiAlertSeverity;
  readonly affectedComponent: string;
  readonly alertState: AiAlertLifecycleState;
  readonly observedCondition: string;
  readonly threshold: string;
  readonly firstObservedAt: string;
  readonly lastObservedAt: string;
  readonly currentStatus: string;
  readonly recoveryInfo: string | null;
  readonly dashboardPath: string;
  readonly environment: string;
  readonly correlationRef: string;
  readonly occurredAt: string;
}

export interface AiAlertNotificationDeliveryResult {
  readonly status: 'SENT' | 'RETRYABLE_FAILED' | 'TERMINAL_FAILED';
  readonly errorCategory: string | null;
  readonly retryable: boolean;
  readonly httpStatus?: number;
}

export interface IAiAlertNotificationChannelPort {
  readonly channel: AiAlertNotificationChannel;
  isConfigured(): boolean;
  deliver(payload: AiAlertNotificationPayload): Promise<AiAlertNotificationDeliveryResult>;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  /postgresql:\/\/[^\s]+/gi,
  /postgres:\/\/[^\s]+/gi,
  /(password|secret|token|apiKey|api_key)\s*[:=]\s*[^\s,;]+/gi,
  /\s+at\s+[^\n]+(\([^)]+\))?/g,
];

export function sanitizeNotificationText(raw: string, maxLength = 256): string {
  let clean = raw;
  for (const pattern of SECRET_PATTERNS) {
    clean = clean.replace(pattern, '[REDACTED]');
  }
  return clean
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, maxLength);
}
