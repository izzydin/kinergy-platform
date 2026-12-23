# DEMO-04.2.1-R5.3.1 — Active-Workflow Interruption Routing Implementation Report

**Date:** 2026-12-22
**Task:** `DEMO-04.2.1-R5.3.1 — Active-Workflow Interruption Routing Implementation & Regression Tests`
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** `false` (unchanged in `.env` and `ai.config.ts`)
**Explicit Decision:** **`IMPLEMENTED`**

---

## 1. Explicit Decision

**`IMPLEMENTED`**

---

## 2. Initial Audit Findings

Per [DEMO-04-2-1-R5-3-0-active-workflow-routing-architecture-audit.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R5-3-0-active-workflow-routing-architecture-audit.md):

- In `SchedulingRoutingClassifierService.mapExtractionToRouting()`, when `hasActiveWorkflow === true`, `intent !== 'UNKNOWN'` returned `SCHEDULING` before checking deterministic informational evidence, and `NON_SCHEDULING` was gated on `!hasSchedulingSignal` (allowing incidental `serviceType` entities to hijack `"¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?"`).
- In `classifyTurn()`'s `catch` fallback, active-workflow timeouts checked only `CLINICAL_INFO_QUESTION_PATTERN`, omitting `INFORMATIONAL_POLICY_OR_PREP_PATTERN`.

---

## 3. Exact Routing Logic Changes

Updated [scheduling-routing-classifier.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts):

1. Added `shouldRouteInformationalDuringActiveWorkflow(normalizedInput, activePhase)` reusing `isDeterministicInformationalFallback(normalizedInput)` while protecting explicit `CONFIRM_*` / `REJECT` phrases when `activePhase === 'AWAITING_CONFIRMATION'`.
2. In `mapExtractionToRouting()` (`if (input.hasActiveWorkflow)`):
   - Evaluated `shouldRouteInformationalDuringActiveWorkflow()` **first** (before `intent !== 'UNKNOWN'` and `hasSchedulingSignal`), returning `NON_SCHEDULING` (`EXTRACTOR_FALLBACK`).
   - Added fail-closed `AMBIGUOUS` guards for unclear `AMBIGUOUS` extractions and `EXPLICIT_MUTATION_INTENT_PATTERN` when `intent === 'UNKNOWN'`.
3. In `classifyTurn()`'s `catch` fallback:
   - Evaluated `isDeterministicInformationalFallback(normalizedInput)` across both `!hasActiveWorkflow` and `hasActiveWorkflow` so extraction timeouts on informational/policy questions route to `NON_SCHEDULING` rather than `ACTIVE_WORKFLOW`.
4. Updated the R1.1 policy-question `AWAITING_CONFIRMATION` expectation in `r2-2-nl-intent-routing.spec.ts` (`L472-479`) to match R5.3.1's updated requirement that clear informational policy questions route to `NON_SCHEDULING` even during `AWAITING_CONFIRMATION`.

---

## 4. Final Precedence & Confirmation-Phase Behavior

1. Explicit `STRUCTURED_ACTION` (`RAGTurnPipelineAdapter`, before classifier).
2. Explicit NL confirmation/rejection in `AWAITING_CONFIRMATION` (`SchedulingConfirmationRecognizer` → `SCHEDULING`, `ACTIVE_WORKFLOW`).
3. Deterministic informational requests (`shouldRouteInformationalDuringActiveWorkflow` / `isDeterministicInformationalFallback`) → `NON_SCHEDULING` (`EXTRACTOR_FALLBACK`), even during `AWAITING_CONFIRMATION` or with incidental `serviceType` / misclassified `CANCEL_APPOINTMENT`.
4. Clear scheduling continuations / extractions → `SCHEDULING`.
5. Ambiguous explicit mutations (`"¿Puedo cambiar mi cita?"`) → `AMBIGUOUS` (`needsClarification: true`, fail-closed).
6. Remaining active-workflow follow-ups (`"El martes a las 10:00"`) → `SCHEDULING` (`ACTIVE_WORKFLOW`).

---

## 5. Before-and-After Routing Examples

