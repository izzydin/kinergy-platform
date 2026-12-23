# DEMO-04.2.1-R1.2 — Scheduling Routing Correction Acceptance Report

**Document ID:** `DEMO-04-2-1-R1-2-routing-correction-acceptance-report`  
**Date:** 2026-12-22  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged in `.env` and `ai.config.ts`)  
**Final Acceptance Decision:** **`ACCEPTED`**

---

## 1. Verification Scope

Independent verification of DEMO-04.2.1-R1.1 against [DEMO-04-2-1-R1-0-routing-remediation-design-audit.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R1-0-routing-remediation-design-audit.md), [DEMO-04-2-1-R1-1-routing-correction-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R1-1-routing-correction-report.md), the actual `git diff`, [scheduling-routing-classifier.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts), [r2-2-nl-intent-routing.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/r2-2-nl-intent-routing.spec.ts), and [rag-turn-pipeline.adapter.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts). No implementation changes were made during verification.

---

## 2. Unit & Integration Test Results

Executed `pnpm nx test api --testFile="r2-2-nl-intent-routing|r2-3-rag-pipeline-routing|r2-4-multiturn-continuity-routing|r2-5-acceptance-matrix|r1-2-structured-action-dispatch"`:

- **`5/5` test suites passed (`34/34` tests, `0` failed, `0` skipped)** in `16.542 s`:
  - `r2-2-nl-intent-routing.spec.ts` (`PASS`)
  - `r2-3-rag-pipeline-routing.integration.spec.ts` (`PASS`)
  - `r2-4-multiturn-continuity-routing.integration.spec.ts` (`PASS`)
  - `r2-5-acceptance-matrix.integration.spec.ts` (`PASS`)
  - `r1-2-structured-action-dispatch.integration.spec.ts` (`PASS`)
- Previously observed post-final-edit checks (`DEMO-04.2.1-R1.1`): `pnpm nx lint api` (`LINT_EXIT=0`, `0` errors) and `pnpm tsc --noEmit -p tsconfig.base.json` (`TSC_EXIT=0`, `0` errors).

---

## 3. Informational Routing Results

Verified in `r2-2-nl-intent-routing.spec.ts`:

- **Both Original Demo Prompts (`NON_SCHEDULING` on both successful extraction and `EXTRACTION_TIMEOUT` / `EXTRACTION_SCHEMA_VALIDATION_FAILED`):**
  - `"¿Qué debo llevar y a qué hora debo llegar para mi primera sesión de kinesiología?"` (accented & unaccented) → `NON_SCHEDULING` (`EXTRACTOR_FALLBACK` on failure).
  - `"¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?"` (accented & unaccented) → `NON_SCHEDULING` (`EXTRACTOR_FALLBACK` on failure).
- **Policy & Preparation Variations:** `"¿Cuál es la política de cancelación?"`, `"¿Cómo puedo reprogramar una cita?"` → `NON_SCHEDULING` (`EXTRACTOR_FALLBACK`).

---

## 4. Scheduling Mutation & Ambiguous Request Protection

Verified in `r2-2-nl-intent-routing.spec.ts`:

- **Explicit Mutations on Extractor Failure (`EXTRACTION_TIMEOUT`):** `"Quiero cancelar mi cita de mañana"`, `"Cancela mi próxima sesión"`, `"Necesito cambiar mi cita al viernes"`, `"Quiero agendar una evaluación para mañana"` → `category: 'UNKNOWN'`, `source: 'EXTRACTOR_FALLBACK'`, `errorCode: 'EXTRACTION_TIMEOUT'` (never routed to RAG).
- **Ambiguous Requests on Extractor Failure:** `"¿Puedo cambiar mi cita?"`, `"Tengo un problema con mi reserva"` → `category: 'UNKNOWN'`, `errorCode: 'EXTRACTION_TIMEOUT'` (fail closed).
- **Successful Extraction Precedence:** Valid `CANCEL_APPOINTMENT` extraction preserves `SCHEDULING` (`INTENT_EXTRACTOR`).

---

## 5. Active-Workflow Regression Results

Verified in `r2-2-nl-intent-routing.spec.ts` and `r2-4-multiturn-continuity-routing.integration.spec.ts`:

- `hasActiveWorkflow: true` with `activePhase: 'AWAITING_CONFIRMATION'` (`"Sí, confirmo la reserva"`) → `SCHEDULING` (`ACTIVE_WORKFLOW`) deterministically without calling extractor.
- `hasActiveWorkflow: true` with extractor timeout on `"El martes a las 10:00"` (`NEEDS_CLARIFICATION`) and policy-like follow-up (`AWAITING_CONFIRMATION`) → `SCHEDULING` (`ACTIVE_WORKFLOW`); the `!input.hasActiveWorkflow` guard prevents the new informational fallback from bypassing active scheduling workflows.

---

## 6. Integration Contract Results (`RAGTurnPipelineAdapter.executeTurn`)

Verified by code inspection (`apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts:44-160`) and `r2-3` / `r2-4` / `r2-5` / `r1-2` integration suites:

- `STRUCTURED_ACTION` (`metadata.schedulingAction`) retains top precedence (`lines 51-71`).
- `inspectActiveWorkflow()` continues to execute before NL routing classification (`line 78`).
- `NON_SCHEDULING` reaches `ragOrchestrator.execute()` (`AI-08` RAG).
- Classification errors (`classification.errorCode`) fail closed with `ROUTING_CLASSIFICATION_FAILED` without silent RAG fallback (`lines 118-137`).

---

## 7. Runtime Configuration Verification

- `.env`: Unchanged.
- `apps/api/src/ai/config/ai.config.ts`: `langgraphEnabled: false` (`line 146`) unchanged.
- No production or shared environment configuration modified.

---

## 8. Architecture & Code Review Findings

- **Diff Scope:** Restricted to `scheduling-routing-classifier.service.ts` and `r2-2-nl-intent-routing.spec.ts`.
- **Regex & Boundary Review:** `EXPLICIT_MUTATION_INTENT_PATTERN` runs **before** `INFORMATIONAL_POLICY_OR_PREP_PATTERN` in `isDeterministicInformationalFallback()`, preventing policy/mutation overlap; `(?<!como\s)puedo` cleanly distinguishes `"¿Cómo puedo reprogramar una cita?"` from `"¿Puedo cambiar mi cita?"`. Zero new dependencies, zero duplicate logic, DDD/application boundaries preserved.

---

## 9. Remaining Limitations (Outside R1 Scope)

- Frontend `FAILED`-turn polling visibility (`use-generation-lifecycle.ts` + `GetMessageHistoryUseCase`) and `qwen3:4b` `<think>` token budget on `/api/generate` remain separate tasks outside R1.

---

## 10. Final Acceptance Decision

**`ACCEPTED`** — All R1 verification criteria pass with `5/5` test suites (`34/34` tests) green. Stopping here as instructed without proceeding to R2 or live browser rehearsal.
