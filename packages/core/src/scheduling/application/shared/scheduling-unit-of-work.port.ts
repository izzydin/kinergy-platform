/**
 * Application Port Interface for Scheduling Unit of Work and Transaction Management.
 * Guarantees atomic database persistence across RecurrenceSeries, RecurrenceException, and Appointment writes.
 */
export interface SchedulingUnitOfWork {
  executeInTransaction<T>(work: () => Promise<T>): Promise<T>;
}

export const SCHEDULING_UNIT_OF_WORK = Symbol('SchedulingUnitOfWork');

/**
 * @internal Test-only no-op Unit of Work for disabled-gate tests that do not exercise executeTransactional().
 * Transactional recurrence handlers explicitly reject this adapter if executeTransactional() is invoked.
 */
export const NOOP_SCHEDULING_UNIT_OF_WORK: SchedulingUnitOfWork = {
  executeInTransaction: async <T>(work: () => Promise<T>): Promise<T> => work(),
};
