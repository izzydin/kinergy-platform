# DEMO-04.2.1-R5.1.1 — Independent Verification Report

**Date:** 2026-12-22
**Task:** `DEMO-04.2.1-R5.1.1 — Independent Verification of Informational vs Scheduling Classification`
**Mode:** Verification-only (zero code, test, configuration, or database changes)
**Explicit Verification Decision:** **`PASS`**
**Recommendation:** **`R5.2` may begin.**

---

## 1. Source Files Inspected

- [scheduling-routing-classifier.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts)
- [scheduling-intent-extractor.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts)
- [scheduling-extraction.prompt.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts)
- [rag-turn-pipeline.adapter.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts)
- [r2-2-nl-intent-routing.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/r2-2-nl-intent-routing.spec.ts)
- [DEMO-04-2-1-R5-0-integrated-defect-audit-and-remediation-design.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R5-0-integrated-defect-audit-and-remediation-design.md)
- [DEMO-04-2-1-R5-1-routing-classification-remediation-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R5-1-routing-classification-remediation-report.md)

---

## 2. Independent Implementation Trace

Verified directly in `SchedulingRoutingClassifierService.classifyTurn()` and `mapExtractionToRouting()`:

- **Entry Point (`classifyTurn`):**
  1. Empty input → `UNKNOWN`.
  2. `hasActiveWorkflow && activePhase === 'AWAITING_CONFIRMATION'` → deterministic `confirmationRecognizer.recognize()` routes `CONFIRM_*` / `REJECT` to `SCHEDULING` (`ACTIVE_WORKFLOW`).
  3. Calls `extractor.extract()`.
  4. **On extraction exception (`catch`):** If `!hasActiveWorkflow && isDeterministicInformationalFallback(normalizedInput)` → `NON_SCHEDULING` (`EXTRACTOR_FALLBACK`); else active-workflow `ACTIVE_WORKFLOW` fallback or fail-closed `UNKNOWN` + `errorCode`.
  5. **On extraction success (`mapExtractionToRouting`):**
     - When `hasActiveWorkflow`: existing R5.0-audited active-workflow logic preserved (R5.3 scope untouched).
     - When `!hasActiveWorkflow`: runs `isDeterministicInformationalFallback(normalized)` **before** checking `intent !== 'UNKNOWN'`, returning `NON_SCHEDULING` (`EXTRACTOR_FALLBACK`) for clear policy/prep questions.
     - If `intent !== 'UNKNOWN'`: returns `AMBIGUOUS` for compound clinical or unclear `AMBIGUOUS` extraction, otherwise `SCHEDULING` (`INTENT_EXTRACTOR`).
     - If `intent === 'UNKNOWN'`: `EXPLICIT_MUTATION_INTENT_PATTERN` returns `AMBIGUOUS` (`needsClarification: true`) so explicit mutations never fall through to RAG.

---

## 3. Original R4.1 Policy-Question Reproduction Results

Prompt: `¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?`

- **Successful extraction returning `CANCEL_APPOINTMENT`:** **Executed in test** (`r2-2-nl-intent-routing.spec.ts:508-534`) → `NON_SCHEDULING` (`source: 'EXTRACTOR_FALLBACK'`, `errorCode: undefined`).
- **Successful extraction returning `UNKNOWN`:** **Source-verified** (`mapExtractionToRouting` checks `isDeterministicInformationalFallback` before `intent` branching) → `NON_SCHEDULING`.
- **Extraction schema-validation failure (`EXTRACTION_SCHEMA_VALIDATION_FAILED`) & timeout (`EXTRACTION_TIMEOUT`):** **Executed in test** (`r2-2-nl-intent-routing.spec.ts:435-445` & `617-639`) → `NON_SCHEDULING` (`EXTRACTOR_FALLBACK`).

---

## 4. Mutation-versus-Information Test Matrix

| User Input                                                                             | Expected                      | Verified Result & Evidence                                                                         |
| -------------------------------------------------------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------- |
| `Quiero cancelar mi cita.`                                                             | `SCHEDULING` (when extracted) | `SCHEDULING` (`CANCEL_APPOINTMENT`, `INTENT_EXTRACTOR`) — **Executed**                             |
| `¿Cómo puedo cancelar una cita?`                                                       | `NON_SCHEDULING`              | `NON_SCHEDULING` (`EXTRACTOR_FALLBACK`, even with `CANCEL_APPOINTMENT` mock) — **Executed**        |
| `¿Cuál es el plazo para cancelar una cita?`                                            | `NON_SCHEDULING`              | `NON_SCHEDULING` (`EXTRACTOR_FALLBACK`, both `CANCEL_APPOINTMENT` & schema failure) — **Executed** |
| `¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?` | `NON_SCHEDULING`              | `NON_SCHEDULING` (`EXTRACTOR_FALLBACK`, even with `CANCEL_APPOINTMENT` mock) — **Executed**        |
| `¿Puedo cambiar mi cita?`                                                              | `AMBIGUOUS`                   | `AMBIGUOUS` (`needsClarification: true`) — **Executed**                                            |
| `Sí, confirmo la cancelación` (`AWAITING_CONFIRMATION`)                                | `SCHEDULING`                  | `SCHEDULING` (`ACTIVE_WORKFLOW`) — **Executed**                                                    |
| `No, cancelar operación` (`AWAITING_CONFIRMATION`)                                     | `SCHEDULING`                  | `SCHEDULING` (`ACTIVE_WORKFLOW`) — **Executed**                                                    |

