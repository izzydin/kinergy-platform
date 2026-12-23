# DEMO-04.2.1-R5.1 — Informational vs Scheduling Classification Remediation Report

**Date:** 2026-12-22
**Task:** `DEMO-04.2.1-R5.1.0 — Informational vs Scheduling Classification Remediation`
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** `false` (unchanged in `.env` and `ai.config.ts`)
**Explicit Decision:** **`IMPLEMENTED`**

---

## 1. Initial Source Inspection and Differences from R5.0

Inspected `apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts`, `apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts`, `apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts`, `apps/api/src/ai/agent/__tests__/r2-2-nl-intent-routing.spec.ts`, and `apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts`:

- Confirmed R5.0's finding that `isDeterministicInformationalFallback()` ran only in `catch` (`L131`) and never inside `mapExtractionToRouting()` when `extractor.extract()` succeeded.
- Identified two additional gaps during R5.1 inspection:
  1. `INFORMATIONAL_POLICY_OR_PREP_PATTERN` did not yet match `"¿Cuál es el plazo para cancelar una cita?"` (`plazo (?:minimo )?para (?:cancelar|reprogramar)`).
  2. When `intent === 'UNKNOWN'` in `mapExtractionToRouting()`, an explicit mutation (`EXPLICIT_MUTATION_INTENT_PATTERN`) could fall through to `NON_SCHEDULING` (RAG) if `status` was `'UNSUPPORTED'`/`'COMPLETE'`.

---

## 2. Root Cause Confirmed

`SchedulingRoutingClassifierService.mapExtractionToRouting()` trusted `extractor.extract()` unconditionally when `intent !== 'UNKNOWN'`, so when `qwen3:4b` misclassified `"¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?"` as `CANCEL_APPOINTMENT` (`source: 'INTENT_EXTRACTOR'`), the deterministic informational fallback was bypassed.

---

## 3. Files Changed

1. [scheduling-routing-classifier.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts):
   - Extended `INFORMATIONAL_POLICY_OR_PREP_PATTERN` with `plazo (?:minimo )?para (?:cancelar|reprogramar)`.
   - Applied `this.isDeterministicInformationalFallback(normalized)` at the start of the no-active-workflow branch in `mapExtractionToRouting()` before checking `intent !== 'UNKNOWN'`.
   - Added an `EXPLICIT_MUTATION_INTENT_PATTERN` guard in the `intent === 'UNKNOWN'` branch so explicit mutations never fall through to `NON_SCHEDULING` (RAG).
2. [r2-2-nl-intent-routing.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/r2-2-nl-intent-routing.spec.ts):
   - Added the `DEMO-04.2.1-R5.1 — Informational vs Scheduling Classification Precedence` suite (`8` new test cases covering all 10 required scenarios).

_(Zero changes to `.env`, `ai.config.ts`, `RAGTurnPipelineAdapter`, DB schemas, or appointments.)_

---

## 4. Implemented Routing Precedence

In `SchedulingRoutingClassifierService`:

1. Empty input → `UNKNOWN`.
2. `hasActiveWorkflow && activePhase === 'AWAITING_CONFIRMATION'` with deterministic confirm/reject → `SCHEDULING` (`ACTIVE_WORKFLOW`).
3. `hasActiveWorkflow` (non-`AWAITING_CONFIRMATION` or non-confirm/reject) → existing R5.0-audited active-workflow logic (to be refined for unrelated informational interruptions in `R5.3`).
4. `!hasActiveWorkflow`:
   - `isDeterministicInformationalFallback(normalized)` (`!EXPLICIT_MUTATION_INTENT_PATTERN` AND (`INFORMATIONAL_POLICY_OR_PREP_PATTERN` OR (`CLINICAL_INFO_QUESTION_PATTERN && !SCHEDULING_KEYWORD_PATTERN`))) → `NON_SCHEDULING` (`EXTRACTOR_FALLBACK`), even if `extractor` returned `CANCEL_APPOINTMENT`.
   - `intent !== 'UNKNOWN'` → `SCHEDULING` or `AMBIGUOUS` (preserving explicit mutations & `"¿Puedo cambiar mi cita?"`).
   - `intent === 'UNKNOWN'` with `EXPLICIT_MUTATION_INTENT_PATTERN` → `AMBIGUOUS` (`needsClarification: true`, never RAG).
