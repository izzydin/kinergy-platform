import { PrismaClient } from '@prisma/client';
import { SchedulingUnitOfWork } from '../../../../application/shared/scheduling-unit-of-work.port';

export interface AsyncLocalStorageLike<T> {
  getStore(): T | undefined;
  run<R>(store: T, callback: () => R): R;
}

declare const require: ((id: string) => unknown) | undefined;

function createAsyncLocalStorage(): AsyncLocalStorageLike<unknown> | null {
  try {
    const globalRef = globalThis as unknown as {
      AsyncLocalStorage?: new <T>() => AsyncLocalStorageLike<T>;
    };
    if (typeof globalRef.AsyncLocalStorage === 'function') {
      return new globalRef.AsyncLocalStorage();
    }
    if (typeof require === 'function') {
      const asyncHooks = require('node:async_hooks') as {
        AsyncLocalStorage?: new <T>() => AsyncLocalStorageLike<T>;
      };
      if (asyncHooks && typeof asyncHooks.AsyncLocalStorage === 'function') {
        return new asyncHooks.AsyncLocalStorage();
      }
    }
  } catch {
    return null;
  }
  return null;
}

const defaultStorage: AsyncLocalStorageLike<unknown> | null = createAsyncLocalStorage();

/**
 * Infrastructure implementation of SchedulingUnitOfWork using Prisma $transaction
 * and Node.js AsyncLocalStorage to propagate one shared transaction client across
 * participating repositories without nested independent transactions.
 *
 * Fails closed whenever AsyncLocalStorage or Prisma $transaction is unavailable.
 */
export class PrismaSchedulingUnitOfWork implements SchedulingUnitOfWork {
  private readonly storage: AsyncLocalStorageLike<unknown> | null;

  constructor(
    private readonly prisma: PrismaClient,
    storageOverride?: AsyncLocalStorageLike<unknown> | null,
  ) {
    this.storage = storageOverride === undefined ? defaultStorage : storageOverride;
  }

  public static getCurrentTransactionClient(): unknown | null {
    if (!defaultStorage) {
      return null;
    }
    return defaultStorage.getStore() ?? null;
  }

  public async executeInTransaction<T>(work: () => Promise<T>): Promise<T> {
    if (
      !this.storage ||
      typeof this.storage.run !== 'function' ||
      typeof this.storage.getStore !== 'function'
    ) {
      throw new Error(
        'AsyncLocalStorage is required for PrismaSchedulingUnitOfWork. Refusing to execute without isolated transaction propagation.',
      );
    }

    // Re-use active ambient transaction instead of opening a nested independent transaction.
    if (this.storage.getStore() !== undefined) {
      return work();
    }

    const storage = this.storage;
    const runInScope = async (tx: unknown): Promise<T> => storage.run(tx, () => work());

    if (
      typeof (this.prisma as unknown as { runInTransaction?: unknown }).runInTransaction ===
      'function'
    ) {
      return (
        this.prisma as unknown as {
          runInTransaction: (fn: (tx: unknown) => Promise<T>) => Promise<T>;
        }
      ).runInTransaction(async (tx) => runInScope(tx));
    }

    if (typeof (this.prisma as unknown as { $transaction?: unknown }).$transaction !== 'function') {
      throw new Error(
        'Prisma $transaction is required for PrismaSchedulingUnitOfWork. Refusing to execute against root client.',
      );
    }

    return (
      this.prisma as unknown as {
        $transaction: (cb: (tx: unknown) => Promise<T>) => Promise<T>;
      }
    ).$transaction(async (tx) => runInScope(tx));
  }
}