**Pattern Boundary Analysis (Source-Level):**

- `EXPLICIT_MUTATION_INTENT_PATTERN` runs first inside `isDeterministicInformationalFallback()`, preventing false-positive RAG routing for explicit commands containing `"cancelar"` / `"cita"`.
- Unusual/short phrasing not matching `INFORMATIONAL_POLICY_OR_PREP_PATTERN` or `CLINICAL_INFO_QUESTION_PATTERN` relies on LLM extraction (`intent: 'UNKNOWN'`) and `hasClinicalInfoSignal`; live browser re-verification with `qwen3:4b` is scheduled for `R5.6`.

---

## 5. Active-Workflow Regression Findings

- `AWAITING_CONFIRMATION` confirmation/rejection (`L84-103`) and `catch` active-workflow fallback (`L143-159`) are preserved.
- `r2-4-multiturn-continuity-routing.integration.spec.ts` and `r2-5-acceptance-matrix.integration.spec.ts` passed (`48/48` total across the 6 suites), confirming no unintended active-workflow regression.
- Unrelated informational interruption during `NEEDS_CLARIFICATION` (`Defect 3`) remains scoped to `R5.3`.

---

## 6. Fail-Closed Verification

- `EXTRACTION_SCHEMA_VALIDATION_FAILED` and `EXTRACTION_TIMEOUT` on `"Quiero cancelar mi cita."`, `"Quiero cancelar mi cita de mañana"`, `"¿Puedo cambiar mi cita?"` → `UNKNOWN` with `errorCode` (`RAGTurnPipelineAdapter` fails closed with `ROUTING_CLASSIFICATION_FAILED`, no RAG fallback, no mutation) — **Executed**.
- `UNKNOWN`/`UNSUPPORTED` extraction on `"Quiero cancelar mi cita."` → `AMBIGUOUS` (`needsClarification: true`, no RAG fallback) — **Executed**.

---

## 7. Test Quality Assessment

- `r2-2-nl-intent-routing.spec.ts` invokes the public `SchedulingRoutingClassifierService.classifyTurn()` entry point, mocks `ISchedulingIntentExtractorPort` directly (including conflicting `CANCEL_APPOINTMENT` and `UNKNOWN/UNSUPPORTED` outputs), and asserts `category`, `intent`, `source`, `needsClarification`, and `errorCode`.

---

## 8. Commands and Execution Results

| Command                                                                                                                                                                                                                        | Result                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `pnpm nx test api --testFile="r2-2-nl-intent-routing\|r2-3-rag-pipeline-routing\|r2-4-multiturn-continuity-routing\|r2-5-acceptance-matrix\|r1-2-structured-action-dispatch\|rag-turn-pipeline.adapter.spec.ts" --no-coverage` | **PASS** (`6/6` suites, `48/48` tests, `0` failed, `0` skipped, `21.333 s`, `TEST_EXIT=0`) |
| `pnpm tsc --noEmit -p tsconfig.base.json`                                                                                                                                                                                      | **PASS** (`TSC_EXIT=0`)                                                                    |
| `pnpm nx lint api`                                                                                                                                                                                                             | **PASS** (`LINT_EXIT=0`, `0` errors, `12` pre-existing warnings)                           |

---

## 9. Architectural and Security Invariant Results

- `.env` and `apps/api/src/ai/config/ai.config.ts:146` keep `AI_LANGGRAPH_ENABLED=false` as default.
- `appointments` (`28`), `ai_scheduling_booking_operations` (`0`), and `appt_1794326167014_b54pvhh` (`RESCHEDULED`, `version = 2`) remain untouched.
- `RAGTurnPipelineAdapter` contains zero duplicated classification rules; DDD/hexagonal boundaries remain intact.

---

## 10. Defects, Limitations, and Scope

- No new defects introduced by `R5.1.0`.
- Live browser re-test of Question B is deferred to `R5.6` after `R5.2`–`R5.4` are completed.

---

## 11. Recommendation

**`PASS`** — **`R5.2` may begin.**
