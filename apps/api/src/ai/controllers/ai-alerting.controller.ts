import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import {
  AuthenticatedUserPayload,
  CurrentUser,
} from '../../platform/identity/decorators/current-user.decorator';
import { AuthorizationGuard } from '../../platform/identity/authorization/authorization.guard';
import { RequirePermissions } from '../../platform/identity/authorization/decorators/permissions.decorator';
import { PERMISSIONS } from '../../platform/identity/authorization/permissions';
import { AuthenticationGuard } from '../../platform/identity/guards/authentication.guard';
import {
  AcknowledgeAiAlertResponse,
  AiAlertDetailDto,
  AiAlertLifecycleService,
  AiAlertsOverviewDto,
} from '../alerting/ai-alert-lifecycle.service';
import { AiExceptionFilter } from '../filters/ai-exception.filter';

export class AcknowledgeAiAlertDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  public note?: string;
}

@ApiTags('AI Intelligence')
@ApiBearerAuth()
@Controller('api/v1/ai/monitoring/alerts')
@UseGuards(AuthenticationGuard, AuthorizationGuard)
@UseFilters(AiExceptionFilter)
export class AiAlertingController {
  constructor(private readonly lifecycleService: AiAlertLifecycleService) {}

  @Get()
  @RequirePermissions(PERMISSIONS.AI.CONVERSATIONS_AUDIT)
  @ApiOperation({
    summary: 'Get active and historical AI operational alerts overview',
    description:
      'Returns persisted alert counts, active alerts, and resolved alerts within the selected time window. Requires ai.conversations.audit.',
  })
  @ApiQuery({ name: 'startAt', required: false, type: String })
  @ApiQuery({ name: 'endAt', required: false, type: String })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiResponse({ status: 200, description: 'Aggregated AI alerts overview.' })
  @ApiResponse({ status: 401, description: 'Unauthorized.' })
  @ApiResponse({ status: 403, description: 'Forbidden.' })
  public async listAlerts(
    @Query('startAt') startAt?: string,
    @Query('endAt') endAt?: string,
    @Query('limit') limit?: string,
  ): Promise<AiAlertsOverviewDto> {
    const parsedLimit = limit !== undefined && limit !== '' ? Number(limit) : undefined;
    return this.lifecycleService.getAlertsOverview({
      startAt,
      endAt,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
    });
  }

  @Get('transitions')
  @RequirePermissions(PERMISSIONS.AI.CONVERSATIONS_AUDIT)
  @ApiOperation({
    summary: 'List historical alert state transitions for a fingerprint',
  })
  @ApiQuery({ name: 'fingerprint', required: true, type: String })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  public async listTransitions(
    @Query('fingerprint') fingerprint: string,
    @Query('limit') limit?: string,
  ) {
    const parsedLimit = limit !== undefined && limit !== '' ? Number(limit) : undefined;
    return {
      transitions: await this.lifecycleService.getAlertTransitions(
        fingerprint ?? '',
        Number.isFinite(parsedLimit) ? parsedLimit : 50,
      ),
    };
  }

  @Get(':alertId')
  @RequirePermissions(PERMISSIONS.AI.CONVERSATIONS_AUDIT)
  @ApiOperation({
    summary:
      'Get detailed alert view including lifecycle transitions and notification delivery attempts',
  })
  @ApiResponse({ status: 200, description: 'Alert detail.' })
  @ApiResponse({ status: 404, description: 'Alert not found.' })
  public async getAlertDetail(
    @Param('alertId', new ParseUUIDPipe()) alertId: string,
  ): Promise<AiAlertDetailDto> {
    return this.lifecycleService.getAlertDetail(alertId);
  }

  @Post(':alertId/acknowledge')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.AI.CONVERSATIONS_AUDIT)
  @ApiOperation({
    summary: 'Acknowledge a firing AI operational alert',
    description:
      'Transitions a FIRING alert to ACKNOWLEDGED, stops unacknowledged escalation, and records a security audit event. Does not resolve the underlying condition.',
  })
  @ApiResponse({ status: 200, description: 'Alert acknowledged.' })
  @ApiResponse({ status: 400, description: 'Invalid alert state for acknowledgement.' })
  @ApiResponse({ status: 401, description: 'Unauthorized.' })
  @ApiResponse({ status: 403, description: 'Forbidden.' })
  @ApiResponse({ status: 404, description: 'Alert not found.' })
  public async acknowledgeAlert(
    @Param('alertId', new ParseUUIDPipe()) alertId: string,
    @Body() body: AcknowledgeAiAlertDto,
    @CurrentUser() user: AuthenticatedUserPayload,
  ): Promise<AcknowledgeAiAlertResponse> {
    return this.lifecycleService.acknowledgeAlert({
      alertId,
      actorId: user.userId ?? 'unknown-actor',
      actorRoles: user.roles,
      tenantId: user.tenantId ?? null,
      note: body?.note,
    });
  }
}
