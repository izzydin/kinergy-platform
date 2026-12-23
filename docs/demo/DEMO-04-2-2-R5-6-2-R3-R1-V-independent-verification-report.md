# DEMO-04.2.2-R5.6.2-R3-R1-V — Independent Verification of Deadline Remediation

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.2-R5.6.2-R3-R1-V` (Read-Only Independent Verification)
- **Remediation Under Review:** `DEMO-04.2.2-R5.6.2-R3-R1`
- **Explicit Final Decision:** **`ACCEPTED WITH LIMITATIONS`**

---

## 1. Executive Summary

Independent source-level and test-level verification confirms that `DEMO-04.2.2-R5.6.2-R3-R1` resolves the post-deadline graph bypass in `SchedulingTurnRouterService.executeSchedulingTurn()`:

- Exhausted (`<= 0`) and negative remaining budgets reject successful `preExtractedOutcome`, structured `action`, and ordinary graph turns fail-closed with `SCHEDULING_TIMEOUT` before `continuityService.continueOrStartWorkflow()` is called.
- Caller cancellation (`isSchedulingCallerCancelled(budget)` / `command.signal?.aborted`) returns `CANCELLED` immediately and cannot enter the deadline-recovery exception.
- Only eligible transient extraction failures (`EXTRACTION_TIMEOUT`, `EXTRACTION_SCHEMA_VALIDATION_FAILED`, `EXTRACTION_MALFORMED_OUTPUT` with `!action && !preExtractedOutcome`) may enter the bounded (`2_000 ms`) deterministic clarification-recovery path (`extractIntentNode()` → `requestClarificationNode()` → `END`).

Three minor test-matrix cases (`negative-budget structured action`, `zero-budget ordinary graph`, `EXTRACTION_MALFORMED_OUTPUT`) and the pre-existing `scheduling-workflow-recovery.integration.spec.ts` DI issue remain as documented non-blocking limitations.

---

## 2. Deadline Enforcement Verification

Verified in `SchedulingTurnRouterService.executeSchedulingTurn()` (`apps/api/src/ai/agent/services/scheduling-turn-router.service.ts:132–195`):

1. **Caller cancellation (`L134–150`):** Checks `isSchedulingCallerCancelled(budget)` (or `command.signal?.aborted`) first and returns `{ outcome: 'CANCELLED', ... }` without invoking the graph or entering recovery.
2. **Zero/negative budget rejection (`L152–168`):** Computes `remainingBudgetMs = getRemainingSchedulingBudgetMs(budget)` (`Math.max(0, Math.ceil(deadlineMonotonicMs - performance.now()))`). When `remainingBudgetMs <= 0` and `!isEligibleClarificationRecovery`, immediately returns `buildSchedulingErrorResult('SCHEDULING_TIMEOUT', ..., latencyMs)` — covering:
   - Successful `preExtractedOutcome` (`!preExtractedFailure` → rejected)
   - Structured `action` (`!action` is false → rejected)
   - Ordinary graph execution (`!preExtractedFailure` → rejected)
3. **No downstream deadline extension:** `SchedulingTurnBudget` is created once in `RAGTurnPipelineAdapter.executeTurn()` (`30_000 ms`) and never recreated or extended. `LangGraphExecutionService` clamps `Math.min(langgraphExecutionTimeoutMs, timeoutMs)`.
4. **Sufficient-budget path:** When `remainingBudgetMs > 0`, `effectiveTimeoutMs = remainingBudgetMs` and `effectiveSignal = budget.deadlineSignal`, preserving normal `preExtractedOutcome` and structured `action` execution.

---

## 3. Constrained Clarification Recovery Exception

Verified in `SchedulingTurnRouterService` (`L153–176`) and `SchedulingClarificationGraph` (`apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts:522–530, 718–744, 795–810, 3530–3565`):

- **Eligible failure codes:** `EXTRACTION_TIMEOUT`, `EXTRACTION_SCHEMA_VALIDATION_FAILED`, `EXTRACTION_MALFORMED_OUTPUT` (only when `!action && !preExtractedOutcome`).
- **Node reachability proof:**
  1. `extractIntentNode()` checks `if (turnInput.preExtractedFailure)` (`L522`) **before** `this.extractor!.extract()` (`0` LLM calls) and delegates to `handleExtractionFailure()`.
  2. When `state.phase === 'NEEDS_CLARIFICATION'`, `handleExtractionFailure()` returns `{ phase: 'NEEDS_CLARIFICATION', error: { code, message, recoverable: true } }` (otherwise `phase: 'FAILED'`).
  3. `routeAfterExtract()` (`L795–803`) routes `(state.phase === 'NEEDS_CLARIFICATION' && state.error?.recoverable)` directly to `'clarify'` (`request_clarification` node) → `END` (`L207`).
  4. **Unreachable nodes:** `normalize`, `resolve_entities`, `check_availability`, `prepare_booking`, `prepare_reschedule`, `prepare_cancel`, `handle_confirmation`, and `mark_ready` are **unreachable** on this edge.
  5. **State & trust preservation:** `requestClarificationNode()` preserves `state.validatedState` (including `clientRef`, `professionalRef`, `clarification.field`, `candidateOptions`) and `state.untrustedExtraction`, emits a Spanish retry prompt, and clears `error: null`. No untrusted extraction data is promoted.

---

## 4. Test Coverage Matrix

| Case                                        | Required evidence               | Actual Test & Assertion / Status                                                                                                                                                                                         |
| ------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Zero-budget pre-extracted outcome           | Rejected; graph not invoked     | `scheduling-turn-budget.spec.ts` (`'rejects zero-budget and negative-budget preExtractedOutcome...'`): `resZeroOutcome.outcome === 'FAILED'`, `errorCode === 'SCHEDULING_TIMEOUT'`, `continueOrStartWorkflow` not called |
| Negative-budget pre-extracted outcome       | Rejected; graph not invoked     | `scheduling-turn-budget.spec.ts` (same test, `resNeg`): `outcome === 'FAILED'`, `errorCode === 'SCHEDULING_TIMEOUT'`, `continueOrStartWorkflow` not called                                                               |
| Zero-budget structured action               | Rejected; graph not invoked     | `scheduling-turn-budget.spec.ts` (same test, `resZeroAction`): `CONFIRM_OPERATION` → `outcome === 'FAILED'`, `errorCode === 'SCHEDULING_TIMEOUT'`, `continueOrStartWorkflow` not called                                  |
| Negative-budget structured action           | Rejected; graph not invoked     | **MISSING** as a separate test case (shares exact same `remainingBudgetMs <= 0 && !isEligibleClarificationRecovery` guard as `resZeroAction` / `resNeg`)                                                                 |
| Zero-budget ordinary graph                  | Rejected; graph not invoked     | **MISSING** as a separate test case (shares exact same guard)                                                                                                                                                            |
| Caller cancellation with extraction failure | CANCELLED; no recovery          | `scheduling-turn-budget.spec.ts` (same test, `resCancelled`): `outcome === 'CANCELLED'`, `continueOrStartWorkflow` not called                                                                                            |
| Eligible extraction timeout                 | Clarification recovery succeeds | `scheduling-turn-budget.spec.ts` (`resRecovery`: `timeoutMs === 2_000`; `r2`: `phase === 'NEEDS_CLARIFICATION'`), `scheduling-extraction-failure-recovery.spec.ts`                                                       |
| Eligible schema validation failure          | Clarification recovery succeeds | `scheduling-extraction-failure-recovery.spec.ts` (`'prevents duplicate extraction on EXTRACTION_SCHEMA_VALIDATION_FAILED...'`): `phase === 'NEEDS_CLARIFICATION'`, `error === null`                                      |
| Eligible malformed output                   | Clarification recovery succeeds | **MISSING** as a dedicated test case (shares `isTransientExtractionFailure` + `handleExtractionFailure` + `requestClarificationNode` with `EXTRACTION_SCHEMA_VALIDATION_FAILED`)                                         |
| Recovery execution                          | No second LLM call              | `scheduling-turn-budget.spec.ts` (`extractMock` called `2` times total across 2 turns); `scheduling-extraction-failure-recovery.spec.ts` (`callsBeforeTimeoutTurn + 1`)                                                  |
| Recovery execution                          | No arbitrary graph nodes        | Verified via `routeAfterExtract()` → `request_clarification` → `END` + `phase === 'NEEDS_CLARIFICATION'` + preserved `untrustedExtraction`                                                                               |
| Recovery execution                          | No mutation tool calls          | Verified via node reachability (`prepare_*` / `mark_ready` unreachable) + `r2` / `scheduling-extraction-failure-recovery.spec.ts`                                                                                        |
| Valid pre-extracted outcome within budget   | Existing behavior preserved     | `scheduling-turn-budget.spec.ts` (`r1` and `resOkOutcome`: `outcome === 'SUCCESS'`)                                                                                                                                      |
| Valid structured action within budget       | Existing behavior preserved     | `r1-2-structured-action-dispatch.integration.spec.ts` (PASS, without `turnBudget`); within-budget `turnBudget` shares `effectiveTimeoutMs = remainingBudgetMs`                                                           |
| Ordinary RAG                                | Unaffected                      | `scheduling-turn-budget.spec.ts` (`ragRes`: `outcome === 'SUCCESS'`, `ragOrchestrator.execute` called)                                                                                                                   |

---

## 5. Checkpoint Consistency Verification

Inspected `PrismaLangGraphCheckpointerAdapter` (`apps/api/src/ai/agent/adapters/prisma-langgraph-checkpointer.adapter.ts:150–261`) and `SchedulingWorkflowRecoveryPolicy.assess()` (`scheduling-workflow-recovery.policy.ts:115–121`):

1. **Caller cancellation / deadline during persistence:** Neither `put()` (`single aiLanggraphCheckpoint.upsert`) nor `putWrites()` (`this.prisma.runInTransaction(...)`) passes `AbortSignal` into Prisma queries, so PostgreSQL checkpoint writes are not aborted mid-SQL by an `AbortSignal`.
2. **Persistence failure:** Throws from `put()`/`putWrites()`, leaving the previous superstep's checkpoint row untouched.
3. **Mid-graph interruption (`snapshot.next.length > 0`):** `SchedulingWorkflowRecoveryPolicy.assess()` classifies any non-interrupted snapshot with `snapshot.next.length > 0` as `INCOMPLETE_CRASHED` (`action: 'RESET_TERMINAL'`), distinguishing incomplete execution from valid `ACTIVE_CONTINUABLE` (`snapshot.next.length === 0`) and `TERMINAL_COMPLETED` states.
4. **Limitation:** Because `scheduling-workflow-recovery.integration.spec.ts` has a pre-existing `NestJS TestingModuleBuilder` DI failure (`PrismaAppointmentRepository`/`PrismaService`), mid-write PostgreSQL failure behavior is established by code inspection rather than a live PostgreSQL failure-injection test.

---

## 6. Regression & Scope Checks

- `.env` and `prisma/`: zero diff.
- `apps/api/src/ai/config/ai.config.ts`: `langgraphEnabled: false` default untouched.
- `apps/web/`: zero changes from `R5.6.2-R3-R1`.
- `30,000 ms` budget (`DEFAULT_SCHEDULING_TURN_BUDGET_MS`), historical checkpoints, and running services untouched.
- Observed validation (`task-1740`): `12/12` targeted API suites passed (`96/96` tests), `TSC_EXIT=0`, `LINT_API_EXIT=0`, `BUILD_API_EXIT=0`.

---

## 7. Final Decision

**`ACCEPTED WITH LIMITATIONS`** — Core deadline enforcement, constrained clarification recovery, caller-cancellation isolation, and checkpoint safety are verified. Remaining limitations are non-blocking test-coverage gaps (negative-budget structured action, zero-budget ordinary graph, `EXTRACTION_MALFORMED_OUTPUT`, and pre-existing DI failure in `scheduling-workflow-recovery.integration.spec.ts`).
