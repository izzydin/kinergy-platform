import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  AI_CONVERSATION_REPOSITORY_PORT,
  AiResourceAuthorizationPolicy,
  ConversationNotFoundError,
  IAiConversationRepositoryPort,
} from '@kinergy-platform/core';
import { normalizePermissionCode } from '../../../platform/identity/authorization/permissions';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
import {
  ForbiddenGraphAccessException,
  UnauthorizedGraphAccessException,
} from '../errors/langgraph-runtime.exceptions';
import {
  GraphExecutionResult,
  ILangGraphExecutionPort,
  LANGGRAPH_EXECUTION_PORT,
  TrustedGraphExecutionContext,
} from '../ports/langgraph-execution.port';
import { PROHIBITED_STATE_AUTH_FIELDS } from '../state/scheduling-agent-state.types';

export interface AuthorizedGraphExecutionParams<TInput = Record<string, unknown>> {
  readonly trustedAuth: TrustedAiContext;
  readonly graphId: string;
  readonly conversationId: string;
  readonly executionId: string;
  readonly requiredPermissions: readonly string[];
  readonly requestedFacilityId?: string | null;
  readonly authorizedFacilityIds?: readonly string[];
  readonly correlationId?: string;
  readonly requestId?: string;
  readonly input?: TInput;
  readonly turnInput?: Readonly<Record<string, unknown>>;
  readonly resumePayload?: unknown;
  readonly recursionLimit?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/**
 * Security boundary between Kynergy's authenticated application layer and LangGraph execution.
 *
 * Guarantees:
 * - Actor, tenant, facility, and permission context originate solely from TrustedAiContext.
 * - Conversational input / LLM output cannot inject or override trusted context.
 * - Conversation ownership is verified before initial execution and before every resume.
 * - Current actor permissions are revalidated on every resume.
 * - Thread IDs are derived server-side from conversationId, never trusted as credentials.
 */
@Injectable()
export class TrustedExecutionContextService {
  private readonly authPolicy = new AiResourceAuthorizationPolicy();

  constructor(
    @Inject(LANGGRAPH_EXECUTION_PORT)
    private readonly executionPort: ILangGraphExecutionPort,
    @Optional()
    @Inject(AI_CONVERSATION_REPOSITORY_PORT)
    private readonly conversationRepo?: IAiConversationRepositoryPort,
  ) {}

  public buildTrustedContext(params: {
    readonly trustedAuth: TrustedAiContext;
    readonly conversationId: string;
    readonly executionId: string;
    readonly requestedFacilityId?: string | null;
    readonly authorizedFacilityIds?: readonly string[];
    readonly correlationId?: string;
    readonly requestId?: string;
  }): TrustedGraphExecutionContext {
    const auth = params.trustedAuth;
    if (!auth || typeof auth.actorId !== 'string' || auth.actorId.trim().length === 0) {
      throw new UnauthorizedGraphAccessException();
    }
    if (typeof auth.tenantId !== 'string' || auth.tenantId.trim().length === 0) {
      throw new ForbiddenGraphAccessException('Tenant identification is required.');
    }
    if (!params.conversationId || params.conversationId.trim().length === 0) {
      throw new ForbiddenGraphAccessException('Conversation identification is required.');
    }
    if (!params.executionId || params.executionId.trim().length === 0) {
      throw new ForbiddenGraphAccessException('Execution identification is required.');
    }

    const effectiveAuthorizedFacilities =
      params.authorizedFacilityIds ?? auth.authorizedFacilityIds ?? [];
    const rawRequestedFacility =
      params.requestedFacilityId !== undefined
        ? params.requestedFacilityId
        : (auth.facilityId ?? null);

    this.assertFacilityAuthorized(rawRequestedFacility, effectiveAuthorizedFacilities);

    const normalizedFacilityId =
      typeof rawRequestedFacility === 'string' && rawRequestedFacility.trim().length > 0
        ? rawRequestedFacility.trim()
        : null;

    // Intentionally omit email/PII; expose only minimum security context needed by backend tools.
    return Object.freeze({
      actorId: auth.actorId.trim(),
      tenantId: auth.tenantId.trim(),
      facilityId: normalizedFacilityId,
      ...(effectiveAuthorizedFacilities.length > 0
        ? { authorizedFacilityIds: Object.freeze([...effectiveAuthorizedFacilities]) }
        : {}),
      roles: Object.freeze([...auth.roles]),
      permissions: Object.freeze([...auth.permissions]),
      conversationId: params.conversationId.trim(),
      executionId: params.executionId.trim(),
      correlationId: params.correlationId,
      requestId: params.requestId,
    });
  }

