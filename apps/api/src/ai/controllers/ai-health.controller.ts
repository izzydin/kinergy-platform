import { Controller, Get, UseFilters, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AuthenticationGuard } from '../../platform/identity/guards/authentication.guard';
import { AuthorizationGuard } from '../../platform/identity/authorization/authorization.guard';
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
  @ApiOperation({ summary: 'Get Kynergy Intelligence runtime health and model readiness' })
  @ApiResponse({ status: 200, description: 'AI runtime health report.' })
  @ApiResponse({ status: 401, description: 'Unauthorized.' })
  public async getHealth(): Promise<AiSubsystemHealth> {
    return this.aiHealthService.getHealthReport();
  }
}
