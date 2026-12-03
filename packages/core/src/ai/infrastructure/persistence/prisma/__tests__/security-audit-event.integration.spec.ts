import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { SecurityAuditEvent } from '../../../../domain/models/security-audit-event.entity';
import { PrismaSecurityAuditEventRepository } from '../repositories/prisma-security-audit-event.repository';

describe('AI-10.7-03 — SecurityAuditEvent Prisma Persistence Integration', () => {
  let prisma: PrismaClient;
  let repo: PrismaSecurityAuditEventRepository;
  let isDbAvailable = false;

  const tenantA = `ten_audit_a_${Date.now()}`;
  const tenantB = `ten_audit_b_${Date.now()}`;

  beforeAll(async () => {
    prisma = new PrismaClient();
    try {
      await prisma.$connect();
      await prisma.$queryRawUnsafe('SELECT 1');
      isDbAvailable = true;
      repo = new PrismaSecurityAuditEventRepository(prisma);
    } catch {
      isDbAvailable = false;
    }
  });

  afterAll(async () => {
    if (isDbAvailable) {
      await prisma.$executeRawUnsafe(
        `DELETE FROM "security_audit_events" WHERE "tenant_id" IN ($1, $2)`,
        tenantA,
        tenantB,
      );
      await prisma.$disconnect();
    }
  });

  it('persists and queries tenant-isolated SecurityAuditEvent records with UTC timestamps and keyset pagination', async () => {
    if (!isDbAvailable) return;

    const e1 = SecurityAuditEvent.create({
      eventType: 'DOCUMENT_UPLOAD_COMPLETED',
      category: 'DOCUMENT_LIFECYCLE',
      actorType: 'USER',
      actorId: 'usr_1',
      actorRoles: ['Trainer'],
      tenantId: tenantA,
      resourceType: 'KnowledgeDocument',
      resourceId: 'doc_1',
      outcome: 'SUCCESS',
      reasonCode: 'OK',
      correlationId: 'corr_integ_1',
      sourceChannel: 'API',
      timestamp: new Date('2026-12-03T10:00:00.000Z'),
      metadata: { fileSizeBytes: 2048, mimeType: 'application/pdf' },
    });

    const e2 = SecurityAuditEvent.create({
      eventType: 'DOCUMENT_ACCESS_DENIED',
      category: 'DOCUMENT_ACCESS',
      actorType: 'USER',
      actorId: 'usr_2',
      actorRoles: ['Client'],
      tenantId: tenantA,
      resourceType: 'KnowledgeDocument',
      resourceId: 'doc_1',
      outcome: 'DENIED',
      reasonCode: 'VISIBILITY_SCOPE_FORBIDDEN',
      correlationId: 'corr_integ_2',
      sourceChannel: 'API',
      timestamp: new Date('2026-12-03T10:05:00.000Z'),
      metadata: { requiredPermission: 'ai.documents.read' },
    });

    const saved1 = await repo.append(e1);
    const saved2 = await repo.append(e2);

    expect(saved1.eventId).toBe(e1.eventId);
    expect(saved2.timestamp.toISOString()).toBe('2026-12-03T10:05:00.000Z');

    // Tenant isolation on findById
    expect(await repo.findById(tenantA, e1.eventId)).not.toBeNull();
    expect(await repo.findById(tenantB, e1.eventId)).toBeNull();

    // Paginated query & filter
    const page1 = await repo.query({ tenantId: tenantA, limit: 1 });
    expect(page1.items).toHaveLength(1);
    expect(page1.items[0]?.eventId).toBe(e2.eventId);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await repo.query({
      tenantId: tenantA,
      limit: 1,
      cursorTimestamp: page1.nextCursor?.timestamp,
      cursorId: page1.nextCursor?.id,
    });
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]?.eventId).toBe(e1.eventId);
    expect(page2.hasMore).toBe(false);

    // Filter by correlationId
    const byCorr = await repo.query({ tenantId: tenantA, correlationId: 'corr_integ_1' });
    expect(byCorr.items).toHaveLength(1);
    expect(byCorr.items[0]?.eventType).toBe('DOCUMENT_UPLOAD_COMPLETED');
  });

  it('enforces append-only interface (no update or delete methods) and DB CHECK constraints', async () => {
    if (!isDbAvailable) return;

    expect((repo as unknown as Record<string, unknown>)['update']).toBeUndefined();
    expect((repo as unknown as Record<string, unknown>)['delete']).toBeUndefined();

    // DB CHECK constraint rejects ANONYMOUS with non-null actor_id even on raw insert
    await expect(
      prisma.$executeRawUnsafe(
        `INSERT INTO "security_audit_events" ("id", "event_type", "category", "actor_type", "actor_id", "resource_type", "resource_id", "outcome", "reason_code", "correlation_id", "source_channel") VALUES ($1::uuid, 'AUTHORIZATION_DENIED', 'AUTHORIZATION_ACCESS', 'ANONYMOUS', 'spoofed_user', 'Endpoint', '/test', 'DENIED', 'MISSING_TOKEN', 'corr_chk', 'API')`,
        randomUUID(),
      ),
    ).rejects.toThrow();
  });
});
