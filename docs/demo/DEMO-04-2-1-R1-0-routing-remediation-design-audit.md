# DEMO-04.2.1-R1.0 — Scheduling Routing Contract & Remediation Design Audit

**Document ID:** `DEMO-04-2-1-R1-0-routing-remediation-design-audit`  
**Date:** 2026-12-22  
**Audit Type:** Read-Only Architectural & Routing Contract Audit (Zero code/test/config mutations; awaiting review before implementation)  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** in `.env` and `ai.config.ts`

---

## 1. Current Routing Architecture

Verified in [rag-turn-pipeline.adapter.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts), [scheduling-routing-classifier.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts), [scheduling-intent-extractor.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts), and [scheduling-routing.contract.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-routing.contract.ts):

1. **Structured Actions (`metadata.schedulingAction`):** `RAGTurnPipelineAdapter.executeTurn()` (`lines 46-61`) bypasses `SchedulingRoutingClassifierService` completely and dispatches directly to `SchedulingTurnRouterService.executeSchedulingTurn()` (requires canary/flag eligibility; fails closed with `SCHEDULING_UNAVAILABLE`).
2. **Natural-Language Turns (when `isCanaryEligible === true`):**
   - `RAGTurnPipelineAdapter` calls `schedulingTurnRouter.inspectActiveWorkflow(command)` → `{ hasActiveWorkflow, activePhase }`.
   - Calls `schedulingRoutingClassifier.classifyTurn({ currentMessage, recentContext, hasActiveWorkflow, activePhase, ... })` → `SchedulingRoutingClassificationResult` (`category: 'SCHEDULING' | 'NON_SCHEDULING' | 'AMBIGUOUS' | 'UNKNOWN'`).
   - Consumes `classification`:
     - `classification.errorCode` present → returns `FAILED` (`errorCode: 'ROUTING_CLASSIFICATION_FAILED'`). `RAGOrchestratorService` is **never** called.
     - `category === 'SCHEDULING'` → `schedulingTurnRouter.executeSchedulingTurn(command, { preExtractedOutcome })`.
     - `category === 'AMBIGUOUS'` → returns clarification prompt without RAG or LangGraph mutation.
     - `category === 'NON_SCHEDULING'` → falls through to `ragOrchestrator.execute()` (AI-08 RAG).
3. **`SchedulingRoutingClassifierService.classifyTurn()` Execution Path:**
   - Step 1 (`lines 75-97`): If `hasActiveWorkflow && activePhase === 'AWAITING_CONFIRMATION'`, `SchedulingConfirmationRecognizer.recognize()` deterministically routes confirmation/rejection phrases to `SCHEDULING` without calling the LLM.
   - Step 2 (`lines 114-121`): Calls `this.extractor.extract(...)` (`SchedulingIntentExtractorService`, `MAX_EXTRACTION_ATTEMPTS = 2`, `20,000 ms` `generationTimeoutMs` per Ollama `/api/chat` call).
   - Step 3 (`lines 122-171`, `catch` block on extractor failure/timeout):
     - If `!input.hasActiveWorkflow && CLINICAL_INFO_QUESTION_PATTERN.test(normalizedInput) && !SCHEDULING_KEYWORD_PATTERN.test(normalizedInput)` → returns `NON_SCHEDULING`.
     - Else if `input.hasActiveWorkflow && activePhase in ACTIVE_FOLLOWUP_PHASES && !CLINICAL_INFO_QUESTION_PATTERN.test(normalizedInput)` → returns `SCHEDULING` (`source: 'ACTIVE_WORKFLOW'`).
     - Otherwise → returns `category: 'UNKNOWN'`, `errorCode: code` (`EXTRACTION_TIMEOUT`, `EXTRACTION_SCHEMA_VALIDATION_FAILED`, etc.).
   - Step 4 (`lines 173, 180-314`, `mapExtractionToRouting()`): Maps successful extraction (`intent`, `isClear`, `entities`, `hasActiveWorkflow`, `activePhase`, `COMPOUND_CLINICAL_QUESTION_PATTERN`, `CLINICAL_INFO_QUESTION_PATTERN`) to `SCHEDULING`, `NON_SCHEDULING`, or `AMBIGUOUS`.

---

## 2. Root Cause Confirmation & Discrepancies Found

- **Confirmed Root Cause:** Both Scenario 1 (`"¿Qué debo llevar y a qué hora debo llegar para mi primera sesión de kinesiología?"`) and Scenario 2 (`"¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?"`) failed in `extractor.extract()` (`28.909 s` and `24.815 s`), and then hit the `catch` fallback in `SchedulingRoutingClassifierService`:
  1. **Scenario 1** did not match `CLINICAL_INFO_QUESTION_PATTERN` (`que debo llevar`, `a que hora debo llegar`, `primera sesion` are absent).
  2. **Scenario 2** both failed `CLINICAL_INFO_QUESTION_PATTERN` (`con cuanta anticipacion`, `para que no me descuenten` are absent) **and** matched `SCHEDULING_KEYWORD_PATTERN` because it contains `"cancelar"` and `"cita"`.
