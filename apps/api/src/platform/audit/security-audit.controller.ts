import {
  Controller,
  ForbiddenException,
  Get,
  Inject,
  NotFoundException,
  Param,
  Query,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  SecurityAuditEvent,
  SecurityAuditEventCategory,
  SecurityAuditEventType,
  SecurityAuditOutcome,
} from '@kinergy-platform/core';
import { AuthenticationGuard } from '../identity/guards/authentication.guard';
import { AuthorizationGuard } from '../identity/authorization/authorization.guard';
import { Roles } from '../identity/authorization/decorators/roles.decorator';
import { RequirePermissions } from '../identity/authorization/decorators/permissions.decorator';
import { PERMISSIONS } from '../identity/authorization/permissions';
import {
  CurrentUser,
  AuthenticatedUserPayload,
} from '../identity/decorators/current-user.decorator';
import { SECURITY_AUDIT_SERVICE, SecurityAuditService } from './security-audit.service';

export interface SecurityAuditEventDto {
  eventId: string;
  eventType: string;
  schemaVersion: string;
  timestamp: string;
  category: string;
  actorType: string;
  actorId: string | null;
  actorRoles: readonly string[];
  tenantId: string | null;
  resourceType: string;
  resourceId: string;
  outcome: string;
  reasonCode: string;
  correlationId: string;
  requestId: string | null;
  sourceChannel: string;
  metadata: Readonly<Record<string, string | number | boolean | null>>;
}

function toDto(ev: SecurityAuditEvent): SecurityAuditEventDto {
  return {
    eventId: ev.eventId,
    eventType: ev.eventType,
    schemaVersion: ev.schemaVersion,
    timestamp: ev.timestamp.toISOString(),
    category: ev.category,
    actorType: ev.actorType,
    actorId: ev.actorId,
    actorRoles: ev.actorRoles,
    tenantId: ev.tenantId,
    resourceType: ev.resourceType,
    resourceId: ev.resourceId,
    outcome: ev.outcome,
    reasonCode: ev.reasonCode,
    correlationId: ev.correlationId,
    requestId: ev.requestId,
    sourceChannel: ev.sourceChannel,
    metadata: ev.metadata,
  };
}

/**
 * Strictly read-only administrative endpoint for querying tenant-scoped SecurityAuditEvents.
 * Intentionally exposes NO create, update, or delete routes.
 */
@ApiTags('Security - Audit Events')
@ApiBearerAuth()
@Controller('api/v1/security/audit-events')
@UseGuards(AuthenticationGuard, AuthorizationGuard)
@Roles('Owner')
@RequirePermissions(PERMISSIONS.AI.CONVERSATIONS_AUDIT)
export class SecurityAuditController {
  constructor(
    @Inject(SECURITY_AUDIT_SERVICE)
    private readonly auditService: SecurityAuditService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Query tenant-scoped security audit events (Owner only)' })
  @ApiResponse({ status: 200, description: 'Paginated security audit events.' })
  @ApiResponse({ status: 403, description: 'Forbidden.' })
  public async listEvents(
    @CurrentUser() user: AuthenticatedUserPayload | null,
    @Query('eventType') eventType?: SecurityAuditEventType,
    @Query('category') category?: SecurityAuditEventCategory,
    @Query('actorId') actorId?: string,
    @Query('resourceType') resourceType?: string,
    @Query('resourceId') resourceId?: string,
    @Query('correlationId') correlationId?: string,
    @Query('outcome') outcome?: SecurityAuditOutcome,
    @Query('limit') limitRaw?: string,
  ): Promise<{
    items: SecurityAuditEventDto[];
    nextCursor: { timestamp: string; id: string } | null;
    hasMore: boolean;
  }> {
    const { tenantId, actorId: callerId, roles } = this.requireOwnerContext(user);
    const parsedLimit = limitRaw ? Number(limitRaw) : undefined;
    const limit = parsedLimit && Number.isFinite(parsedLimit) ? parsedLimit : undefined;

    const page = await this.auditService.query({
      tenantId,
      eventType,
      category,
      actorId,
      resourceType,
      resourceId,
      correlationId,
      outcome,
      limit,
    });

    // Meta-audit the query once without triggering recursive loops
    await this.recordMetaAudit(callerId, roles, tenantId, correlationId ?? 'audit-query');

    return {
      items: page.items.map(toDto),
      nextCursor: page.nextCursor
        ? { timestamp: page.nextCursor.timestamp.toISOString(), id: page.nextCursor.id }
        : null,
      hasMore: page.hasMore,
    };
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a single security audit event by ID (Owner only)' })
  @ApiResponse({ status: 200, description: 'Security audit event.' })
  @ApiResponse({ status: 404, description: 'Not found.' })
  public async getEvent(
    @CurrentUser() user: AuthenticatedUserPayload | null,
    @Param('id') eventId: string,
  ): Promise<SecurityAuditEventDto> {
    const { tenantId, actorId: callerId, roles } = this.requireOwnerContext(user);
    const ev = await this.auditService.findById(tenantId, eventId);
    if (!ev) {
      throw new NotFoundException(`Security audit event '${eventId}' was not found.`);
    }

    await this.recordMetaAudit(callerId, roles, tenantId, eventId);
    return toDto(ev);
  }

  private requireOwnerContext(user: AuthenticatedUserPayload | null): {
    tenantId: string;
    actorId: string;
    roles: string[];
  } {
    if (!user) {
      throw new UnauthorizedException('Authentication required.');
    }
    const actorId = user.userId || user.id;
    const tenantId = user.tenantId;
    if (!actorId || !tenantId || tenantId.trim().length === 0) {
      throw new ForbiddenException('Tenant-scoped owner context is required.');
    }
    return { tenantId, actorId, roles: user.roles ?? [] };
  }

  private async recordMetaAudit(
    actorId: string,
    roles: string[],
    tenantId: string,
    targetId: string,
  ): Promise<void> {
    try {
      await this.auditService.recordIndependent({
        eventType: 'SECURITY_AUDIT_EVENTS_QUERIED',
        category: 'AUTHORIZATION_ACCESS',
        actor: {
          actorType: 'ADMIN',
          actorId,
          actorRoles: roles,
          tenantId,
        },
        tenantId,
        resourceType: 'SecurityAuditEvent',
        resourceId: targetId,
        outcome: 'SUCCESS',
        reasonCode: 'OK',
        metadata: {
          adminActionType: 'AUDIT_INSPECT',
          endpoint: 'GET /api/v1/security/audit-events',
        },
      });
    } catch {
      // Never block authorized read on secondary meta-audit failure, and never recurse
    }
  }
}
