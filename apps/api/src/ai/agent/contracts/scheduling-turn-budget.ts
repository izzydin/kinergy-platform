export const DEFAULT_SCHEDULING_TURN_BUDGET_MS = 30_000;

export interface SchedulingTurnBudget {
  readonly deadlineMonotonicMs: number;
  readonly totalBudgetMs: number;
  readonly callerSignal?: AbortSignal;
  readonly deadlineSignal: AbortSignal;
}

export function createSchedulingTurnBudget(
  totalBudgetMs = DEFAULT_SCHEDULING_TURN_BUDGET_MS,
  callerSignal?: AbortSignal,
): { readonly budget: SchedulingTurnBudget; readonly dispose: () => void } {
  const safeBudgetMs = Math.max(1, totalBudgetMs);
  const deadlineMonotonicMs = performance.now() + safeBudgetMs;
  const controller = new AbortController();

  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason ?? new Error('Caller cancelled scheduling turn.'));
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  if (callerSignal?.aborted) {
    onCallerAbort();
  } else {
    if (callerSignal) {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    timer = setTimeout(() => {
      controller.abort(
        new Error(`Scheduling turn execution deadline exceeded (${safeBudgetMs}ms).`),
      );
    }, safeBudgetMs);
    timer.unref?.();
  }

  return {
    budget: {
      deadlineMonotonicMs,
      totalBudgetMs: safeBudgetMs,
      callerSignal,
      deadlineSignal: controller.signal,
    },
    dispose: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (callerSignal) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    },
  };
}

export function getRemainingSchedulingBudgetMs(budget: SchedulingTurnBudget): number {
  return Math.max(0, Math.ceil(budget.deadlineMonotonicMs - performance.now()));
}

export function isSchedulingCallerCancelled(budget: SchedulingTurnBudget): boolean {
  return Boolean(budget.callerSignal?.aborted);
}