- **Additional Discrepancy Identified (LLM Misclassification Risk on Policy Questions):** Even when `extractor.extract()` succeeds, policy questions containing `"cancelar"` / `"cita"` / `"reprogramar"` (like Scenario 2) can be misclassified by `qwen3:4b` as `CANCEL_APPOINTMENT` / `RESCHEDULE_APPOINTMENT` (`intent !== 'UNKNOWN'`), which `mapExtractionToRouting()` would route to `SCHEDULING` instead of RAG.
- **Test File Path Discrepancy:** `apps/api/src/ai/agent/services/scheduling-routing-classifier.service.spec.ts` does not exist; the actual test file is [r2-2-nl-intent-routing.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/r2-2-nl-intent-routing.spec.ts) (alongside `r2-3-rag-pipeline-routing.integration.spec.ts` and `r2-4-multiturn-continuity-routing.integration.spec.ts`).

---

## 3. Existing Behavior & Missing Test Coverage (`r2-2-nl-intent-routing.spec.ts`)

`r2-2-nl-intent-routing.spec.ts` covers:

- Initial booking, availability, reschedule, cancel, colloquial, clinical RAG (`"¿Qué es una contractura muscular?"`), platform info, ambiguous, mixed intent, and prompt injection.
- Active-workflow follow-up and mid-workflow RAG interruption.
- **Missing Coverage:**
  - Informational preparation/policy questions containing scheduling vocabulary (`"¿Qué debo llevar y a qué hora debo llegar para mi primera sesión de kinesiología?"`, `"¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?"`, `"¿Cuál es la política de reprogramación?"`).
  - Extractor timeout (`EXTRACTION_TIMEOUT`) and schema validation failure (`EXTRACTION_SCHEMA_VALIDATION_FAILED`) on informational vs. mutating vs. ambiguous prompts when `!hasActiveWorkflow`.
  - Ensuring a mutating prompt (`"Cancela mi cita"`, `"Quiero agendar una cita"`) **never** falls back to `NON_SCHEDULING` on extractor failure.

---

## 4. Proposed Deterministic Fallback Decision Matrix

Define two clear, complementary patterns in `SchedulingRoutingClassifierService`:

1. **`INFORMATIONAL_QUERY_PATTERN`** (extends `CLINICAL_INFO_QUESTION_PATTERN` with preparation & policy phrasings): matches clinical/platform/preparation/policy questions (e.g., `que debo llevar`, `a que hora (debo )?llegar`, `con cuanta anticipacion`, `cuanto tiempo antes`, `politica de`, `reglas? de`, `penalizacion`, `para que no me descuenten`, `primera sesion`, `requisitos? para`, plus existing `que es`, `cuales son`, `como me preparo`, etc.).
2. **`EXPLICIT_MUTATION_INTENT_PATTERN`**: matches imperative or first-person scheduling action requests (e.g., `(quiero|necesito|deseo|puedo)? (agendar|reservar|sacar|programar|reprogramar|mover|cambiar|cancelar) (una|mi|la|el)? (cita|sesion|turno|reserva|evaluacion|hora)` or `(cancela|reprograma|agenda|reserva|cambia|mueve) (mi|la|una)? (cita|sesion|turno|reserva)` or explicit availability queries like `horarios? disponibles?`, `tienen disponibilidad`).

| Case | `hasActiveWorkflow` | Extractor Outcome                                                                   | Pattern Match                                                                                    | Resulting Category & Source                                                                       |
| ---- | :-----------------: | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| 1    |       `false`       | Succeeds (`NON_SCHEDULING` / `UNKNOWN`, clear)                                      | Any                                                                                              | `NON_SCHEDULING` (`INTENT_EXTRACTOR`)                                                             |
| 2    |       `false`       | Succeeds (`intent !== 'UNKNOWN'`)                                                   | `INFORMATIONAL_QUERY_PATTERN` && `!EXPLICIT_MUTATION_INTENT_PATTERN`                             | `NON_SCHEDULING` (`INTENT_EXTRACTOR`) _(prevents policy-question hijack)_                         |
| 3    |       `false`       | Succeeds (`intent !== 'UNKNOWN'`)                                                   | Not purely informational (or has mutation intent)                                                | `SCHEDULING` or `AMBIGUOUS` (`INTENT_EXTRACTOR`, existing logic)                                  |
| 4    |       `false`       | Throws (`EXTRACTION_TIMEOUT` / `EXTRACTION_SCHEMA_VALIDATION_FAILED` / recoverable) | `INFORMATIONAL_QUERY_PATTERN` && `!EXPLICIT_MUTATION_INTENT_PATTERN`                             | `NON_SCHEDULING` (`EXTRACTOR_FALLBACK`) → routes to RAG                                           |
| 5    |       `false`       | Throws (any extractor error)                                                        | `EXPLICIT_MUTATION_INTENT_PATTERN` or `SCHEDULING_KEYWORD_PATTERN` without informational pattern | `UNKNOWN` + `errorCode` → fails closed (`ROUTING_CLASSIFICATION_FAILED`), **never** routes to RAG |
| 6    |       `false`       | Throws (any extractor error)                                                        | Unclear / ambiguous (e.g., `"Tengo un problema con mi reserva"`)                                 | `UNKNOWN` + `errorCode` → fails closed                                                            |
| 7    |       `true`        | Succeeds or Throws                                                                  | Existing active-workflow rules preserved                                                         | `SCHEDULING` (`ACTIVE_WORKFLOW`) or mid-workflow `NON_SCHEDULING`                                 |

