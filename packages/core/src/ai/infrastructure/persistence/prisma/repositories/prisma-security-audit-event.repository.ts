import { Prisma, PrismaClient } from '@prisma/client';
import { SecurityAuditEvent } from '../../../../domain/models/security-audit-event.entity';
import {
  ISecurityAuditEventRepositoryPort,
  SecurityAuditEventPage,
  SecurityAuditEventQuery,
} from '../../../../ports/outbound/security-audit-event-repository.port';
import { PrismaSecurityAuditEventMapper } from '../mappers/prisma-security-audit-event.mapper';

const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 100;

/**
 * Append-only Prisma repository for SecurityAuditEvent persistence.
 * Intentionally exposes only append, findById, and tenant-scoped query operations.
 */
export class PrismaSecurityAuditEventRepository implements ISecurityAuditEventRepositoryPort {
  constructor(private readonly prisma: PrismaClient | Prisma.TransactionClient) {}

  public withTransaction(tx: Prisma.TransactionClient): PrismaSecurityAuditEventRepository {
    return new PrismaSecurityAuditEventRepository(tx);
  }

  public async append(event: SecurityAuditEvent): Promise<SecurityAuditEvent> {
    const data = PrismaSecurityAuditEventMapper.toPrismaCreate(event);
    const created = await this.prisma.securityAuditEvent.create({ data });
    return PrismaSecurityAuditEventMapper.toDomain(created);
  }

  public async findById(tenantId: string, eventId: string): Promise<SecurityAuditEvent | null> {
    const cleanTenantId = tenantId.trim();
    if (!cleanTenantId) {
      return null;
    }

    const row = await this.prisma.securityAuditEvent.findFirst({
      where: {
        id: eventId,
        tenantId: cleanTenantId,
      },
    });

    return row ? PrismaSecurityAuditEventMapper.toDomain(row) : null;
  }

  public async query(filter: SecurityAuditEventQuery): Promise<SecurityAuditEventPage> {
    const cleanTenantId = filter.tenantId.trim();
    if (!cleanTenantId) {
      return { items: [], nextCursor: null, hasMore: false };
    }

    const limit = Math.min(Math.max(filter.limit ?? DEFAULT_PAGE_LIMIT, 1), MAX_PAGE_LIMIT);
    const where: Prisma.SecurityAuditEventWhereInput = {
      tenantId: cleanTenantId,
      ...(filter.eventType ? { eventType: filter.eventType } : {}),
      ...(filter.category ? { category: filter.category } : {}),
      ...(filter.actorId ? { actorId: filter.actorId } : {}),
      ...(filter.resourceType ? { resourceType: filter.resourceType } : {}),
      ...(filter.resourceId ? { resourceId: filter.resourceId } : {}),
      ...(filter.correlationId ? { correlationId: filter.correlationId } : {}),
      ...(filter.outcome ? { outcome: filter.outcome } : {}),
      ...(filter.from || filter.to
        ? {
            timestamp: {
              ...(filter.from ? { gte: filter.from } : {}),
              ...(filter.to ? { lte: filter.to } : {}),
            },
          }
        : {}),
      ...(filter.cursorTimestamp && filter.cursorId
        ? {
            OR: [
              { timestamp: { lt: filter.cursorTimestamp } },
              {
                timestamp: filter.cursorTimestamp,
                id: { lt: filter.cursorId },
              },
            ],
          }
        : {}),
    };

    const rows = await this.prisma.securityAuditEvent.findMany({
      where,
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const items = sliced.map((r) => PrismaSecurityAuditEventMapper.toDomain(r));
    const last = sliced[sliced.length - 1];
    const nextCursor = hasMore && last ? { timestamp: last.timestamp, id: last.id } : null;

    return { items, nextCursor, hasMore };
  }
}
