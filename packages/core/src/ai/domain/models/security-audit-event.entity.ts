export type SecurityAuditEventCategory =
  | 'DOCUMENT_LIFECYCLE'
  | 'DOCUMENT_ACCESS'
  | 'KNOWLEDGE_ADMIN'
  | 'RETRIEVAL_SECURITY'
  | 'CONVERSATION_SECURITY'
  | 'ADMIN_PROCESSING'
  | 'AUTHORIZATION_ACCESS';

export type SecurityAuditEventType =
  | 'DOCUMENT_UPLOAD_REQUESTED'
  | 'DOCUMENT_UPLOAD_COMPLETED'
  | 'DOCUMENT_UPLOAD_REJECTED'
  | 'DOCUMENT_SENSITIVE_CONTENT_REJECTED'
  | 'DOCUMENT_QUARANTINED'
  | 'DOCUMENT_SCOPE_APPROVED'
  | 'DOCUMENT_SCOPE_REJECTED'
  | 'DOCUMENT_DELETION_REQUESTED'
  | 'DOCUMENT_DELETION_ACCEPTED'
  | 'DOCUMENT_DELETION_DENIED'
  | 'DOCUMENT_DELETION_COMPLETED'
  | 'DOCUMENT_DELETION_FAILED'
  | 'DOCUMENT_DELETION_RETRY_REQUESTED'
  | 'DOCUMENT_DELETION_RECONCILIATION_COMPLETED'
  | 'DOCUMENT_DELETED'
  | 'DOCUMENT_RESTORED'
  | 'DOCUMENT_ARCHIVED'
  | 'DOCUMENT_ACCESS_GRANTED'
  | 'DOCUMENT_ACCESS_DENIED'
  | 'DOCUMENT_PERMISSION_CHANGED'
  | 'DOCUMENT_OWNERSHIP_CHANGED'
  | 'KNOWLEDGE_SOURCE_CREATED'
  | 'KNOWLEDGE_SOURCE_UPDATED'
  | 'KNOWLEDGE_SOURCE_ACTIVATED'
  | 'KNOWLEDGE_SOURCE_DEACTIVATED'
  | 'KNOWLEDGE_SOURCE_DELETED'
  | 'RETRIEVAL_ACCESS_DENIED'
  | 'RETRIEVAL_AUTHORIZATION_FAILURE'
  | 'RETRIEVAL_METADATA_INVALID'
  | 'CONVERSATION_ACCESS_DENIED'
  | 'CONVERSATION_OWNERSHIP_VALIDATION_FAILED'
  | 'CONVERSATION_PRIVILEGED_INSPECTED'
  | 'DOCUMENT_REPROCESSING_REQUESTED'
  | 'DOCUMENT_REPROCESSING_COMPLETED'
  | 'DOCUMENT_REPROCESSING_FAILED'
  | 'DOCUMENT_RETRY_REQUESTED'
  | 'DOCUMENT_RETRY_DENIED'
  | 'AUTHORIZATION_DENIED'
  | 'AUTHENTICATION_DENIED'
  | 'SECURITY_AUDIT_EVENTS_QUERIED'
  | 'AI_ALERT_ACKNOWLEDGED';

export type SecurityAuditActorType = 'USER' | 'ADMIN' | 'WORKER' | 'SYSTEM' | 'ANONYMOUS';

export type SecurityAuditOutcome = 'SUCCESS' | 'DENIED' | 'REJECTED' | 'FAILED';

export type SecurityAuditSourceChannel = 'API' | 'WORKER' | 'SYSTEM';

export type SafeAuditMetadataValue = string | number | boolean | null;
export type SafeAuditMetadata = Readonly<Record<string, SafeAuditMetadataValue>>;

export class InvalidSecurityAuditEventException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidSecurityAuditEventException';
  }
}

