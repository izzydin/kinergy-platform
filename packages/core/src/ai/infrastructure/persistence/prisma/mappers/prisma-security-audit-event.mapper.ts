import {
  Prisma,
  SecurityAuditEvent as PrismaSecurityAuditEvent,
  SecurityAuditActorType as PrismaActorType,
  SecurityAuditOutcome as PrismaOutcome,
  SecurityAuditSourceChannel as PrismaSourceChannel,
} from '@prisma/client';
import {
  SafeAuditMetadata,
  SafeAuditMetadataValue,
  SecurityAuditActorType,
  SecurityAuditEvent,
  SecurityAuditEventCategory,
  SecurityAuditEventType,
  SecurityAuditOutcome,
  SecurityAuditSourceChannel,
} from '../../../../domain/models/security-audit-event.entity';

function toSafeMetadata(raw: Prisma.JsonValue): SafeAuditMetadata {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return Object.freeze({});
  }
  const result: Record<string, SafeAuditMetadataValue> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      result[key] = value;
    }
  }
  return Object.freeze(result);
}

export class PrismaSecurityAuditEventMapper {
  public static toPrismaCreate(
    entity: SecurityAuditEvent,
  ): Prisma.SecurityAuditEventUncheckedCreateInput {
    const metadataObject: Record<string, SafeAuditMetadataValue> = { ...entity.metadata };

    return {
      id: entity.eventId,
      eventType: entity.eventType,
      schemaVersion: entity.schemaVersion,
      timestamp: entity.timestamp,
      category: entity.category,
      actorType: entity.actorType as PrismaActorType,
      actorId: entity.actorId,
      actorRoles: [...entity.actorRoles],
      tenantId: entity.tenantId,
      resourceType: entity.resourceType,
      resourceId: entity.resourceId,
      outcome: entity.outcome as PrismaOutcome,
      reasonCode: entity.reasonCode,
      correlationId: entity.correlationId,
      requestId: entity.requestId,
      sourceChannel: entity.sourceChannel as PrismaSourceChannel,
      ipAddress: entity.ipAddress,
      userAgent: entity.userAgent,
      metadata: metadataObject,
    };
  }

  public static toDomain(raw: PrismaSecurityAuditEvent): SecurityAuditEvent {
    return SecurityAuditEvent.reconstitute({
      eventId: raw.id,
      eventType: raw.eventType as SecurityAuditEventType,
      schemaVersion: raw.schemaVersion,
      timestamp: raw.timestamp,
      category: raw.category as SecurityAuditEventCategory,
      actorType: raw.actorType as SecurityAuditActorType,
      actorId: raw.actorId,
      actorRoles: raw.actorRoles,
      tenantId: raw.tenantId,
      resourceType: raw.resourceType,
      resourceId: raw.resourceId,
      outcome: raw.outcome as SecurityAuditOutcome,
      reasonCode: raw.reasonCode,
      correlationId: raw.correlationId,
      requestId: raw.requestId,
      sourceChannel: raw.sourceChannel as SecurityAuditSourceChannel,
      ipAddress: raw.ipAddress,
      userAgent: raw.userAgent,
      metadata: toSafeMetadata(raw.metadata),
    });
  }
}
