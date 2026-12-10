export const AI_ALERT_REPOSITORY_PORT = Symbol('AI_ALERT_REPOSITORY_PORT');

export type AiAlertLifecycleState =
  'INACTIVE' | 'PENDING' | 'FIRING' | 'ACKNOWLEDGED' | 'RESOLVED' | 'SUPPRESSED';

export type AiAlertSeverityLevel = 'INFO' | 'WARNING' | 'ERROR' | 'CRITICAL';

export interface AiAlertInstanceRecord {
  readonly id: string;
  readonly ruleId: string;
  readonly fingerprint: string;
  readonly state: AiAlertLifecycleState;
  readonly severity: AiAlertSeverityLevel;
  readonly consecutiveBreaches: number;
  readonly consecutiveHealthy: number;
  readonly reopenCount: number;
  readonly summary: string;
  readonly lastObservedValue: string | null;
  readonly lastEvaluationStatus: string;
  readonly lastEvaluatedAt: Date | null;
  readonly firedAt: Date | null;
  readonly acknowledgedAt: Date | null;
  readonly acknowledgedBy: string | null;
  readonly resolvedAt: Date | null;
  readonly lastNotifiedAt: Date | null;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface AiAlertTransitionRecord {
  readonly id: string;
  readonly alertInstanceId: string;
  readonly ruleId: string;
  readonly fingerprint: string;
  readonly fromState: AiAlertLifecycleState;
  readonly toState: AiAlertLifecycleState;
  readonly severity: AiAlertSeverityLevel;
  readonly reasonCode: string;
  readonly summary: string;
  readonly notifyEligible: boolean;
  readonly createdAt: Date;
}

export interface SaveAlertEvaluationInput {
  readonly existingId?: string;
  readonly expectedVersion?: number;
  readonly ruleId: string;
  readonly fingerprint: string;
  readonly fromState: AiAlertLifecycleState;
  readonly toState: AiAlertLifecycleState;
  readonly severity: AiAlertSeverityLevel;
  readonly consecutiveBreaches: number;
  readonly consecutiveHealthy: number;
  readonly reopenCount: number;
  readonly summary: string;
  readonly lastObservedValue: string | null;
  readonly lastEvaluationStatus: string;
  readonly evaluatedAt: Date;
  readonly firedAt: Date | null;
  readonly acknowledgedAt: Date | null;
  readonly acknowledgedBy: string | null;
  readonly resolvedAt: Date | null;
  readonly lastNotifiedAt: Date | null;
  readonly reasonCode: string;
  readonly notifyEligible: boolean;
}

export type AiAlertDeliveryStatus =
  'PENDING' | 'SENT' | 'RETRYABLE_FAILED' | 'TERMINAL_FAILED' | 'SUPPRESSED';

export interface AiAlertNotificationAttemptRecord {
  readonly id: string;
  readonly transitionId: string;
  readonly alertInstanceId: string;
  readonly ruleId: string;
  readonly channel: string;
  readonly status: AiAlertDeliveryStatus;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly errorCategory: string | null;
  readonly nextRetryAt: Date | null;
  readonly sentAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface RecordNotificationAttemptInput {
  readonly transitionId: string;
  readonly alertInstanceId: string;
  readonly ruleId: string;
  readonly channel: string;
  readonly status: AiAlertDeliveryStatus;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly errorCategory: string | null;
  readonly nextRetryAt: Date | null;
  readonly sentAt: Date | null;
}

export interface AcknowledgeAlertInput {
  readonly alertId: string;
  readonly actorId: string;
  readonly acknowledgedAt: Date;
  readonly summary: string;
}

export interface AcknowledgeAlertResult {
  readonly instance: AiAlertInstanceRecord;
  readonly transition: AiAlertTransitionRecord | null;
  readonly alreadyAcknowledged: boolean;
}

export interface RecordTransitionInput {
  readonly alertInstanceId: string;
  readonly ruleId: string;
  readonly fingerprint: string;
  readonly fromState: AiAlertLifecycleState;
  readonly toState: AiAlertLifecycleState;
  readonly severity: AiAlertSeverityLevel;
  readonly reasonCode: string;
  readonly summary: string;
  readonly notifyEligible: boolean;
}

export interface IAiAlertRepositoryPort {
  tryAcquireEvaluatorLease(
    leaseKey: string,
    ownerId: string,
    ttlMs: number,
    now?: Date,
  ): Promise<boolean>;

  releaseEvaluatorLease(leaseKey: string, ownerId: string): Promise<void>;

  findById(id: string): Promise<AiAlertInstanceRecord | null>;

  findActiveByFingerprint(fingerprint: string): Promise<AiAlertInstanceRecord | null>;

  findLatestByFingerprint(fingerprint: string): Promise<AiAlertInstanceRecord | null>;

  listActive(): Promise<AiAlertInstanceRecord[]>;

  listHistory(limit?: number): Promise<AiAlertInstanceRecord[]>;

  listTransitions(fingerprint: string, limit?: number): Promise<AiAlertTransitionRecord[]>;

  listNotificationAttempts(alertInstanceId: string): Promise<AiAlertNotificationAttemptRecord[]>;

  saveEvaluationOutcome(input: SaveAlertEvaluationInput): Promise<AiAlertInstanceRecord>;

  acknowledgeAlert(input: AcknowledgeAlertInput): Promise<AcknowledgeAlertResult>;

  recordTransition(input: RecordTransitionInput): Promise<AiAlertTransitionRecord>;

  findNotificationAttempt(
    transitionId: string,
    channel: string,
  ): Promise<AiAlertNotificationAttemptRecord | null>;

  recordNotificationAttempt(
    input: RecordNotificationAttemptInput,
  ): Promise<AiAlertNotificationAttemptRecord>;

  findPendingNotificationRetries(
    now: Date,
    limit?: number,
  ): Promise<AiAlertNotificationAttemptRecord[]>;

  markInstanceNotified(alertInstanceId: string, notifiedAt: Date): Promise<void>;
}