export interface CreateSecurityAuditEventProps {
  readonly eventId?: string;
  readonly eventType: SecurityAuditEventType;
  readonly schemaVersion?: string;
  readonly timestamp?: Date;
  readonly category: SecurityAuditEventCategory;
  readonly actorType: SecurityAuditActorType;
  readonly actorId?: string | null;
  readonly actorRoles?: readonly string[];
  readonly tenantId?: string | null;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly outcome: SecurityAuditOutcome;
  readonly reasonCode: string;
  readonly correlationId: string;
  readonly requestId?: string | null;
  readonly sourceChannel: SecurityAuditSourceChannel;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ReconstituteSecurityAuditEventProps {
  readonly eventId: string;
  readonly eventType: SecurityAuditEventType;
  readonly schemaVersion: string;
  readonly timestamp: Date;
  readonly category: SecurityAuditEventCategory;
  readonly actorType: SecurityAuditActorType;
  readonly actorId: string | null;
  readonly actorRoles: readonly string[];
  readonly tenantId: string | null;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly outcome: SecurityAuditOutcome;
  readonly reasonCode: string;
  readonly correlationId: string;
  readonly requestId: string | null;
  readonly sourceChannel: SecurityAuditSourceChannel;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
  readonly metadata: SafeAuditMetadata;
}

const ALLOWED_METADATA_KEYS = new Set<string>([
  'fileSizeBytes',
  'mimeType',
  'validatedFileFormat',
  'visibilityScope',
  'previousVisibilityScope',
  'newVisibilityScope',
  'requiredPermission',
  'requiredRole',
  'permissionCategory',
  'processingStage',
  'safeErrorCode',
  'adminActionType',
  'attemptNumber',
  'endpoint',
  'schemaVersionCompatibility',
  'incidentId',
  'safeClassification',
  'approvalStatus',
  'cancelledIngestionJobCount',
  'deletionOperationId',
  'deletionSkippedReason',
  'containmentTimestamp',
  'category',
  'dataClassification',
  'signalCount',
  'durationMs',
]);

const VALID_ACTOR_TYPES = new Set<SecurityAuditActorType>([
  'USER',
  'ADMIN',
  'WORKER',
  'SYSTEM',
  'ANONYMOUS',
]);

const VALID_OUTCOMES = new Set<SecurityAuditOutcome>(['SUCCESS', 'DENIED', 'REJECTED', 'FAILED']);

const VALID_SOURCE_CHANNELS = new Set<SecurityAuditSourceChannel>(['API', 'WORKER', 'SYSTEM']);

function requireNonEmpty(value: string | undefined | null, fieldName: string): string {
  if (!value || typeof value !== 'string' || value.trim().length === 0) {
    throw new InvalidSecurityAuditEventException(
      `SecurityAuditEvent ${fieldName} cannot be empty.`,
    );
  }
  return value.trim();
}

function validateSafeMetadata(
  raw: Readonly<Record<string, unknown>> | undefined,
  strict: boolean,
): SafeAuditMetadata {
  if (!raw) {
    return Object.freeze({});
  }
  const sanitized: Record<string, SafeAuditMetadataValue> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWED_METADATA_KEYS.has(key)) {
      if (strict) {
        throw new InvalidSecurityAuditEventException(
          `Metadata key '${key}' is not in the approved audit metadata allowlist.`,
        );
      }
      continue;
    }
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      if (typeof value === 'number' && !Number.isFinite(value)) {
        if (strict) {
          throw new InvalidSecurityAuditEventException(
            `Metadata key '${key}' must be a finite number.`,
          );
        }
        continue;
      }
      sanitized[key] = typeof value === 'string' ? value.slice(0, 512) : value;
    } else if (strict) {
      throw new InvalidSecurityAuditEventException(
        `Metadata key '${key}' must be a primitive value (string, number, boolean, or null).`,
      );
    }
  }
  return Object.freeze(sanitized);
}

/**
 * Immutable domain entity representing a security-relevant audit event.
 * Pure domain model with zero Prisma or NestJS dependencies.
 */
export class SecurityAuditEvent {
  public static readonly CURRENT_SCHEMA_VERSION = '1.0';
  public static readonly ALLOWED_METADATA_KEYS: ReadonlySet<string> = ALLOWED_METADATA_KEYS;

  private readonly _eventId: string;
  private readonly _eventType: SecurityAuditEventType;
  private readonly _schemaVersion: string;
  private readonly _timestamp: Date;
  private readonly _category: SecurityAuditEventCategory;
  private readonly _actorType: SecurityAuditActorType;
  private readonly _actorId: string | null;
  private readonly _actorRoles: readonly string[];
  private readonly _tenantId: string | null;
  private readonly _resourceType: string;
  private readonly _resourceId: string;
  private readonly _outcome: SecurityAuditOutcome;
  private readonly _reasonCode: string;
  private readonly _correlationId: string;
  private readonly _requestId: string | null;
  private readonly _sourceChannel: SecurityAuditSourceChannel;
  private readonly _ipAddress: string | null;
  private readonly _userAgent: string | null;
  private readonly _metadata: SafeAuditMetadata;