  public assertFacilityAuthorized(
    requestedFacilityId: string | null | undefined,
    authorizedFacilityIds: readonly string[] = [],
  ): void {
    if (requestedFacilityId === undefined || requestedFacilityId === null) {
      return;
    }
    const normalized = requestedFacilityId.trim();
    if (!normalized) {
      return;
    }
    if (!authorizedFacilityIds.includes(normalized)) {
      throw new ForbiddenGraphAccessException(
        `Facility '${normalized}' is outside the actor's authorized scope.`,
      );
    }
  }

  public assertPermissionsAuthorized(
    trustedContext: TrustedGraphExecutionContext,
    requiredPermissions: readonly string[],
  ): void {
    if (requiredPermissions.length === 0) {
      return;
    }

    const effective = new Set(
      trustedContext.permissions.map((perm) => normalizePermissionCode(perm)),
    );

    if (effective.has('*') || effective.has('*:*')) {
      return;
    }

    for (const required of requiredPermissions) {
      const normalized = normalizePermissionCode(required);
      const [resource] = normalized.split('.');
      const hasExact = effective.has(normalized);
      const hasWildcard = resource ? effective.has(`${resource}.*`) : false;
      if (!hasExact && !hasWildcard) {
        throw new ForbiddenGraphAccessException(
          `Actor lacks required permission '${normalized}' for graph execution.`,
        );
      }
    }
  }

  public async assertConversationOwnership(
    trustedContext: TrustedGraphExecutionContext,
    conversationId: string,
  ): Promise<void> {
    if (!this.conversationRepo) {
      throw new ForbiddenGraphAccessException(
        'Conversation ownership verification repository is not configured.',
      );
    }

    const conversation = await this.conversationRepo.findById(
      trustedContext.tenantId,
      conversationId,
    );

    if (!conversation || conversation.isArchived()) {
      throw new ConversationNotFoundError(conversationId, trustedContext.tenantId);
    }

    this.authPolicy.assertConversationAccess(
      {
        tenantId: trustedContext.tenantId,
        actorId: trustedContext.actorId,
        roles: trustedContext.roles,
        permissions: trustedContext.permissions,
      },
      {
        id: conversation.id.value,
        tenantId: conversation.tenantId,
        userId: conversation.userId,
      },
    );
  }

  public async executeAuthorized<
    TInput = Record<string, unknown>,
    TOutput = Record<string, unknown>,
  >(params: AuthorizedGraphExecutionParams<TInput>): Promise<GraphExecutionResult<TOutput>> {
    const trustedContext = this.buildTrustedContext({
      trustedAuth: params.trustedAuth,
      conversationId: params.conversationId,
      executionId: params.executionId,
      requestedFacilityId: params.requestedFacilityId,
      authorizedFacilityIds: params.authorizedFacilityIds,
      correlationId: params.correlationId,
      requestId: params.requestId,
    });

    this.assertPermissionsAuthorized(trustedContext, params.requiredPermissions);
    await this.assertConversationOwnership(trustedContext, trustedContext.conversationId);

    const sanitizedInput = this.stripProhibitedAuthFields(params.input);

    return this.executionPort.execute<TInput, TOutput>({
      graphId: params.graphId,
      // Thread ID is always derived server-side from the authorized conversationId.
      threadId: trustedContext.conversationId,
      trustedContext,
      input: sanitizedInput,
      turnInput: params.turnInput,
      resumePayload: params.resumePayload,
      recursionLimit: params.recursionLimit,
      timeoutMs: params.timeoutMs,
      signal: params.signal,
    });
  }

  private stripProhibitedAuthFields<TInput>(input: TInput | undefined): TInput | undefined {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return input;
    }
    const copy: Record<string, unknown> = { ...(input as Record<string, unknown>) };
    for (const field of PROHIBITED_STATE_AUTH_FIELDS) {
      if (field in copy) {
        delete copy[field];
      }
    }
    return copy as TInput;
  }
}
