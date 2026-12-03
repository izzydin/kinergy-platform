import {
  Controller,
  Post,
  Body,
  HttpCode,
  HttpStatus,
  UseGuards,
  UseFilters,
  Inject,
  Optional,
  Logger,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  GatewayTimeoutException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth } from '@nestjs/swagger';
import {
  GENERATE_GROUNDED_ANSWER_USE_CASE_PORT,
  IGenerateGroundedAnswerUseCase,
  ChatMessage,
  RetrievalAuthContext,
  EmptyRetrievalQueryException,
  InvalidRetrievalQueryException,
  InvalidSimilarityScoreException,
  InvalidRetrievalConfigurationException,
  InvalidMetadataFilterException,
  UnauthorizedRetrievalException,
  UnauthorizedConversationAccessException,
  ConversationNotFoundException,
  ProviderTimeoutException,
  LLMProviderUnavailableException,
  ModelNotFoundException,
  GenerationCancelledException,
  SecurityAuditEventCategory,
  SecurityAuditEventType,
  SecurityAuditOutcome,
} from '@kinergy-platform/core';
import { SECURITY_AUDIT_SERVICE, SecurityAuditService } from '../../platform/audit';
import { AuthenticationGuard } from '../../platform/identity/guards/authentication.guard';
import { AuthorizationGuard } from '../../platform/identity/authorization/authorization.guard';
import { RequirePermissions } from '../../platform/identity/authorization/decorators/permissions.decorator';
import { PERMISSIONS } from '../../platform/identity/authorization/permissions';
import {
  CurrentUser,
  AuthenticatedUserPayload,
} from '../../platform/identity/decorators/current-user.decorator';
import { RETRIEVAL_SECURITY_POLICY_SERVICE } from '../ai.tokens';
import { RetrievalSecurityPolicyService } from '../services/retrieval/retrieval-security-policy.service';
import { QueryKnowledgeRequestDto, RAGAnswerResponseDto } from './dtos/rag-query.dto';
import { AiExceptionFilter } from '../filters/ai-exception.filter';

/**
 * Controller exposing production RAG (Retrieval-Augmented Generation) query endpoints.
 * Coordinates authenticated user context, pre-retrieval authorization,
 * hybrid knowledge retrieval, bounded context building, grounded Qwen answer generation,
 * and citation verification.
 */
@ApiTags('AI - Grounded Knowledge Retrieval (RAG)')
@ApiBearerAuth()
@Controller(['api/v1/ai/knowledge/query', 'api/v1/ai/rag/query', 'api/v1/ai/query'])
@UseGuards(AuthenticationGuard, AuthorizationGuard)
@UseFilters(AiExceptionFilter)
export class AiRAGController {
  private readonly logger = new Logger(AiRAGController.name);

  constructor(
    @Inject(GENERATE_GROUNDED_ANSWER_USE_CASE_PORT)
    private readonly ragOrchestrator: IGenerateGroundedAnswerUseCase,
    @Inject(RETRIEVAL_SECURITY_POLICY_SERVICE)
    private readonly securityPolicy: RetrievalSecurityPolicyService,
    @Optional()
    @Inject(SECURITY_AUDIT_SERVICE)
    private readonly auditService?: SecurityAuditService,
  ) {}

