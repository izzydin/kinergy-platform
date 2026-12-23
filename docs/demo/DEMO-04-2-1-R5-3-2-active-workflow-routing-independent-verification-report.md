# DEMO-04.2.1-R5.3.2 — Independent Verification Report: Active-Workflow Interruption Routing

**Date:** 2026-12-22
**Task:** `DEMO-04.2.1-R5.3.2 — Independent Verification of Active-Workflow Interruption Routing`
**Mode:** Verification-only (zero code, test, configuration, or database changes)
**Explicit Decision:** **`PASS`**
**Authorization:** **`R5.3` is ACCEPTED. `R5.4` (Visible Terminal Failure Presentation) is AUTHORIZED to begin.**

---

## 1. Explicit Decision

**`PASS`** — All 9 mandatory acceptance criteria pass: the actual source execution order enforces structured-action precedence, confirmation/rejection safety, deterministic informational interruption routing across active workflow phases, fail-closed ambiguous mutation handling, checkpoint preservation, and tenant/actor isolation, with `7/7` relevant suites (`95/95` tests), `tsc`, and `lint api` passing.

---

## 2. Baseline and Git Status

- **HEAD Commit:** `34a901e0`
- **Inspected Reports:** [R5.3.0 Architecture Audit](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R5-3-0-active-workflow-routing-architecture-audit.md), [R5.3.1 Implementation Report](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R5-3-1-active-workflow-interruption-routing-implementation-report.md).
- **R5.3.1 Scope:** [scheduling-routing-classifier.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts), [r2-2-nl-intent-routing.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/r2-2-nl-intent-routing.spec.ts), and [r2-4-multiturn-continuity-routing.integration.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/r2-4-multiturn-continuity-routing.integration.spec.ts). Pre-existing uncommitted `agent-runtime.module.ts` DI debt documented in `R5.2.3` remains untouched.

---

## 3. Source Files and Execution Path Inspected

