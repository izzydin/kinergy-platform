import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { Request, Response } from 'express';
import {
  InvalidSecurityAuditEventException,
  ISecurityAuditEventRepositoryPort,
  SecurityAuditEvent,
  SecurityAuditEventPage,
  SecurityAuditEventQuery,
} from '@kinergy-platform/core';
import { PrismaSecurityAuditEventRepository } from '@kinergy-platform/core/server';
import { AuthenticatedUserContext } from '../../identity/context/authenticated-user-context';
import { AsyncLocalStorageRequestContextAccessor } from '../../identity/context/async-local-storage-request-context-accessor';
import { RequestContext } from '../../identity/request-context';
import { ILoggerPort } from '../../logging';
import { PrismaService } from '../../persistence/prisma/prisma.service';
import { CorrelationContext, CorrelationContextMiddleware } from '../correlation-context';
import { SecurityAuditService } from '../security-audit.service';

describe('AI-10.7-04: SecurityAuditService & Identity/Correlation Propagation', () => {
  const createMockRepo = (): jest.Mocked<ISecurityAuditEventRepositoryPort> => ({
    append: jest.fn<Promise<SecurityAuditEvent>, [SecurityAuditEvent]>(async (event) => event),
    findById: jest.fn<Promise<SecurityAuditEvent | null>, [string, string]>(async () => null),
    query: jest.fn<Promise<SecurityAuditEventPage>, [SecurityAuditEventQuery]>(async () => ({
      items: [],
      nextCursor: null,
      hasMore: false,
    })),
  });

  const createMockLogger = (): jest.Mocked<ILoggerPort> => ({
    log: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  });

  it('derives authenticated USER and ADMIN (Owner) actor and tenantId from RequestContext', async () => {
    const repo = createMockRepo();
    const service = new SecurityAuditService(
      repo,
      undefined,
      new AsyncLocalStorageRequestContextAccessor(),
    );

    const trainerCtx = new AuthenticatedUserContext({
      userId: 'usr_trainer_1',
      email: 'trainer@kinergy.local',
      status: 'ACTIVE',
      roles: ['Trainer'],
      permissions: ['ai.documents.read'],
      tenantId: 'ten_alpha',
    });

    const userEvent = await RequestContext.run(trainerCtx, () =>
      service.record({
        eventType: 'DOCUMENT_ACCESS_GRANTED',
        category: 'DOCUMENT_ACCESS',
        resourceType: 'KnowledgeDocument',
        resourceId: 'doc_1',
        outcome: 'SUCCESS',
        reasonCode: 'OK',
      }),
    );

    expect(userEvent.actorType).toBe('USER');
    expect(userEvent.actorId).toBe('usr_trainer_1');
    expect(userEvent.tenantId).toBe('ten_alpha');

    const ownerCtx = new AuthenticatedUserContext({
      userId: 'usr_owner_1',
      email: 'owner@kinergy.local',
      status: 'ACTIVE',
      roles: ['Owner'],
      permissions: ['ai.conversations.audit'],
      tenantId: 'ten_alpha',
    });

    const adminEvent = await RequestContext.run(ownerCtx, () =>
      service.record({
        eventType: 'CONVERSATION_PRIVILEGED_INSPECTED',
        category: 'CONVERSATION_SECURITY',
        resourceType: 'Conversation',
        resourceId: 'conv_1',
        outcome: 'SUCCESS',
        reasonCode: 'OK',
      }),
    );

    expect(adminEvent.actorType).toBe('ADMIN');
    expect(adminEvent.actorId).toBe('usr_owner_1');
  });

  it('records ANONYMOUS actor with null actorId when unauthenticated', async () => {
    const repo = createMockRepo();
    const service = new SecurityAuditService(
      repo,
      undefined,
      new AsyncLocalStorageRequestContextAccessor(),
    );

    const event = await service.record({
      eventType: 'AUTHENTICATION_DENIED',
      category: 'AUTHORIZATION_ACCESS',
      resourceType: 'Endpoint',
      resourceId: '/api/v1/ai/knowledge/documents',
      outcome: 'DENIED',
      reasonCode: 'MISSING_TOKEN',
    });

    expect(event.actorType).toBe('ANONYMOUS');
    expect(event.actorId).toBeNull();
    expect(event.tenantId).toBeNull();
  });

  it('supports WORKER identity and preserves CorrelationContext across middleware and worker runs', async () => {
    const repo = createMockRepo();
    const service = new SecurityAuditService(repo);
    const middleware = new CorrelationContextMiddleware();

    const setHeader = jest.fn();
    const req = {
      headers: {
        'x-correlation-id': 'corr_http_origin_123',
        'user-agent': 'KinergyTestAgent/1.0',
      },
      ip: '127.0.0.1',
    } as unknown as Request;
    const res = { setHeader } as unknown as Response;

    let capturedCorrelationId: string | undefined;
    await new Promise<void>((resolve) => {
      middleware.use(req, res, () => {
        capturedCorrelationId = CorrelationContext.current()?.correlationId;
        resolve();
      });
    });

    expect(capturedCorrelationId).toBe('corr_http_origin_123');
    expect(setHeader).toHaveBeenCalledWith('x-correlation-id', 'corr_http_origin_123');

    const workerEvent = await CorrelationContext.run(
      {
        correlationId: 'corr_http_origin_123',
        requestId: 'req_1',
        ipAddress: null,
        userAgent: null,
        sourceChannel: 'WORKER',
      },
      () =>
        service.record({
          eventType: 'DOCUMENT_REPROCESSING_COMPLETED',
          category: 'ADMIN_PROCESSING',
          actor: {
            actorType: 'WORKER',
            actorId: 'IngestionOrchestratorService',
            tenantId: 'ten_alpha',
          },
          resourceType: 'KnowledgeDocument',
          resourceId: 'doc_99',
          outcome: 'SUCCESS',
          reasonCode: 'OK',
          metadata: { processingStage: 'EMBEDDING' },
        }),
    );

    expect(workerEvent.actorType).toBe('WORKER');
    expect(workerEvent.sourceChannel).toBe('WORKER');
    expect(workerEvent.correlationId).toBe('corr_http_origin_123');
    expect(workerEvent.tenantId).toBe('ten_alpha');
  });

  it('rejects non-allowlisted metadata fields and never swallows persistence failures', async () => {
    const repo = createMockRepo();
    const logger = createMockLogger();
    const service = new SecurityAuditService(repo, undefined, undefined, logger);

    await expect(
      service.record({
        eventType: 'DOCUMENT_UPLOAD_COMPLETED',
        category: 'DOCUMENT_LIFECYCLE',
        actor: { actorType: 'USER', actorId: 'usr_1', tenantId: 'ten_1' },
        resourceType: 'KnowledgeDocument',
        resourceId: 'doc_1',
        outcome: 'SUCCESS',
        reasonCode: 'OK',
        metadata: { prompt: 'unsafe raw prompt' },
      }),
    ).rejects.toThrow(InvalidSecurityAuditEventException);

    repo.append.mockRejectedValueOnce(new Error('DB connection lost'));
    await expect(
      service.record({
        eventType: 'DOCUMENT_DELETED',
        category: 'DOCUMENT_LIFECYCLE',
        actor: { actorType: 'ADMIN', actorId: 'adm_1', tenantId: 'ten_1' },
        resourceType: 'KnowledgeDocument',
        resourceId: 'doc_1',
        outcome: 'SUCCESS',
        reasonCode: 'OK',
      }),
    ).rejects.toThrow('DB connection lost');
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('deduplicates idempotent retries on Prisma P2002 without suppressing distinct repeated events', async () => {
    const repo = createMockRepo();
    const service = new SecurityAuditService(repo);
    const fixedId = randomUUID();

    const existing = SecurityAuditEvent.create({
      eventId: fixedId,
      eventType: 'DOCUMENT_REPROCESSING_COMPLETED',
      category: 'ADMIN_PROCESSING',
      actorType: 'WORKER',
      actorId: 'IngestionOrchestratorService',
      tenantId: 'ten_1',
      resourceType: 'KnowledgeDocument',
      resourceId: 'doc_1',
      outcome: 'SUCCESS',
      reasonCode: 'OK',
      correlationId: 'corr_retry',
      sourceChannel: 'WORKER',
    });

    const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint', {
      code: 'P2002',
      clientVersion: '6.19.3',
    });
    repo.append.mockRejectedValueOnce(p2002);
    repo.findById.mockResolvedValueOnce(existing);

    const deduped = await service.record({
      eventId: fixedId,
      eventType: 'DOCUMENT_REPROCESSING_COMPLETED',
      category: 'ADMIN_PROCESSING',
      actor: { actorType: 'WORKER', actorId: 'IngestionOrchestratorService', tenantId: 'ten_1' },
      resourceType: 'KnowledgeDocument',
      resourceId: 'doc_1',
      outcome: 'SUCCESS',
      reasonCode: 'OK',
      correlationId: 'corr_retry',
      sourceChannel: 'WORKER',
    });

    expect(deduped.eventId).toBe(fixedId);
    expect(repo.findById).toHaveBeenCalledWith('ten_1', fixedId);

    // Distinct repeated actions (no shared eventId) produce distinct records
    const r1 = await service.record({
      eventType: 'DOCUMENT_ACCESS_GRANTED',
      category: 'DOCUMENT_ACCESS',
      actor: { actorType: 'USER', actorId: 'usr_1', tenantId: 'ten_1' },
      resourceType: 'KnowledgeDocument',
      resourceId: 'doc_1',
      outcome: 'SUCCESS',
      reasonCode: 'OK',
    });
    const r2 = await service.record({
      eventType: 'DOCUMENT_ACCESS_GRANTED',
      category: 'DOCUMENT_ACCESS',
      actor: { actorType: 'USER', actorId: 'usr_1', tenantId: 'ten_1' },
      resourceType: 'KnowledgeDocument',
      resourceId: 'doc_1',
      outcome: 'SUCCESS',
      reasonCode: 'OK',
    });
    expect(r1.eventId).not.toBe(r2.eventId);
  });

  describe('PostgreSQL Transaction Rollback & Independent Denial Persistence', () => {
    let prisma: PrismaService;
    let service: SecurityAuditService;
    let isDbAvailable = false;
    const testTenant = `ten_svc_tx_${Date.now()}`;

    beforeAll(async () => {
      prisma = new PrismaService();
      try {
        await prisma.$connect();
        await prisma.$queryRawUnsafe('SELECT 1');
        isDbAvailable = true;
        service = new SecurityAuditService(new PrismaSecurityAuditEventRepository(prisma), prisma);
      } catch {
        isDbAvailable = false;
      }
    });

    afterAll(async () => {
      if (isDbAvailable) {
        await prisma.$executeRawUnsafe(
          `DELETE FROM "security_audit_events" WHERE "tenant_id" = $1`,
          testTenant,
        );
        await prisma.$disconnect();
      }
    });

    it('rolls back atomic audit event when business transaction fails, while recordIndependent persists outside rollback', async () => {
      if (!isDbAvailable) return;

      const atomicEventId = randomUUID();
      const denialEventId = randomUUID();

      await expect(
        prisma.runInTransaction(async () => {
          await service.recordAtomic({
            eventId: atomicEventId,
            eventType: 'DOCUMENT_DELETED',
            category: 'DOCUMENT_LIFECYCLE',
            actor: { actorType: 'ADMIN', actorId: 'adm_tx', tenantId: testTenant },
            resourceType: 'KnowledgeDocument',
            resourceId: 'doc_tx_1',
            outcome: 'SUCCESS',
            reasonCode: 'OK',
            correlationId: 'corr_tx_rollback',
          });

          await service.recordIndependent({
            eventId: denialEventId,
            eventType: 'DOCUMENT_ACCESS_DENIED',
            category: 'DOCUMENT_ACCESS',
            actor: { actorType: 'USER', actorId: 'usr_tx', tenantId: testTenant },
            resourceType: 'KnowledgeDocument',
            resourceId: 'doc_tx_1',
            outcome: 'DENIED',
            reasonCode: 'FORBIDDEN',
            correlationId: 'corr_tx_rollback',
          });

          throw new Error('Simulated business rollback');
        }),
      ).rejects.toThrow('Simulated business rollback');

      // Atomic audit event was rolled back with the business transaction
      expect(await service.findById(testTenant, atomicEventId)).toBeNull();
      // Independent denial event survived rollback
      expect(await service.findById(testTenant, denialEventId)).not.toBeNull();
    });
  });
});
