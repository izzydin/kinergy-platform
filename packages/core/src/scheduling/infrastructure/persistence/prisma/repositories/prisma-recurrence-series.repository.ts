import { Injectable } from '@nestjs/common';
import {
  PrismaClient,
  Prisma,
  RecurrenceOwnershipStatus as PrismaRecurrenceOwnershipStatus,
} from '@prisma/client';
import { RecurrenceSeries } from '../../../../domain/recurrence/recurrence-series.aggregate';
import { RecurrenceSeriesId } from '../../../../domain/recurrence/value-objects/recurrence-series-id.vo';
import { RecurrenceSeriesRepository } from '../../../../domain/repositories/recurrence-series.repository';
import { RecurrenceOwnershipStatus } from '../../../../domain/value-objects/recurrence-ownership-status.enum';
import { PrismaRecurrenceSeriesMapper } from '../mappers/prisma-recurrence-series.mapper';
import { OptimisticLockException } from '../../../../domain/exceptions/optimistic-lock.exception';
import { PrismaSchedulingUnitOfWork } from '../services/prisma-scheduling-unit-of-work';

interface PrismaClientProvider {
  getClient?: () => PrismaClient;
}

@Injectable()
export class PrismaRecurrenceSeriesRepository implements RecurrenceSeriesRepository {
  constructor(private readonly prisma: PrismaClient) {}

  private get db(): PrismaClient {
    const activeTx = PrismaSchedulingUnitOfWork.getCurrentTransactionClient();
    if (activeTx) {
      return activeTx as PrismaClient;
    }
    const provider = this.prisma as unknown as PrismaClientProvider;
    if (typeof provider.getClient === 'function') {
      return provider.getClient() as PrismaClient;
    }
    return this.prisma;
  }

  /**
   * @deprecated Internal/administrative use only. Use findByIdForTenant for tenant-scoped access.
   */
  public async findById(id: RecurrenceSeriesId | string): Promise<RecurrenceSeries | null> {
    const key = typeof id === 'string' ? id : id.toString();
    const raw = await this.db.recurrenceSeries.findUnique({
      where: { id: key },
      include: { exceptions: true },
    });

    if (!raw) return null;
    return PrismaRecurrenceSeriesMapper.toDomain(raw);
  }

  public async findByIdForTenant(
    id: RecurrenceSeriesId | string,
    tenantId: string,
  ): Promise<RecurrenceSeries | null> {
    const normalizedTenantId = typeof tenantId === 'string' ? tenantId.trim() : '';
    if (!normalizedTenantId) return null;

    const key = typeof id === 'string' ? id : id.toString();
    const raw = await this.db.recurrenceSeries.findFirst({
      where: {
        id: key,
        tenantId: normalizedTenantId,
        ownershipStatus: {
          in: [
            PrismaRecurrenceOwnershipStatus.VERIFIED,
            PrismaRecurrenceOwnershipStatus.RECONCILED,
          ],
        },
      },
      include: { exceptions: true },
    });

    if (!raw) return null;
    return PrismaRecurrenceSeriesMapper.toDomain(raw);
  }

  public async findByIdForTenantForUpdate(
    id: RecurrenceSeriesId | string,
    tenantId: string,
  ): Promise<RecurrenceSeries | null> {
    const activeTx = PrismaSchedulingUnitOfWork.getCurrentTransactionClient();
    if (!activeTx) {
      throw new Error(
        'findByIdForTenantForUpdate requires an active SchedulingUnitOfWork transaction. Refusing to lock against root Prisma client.',
      );
    }

    const normalizedTenantId = typeof tenantId === 'string' ? tenantId.trim() : '';
    if (!normalizedTenantId) return null;

    const key = typeof id === 'string' ? id : id.toString();
    const txClient = activeTx as PrismaClient;

    const lockedRows = await txClient.$queryRaw<Array<{ id: string }>>`
      SELECT "id"
      FROM "recurrence_series"
      WHERE "id" = ${key}
        AND "tenant_id" = ${normalizedTenantId}
        AND "ownership_status" IN ('VERIFIED', 'RECONCILED')
      FOR UPDATE
    `;

    if (lockedRows.length === 0) {
      return null;
    }

    const raw = await txClient.recurrenceSeries.findFirst({
      where: {
        id: key,
        tenantId: normalizedTenantId,
        ownershipStatus: {
          in: [
            PrismaRecurrenceOwnershipStatus.VERIFIED,
            PrismaRecurrenceOwnershipStatus.RECONCILED,
          ],
        },
      },
      include: { exceptions: true },
    });

    if (!raw) return null;
    return PrismaRecurrenceSeriesMapper.toDomain(raw);
  }