---

## 5. Active-Workflow Safeguards

- When `hasActiveWorkflow === true`, `SchedulingConfirmationRecognizer` (in `AWAITING_CONFIRMATION`), `ACTIVE_FOLLOWUP_PHASES`, and `hasSchedulingSignal` checks remain **unchanged**.
- Mid-workflow RAG interruption continues to require `hasClinicalInfoSignal && !hasSchedulingSignal` so active scheduling replies (e.g., dates, times, names, `"Sí, confirmo"`) are never hijacked by RAG.
- `STRUCTURED_ACTION` (`metadata.schedulingAction`) handling in `RAGTurnPipelineAdapter` remains **unchanged**.

---

## 6. Recommended Regression Test Matrix

Add to `r2-2-nl-intent-routing.spec.ts` (and verify `r2-3` / `r2-4`):

1. Scenario 1 (`"¿Qué debo llevar y a qué hora debo llegar para mi primera sesión de kinesiología?"`) with extractor throwing `EXTRACTION_TIMEOUT` → `NON_SCHEDULING`.
2. Scenario 2 (`"¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?"`) with: (a) extractor throwing `EXTRACTION_TIMEOUT` → `NON_SCHEDULING`; (b) extractor throwing `EXTRACTION_SCHEMA_VALIDATION_FAILED` → `NON_SCHEDULING`; (c) extractor returning `CANCEL_APPOINTMENT` → overridden to `NON_SCHEDULING`.
3. Policy question (`"¿Cuál es la política de reprogramación de citas?"`) with extractor timeout → `NON_SCHEDULING`.
4. Explicit mutation (`"Cancela mi cita de mañana"`, `"Quiero reprogramar mi cita"`, `"Quiero agendar una evaluación"`) with extractor timeout → `UNKNOWN` + `errorCode: 'EXTRACTION_TIMEOUT'` (fail closed, **no** RAG fallback).
5. Ambiguous (`"Tengo un problema con mi reserva"`) with extractor timeout → `UNKNOWN` + `errorCode` (fail closed).
6. Active workflow (`hasActiveWorkflow: true`, `activePhase: 'AWAITING_CONFIRMATION'`) with `"Sí, confirmo la reserva."` or `"El martes a las 10"` → `SCHEDULING` (preserved).

---

## 7. Exact Files Expected to Change (Minimal Boundary)

1. `apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts` — Refine informational/mutation patterns and fallback in `classifyTurn()` + `mapExtractionToRouting()`.
2. `apps/api/src/ai/agent/__tests__/r2-2-nl-intent-routing.spec.ts` — Add the Section 6 regression matrix.

_(Note: Frontend `use-generation-lifecycle.ts` `FAILED`-turn polling visibility from `DEMO-04-2-1-rag-empty-response-investigation.md` should be tracked as a separate narrowly scoped UI fix so backend routing remediation remains cleanly isolated.)_

---

## 8. Implementation Risks

- **False-Positive Informational Override:** Overly broad informational regex could misroute a genuine mutation request. Mitigated by requiring `!EXPLICIT_MUTATION_INTENT_PATTERN` alongside `INFORMATIONAL_QUERY_PATTERN` and testing negative mutation cases.
- **Zero Impact on RAG / Graph / DB:** No changes to `RAGOrchestratorService`, `SchedulingClarificationGraph`, Prisma schemas, or `AI_LANGGRAPH_ENABLED` defaults.

---

## 9. Acceptance Criteria

- Scenario 1 and Scenario 2 classify as `NON_SCHEDULING` both when extraction succeeds and when extraction times out or fails schema validation.
- Explicit mutation and ambiguous requests fail closed (`UNKNOWN` + `errorCode`) on extractor failure and never silently fall back to RAG.
- Active-workflow follow-up and `STRUCTURED_ACTION` routing remain unchanged.
- All `r2-2`, `r2-3`, `r2-4`, and `ai-14-4-canary-controls` tests pass.
