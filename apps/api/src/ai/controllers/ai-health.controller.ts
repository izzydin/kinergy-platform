import { Controller, Get, UseFilters, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AuthenticationGuard } from '../../platform/identity/guards/authentication.guard';
import { AuthorizationGuard } from '../../platform/identity/authorization/authorization.guard';
import { RequirePermissions } from '../../platform/identity/authorization/decorators/permissions.decorator';
import { PERMISSIONS } from '../../platform/identity/authorization/permissions';
import {
  CurrentUser,
  AuthenticatedUserPayload,
} from '../../platform/identity/decorators/current-user.decorator';
import { AiOperationalHealthReportDto } from '../dto/ai-operational-health.dto';
import { AiOperationalHealthReport } from '../observability/operational-health.types';
import { AiHealthService, AiSubsystemHealth } from '../services/ai-health.service';
import { AiExceptionFilter } from '../filters/ai-exception.filter';

@ApiTags('AI Intelligence')
@ApiBearerAuth()
@Controller('ai')
@UseGuards(AuthenticationGuard, AuthorizationGuard)
@UseFilters(AiExceptionFilter)
export class AiHealthController {
  constructor(private readonly aiHealthService: AiHealthService) {}

  @Get('health')
  @RequirePermissions(PERMISSIONS.AI.KNOWLEDGE_QUERY)
  @ApiOperation({
    summary: 'Get Kynergy Intelligence runtime readiness summary',
    description:
      'Returns non-sensitive AI capability readiness for authenticated AI users. Detailed infrastructure diagnostics require ai.conversations.audit via GET /ai/health/operational.',
  })
  @ApiResponse({ status: 200, description: 'AI runtime readiness summary.' })
  @ApiResponse({ status: 401, description: 'Unauthorized.' })
  @ApiResponse({ status: 403, description: 'Forbidden.' })
  public async getHealth(): Promise<AiSubsystemHealth> {
    const report = await this.aiHealthService.getHealthReport();
    return {
      enabled: report.enabled,
      overallStatus: report.overallStatus,
      provider: report.provider,
      runtimeReachable: report.runtimeReachable,
      models: report.models,
      llm: report.llm,
      embedding: report.embedding,
      timestamp: report.timestamp,
    };
  }

  @Get('health/operational')
  @RequirePermissions(PERMISSIONS.AI.CONVERSATIONS_AUDIT)
  @ApiOperation({
    summary: 'Get aggregated AI operational health report',
    description:
      'Returns independent provider, model, inference, resource, and freshness statuses for operational diagnostics. Requires ai.conversations.audit permission (Owner). Does not expose internal URLs, credentials, or raw exceptions.',
  })
  @ApiOkResponse({
    type: AiOperationalHealthReportDto,
    description: 'Aggregated AI operational health report.',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized.' })
  @ApiResponse({
    status: 403,
    description: 'Forbidden — requires ai.conversations.audit permission.',
  })
  public async getOperationalHealth(
    @CurrentUser() user?: AuthenticatedUserPayload,
  ): Promise<AiOperationalHealthReport> {
    return this.aiHealthService.getOperationalHealthReport({
      tenantId: user?.tenantId ?? undefined,
    });
  }
}
