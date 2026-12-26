import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { AsyncLocalStorage } from 'async_hooks';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly asyncLocalStorage = new AsyncLocalStorage<Prisma.TransactionClient>();

  constructor() {
    const dbUrl = process.env.DATABASE_URL;
    if (process.env.DATABASE_SSL === 'true' || process.env.NODE_ENV === 'production') {
      if (process.env.NODE_ENV === 'production' && process.env.DATABASE_SSL === 'false') {
        throw new Error(
          'PrismaService refused to initialize: DATABASE_SSL cannot be disabled in production.',
        );
      }
      let sslMode: string | undefined;
      try {
        sslMode = dbUrl ? new URL(dbUrl).searchParams.get('sslmode')?.toLowerCase() : undefined;
      } catch {
        sslMode = undefined;
      }
      if (!sslMode || !['require', 'verify-ca', 'verify-full'].includes(sslMode)) {
        throw new Error(
          'PrismaService refused to initialize without TLS sslmode=require|verify-ca|verify-full in DATABASE_URL.',
        );
      }
    }
    super(dbUrl ? { datasources: { db: { url: dbUrl } } } : undefined);
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  /**
   * Returns the current active Prisma transaction client if executing within
   * an IUnitOfWork transaction context; otherwise returns the main PrismaClient.
   */
  getClient(): Prisma.TransactionClient | PrismaClient {
    return this.asyncLocalStorage.getStore() ?? this;
  }

  /**
   * Runs an asynchronous callback inside a Prisma database transaction context.
   */
  async runInTransaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.$transaction(async (tx) => {
      return this.asyncLocalStorage.run(tx, () => fn(tx));
    });
  }
}
