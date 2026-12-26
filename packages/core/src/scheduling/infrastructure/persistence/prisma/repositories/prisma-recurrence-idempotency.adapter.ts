import { Injectable } from '@nestjs/common';
import {
  Prisma,
  PrismaClient,
  RecurrenceCommandIdempotencyStatus as PrismaIdempotencyStatus,
  RecurrenceCommandOperationType as PrismaOperationType,
} from '@prisma/client';
import {
  IdempotencyRecordConflictError,
  RecurrenceCommandIdempotencyStatus,
  RecurrenceCommandOperationType,
  RecurrenceIdempotencyPort,
  RecurrenceIdempotencyRecord,
} from '../../../../application/shared/recurrence-idempotency.port';
import { PrismaSchedulingUnitOfWork } from '../services/prisma-scheduling-unit-of-work';

interface PrismaClientProvider {
  getClient?: () => PrismaClient;
}

@Injectable()
export class PrismaRecurrenceIdempotencyAdapter implements RecurrenceIdempotencyPort {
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

  public async findByScope<TResult = unknown>(
    tenantId: string,
    operationType: RecurrenceCommandOperationType,
    idempotencyKey: string,
  ): Promise<RecurrenceIdempotencyRecord<TResult> | null> {
    const raw = await this.db.recurrenceCommandIdempotency.findUnique({
      where: {
        uq_recurrence_cmd_idempotency_scope: {
          tenantId,
          operationType: operationType as unknown as PrismaOperationType,
          idempotencyKey,
        },
      },
    });
    if (!raw) {
      return null;
    }
    return {
      id: raw.id,
      tenantId: raw.tenantId,
      operationType: raw.operationType as unknown as RecurrenceCommandOperationType,
      idempotencyKey: raw.idempotencyKey,
      requestFingerprint: raw.requestFingerprint,
      status: raw.status as unknown as RecurrenceCommandIdempotencyStatus,
      resultJson: (raw.resultJson as TResult | null) ?? null,
      errorCode: raw.errorCode ?? null,
      errorMessage: raw.errorMessage ?? null,
    };
  }

  public async createInProgress(params: {
    tenantId: string;
    operationType: RecurrenceCommandOperationType;
    idempotencyKey: string;
    requestFingerprint: string;
  }): Promise<RecurrenceIdempotencyRecord> {
    try {
      const created = await this.db.recurrenceCommandIdempotency.create({
        data: {
          tenantId: params.tenantId,
          operationType: params.operationType as unknown as PrismaOperationType,
          idempotencyKey: params.idempotencyKey,
          requestFingerprint: params.requestFingerprint,
          status: PrismaIdempotencyStatus.IN_PROGRESS,
        },
      });
      return {
        id: created.id,
        tenantId: created.tenantId,
        operationType: created.operationType as unknown as RecurrenceCommandOperationType,
        idempotencyKey: created.idempotencyKey,
        requestFingerprint: created.requestFingerprint,
        status: created.status as unknown as RecurrenceCommandIdempotencyStatus,
        resultJson: null,
        errorCode: null,
        errorMessage: null,
      };
    } catch (error: unknown) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new IdempotencyRecordConflictError(
          params.tenantId,
          params.operationType,
          params.idempotencyKey,
          error,
        );
      }
      throw error;
    }
  }

  public async retryFromFailed(params: {
    tenantId: string;
    operationType: RecurrenceCommandOperationType;
    idempotencyKey: string;
    requestFingerprint: string;
  }): Promise<boolean> {
    const res = await this.db.recurrenceCommandIdempotency.updateMany({
      where: {
        tenantId: params.tenantId,
        operationType: params.operationType as unknown as PrismaOperationType,
        idempotencyKey: params.idempotencyKey,
        requestFingerprint: params.requestFingerprint,
        status: PrismaIdempotencyStatus.FAILED,
      },
      data: {
        status: PrismaIdempotencyStatus.IN_PROGRESS,
        errorCode: null,
        errorMessage: null,
      },
    });
    return res.count === 1;
  }

  public async markCompleted<TResult>(params: {
    tenantId: string;
    operationType: RecurrenceCommandOperationType;
    idempotencyKey: string;
    resultJson: TResult;
  }): Promise<void> {
    await this.db.recurrenceCommandIdempotency.update({
      where: {
        uq_recurrence_cmd_idempotency_scope: {
          tenantId: params.tenantId,
          operationType: params.operationType as unknown as PrismaOperationType,
          idempotencyKey: params.idempotencyKey,
        },
      },
      data: {
        status: PrismaIdempotencyStatus.COMPLETED,
        resultJson: params.resultJson as unknown as Prisma.InputJsonValue,
        errorCode: null,
        errorMessage: null,
        completedAt: new Date(),
      },
    });
  }
}
