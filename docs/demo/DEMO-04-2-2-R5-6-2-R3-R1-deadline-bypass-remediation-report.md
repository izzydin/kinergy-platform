# DEMO-04.2.2-R5.6.2-R3-R1 — Post-Deadline Graph Execution Remediation Report

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.2-R5.6.2-R3-R1`
- **Explicit Implementation Decision:** **`PASS`**

---

## 1. Root Cause

In `SchedulingTurnRouterService.executeSchedulingTurn()` (`apps/api/src/ai/agent/services/scheduling-turn-router.service.ts`), `hasDeterministicPreOutcome` previously grouped `options?.preExtractedOutcome`, `options?.preExtractedFailure`, and `action` together. When `remainingBudgetMs <= 0`, `hasDeterministicPreOutcome === true` set `effectiveTimeoutMs = undefined` (allowing the `25,000 ms` default graph timeout) and replaced `deadlineSignal` with `budget.callerSignal`, which would allow successful `preExtractedOutcome` or structured `action` turns to execute arbitrary graph nodes past the `30,000 ms` turn deadline.

---

## 2. Changed Files & Methods

| File                                                                       | Method / Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/api/src/ai/agent/services/scheduling-turn-router.service.ts`         | `executeSchedulingTurn()`: added fail-closed caller-cancellation check (`outcome: 'CANCELLED'`), narrowed post-deadline recovery exemption to `isEligibleClarificationRecovery` (`preExtractedFailure` in `['EXTRACTION_TIMEOUT', 'EXTRACTION_SCHEMA_VALIDATION_FAILED', 'EXTRACTION_MALFORMED_OUTPUT']` with `!action && !preExtractedOutcome`), rejected exhausted/negative non-recovery budgets with `SCHEDULING_TIMEOUT` before `continuityService.continueOrStartWorkflow()`, and bounded recovery `effectiveTimeoutMs` to `2_000` ms |
| `apps/api/src/ai/agent/__tests__/scheduling-turn-budget.spec.ts`           | Added deterministic fake-timer test `'rejects zero-budget and negative-budget preExtractedOutcome, structured action, and caller-cancelled recovery without executing the graph (R5.6.2-R3-R1)'`                                                                                                                                                                                                                                                                                                                                           |
| `docs/demo/DEMO-04-2-2-R5-6-2-R3-R1-deadline-bypass-remediation-report.md` | Created this remediation report                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

---

## 3. Before / After Deadline Behavior

| Scenario when `remainingBudgetMs <= 0`                                                                  | Before (`R5.6.2-R3`)                              | After (`R5.6.2-R3-R1`)                                                                                                                           |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `preExtractedOutcome` (success)                                                                         | Graph executed with `25,000 ms` fallback timeout  | Rejected fail-closed (`FAILED` / `SCHEDULING_TIMEOUT`); graph not invoked                                                                        |
| Structured `action` (`CONFIRM_OPERATION`, etc.)                                                         | Graph executed with `25,000 ms` fallback timeout  | Rejected fail-closed (`FAILED` / `SCHEDULING_TIMEOUT`); graph not invoked                                                                        |
| Ordinary graph turn (no pre-outcome)                                                                    | Invoked graph with `timeoutMs: 1`                 | Rejected fail-closed (`FAILED` / `SCHEDULING_TIMEOUT`); graph not invoked                                                                        |
| Caller cancelled (`callerSignal.aborted`)                                                               | Could enter recovery if `preExtractedFailure` set | Returns `CANCELLED` immediately; graph not invoked                                                                                               |
| Eligible `preExtractedFailure` (`EXTRACTION_TIMEOUT` / `SCHEMA_VALIDATION_FAILED` / `MALFORMED_OUTPUT`) | Executed recovery with `25,000 ms` fallback       | Executes deterministic `extractIntentNode()` -> `requestClarificationNode()` recovery with bounded `2,000 ms` timeout and `0` LLM/mutation calls |

---

## 4. Tests and Exact Assertions

1. **New Test (`scheduling-turn-budget.spec.ts`):** `'rejects zero-budget and negative-budget preExtractedOutcome, structured action, and caller-cancelled recovery without executing the graph (R5.6.2-R3-R1)'`
   - Asserts `outcome === 'FAILED'`, `errorCode === 'SCHEDULING_TIMEOUT'`, and `continueOrStartWorkflow` not called for zero-budget `preExtractedOutcome`, zero-budget `CONFIRM_OPERATION` structured action, and negative-budget (`performance.now() - 5_000`) `preExtractedOutcome`.
   - Asserts `outcome === 'CANCELLED'` and `continueOrStartWorkflow` not called when `callerCtrl.abort()` is triggered even with `preExtractedFailure: EXTRACTION_TIMEOUT`.
   - Asserts eligible zero-budget `EXTRACTION_TIMEOUT` runs `continueOrStartWorkflow` once with `timeoutMs === 2_000`.
   - Asserts sufficient-budget `preExtractedOutcome` succeeds normally.
2. **Validation Suite (`task-1740`):**
   - Command: `pnpm nx test api --testFile="scheduling-turn-budget|scheduling-extraction-failure-recovery|r2-2-nl-intent-routing|r2-3-rag-pipeline-routing|r2-4-multiturn-continuity-routing|r2-5-acceptance-matrix|r1-2-structured-action-dispatch|r1-3-contextual-nl-confirmation|r1-4-lifecycle-state-consistency|scheduling-availability-conversation|scheduling-booking-confirmation|scheduling-reschedule-confirmation" --no-coverage`
   - Result: `API_TEST_EXIT=0` — **12 passed, 12 total** suites; **96 passed, 96 total** tests (`0` failed, `0` skipped).
   - `pnpm tsc --noEmit -p tsconfig.base.json` → `TSC_EXIT=0`
   - `pnpm nx lint api` → `LINT_API_EXIT=0` (`0` errors, `12` pre-existing warnings)
   - `pnpm nx build api` → `BUILD_API_EXIT=0`

---

## 5. Checkpoint Safety Evidence

- `PrismaLangGraphCheckpointerAdapter` (`prisma-langgraph-checkpointer.adapter.ts`) performs checkpoint writes without passing `AbortSignal` into Prisma queries, and LangGraph persists checkpoints per superstep.
- Any mid-graph crash/interruption leaving `snapshot.next.length > 0` is classified by `SchedulingWorkflowRecoveryPolicy.assess()` (`scheduling-workflow-recovery.policy.ts:115–121`) as `INCOMPLETE_CRASHED` (`RESET_TERMINAL`), preserving the last valid prior checkpoint.
- **Limitation:** Pre-existing `NestJS TestingModuleBuilder` DI suite `scheduling-workflow-recovery.integration.spec.ts` (`PrismaAppointmentRepository` / `PrismaService`) remains broken in the test harness (observed in `task-1727`: `7` failed in that suite) and was not modified in this task.

---

## 6. Remaining Limitations

- Pre-existing DI failures in `scheduling-workflow-recovery.integration.spec.ts`, `scheduling-clarification.graph.spec.ts`, and `scheduling-conversation-continuity.spec.ts` (outside `R5.6.2-R3-R1` scope).
- `.env`, `ai.config.ts` (`langgraphEnabled: false`), frontend files, PostgreSQL records, and running services were untouched.