  private constructor(props: ReconstituteSecurityAuditEventProps) {
    if (!VALID_ACTOR_TYPES.has(props.actorType)) {
      throw new InvalidSecurityAuditEventException(`Invalid actorType '${props.actorType}'.`);
    }
    if (!VALID_OUTCOMES.has(props.outcome)) {
      throw new InvalidSecurityAuditEventException(`Invalid outcome '${props.outcome}'.`);
    }
    if (!VALID_SOURCE_CHANNELS.has(props.sourceChannel)) {
      throw new InvalidSecurityAuditEventException(
        `Invalid sourceChannel '${props.sourceChannel}'.`,
      );
    }

    const cleanActorId =
      typeof props.actorId === 'string' && props.actorId.trim().length > 0
        ? props.actorId.trim()
        : null;

    if (props.actorType === 'ANONYMOUS' && cleanActorId !== null) {
      throw new InvalidSecurityAuditEventException('ANONYMOUS actorType must have a null actorId.');
    }
    if ((props.actorType === 'USER' || props.actorType === 'ADMIN') && cleanActorId === null) {
      throw new InvalidSecurityAuditEventException(
        `Actor type '${props.actorType}' requires a non-empty actorId.`,
      );
    }

    if (!(props.timestamp instanceof Date) || Number.isNaN(props.timestamp.getTime())) {
      throw new InvalidSecurityAuditEventException(
        'SecurityAuditEvent timestamp must be a valid Date.',
      );
    }

    this._eventId = requireNonEmpty(props.eventId, 'eventId');
    this._eventType = requireNonEmpty(props.eventType, 'eventType') as SecurityAuditEventType;
    this._schemaVersion = requireNonEmpty(props.schemaVersion, 'schemaVersion');
    this._timestamp = new Date(props.timestamp.getTime());
    this._category = requireNonEmpty(props.category, 'category') as SecurityAuditEventCategory;
    this._actorType = props.actorType;
    this._actorId = cleanActorId;
    this._actorRoles = Object.freeze(
      (props.actorRoles ?? []).map((r) => r.trim()).filter((r) => r.length > 0),
    );
    this._tenantId =
      typeof props.tenantId === 'string' && props.tenantId.trim().length > 0
        ? props.tenantId.trim()
        : null;
    this._resourceType = requireNonEmpty(props.resourceType, 'resourceType');
    this._resourceId = requireNonEmpty(props.resourceId, 'resourceId');
    this._outcome = props.outcome;
    this._reasonCode = requireNonEmpty(props.reasonCode, 'reasonCode');
    this._correlationId = requireNonEmpty(props.correlationId, 'correlationId');
    this._requestId =
      typeof props.requestId === 'string' && props.requestId.trim().length > 0
        ? props.requestId.trim()
        : null;
    this._sourceChannel = props.sourceChannel;
    this._ipAddress =
      typeof props.ipAddress === 'string' && props.ipAddress.trim().length > 0
        ? props.ipAddress.trim().slice(0, 45)
        : null;
    this._userAgent =
      typeof props.userAgent === 'string' && props.userAgent.trim().length > 0
        ? props.userAgent.trim().slice(0, 256)
        : null;
    this._metadata = Object.freeze({ ...props.metadata });

    Object.freeze(this);
  }

  public static create(props: CreateSecurityAuditEventProps): SecurityAuditEvent {
    return new SecurityAuditEvent({
      eventId: props.eventId ?? globalThis.crypto.randomUUID(),
      eventType: props.eventType,
      schemaVersion: props.schemaVersion ?? SecurityAuditEvent.CURRENT_SCHEMA_VERSION,
      timestamp: props.timestamp ?? new Date(),
      category: props.category,
      actorType: props.actorType,
      actorId: props.actorId ?? null,
      actorRoles: props.actorRoles ?? [],
      tenantId: props.tenantId ?? null,
      resourceType: props.resourceType,
      resourceId: props.resourceId,
      outcome: props.outcome,
      reasonCode: props.reasonCode,
      correlationId: props.correlationId,
      requestId: props.requestId ?? null,
      sourceChannel: props.sourceChannel,
      ipAddress: props.ipAddress ?? null,
      userAgent: props.userAgent ?? null,
      metadata: validateSafeMetadata(props.metadata, true),
    });
  }

  /**
   * Reconstitutes an existing persisted audit record, preserving historical schemaVersion
   * and filtering metadata defensively without rejecting older records.
   */
  public static reconstitute(props: ReconstituteSecurityAuditEventProps): SecurityAuditEvent {
    return new SecurityAuditEvent({
      ...props,
      metadata: validateSafeMetadata(props.metadata, false),
    });
  }

  get eventId(): string {
    return this._eventId;
  }
  get eventType(): SecurityAuditEventType {
    return this._eventType;
  }
  get schemaVersion(): string {
    return this._schemaVersion;
  }
  get timestamp(): Date {
    return new Date(this._timestamp.getTime());
  }
  get category(): SecurityAuditEventCategory {
    return this._category;
  }
  get actorType(): SecurityAuditActorType {
    return this._actorType;
  }
  get actorId(): string | null {
    return this._actorId;
  }
  get actorRoles(): readonly string[] {
    return this._actorRoles;
  }
  get tenantId(): string | null {
    return this._tenantId;
  }
  get resourceType(): string {
    return this._resourceType;
  }
  get resourceId(): string {
    return this._resourceId;
  }
  get outcome(): SecurityAuditOutcome {
    return this._outcome;
  }
  get reasonCode(): string {
    return this._reasonCode;
  }
  get correlationId(): string {
    return this._correlationId;
  }
  get requestId(): string | null {
    return this._requestId;
  }
  get sourceChannel(): SecurityAuditSourceChannel {
    return this._sourceChannel;
  }
  get ipAddress(): string | null {
    return this._ipAddress;
  }
  get userAgent(): string | null {
    return this._userAgent;
  }
  get metadata(): SafeAuditMetadata {
    return this._metadata;
  }
}