  /**
   * POST /api/v1/ai/knowledge/query
   * Executes a grounded RAG generation pipeline using authorized evidence chunks.
   */
  @Post()
  @RequirePermissions(PERMISSIONS.AI.KNOWLEDGE_QUERY)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Query verified knowledge base and synthesize a grounded answer',
    description:
      'Performs pre-retrieval tenant and RBAC filtering, retrieves relevant chunks via semantic/hybrid search, and generates a factual answer verified by source citations.',
  })
  @ApiResponse({
    status: 200,
    type: RAGAnswerResponseDto,
    description: 'Synthesized grounded answer or graceful abstention with verified citations',
  })
  @ApiResponse({ status: 400, description: 'Invalid query parameters or empty search text' })
  @ApiResponse({ status: 401, description: 'Missing or expired authentication token' })
  @ApiResponse({ status: 403, description: 'User unauthorized for requested knowledge or tenant' })
  @ApiResponse({ status: 404, description: 'Conversation session not found' })
  @ApiResponse({ status: 503, description: 'LLM inference provider unavailable or overloaded' })
  @ApiResponse({
    status: 504,
    description: 'Generation request exceeded configured deadline budget',
  })
  public async queryKnowledge(
    @CurrentUser() user: AuthenticatedUserPayload | null,
    @Body() dto: QueryKnowledgeRequestDto,
  ): Promise<RAGAnswerResponseDto> {
    const { tenantId, userId, roles } = await this.extractAuthContext(user);

    // Resolve RBAC allowed visibility scopes strictly from verified user roles
    const allowedVisibilityScopes = this.securityPolicy.resolveAllowedVisibilityScopes(roles);

    const authContext: RetrievalAuthContext = {
      tenantId,
      userId,
      roles: [...roles],
      allowedVisibilityScopes,
    };

    // Convert transport chat messages to immutable domain ChatMessage value objects
    const conversationHistory = dto.conversationHistory?.map((msg) =>
      ChatMessage.create({
        role: msg.role,
        content: msg.content,
      }),
    );

    try {
      const ragAnswer = await this.ragOrchestrator.execute({
        query: dto.query,
        authContext,
        searchMode: dto.searchMode,
        topK: dto.topK,
        conversationId: dto.conversationId,
        conversationHistory,
      });

      return {
        answer: ragAnswer.answer,
        grounded: ragAnswer.grounded,
        sources: ragAnswer.sources.map((src) => ({
          documentId: src.documentId,
          documentTitle: src.documentTitle,
          chunkId: src.chunkId,
          pageNumber: src.pageNumber,
          headingPath: src.headingPath ? [...src.headingPath] : undefined,
          relevanceScore: src.relevanceScore,
          sourceStrategy: src.sourceStrategy,
          excerpt: src.excerpt,
          documentVersionId: src.documentVersionId,
          documentVersionNumber: src.documentVersionNumber,
          retrievalRank: src.retrievalRank,
        })),
        metadata: {
          model: ragAnswer.metadata.model,
          retrievalCount: ragAnswer.metadata.retrievalCount,
          latencyMs: ragAnswer.metadata.latencyMs,
          finishReason: ragAnswer.metadata.finishReason,
        },
      };
    } catch (err: unknown) {
      await this.recordRetrievalFailureAudit({
        err,
        tenantId,
        userId,
        roles,
        conversationId: dto.conversationId,
      });
      this.translateDomainException(err);
    }
  }

  private async extractAuthContext(user: AuthenticatedUserPayload | null): Promise<{
    tenantId: string;
    userId: string;
    roles: string[];
  }> {
    if (!user) {
      await this.safeRecordRetrievalAudit({
        actorType: 'ANONYMOUS',
        actorId: null,
        roles: [],
        tenantId: null,
        eventType: 'RETRIEVAL_AUTHORIZATION_FAILURE',
        category: 'RETRIEVAL_SECURITY',
        resourceType: 'RetrievalQuery',
        resourceId: 'rag-query',
        outcome: 'DENIED',
        reasonCode: 'AUTHENTICATION_REQUIRED',
      });
      throw new UnauthorizedException('Authentication credentials missing or invalid.');
    }
    const tenantId = user.tenantId;
    if (!tenantId || tenantId.trim().length === 0) {
      const uid = user.id || user.userId || null;
      await this.safeRecordRetrievalAudit({
        actorType: uid ? (user.roles?.includes('Owner') ? 'ADMIN' : 'USER') : 'ANONYMOUS',
        actorId: uid,
        roles: user.roles ?? [],
        tenantId: null,
        eventType: 'RETRIEVAL_AUTHORIZATION_FAILURE',
        category: 'RETRIEVAL_SECURITY',
        resourceType: 'RetrievalQuery',
        resourceId: 'rag-query',
        outcome: 'DENIED',
        reasonCode: 'TENANT_CONTEXT_MISSING',
      });
      throw new ForbiddenException('Authenticated user is not assigned to an active tenant.');
    }
    const userId = user.id || user.userId;
    if (!userId || userId.trim().length === 0) {
      throw new UnauthorizedException('Authenticated user identifier is missing.');
    }
    const roles = Array.isArray(user.roles) ? user.roles : [];
    return { tenantId, userId, roles };
  }

  private async recordRetrievalFailureAudit(params: {
    err: unknown;
    tenantId: string;
    userId: string;
    roles: string[];
    conversationId?: string;
  }): Promise<void> {
    const { err, tenantId, userId, roles, conversationId } = params;
    const actorType = roles.includes('Owner') ? 'ADMIN' : 'USER';

    if (err instanceof UnauthorizedRetrievalException) {
      await this.safeRecordRetrievalAudit({
        actorType,
        actorId: userId,
        roles,
        tenantId,
        eventType: 'RETRIEVAL_AUTHORIZATION_FAILURE',
        category: 'RETRIEVAL_SECURITY',
        resourceType: 'RetrievalQuery',
        resourceId: conversationId ?? 'rag-query',
        outcome: 'DENIED',
        reasonCode: 'UNAUTHORIZED_RETRIEVAL',
        safeErrorCode: 'UnauthorizedRetrievalException',
      });
      return;
    }

    if (err instanceof UnauthorizedConversationAccessException) {
      await this.safeRecordRetrievalAudit({
        actorType,
        actorId: userId,
        roles,
        tenantId,
        eventType: 'CONVERSATION_ACCESS_DENIED',
        category: 'CONVERSATION_SECURITY',
        resourceType: 'Conversation',
        resourceId: conversationId ?? 'rag-conversation',
        outcome: 'DENIED',
        reasonCode: 'CONVERSATION_ACCESS_DENIED',
        safeErrorCode: 'UnauthorizedConversationAccessException',
      });
      return;
    }

    if (err instanceof InvalidMetadataFilterException) {
      await this.safeRecordRetrievalAudit({
        actorType,
        actorId: userId,
        roles,
        tenantId,
        eventType: 'RETRIEVAL_METADATA_INVALID',
        category: 'RETRIEVAL_SECURITY',
        resourceType: 'RetrievalQuery',
        resourceId: conversationId ?? 'rag-query',
        outcome: 'REJECTED',
        reasonCode: 'INVALID_METADATA_FILTER',
        safeErrorCode: 'InvalidMetadataFilterException',
      });
    }
  }

  private async safeRecordRetrievalAudit(params: {
    actorType: 'USER' | 'ADMIN' | 'ANONYMOUS';
    actorId: string | null;
    roles: string[];
    tenantId: string | null;
    eventType: SecurityAuditEventType;
    category: SecurityAuditEventCategory;
    resourceType: string;
    resourceId: string;
    outcome: SecurityAuditOutcome;
    reasonCode: string;
    safeErrorCode?: string;
  }): Promise<void> {
    if (!this.auditService) {
      return;
    }
    try {
      await this.auditService.recordIndependent({
        eventType: params.eventType,
        category: params.category,
        actor: {
          actorType: params.actorType,
          actorId: params.actorId,
          actorRoles: params.roles,
          tenantId: params.tenantId,
        },
        tenantId: params.tenantId,
        resourceType: params.resourceType,
        resourceId: params.resourceId,
        outcome: params.outcome,
        reasonCode: params.reasonCode,
        metadata: {
          endpoint: 'POST /api/v1/ai/knowledge/query',
          ...(params.safeErrorCode ? { safeErrorCode: params.safeErrorCode } : {}),
        },
      });
    } catch (auditErr: unknown) {
      const errName = auditErr instanceof Error ? auditErr.name : 'AUDIT_ERROR';
      this.logger.error(`Failed to persist retrieval security audit (${errName})`);
    }
  }

  private translateDomainException(err: unknown): never {
    if (
      err instanceof EmptyRetrievalQueryException ||
      err instanceof InvalidRetrievalQueryException ||
      err instanceof InvalidSimilarityScoreException ||
      err instanceof InvalidRetrievalConfigurationException ||
      err instanceof InvalidMetadataFilterException
    ) {
      throw new BadRequestException(err.message);
    }

    if (
      err instanceof UnauthorizedRetrievalException ||
      err instanceof UnauthorizedConversationAccessException
    ) {
      throw new ForbiddenException(err.message);
    }

    if (err instanceof ConversationNotFoundException) {
      throw new NotFoundException(err.message);
    }

    if (err instanceof ProviderTimeoutException) {
      throw new GatewayTimeoutException(err.message);
    }

    if (err instanceof LLMProviderUnavailableException || err instanceof ModelNotFoundException) {
      throw new ServiceUnavailableException(err.message);
    }

    if (err instanceof GenerationCancelledException) {
      throw new BadRequestException('Request cancelled by client or deadline budget.');
    }

    throw err;
  }
}