5. Extraction `catch` → `isDeterministicInformationalFallback` (`!hasActiveWorkflow`) → `NON_SCHEDULING`, else active-workflow or fail closed (`errorCode`).

---

## 5. Before-and-After Routing Traces

- **Before (`R4.1`):** `"¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?"` → `extractor` returns `CANCEL_APPOINTMENT` → `mapExtractionToRouting` returns `SCHEDULING` (`INTENT_EXTRACTOR`) → `langgraph-scheduling`.
- **After (`R5.1`):** `"¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?"` → `extractor` returns `CANCEL_APPOINTMENT` → `isDeterministicInformationalFallback` matches (`!EXPLICIT_MUTATION_INTENT_PATTERN` & `INFORMATIONAL_POLICY_OR_PREP_PATTERN`) → `NON_SCHEDULING` (`EXTRACTOR_FALLBACK`) → `RAGOrchestratorService`.

---

## 6. Regression Test Matrix & Actual Results

All 10 required R5.1 cases are covered and passing in `r2-2-nl-intent-routing.spec.ts`:

1. Cancellation-policy question (`CANCEL_APPOINTMENT` mock) → `NON_SCHEDULING` (`PASS`).
2. Explicit cancellation (`"Quiero cancelar mi cita."`) → `SCHEDULING` (`PASS`).
3. How-to-cancel (`"¿Cómo puedo cancelar una cita?"`) → `NON_SCHEDULING` (`PASS`).
4. Cancellation-deadline (`"¿Cuál es el plazo para cancelar una cita?"`) → `NON_SCHEDULING` (`PASS`).
5. Explicit confirmation (`"Sí, confirmo la cancelación"`, `AWAITING_CONFIRMATION`) → `SCHEDULING` (`ACTIVE_WORKFLOW`, `PASS`).
6. Explicit rejection (`"No, cancelar operación"`, `AWAITING_CONFIRMATION`) → `SCHEDULING` (`ACTIVE_WORKFLOW`, `PASS`).
7. Ambiguous (`"¿Puedo cambiar mi cita?"`) → `AMBIGUOUS` (`needsClarification: true`, `PASS`).
8. Conflicting successful `CANCEL_APPOINTMENT` on policy questions → `NON_SCHEDULING` (`PASS`).
9. Conflicting `UNKNOWN/UNSUPPORTED` on `"Quiero cancelar mi cita."` → `AMBIGUOUS` (not RAG, `PASS`).
10. Extraction failure (`EXTRACTION_SCHEMA_VALIDATION_FAILED` / `EXTRACTION_TIMEOUT`) → `NON_SCHEDULING` for policy/deadline, fail-closed `UNKNOWN` + `errorCode` for mutation/ambiguous (`PASS`).

---

## 7. Commands Executed and Results

| Command                                                                                                                                                                                     | Result                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `pnpm nx test api --testFile="r2-2-nl-intent-routing\|r2-3-rag-pipeline-routing\|r2-4-multiturn-continuity-routing\|r2-5-acceptance-matrix\|r1-2-structured-action-dispatch" --no-coverage` | **PASS** (`5/5` suites, `42/42` tests, `19.737 s`, `TEST_EXIT=0`) |
| `pnpm tsc --noEmit -p tsconfig.base.json`                                                                                                                                                   | **PASS** (`TSC_EXIT=0`)                                           |
| `pnpm nx lint api`                                                                                                                                                                          | **PASS** (`LINT_EXIT=0`, `0` errors, `12` pre-existing warnings)  |

---

## 8. Architectural and Security Impact

- Preserves DDD/hexagonal boundaries (single classification decision point in `SchedulingRoutingClassifierService`, zero rules duplicated in `RAGTurnPipelineAdapter`).
- Preserves `.env`, `ai.config.ts` (`AI_LANGGRAPH_ENABLED=false`), `appt_1794326167014_b54pvhh`, and all DB/authorization/idempotency invariants.

---

## 9. Remaining Limitations

- Active-workflow informational interruption (`Defect 3` in `NEEDS_CLARIFICATION`), availability entity extraction (`Defect 2`), and frontend visible error banner (`Defect 4`) are scoped to `R5.2`, `R5.3`, and `R5.4` respectively and were not modified in `R5.1`.

---

## 10. Explicit Decision

**`IMPLEMENTED`**
