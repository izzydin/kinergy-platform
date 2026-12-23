# DEMO-04.2.1-R1.1 — Scheduling Informational Fallback Implementation Report

**Document ID:** `DEMO-04-2-1-R1-1-routing-correction-report`  
**Date:** 2026-12-22  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged in `.env` and `ai.config.ts`)  
**Baseline:** [DEMO-04-2-1-R1-0-routing-remediation-design-audit.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R1-0-routing-remediation-design-audit.md)

---

## 1. Root Cause Addressed

During DEMO-04.2.1, two ordinary informational questions failed with `ROUTING_CLASSIFICATION_FAILED` when `AI_LANGGRAPH_ENABLED=true` was active on the demo API process:

1. `"¿Qué debo llevar y a qué hora debo llegar para mi primera sesión de kinesiología?"`
2. `"¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?"`

When `SchedulingIntentExtractorService.extract()` failed/timed out, `SchedulingRoutingClassifierService.classifyTurn()` only fell back to `NON_SCHEDULING` when `CLINICAL_INFO_QUESTION_PATTERN` matched and `SCHEDULING_KEYWORD_PATTERN` did not match—failing on both first-session preparation phrasing and policy questions containing `"cancelar"` / `"cita"`.

---

## 2. Implementation Decisions & Files Changed

Strictly scoped to 2 code/test files:

1. [scheduling-routing-classifier.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts):
   - Added `INFORMATIONAL_POLICY_OR_PREP_PATTERN` covering first-session preparation, what to bring, arrival time, cancellation/rescheduling policies, advance notice, and service info (accent-normalized via `this.confirmationRecognizer.normalize()`).
   - Added `EXPLICIT_MUTATION_INTENT_PATTERN` matching first-person/imperative booking, rescheduling, cancellation, and availability queries (with negative lookbehind `(?<!como\s)puedo` so `"¿Cómo puedo reprogramar una cita?"` is not misclassified as a mutation).
   - Added deterministic helper `isDeterministicInformationalFallback(normalizedInput)` used in the `!input.hasActiveWorkflow` `catch` branch, returning `category: 'NON_SCHEDULING', source: 'EXTRACTOR_FALLBACK'` **only** when informational evidence is present and no explicit mutation intent is detected.
   - Extended `hasClinicalInfoSignal` in `mapExtractionToRouting()` (`intent === 'UNKNOWN'` branch) while **preserving** all successful scheduling classifications (`intent !== 'UNKNOWN'`), active-workflow behavior, and `STRUCTURED_ACTION` precedence.
2. [r2-2-nl-intent-routing.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/r2-2-nl-intent-routing.spec.ts):
   - Added 16 new regression test assertions covering Groups A–G (successful extraction, `EXTRACTION_TIMEOUT` & `EXTRACTION_SCHEMA_VALIDATION_FAILED` fallback for accented/unaccented Scenario 1 & 2 and policy inquiries, mutation protection, ambiguous request protection, active-workflow protection, and valid scheduling preservation).

---

## 3. Preserved Safeguards

- `RAGTurnPipelineAdapter` `STRUCTURED_ACTION` precedence (`SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, `REJECT_OPERATION`) is **unchanged**.
- `hasActiveWorkflow === true` routing, `SchedulingConfirmationRecognizer`, `SchedulingClarificationGraph`, mutation tools, idempotency, and `AI_LANGGRAPH_ENABLED=false` defaults are **unchanged**.
- Frontend polling (`use-generation-lifecycle.ts`) and `GetMessageHistoryUseCase` were **not** modified (out of scope for R1.1; tracked for R1.2).

---

## 4. Validation Commands & Observed Results

1. **Focused Classifier & R2 Routing Suites:**
   - Command: `pnpm nx test api --testFile="r2-2-nl-intent-routing|r2-3-rag-pipeline-routing|r2-4-multiturn-continuity-routing"`
   - Result: **`3/3` suites passed (`29/29` tests, `0` failed, `0` skipped)** in `24.015 s`.
2. **API Lint & Workspace Typecheck:**
   - Commands: `pnpm nx lint api` and `pnpm tsc --noEmit -p tsconfig.base.json`
   - Result: `LINT_EXIT=0` (`0` errors, `12` pre-existing warnings in unrelated files) and `TSC_EXIT=0` (`0` errors).

---

## 5. Remaining Limitations

- Frontend `FAILED`-turn polling visibility (`use-generation-lifecycle.ts` + `GetMessageHistoryUseCase`) and `qwen3:4b` `<think>` token budget behavior on `/api/generate` remain outside R1.1 scope.
- Live browser re-test of DEMO-04.2.1 awaits rebuilding/restarting the demo API process and R1.2 review.
