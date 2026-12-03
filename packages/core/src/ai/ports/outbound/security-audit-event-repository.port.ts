import {
  SecurityAuditEvent,
  SecurityAuditEventCategory,
  SecurityAuditEventType,
  SecurityAuditOutcome,
} from '../../domain/models/security-audit-event.entity';

export const SECURITY_AUDIT_EVENT_REPOSITORY_PORT = Symbol('ISecurityAuditEventRepositoryPort');

export interface SecurityAuditEventQuery {
  readonly tenantId: string;
  readonly eventType?: SecurityAuditEventType;
  readonly category?: SecurityAuditEventCategory;
  readonly actorId?: string;
  readonly resourceType?: string;
  readonly resourceId?: string;
  readonly correlationId?: string;
  readonly outcome?: SecurityAuditOutcome;
  readonly from?: Date;
  readonly to?: Date;
  readonly limit?: number;
  readonly cursorTimestamp?: Date;
  readonly cursorId?: string;
}

export interface SecurityAuditEventPage {
  readonly items: readonly SecurityAuditEvent[];
  readonly nextCursor: { readonly timestamp: Date; readonly id: string } | null;
  readonly hasMore: boolean;
}

/**
 * Append-only outbound persistence port for SecurityAuditEvent records.
 * Intentionally omits update and delete methods to enforce immutability at the application boundary.
 */
export interface ISecurityAuditEventRepositoryPort {
  append(event: SecurityAuditEvent): Promise<SecurityAuditEvent>;
  findById(tenantId: string, eventId: string): Promise<SecurityAuditEvent | null>;
  query(filter: SecurityAuditEventQuery): Promise<SecurityAuditEventPage>;
}