- [scheduling-routing-classifier.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts#L75-L260)
- [scheduling-confirmation.recognizer.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-confirmation.recognizer.ts#L1-L100)
- [rag-turn-pipeline.adapter.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts)
- [scheduling-turn-router.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-turn-router.service.ts)
- [scheduling-conversation-continuity.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-conversation-continuity.service.ts)

---

## 4. Routing Precedence Findings

Verified directly in `SchedulingRoutingClassifierService` and `SchedulingConfirmationRecognizer`:

1. `RAGTurnPipelineAdapter.executeTurn()` dispatches `STRUCTURED_ACTION` (`L51-71`) before any NL classification.
2. `classifyTurn()` checks `activePhase === 'AWAITING_CONFIRMATION'` via `SchedulingConfirmationRecognizer.recognize()`, which uses **exact-phrase `Set` lookups** (`BOOKING_CONFIRMATION_PHRASES`, `RESCHEDULE_CONFIRMATION_PHRASES`, `CANCEL_CONFIRMATION_PHRASES`, `GENERIC_CONFIRMATION_PHRASES`, `REJECTION_PHRASES`). Informational policy questions cannot match `CONFIRM_*` or `REJECT`.
3. `mapExtractionToRouting()` (`if (input.hasActiveWorkflow)`) evaluates `shouldRouteInformationalDuringActiveWorkflow()` **before** `intent !== 'UNKNOWN'` and `hasSchedulingSignal`.
4. Extraction `catch` evaluates `isDeterministicInformationalFallback(normalizedInput)` for both `!hasActiveWorkflow` and `hasActiveWorkflow` before `ACTIVE_FOLLOWUP_PHASES` fallback.

---

## 5. Informational-Routing Test Matrix and Outcomes

| Input                                                                                         | Active Phase(s) / Conditions                                                                                             | Result                                         |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| `¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?` | `NEEDS_CLARIFICATION` (`UNKNOWN`, `CANCEL_APPOINTMENT`, `CREATE_APPOINTMENT`, incidental `serviceType`, timeout)         | `NON_SCHEDULING` (**PASS**, `[Executed test]`) |
| `¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?`        | `NEEDS_CLARIFICATION`, `AWAITING_SLOT_SELECTION`, `AWAITING_CANDIDATE_SELECTION`, `INTERRUPTED`, `AWAITING_CONFIRMATION` | `NON_SCHEDULING` (**PASS**, `[Executed test]`) |
| `¿Cuál es la política de cancelación?`                                                        | `AWAITING_CONFIRMATION`                                                                                                  | `NON_SCHEDULING` (**PASS**, `[Executed test]`) |
| `Sí, confirmo la reserva.` / `No, no quiero reservar.`                                        | `AWAITING_CONFIRMATION`                                                                                                  | `SCHEDULING` (**PASS**, `[Executed test]`)     |
| `¿Puedo cambiar mi cita?`                                                                     | `AWAITING_CONFIRMATION`, no workflow                                                                                     | `AMBIGUOUS` (**PASS**, `[Executed test]`)      |
| `Quiero cambiar el horario.` / `El martes a las 10:00`                                        | `AWAITING_CONFIRMATION` / `NEEDS_CLARIFICATION`                                                                          | `SCHEDULING` (**PASS**, `[Executed test]`)     |

---

## 6. Confirmation-Phase Verification

- Explicit confirmation (`Sí, confirmo la reserva.`) routes via `ACTIVE_WORKFLOW`; explicit rejection (`No, no quiero reservar.`) routes to `SCHEDULING` (`ACTIVE_WORKFLOW` or `INTENT_EXTRACTOR`); policy questions route to `NON_SCHEDULING`; `"¿Puedo cambiar mi cita?"` remains `AMBIGUOUS`.

---

## 7. Checkpoint Continuity and Isolation Evidence

- `r2-4-multiturn-continuity-routing.integration.spec.ts` (`[Executed test]`):
  - Uses `InMemoryLangGraphCheckpointerAdapter` + LangGraph `BaseCheckpointSaver` (`getCheckpointer().getTuple(...)`) to verify that `checkpoint.id` and `checkpoint.channel_values` remain **identical** across two informational interruptions (with incidental `serviceType` and misclassified `CANCEL_APPOINTMENT`) and a simulated RAG failure, followed by clean scheduling resume to `PROPOSAL_CONFIRMATION`.
  - _(Note: `r2-4` tests `InMemoryLangGraphCheckpointerAdapter`; live PostgreSQL `PostgresLangGraphCheckpointerAdapter` + Ollama browser verification is scheduled for `R5.6`.)_
  - Tenant and actor isolation (`r2-4` `L726`) passed (`[Executed test]`).

---

## 8. Structured-Action and Mutation-Safety Findings

- `r1-2-structured-action-dispatch.integration.spec.ts` and `r2-5-acceptance-matrix.integration.spec.ts` (`[Executed test]`) confirm `SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, and `REJECT_OPERATION` retain precedence and operation-bound safety; R5.1 and R5.2 protections remain intact.

---

## 9. Exact Commands and Independent Validation Results

| Command                                                                                                                                                                                                                                                                                          | Result                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `pnpm nx test api --testFile="r2-2-nl-intent-routing\|r2-4-multiturn-continuity-routing\|r2-3-rag-pipeline-routing\|r2-5-acceptance-matrix\|r1-2-structured-action-dispatch\|scheduling-entity-normalizer.service.spec.ts\|scheduling-availability-conversation.workflow.spec.ts" --no-coverage` | **PASS** (`7/7` suites, `95/95` tests, `0` failed, `0` skipped, `27.024 s`, `SUITE_A_EXIT=0`) |
| `pnpm nx test api --testFile="scheduling-clarification.graph.spec.ts" --no-coverage`                                                                                                                                                                                                             | **FAIL (Pre-existing DI)** (`1/1` suite, `4/4` failed, `6.581 s`, `GRAPH_SPEC_EXIT=1`)        |
| `pnpm tsc --noEmit -p tsconfig.base.json`                                                                                                                                                                                                                                                        | **PASS** (`TSC_EXIT=0`)                                                                       |
| `pnpm nx lint api`                                                                                                                                                                                                                                                                               | **PASS** (`LINT_EXIT=0`, `0` errors, `12` pre-existing warnings)                              |

---

## 10. Feature-Flag and Data-Safety Confirmation

- `.env` and `apps/api/src/ai/config/ai.config.ts:146` keep `AI_LANGGRAPH_ENABLED=false`.
- `kinergy_dev`: `appointments_count = 28`, `booking_ops_count = 0`, `appt_1794326167014_b54pvhh` untouched (`RESCHEDULED`, `version = 2`).

---

## 11. Defects, Limitations, and Remediation Recommendations

- No defects found in `R5.3.1`.
- Remaining limitations: live Ollama + PostgreSQL checkpointer + browser verification deferred to `R5.6`; pre-existing `scheduling-clarification.graph.spec.ts` `PrismaService` DI debt remains separate.

---

## 12. Acceptance & Authorization Decision

**`PASS`** — **`R5.3` is ACCEPTED. `R5.4` (Visible Terminal Failure Presentation) is AUTHORIZED to begin.** Stopped here without starting `R5.4`.