| Message                                                                                                                                                  | Workflow Phase                                  | Before                                                | After                                         |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------- | --------------------------------------------- |
| `¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?` (with `serviceType: kinesiología` or `CANCEL_APPOINTMENT`) | `NEEDS_CLARIFICATION`                           | `SCHEDULING` (`ACTIVE_WORKFLOW` / `INTENT_EXTRACTOR`) | `NON_SCHEDULING` (`EXTRACTOR_FALLBACK`) → RAG |
| `¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?`                                                                   | `AWAITING_CONFIRMATION` / `NEEDS_CLARIFICATION` | `SCHEDULING`                                          | `NON_SCHEDULING` (`EXTRACTOR_FALLBACK`) → RAG |
| `Sí, confirmo la reserva.` / `No, no quiero reservar.`                                                                                                   | `AWAITING_CONFIRMATION`                         | `SCHEDULING`                                          | `SCHEDULING` (preserved)                      |
| `¿Puedo cambiar mi cita?`                                                                                                                                | `AWAITING_CONFIRMATION`                         | `AMBIGUOUS`                                           | `AMBIGUOUS` (preserved)                       |

---

## 6. Regression Test Matrix & Actual Outcomes

Added and executed in [r2-2-nl-intent-routing.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/r2-2-nl-intent-routing.spec.ts) and [r2-4-multiturn-continuity-routing.integration.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/r2-4-multiturn-continuity-routing.integration.spec.ts) (`[Executed test]`):

- **5.1–5.3:** Informational gym-vs-kinesiology & cancellation-policy questions during `NEEDS_CLARIFICATION`, `AWAITING_SLOT_SELECTION`, `AWAITING_CANDIDATE_SELECTION`, and `INTERRUPTED` (with `UNKNOWN`, `CANCEL_APPOINTMENT`, `CREATE_APPOINTMENT`, incidental `serviceType`, and extraction timeouts) → `NON_SCHEDULING` (`PASS`).
- **5.4:** `AWAITING_CONFIRMATION` matrix (`Sí, confirmo la reserva.`, `No, no quiero reservar.`, policy questions, `¿Puedo cambiar mi cita?`, `Quiero cambiar el horario.`) → `PASS`.
- **5.5:** Genuine continuations + `SELECT_CANDIDATE` / `SELECT_SLOT` (`r2-4`, `r1-2`) → `PASS`.
- **5.6–5.7:** Repeated informational interruptions (including incidental `serviceType`, misclassified `CANCEL_APPOINTMENT`, and simulated RAG failure) verified via `checkpointer.getCheckpointer().getTuple(...)` before & after interruptions (`checkpoint.id` and `channel_values` identical), followed by clean scheduling resume → `PROPOSAL_CONFIRMATION` (`PASS`).

---

## 7. Structured-Action & Security Invariant Assessment

- `STRUCTURED_ACTION` dispatch, operation-bound confirmation, tenant/actor isolation (`r2-4` `L726`), `R5.1` precedence, and `R5.2` identity-normalization protections remain intact (`[Executed test]` + `[Direct source inspection]`).

---

## 8. Exact Test, Typecheck, and Lint Results

| Command                                                                                                                                                                                                                                                                                          | Result                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `pnpm nx test api --testFile="r2-2-nl-intent-routing\|r2-4-multiturn-continuity-routing\|r2-3-rag-pipeline-routing\|r2-5-acceptance-matrix\|r1-2-structured-action-dispatch\|scheduling-entity-normalizer.service.spec.ts\|scheduling-availability-conversation.workflow.spec.ts" --no-coverage` | **PASS** (`7/7` suites, `95/95` tests, `0` failed, `0` skipped, `27.024 s`, `TEST_EXIT=0`) `[Executed test]` |
| `pnpm tsc --noEmit -p tsconfig.base.json`                                                                                                                                                                                                                                                        | **PASS** (`TSC_EXIT=0`) `[Executed test]`                                                                    |
| `pnpm nx lint api`                                                                                                                                                                                                                                                                               | **PASS** (`LINT_EXIT=0`, `0` errors, `12` pre-existing warnings) `[Executed test]`                           |

_(Pre-existing `scheduling-clarification.graph.spec.ts` Nest DI issue documented in R5.2.3 was not modified.)_

---

## 9. Feature-Flag and Data-Safety Confirmation

- `.env` and `apps/api/src/ai/config/ai.config.ts:146` retain `AI_LANGGRAPH_ENABLED=false`; zero live appointments or `appt_1794326167014_b54pvhh` modified.

---

## 10. Remaining Limitations & Recommendation for `R5.3.2`

- Live Ollama + browser execution of `R5.3.1` is `[Not verified]` here and scheduled for `R5.6`.
- **Recommendation:** Ready for independent verification in **`R5.3.2`**. Stopped here without starting `R5.3.2` or `R5.4`.
