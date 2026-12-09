import { Controller, Get, Inject, Optional, Query, UseFilters, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { SECURITY_AUDIT_SERVICE, SecurityAuditService } from '../../platform/audit';
import {
  AuthenticatedUserPayload,
  CurrentUser,
} from '../../platform/identity/decorators/current-user.decorator';
import { AuthorizationGuard } from '../../platform/identity/authorization/authorization.guard';
import { RequirePermissions } from '../../platform/identity/authorization/decorators/permissions.decorator';
import { PERMISSIONS } from '../../platform/identity/authorization/permissions';
import { AuthenticationGuard } from '../../platform/identity/guards/authentication.guard';
import { AiExceptionFilter } from '../filters/ai-exception.filter';
import { AiMonitoringDashboardSnapshot } from '../observability';
import { AiMonitoringService } from '../services/ai-monitoring.service';

@ApiTags('AI Intelligence')
@ApiBearerAuth()
@Controller('api/v1/ai/monitoring')
@UseGuards(AuthenticationGuard, AuthorizationGuard)
@UseFilters(AiExceptionFilter)
export class AiMonitoringController {
  constructor(
    private readonly monitoringService: AiMonitoringService,
    @Optional()
    @Inject(SECURITY_AUDIT_SERVICE)
    private readonly auditService?: SecurityAuditService,
  ) {}

  @Get('overview')
  @RequirePermissions(PERMISSIONS.AI.CONVERSATIONS_AUDIT)
  @ApiOperation({
    summary: 'Get aggregated AI monitoring dashboard overview',
    description:
      'Returns bounded, privacy-safe AI request, RAG performance, ingestion, operational health, and recent incident summaries. Requires ai.conversations.audit permission.',
  })
  @ApiQuery({ name: 'window', required: false, enum: ['15m', '1h', '24h', '7d'] })
  @ApiQuery({ name: 'startAt', required: false, type: String })
  @ApiQuery({ name: 'endAt', required: false, type: String })
  @ApiQuery({ name: 'intervalMinutes', required: false, type: Number })
  @ApiQuery({ name: 'errorLimit', required: false, type: Number })
  @ApiResponse({ status: 200, description: 'Aggregated AI monitoring overview.' })
  @ApiResponse({ status: 400, description: 'Invalid time range parameters.' })
  @ApiResponse({ status: 401, description: 'Unauthorized.' })
  @ApiResponse({ status: 403, description: 'Forbidden.' })
  public async getOverview(
    @Query('window') window?: '15m' | '1h' | '24h' | '7d',
    @Query('startAt') startAt?: string,
    @Query('endAt') endAt?: string,
    @Query('intervalMinutes') intervalMinutes?: string,
    @Query('errorLimit') errorLimit?: string,
    @CurrentUser() user?: AuthenticatedUserPayload,
  ): Promise<AiMonitoringDashboardSnapshot> {
    const parsedInterval =
      intervalMinutes !== undefined && intervalMinutes !== '' ? Number(intervalMinutes) : undefined;
    const parsedErrorLimit =
      errorLimit !== undefined && errorLimit !== '' ? Number(errorLimit) : undefined;

    const snapshot = await this.monitoringService.getDashboardOverview({
      query: {
        window,
        startAt,
        endAt,
        intervalMinutes: Number.isFinite(parsedInterval) ? parsedInterval : undefined,
        errorLimit: Number.isFinite(parsedErrorLimit) ? parsedErrorLimit : undefined,
      },
      tenantId: user?.tenantId ?? undefined,
    });

    if (this.auditService) {
      try {
        await this.auditService.record({
          eventType: 'SECURITY_AUDIT_EVENTS_QUERIED',
          category: 'AUTHORIZATION_ACCESS',
          resourceType: 'AI_OPERATIONAL_TELEMETRY',
          resourceId: 'overview',
          outcome: 'SUCCESS',
          reasonCode: 'AI_OPERATIONS_OVERVIEW_ACCESSED',
          actor: {
            actorType: 'ADMIN',
            actorId: user?.userId ?? null,
            actorRoles: user?.roles ? [...user.roles] : [],
            tenantId: user?.tenantId ?? null,
          },
          tenantId: user?.tenantId ?? null,
        });
      } catch {
        // Best-effort audit recording must not break operational visibility
      }
    }

    return snapshot;
  }
}