  /**
   * @deprecated Internal/administrative use only. Use findByClientIdForTenant for tenant-scoped access.
   */
  public async findByClientId(clientId: string): Promise<RecurrenceSeries[]> {
    const rawList = await this.db.recurrenceSeries.findMany({
      where: { clientId },
      include: { exceptions: true },
      orderBy: { createdAt: 'desc' },
    });

    return rawList.map((raw) => PrismaRecurrenceSeriesMapper.toDomain(raw));
  }

  public async findByClientIdForTenant(
    clientId: string,
    tenantId: string,
  ): Promise<RecurrenceSeries[]> {
    const normalizedTenantId = typeof tenantId === 'string' ? tenantId.trim() : '';
    if (!normalizedTenantId) return [];

    const rawList = await this.db.recurrenceSeries.findMany({
      where: {
        clientId,
        tenantId: normalizedTenantId,
        ownershipStatus: {
          in: [
            PrismaRecurrenceOwnershipStatus.VERIFIED,
            PrismaRecurrenceOwnershipStatus.RECONCILED,
          ],
        },
      },
      include: { exceptions: true },
      orderBy: { createdAt: 'desc' },
    });

    return rawList.map((raw) => PrismaRecurrenceSeriesMapper.toDomain(raw));
  }

  public async save(series: RecurrenceSeries): Promise<void> {
    if (
      series.ownershipStatus === RecurrenceOwnershipStatus.UNRESOLVED ||
      series.ownershipStatus === RecurrenceOwnershipStatus.RECONCILIATION_REQUIRED ||
      !series.tenantId
    ) {
      throw new Error(
        `Cannot persist RecurrenceSeries '${series.id.toString()}' with '${series.ownershipStatus}' ownership through ordinary tenant-facing persistence.`,
      );
    }

    const data = PrismaRecurrenceSeriesMapper.toPersistence(series);

    const persistWithClient = async (tx: PrismaClient): Promise<void> => {
      if (series.version === 1) {
        if (series.ownershipStatus !== RecurrenceOwnershipStatus.VERIFIED) {
          throw new Error(
            `New RecurrenceSeries '${series.id.toString()}' must be created with VERIFIED ownership.`,
          );
        }
        try {
          await tx.recurrenceSeries.upsert({
            where: { id: series.id.toString() },
            create: data,
            update: data,
          });
        } catch (error: unknown) {
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
            throw new Error(`Duplicate recurrence series with ID '${series.id.toString()}'.`, {
              cause: error,
            });
          }
          throw error;
        }
      } else {
        const priorVersion = series.version - 1;
        const result = await tx.recurrenceSeries.updateMany({
          where: {
            id: series.id.toString(),
            version: priorVersion,
            tenantId: series.tenantId,
            ownershipStatus: {
              in: [
                PrismaRecurrenceOwnershipStatus.VERIFIED,
                PrismaRecurrenceOwnershipStatus.RECONCILED,
              ],
            },
          },
          data,
        });

        if (result.count === 0) {
          throw new OptimisticLockException('RecurrenceSeries', series.id.toString(), priorVersion);
        }
      }

      // Synchronize Recurrence Exceptions
      for (const exc of series.exceptions) {
        await tx.recurrenceException.upsert({
          where: {
            unique_series_occurrence_exception: {
              seriesId: series.id.toString(),
              occurrenceIndex: exc.occurrenceIndex,
            },
          },
          create: {
            seriesId: series.id.toString(),
            occurrenceIndex: exc.occurrenceIndex,
            date: exc.date,
            type: exc.type as Prisma.EnumExceptionTypeFieldUpdateOperationsInput['set'] &
              ('SKIPPED' | 'MODIFIED'),
            reason: exc.reason,
          },
          update: {
            date: exc.date,
            type: exc.type as Prisma.EnumExceptionTypeFieldUpdateOperationsInput['set'] &
              ('SKIPPED' | 'MODIFIED'),
            reason: exc.reason,
          },
        });
      }
    };

    const currentDb = this.db;
    if (
      PrismaSchedulingUnitOfWork.getCurrentTransactionClient() !== null ||
      typeof (currentDb as unknown as { $transaction?: unknown }).$transaction !== 'function'
    ) {
      await persistWithClient(currentDb);
      return;
    }

    await currentDb.$transaction(async (tx) => {
      await persistWithClient(tx as unknown as PrismaClient);
    });
  }
}
