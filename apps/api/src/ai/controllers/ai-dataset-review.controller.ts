import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  CriterionAssessmentRecord,
  DatasetApprovalReadiness,
  DatasetPromotionResult,
  HumanCaseReviewDecision,
  HumanReviewDecisionType,
} from '@kinergy-platform/core';
import { AuthorizationGuard } from '../../platform/identity/authorization/authorization.guard';
import { RequirePermissions } from '../../platform/identity/authorization/decorators/permissions.decorator';
import { PERMISSIONS } from '../../platform/identity/authorization/permissions';
import {
  AuthenticatedUserPayload,
  CurrentUser,
} from '../../platform/identity/decorators/current-user.decorator';
import { AuthenticationGuard } from '../../platform/identity/guards/authentication.guard';
import { CaseInspectionView, DatasetReviewService } from '../evaluation/dataset-review.service';
import { AiExceptionFilter } from '../filters/ai-exception.filter';

interface SubmitCaseReviewBody {
  datasetVersion: string;
  decision: HumanReviewDecisionType;
  rubricVersion: string;
  criterionAssessments: CriterionAssessmentRecord[];
  comments: string;
  correctionRefs?: string[];
  reviewerId?: unknown;
  tenantId?: unknown;
}

interface PromoteDatasetBody {
  targetVersion: string;
  promotedBy?: unknown;
  tenantId?: unknown;
}

@ApiTags('AI Evaluation Governance')
@ApiBearerAuth()
@Controller('api/v1/ai/evaluation/datasets')
@UseGuards(AuthenticationGuard, AuthorizationGuard)
@UseFilters(AiExceptionFilter)
export class AiDatasetReviewController {
  constructor(private readonly reviewService: DatasetReviewService) {}

  @Get(':datasetId/readiness')
  @RequirePermissions(PERMISSIONS.AI.CONVERSATIONS_AUDIT)
  @ApiOperation({ summary: 'Get dataset human-review readiness and approval counts' })
  @ApiResponse({ status: 200, description: 'Dataset approval readiness summary.' })
  public async getReadiness(
    @Param('datasetId') datasetId: string,
    @CurrentUser() user?: AuthenticatedUserPayload,
  ): Promise<DatasetApprovalReadiness> {
    return this.reviewService.getReadiness(datasetId, user);
  }

  @Get(':datasetId/cases/:caseId')
  @RequirePermissions(PERMISSIONS.AI.CONVERSATIONS_AUDIT)
  @ApiOperation({
    summary: 'Inspect a single evaluation case, evidence, rubric, and review history',
  })
  @ApiResponse({ status: 200, description: 'Full case inspection payload.' })
  public async inspectCase(
    @Param('datasetId') datasetId: string,
    @Param('caseId') caseId: string,
    @CurrentUser() user?: AuthenticatedUserPayload,
  ): Promise<CaseInspectionView> {
    return this.reviewService.getCaseForReview(datasetId, caseId, user);
  }

  @Post(':datasetId/cases/:caseId/reviews')
  @RequirePermissions(PERMISSIONS.AI.CONVERSATIONS_AUDIT)
  @ApiOperation({ summary: 'Submit an authenticated human review decision for an evaluation case' })
  @ApiResponse({ status: 201, description: 'Recorded human review decision.' })
  public async submitReview(
    @Param('datasetId') datasetId: string,
    @Param('caseId') caseId: string,
    @Body() body: SubmitCaseReviewBody,
    @CurrentUser() user?: AuthenticatedUserPayload,
  ): Promise<HumanCaseReviewDecision> {
    if (body.reviewerId !== undefined || body.tenantId !== undefined) {
      throw new BadRequestException(
        'Client-supplied reviewerId or tenantId is forbidden; identity is derived server-side.',
      );
    }
    return this.reviewService.submitReview(
      datasetId,
      caseId,
      {
        datasetVersion: body.datasetVersion,
        decision: body.decision,
        rubricVersion: body.rubricVersion,
        criterionAssessments: body.criterionAssessments,
        comments: body.comments,
        correctionRefs: body.correctionRefs,
      },
      user,
    );
  }

  @Post(':datasetId/promote')
  @RequirePermissions(PERMISSIONS.AI.CONVERSATIONS_AUDIT)
  @ApiOperation({
    summary: 'Atomically promote an evaluation dataset version when 100/100 approved',
  })
  @ApiResponse({ status: 201, description: 'Immutable promoted dataset version.' })
  public async promoteDataset(
    @Param('datasetId') datasetId: string,
    @Body() body: PromoteDatasetBody,
    @CurrentUser() user?: AuthenticatedUserPayload,
  ): Promise<DatasetPromotionResult> {
    if (body.promotedBy !== undefined || body.tenantId !== undefined) {
      throw new BadRequestException(
        'Client-supplied promotedBy or tenantId is forbidden; identity is derived server-side.',
      );
    }
    if (!body.targetVersion || !body.targetVersion.trim()) {
      throw new BadRequestException('targetVersion is required.');
    }
    return this.reviewService.promoteDataset(datasetId, body.targetVersion.trim(), user);
  }
}
