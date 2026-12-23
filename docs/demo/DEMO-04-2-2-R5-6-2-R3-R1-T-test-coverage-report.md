# DEMO-04.2.2-R5.6.2-R3-R1-T — Deadline Remediation Test Coverage Report

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.2-R5.6.2-R3-R1-T` (Test-Only Coverage Closure)
- **Explicit Decision:** **`PASS`**

---

## 1. Executive Summary

Closed all three test-coverage gaps identified in `R5.6.2-R3-R1-V` without modifying any production code, configuration, or database records. All 12 targeted API Jest suites (`97/97` tests), workspace TypeScript check (`tsc`), API lint, and API build passed.

---

## 2. Files Changed

| File                                                                             | Change                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/src/ai/agent/__tests__/scheduling-turn-budget.spec.ts`                 | Added Test A (negative-budget structured action) and Test B (zero-budget ordinary graph execution) inside `'rejects zero-budget and negative-budget preExtractedOutcome, structured action, and caller-cancelled recovery without executing the graph (R5.6.2-R3-R1)'` |
| `apps/api/src/ai/agent/__tests__/scheduling-extraction-failure-recovery.spec.ts` | Exposed `clientLookup` / `professionalLookup` in `buildHarness()` and added Test C (`'prevents duplicate extraction on EXTRACTION_MALFORMED_OUTPUT and preserves NEEDS_CLARIFICATION without entity lookup or mutation'`)                                              |
| `docs/demo/DEMO-04-2-2-R5-6-2-R3-R1-T-test-coverage-report.md`                   | Created this report                                                                                                                                                                                                                                                    |

---

## 3. Exact Tests Added & Assertions

1. **Test A — Negative-budget structured action (`scheduling-turn-budget.spec.ts`):**
   - Submits `CONFIRM_OPERATION` (`operationId: 'op-neg'`, `proposalHash: 'hash-neg'`) with `negativeBudget` (`deadlineMonotonicMs: performance.now() - 5_000`).
   - Asserts `outcome === 'FAILED'`, `errorCode === 'SCHEDULING_TIMEOUT'`, and `continueOrStartWorkflow` not called.
2. **Test B — Zero-budget ordinary graph execution (`scheduling-turn-budget.spec.ts`):**
   - Submits an ordinary turn (no `preExtractedOutcome`, no `preExtractedFailure`, no `schedulingAction`) with `zeroBudget` (`30_000 ms` elapsed).
   - Asserts `outcome === 'FAILED'`, `errorCode === 'SCHEDULING_TIMEOUT'`, and `continueOrStartWorkflow` not called.
3. **Test C — Malformed extraction recovery (`scheduling-extraction-failure-recovery.spec.ts`):**
   - Test name: `'prevents duplicate extraction on EXTRACTION_MALFORMED_OUTPUT and preserves NEEDS_CLARIFICATION without entity lookup or mutation'`.
   - Turn 1 establishes `NEEDS_CLARIFICATION` with `Joan Peterson`; Turn 2 mocks `EXTRACTION_MALFORMED_OUTPUT`.
   - Asserts `extractMock` called once on Turn 2 (`2` total), `res.outcome === 'SUCCESS'`, `SCHEDULING_CLARIFICATION` generated, `clientLookup.searchClients` and `professionalLookup.searchProfessionals` called `0` times on Turn 2, `snapshot.values.phase === 'NEEDS_CLARIFICATION'`, `snapshot.values.error === null`, `untrustedExtraction.rawClientQuery === 'Joan Peterson'`, and `bookingOperation` / `cancelOperation` / `rescheduleOperation` remain `null`.

---

## 4. Before / After Test Counts & Validation Results

- **Before (`R5.6.2-R3-R1`, `task-1740`):** `12` suites passed, **`96`** tests passed.
- **After (`R5.6.2-R3-R1-T`, `task-1767`):** `12` suites passed, **`97`** tests passed (`+1` new `it()` block in `scheduling-extraction-failure-recovery.spec.ts` plus `+2` new sub-scenarios in `scheduling-turn-budget.spec.ts`).

| Check                    | Command                                                                                                                                                                                                                                                                                                                                                                                                                                   | Exit Code | Result                                                                                  |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------: | --------------------------------------------------------------------------------------- |
| Targeted API Jest Suites | `pnpm nx test api --testFile="scheduling-turn-budget\|scheduling-extraction-failure-recovery\|r2-2-nl-intent-routing\|r2-3-rag-pipeline-routing\|r2-4-multiturn-continuity-routing\|r2-5-acceptance-matrix\|r1-2-structured-action-dispatch\|r1-3-contextual-nl-confirmation\|r1-4-lifecycle-state-consistency\|scheduling-availability-conversation\|scheduling-booking-confirmation\|scheduling-reschedule-confirmation" --no-coverage` |       `0` | **12 passed, 12 total** suites; **97 passed, 97 total** tests (`0` failed, `0` skipped) |
| Workspace TypeScript     | `pnpm tsc --noEmit -p tsconfig.base.json`                                                                                                                                                                                                                                                                                                                                                                                                 |       `0` | Passed (`0` errors)                                                                     |
| API Lint                 | `pnpm nx lint api`                                                                                                                                                                                                                                                                                                                                                                                                                        |       `0` | Passed (`0` errors, `12` pre-existing warnings in unrelated files)                      |
| API Build                | `pnpm nx build api`                                                                                                                                                                                                                                                                                                                                                                                                                       |       `0` | Passed                                                                                  |

---

## 5. Pre-Existing Failures & Scope Confirmation

- Pre-existing `NestJS TestingModuleBuilder` DI failures in `scheduling-clarification.graph.spec.ts`, `scheduling-conversation-continuity.spec.ts`, and `scheduling-workflow-recovery.integration.spec.ts` were not part of this targeted run and remain unchanged.
- Production implementation, `30,000 ms` budget, `.env`, `ai.config.ts` (`langgraphEnabled: false`), frontend code, PostgreSQL records, historical checkpoints, and running services were not modified.
