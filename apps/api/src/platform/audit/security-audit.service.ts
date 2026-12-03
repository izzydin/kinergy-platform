import { randomUUID } from 'crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  ISecurityAuditEventRepositoryPort,
  SECURITY_AUDIT_EVENT_REPOSITORY_PORT,
  SecurityAuditActorType,
  SecurityAuditEvent,
  SecurityAuditEventCategory,
  SecurityAuditEventPage,
  SecurityAuditEventQuery,
  SecurityAuditEventType,
  SecurityAuditOutcome,
  SecurityAuditSourceChannel,
} from '@kinergy-platform/core';
import { PrismaSecurityAuditEventRepository } from '@kinergy-platform/core/server';
import {
  IRequestContextAccessor,
  REQUEST_CONTEXT_ACCESSOR,
} from '../identity/context/request-context-accessor.interface';
import { RequestContext } from '../identity/request-context';
import { ILoggerPort, LOGGER_PORT } from '../logging';
import { PrismaService } from '../persistence/prisma/prisma.service';
import { CorrelationContext } from './correlation-context';

export const SECURITY_AUDIT_SERVICE = Symbol('SecurityAuditService');

export interface TrustedAuditActor {
  readonly actorType: SecurityAuditActorType;
  readonly actorId?: string | null;
  readonly actorRoles?: readonly string[];
  readonly tenantId?: string | null;
}

export interface RecordSecurityAuditInput {
  readonly eventId?: string;
  readonly eventType: SecurityAuditEventType;
  readonly category: SecurityAuditEventCategory;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly outcome: SecurityAuditOutcome;
  readonly reasonCode: string;
  readonly actor?: TrustedAuditActor;
  readonly tenantId?: string | null;
  readonly correlationId?: string;
  readonly requestId?: string | null;
  readonly sourceChannel?: SecurityAuditSourceChannel;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
  /**
   * When true, writes via the root PrismaClient outside any active ambient business
   * transaction so denials/rejections persist even when the business operation aborts.
   */
  readonly independentOfBusinessTransaction?: boolean;
}

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

/**
 * Centralized application service for recording and querying canonical SecurityAuditEvents.
 *
 * Guarantees:
 * - Derives actor identity from server-side AuthenticatedUserContext or explicit trusted actor.
 * - Propagates CorrelationContext (x-correlation-id / x-request-id) across API and worker boundaries.
 * - Enforces metadata allowlist via SecurityAuditEvent.create().
 * - Participates atomically in PrismaService.runInTransaction() when active, unless
 *   independentOfBusinessTransaction is set (for 401/403 denials).
 * - Deduplicates idempotent retries on P2002 without suppressing legitimate repeated events.
 */
@Injectable()
export class SecurityAuditService {
  constructor(
    @Inject(SECURITY_AUDIT_EVENT_REPOSITORY_PORT)
    private readonly repository: ISecurityAuditEventRepositoryPort,
    @Optional()
    private readonly prisma?: PrismaService,
    @Optional()
    @Inject(REQUEST_CONTEXT_ACCESSOR)
    private readonly contextAccessor?: IRequestContextAccessor,
    @Optional()
    @Inject(LOGGER_PORT)
    private readonly logger?: ILoggerPort,
  ) {}

  public async record(input: RecordSecurityAuditInput): Promise<SecurityAuditEvent> {
    const event = this.buildEvent(input);
    const repo = this.resolveRepository(input.independentOfBusinessTransaction === true);

    try {
      return await repo.append(event);
    } catch (err: unknown) {
      if (isUniqueConstraintError(err) && event.tenantId) {
        const existing = await repo.findById(event.tenantId, event.eventId);
        if (existing) {
          return existing;
        }
      }

      const safeReason = err instanceof Error ? err.name : 'AUDIT_PERSISTENCE_ERROR';
      this.logger?.error(
        `[SECURITY AUDIT PERSISTENCE FAILURE] eventType=${event.eventType} correlationId=${event.correlationId} error=${safeReason}`,
        undefined,
        'SecurityAuditService',
      );
      throw err;
    }
  }

  public async recordAtomic(input: RecordSecurityAuditInput): Promise<SecurityAuditEvent> {
    return this.record({
      ...input,
      independentOfBusinessTransaction: false,
    });
  }

  public async recordIndependent(input: RecordSecurityAuditInput): Promise<SecurityAuditEvent> {
    return this.record({
      ...input,
      independentOfBusinessTransaction: true,
    });
  }

  public async findById(tenantId: string, eventId: string): Promise<SecurityAuditEvent | null> {
    return this.repository.findById(tenantId, eventId);
  }

  public async query(filter: SecurityAuditEventQuery): Promise<SecurityAuditEventPage> {
    return this.repository.query(filter);
  }

  private resolveRepository(independent: boolean): ISecurityAuditEventRepositoryPort {
    if (!independent && this.prisma) {
      const activeClient = this.prisma.getClient();
      if (activeClient !== this.prisma) {
        return new PrismaSecurityAuditEventRepository(activeClient);
      }
    }
    return this.repository;
  }

  private buildEvent(input: RecordSecurityAuditInput): SecurityAuditEvent {
    const corr = CorrelationContext.current();
    const requestActor = this.contextAccessor?.getContext() ?? RequestContext.currentContext();

    let actorType: SecurityAuditActorType;
    let actorId: string | null;
    let actorRoles: readonly string[];
    let resolvedTenantId: string | null;

    if (input.actor) {
      actorType = input.actor.actorType;
      actorId = input.actor.actorType === 'ANONYMOUS' ? null : (input.actor.actorId ?? null);
      actorRoles = input.actor.actorType === 'ANONYMOUS' ? [] : (input.actor.actorRoles ?? []);
      resolvedTenantId =
        input.tenantId !== undefined ? input.tenantId : (input.actor.tenantId ?? null);
    } else if (requestActor) {
      const roles = [...requestActor.roles];
      actorType = roles.includes('Owner') ? 'ADMIN' : 'USER';
      actorId = requestActor.userId;
      actorRoles = roles;
      resolvedTenantId = input.tenantId !== undefined ? input.tenantId : requestActor.tenantId;
    } else {
      actorType = 'ANONYMOUS';
      actorId = null;
      actorRoles = [];
      resolvedTenantId = input.tenantId ?? null;
    }

    const correlationId = input.correlationId ?? corr?.correlationId ?? randomUUID();
    const requestId = input.requestId !== undefined ? input.requestId : (corr?.requestId ?? null);
    const sourceChannel = input.sourceChannel ?? corr?.sourceChannel ?? 'API';
    const ipAddress = input.ipAddress !== undefined ? input.ipAddress : (corr?.ipAddress ?? null);
    const userAgent = input.userAgent !== undefined ? input.userAgent : (corr?.userAgent ?? null);

    return SecurityAuditEvent.create({
      eventId: input.eventId,
      eventType: input.eventType,
      category: input.category,
      actorType,
      actorId,
      actorRoles,
      tenantId: resolvedTenantId,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      outcome: input.outcome,
      reasonCode: input.reasonCode,
      correlationId,
      requestId,
      sourceChannel,
      ipAddress,
      userAgent,
      metadata: input.metadata,
    });
  }
}
