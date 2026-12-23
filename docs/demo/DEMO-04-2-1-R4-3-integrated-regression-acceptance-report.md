# DEMO-04.2.1-R4.3 — Independent Integrated Regression Acceptance Report

**Document ID:** `DEMO-04-2-1-R4-3-integrated-regression-acceptance-report`
**Date:** 2026-12-22
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged in `.env` and `ai.config.ts`)
**Executive Decision:** **`REJECTED`** — **Do NOT proceed to `DEMO-04.2.2` or `DEMO-04.2.3`**

---

## 1. Executive Decision

**`REJECTED`** — Per the acceptance decision rules (_"REJECTED: One or more mandatory criteria fail. Do not downgrade a mandatory failure to a minor observation."_), R4 cannot be accepted because mandatory criteria **A (RAG Question B)**, **B (Citation correctness for Question B)**, **C (Scheduling A & Informational B after scheduling)**, and **D (Visually visible browser error for terminal `FAILED`)** failed during live integrated browser regression in R4.1 and R4.2.

_(Note: This decision applies to the local integrated demo regression only and does not imply production readiness, which remains `NO-GO` under AI-14.)_

---

## 2. Prerequisite Acceptance Matrix

| Track                                | Report                                                                                                                                                                              | Decision       | Current Status                                                                                                                          |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **R1 (Routing)**                     | [DEMO-04-2-1-R1-2-routing-correction-acceptance-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R1-2-routing-correction-acceptance-report.md)                 | `ACCEPTED`     | Unit/integration tests passed, but live R4.1 exposed a gap when LLM extraction succeeds with `CANCEL_APPOINTMENT` on a policy question. |
| **R2 (Terminal Failure Visibility)** | [DEMO-04-2-1-R2-3-terminal-status-visibility-acceptance-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R2-3-terminal-status-visibility-acceptance-report.md) | `ACCEPTED`     | Polling & `turns[]` projection passed, but live R4.2 showed the error string is rendered only in `.sr-only`, not visibly on screen.     |
| **R3 (Ollama RAG Generation)**       | [DEMO-04-2-1-R3-4-generation-verification-acceptance-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R3-4-generation-verification-acceptance-report.md)       | `ACCEPTED`     | `OllamaLLMAdapter` + `qwen3:4b` + `bge-m3:latest` RAG generation verified.                                                              |
| **R4.0 (Readiness Audit)**           | [DEMO-04-2-1-R4-0-integrated-regression-readiness-audit.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R4-0-integrated-regression-readiness-audit.md)               | `READY`        | Prerequisites verified before R4.1/R4.2.                                                                                                |
| **R4.1 (Integrated Regression)**     | [DEMO-04-2-1-R4-1-browser-integrated-regression-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R4-1-browser-integrated-regression-report.md)                 | `FAIL`         | Question A & Ambiguous C passed; Question B & Scheduling A/B failed.                                                                    |
| **R4.2 (Failure Visibility)**        | [DEMO-04-2-1-R4-2-terminal-failure-browser-regression-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R4-2-terminal-failure-browser-regression-report.md)     | `PARTIAL PASS` | Backend `FAILED` + polling stop + Turn 2 recovery passed; visible error banner missing (`.sr-only` only).                               |

---

## 3. RAG Question A Result — **PASS**

- **Prompt:** `¿Qué debo llevar y a qué hora debo llegar para mi primera sesión de kinesiología?`
- **Conversation / Turn ID:** `2514363c-1b73-45de-8822-24dbfcab859e` / `c5f7046d-ebf1-4d9c-bcda-34542d001c20` (`COMPLETED`)
- **Result:** Grounded Spanish response (`qwen3:4b`, `3272 ms`) covering comfortable sports clothing, sports footwear, and 10 minutes early arrival; no scheduling card or mutation.

---

## 4. RAG Question B Result — **FAIL**

- **Prompt:** `¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?`
- **Conversation / Turn ID:** `2514363c-1b73-45de-8822-24dbfcab859e` / `8fd181fc-a8a2-49c7-a50b-9ec58c52841c` (`COMPLETED` via wrong path)
- **Result:** `SchedulingIntentExtractorService` (`qwen3:4b`) did not time out and misclassified the policy question as `intent=CANCEL_APPOINTMENT` (`source=INTENT_EXTRACTOR`). Because R1.1's deterministic informational check only runs on extraction failure, `RAGTurnPipelineAdapter` routed to `langgraph-scheduling`, returning `"No active client matched '¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?'. Please verify or correct the name."` with `0` citations and no 24-hour policy answer.

---

## 5. Citation Verification Matrix

| Scenario       | Source Identity & Approval                                                                                                  | Page / Section               | Browser & DB Consistency                                                                                                    | Result   |
| -------------- | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------- |
| **Question A** | `bbc7588a-a5fc-44d0-855c-30f2ce881240` (`Servicios de Kinesiología y Readaptación Funcional`, `ACTIVE`, `APPROVED_FOR_RAG`) | `Página 1` (`68%` relevance) | Badge + modal rendered; `1` row persisted in `ai_conversation_citations` (`chunk_id: 095180e8-664e-563b-9aeb-69de6a4cd689`) | **PASS** |
| **Question B** | None                                                                                                                        | N/A                          | `0` badges rendered; `0` rows in `ai_conversation_citations`                                                                | **FAIL** |

---

## 6. Scheduling Routing Matrix

| Case                                        | Conversation / Turn ID                                                          | Observed Behavior                                                                                                                                                                                | Result             |
| ------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| **Clear scheduling (`CHECK_AVAILABILITY`)** | `36176ad0-0baf-4c23-a44b-1c039ec72efc` / `1d4c9086-145e-48d7-b481-101f2b4d339f` | Routed to scheduling (`source=INTENT_EXTRACTOR`), no appointment created, **but** treated the full sentence as a client name (`"No active client matched ..."` instead of `AVAILABILITY_SLOTS`). | **FAIL / PARTIAL** |
| **Informational after scheduling**          | `36176ad0-0baf-4c23-a44b-1c039ec72efc` / `e978c3cd-37bb-4bf7-bdfc-b43e3dc34e32` | Extractor returned `intent=UNKNOWN status=AMBIGUOUS`; `hasActiveWorkflow=true` routed to `source=ACTIVE_WORKFLOW`, repeating Scheduling A's error instead of routing to RAG.                     | **FAIL**           |
| **Ambiguous (`"¿Puedo cambiar mi cita?"`)** | `e9d7d5de-8d66-41cf-add5-0a6661a40728` / `158f5c70-6b90-42c5-afc6-32a9fc6fc1af` | Failed closed (`ROUTING_CLASSIFICATION_FAILED`), persisted `FAILED`, stopped polling cleanly, zero mutations.                                                                                    | **PASS**           |

---

## 7. Terminal Failure Visibility Result (R4.2) — **PARTIAL PASS / VISUAL FAIL**

- **Conversation / Turn ID:** `01b15bf7-ffe5-4557-bb93-a6abe30720d8` / `05b587ca-b04d-465b-b71a-649fbc013188` (`status = FAILED`, non-canonical assistant attempt `9704d3f9-d2f2-4bb5-a1af-f4a817f2ba9c`).
- **Passed:** Backend `FAILED` persistence, exclusion from `GET /messages`, authoritative `GET /conversations/:id` projection, HTTP `304` resilience (`6x 304`), immediate polling stop, no raw `MODEL_NOT_FOUND` exposure, and `FAILED` vs `OUTCOME_UNKNOWN` distinction.
- **Failed:** `"Error al generar la respuesta."` was rendered **only inside `<div class="sr-only">`**, with no visually visible error banner, toast, or failed-turn indicator on screen.

---

## 8. Recovery Result (R4.2) — **PASS**

- After restoring `AI_CHAT_MODEL="qwen3:4b"`, independent Turn 2 (`35a8e781-16c9-41be-9036-847a915a2933`) in conversation `01b15bf7-ffe5-4557-bb93-a6abe30720d8` reached `COMPLETED`, returned the grounded Spanish answer (`qwen3:4b • 3729ms • Fundamentado`) with 2 verified citations, and left Turn 1 preserved as `FAILED`. _(Note: Turn 2's `~37.2s` cold-start duration exceeded the `35s` polling window by `~2s`, requiring page reload to view the completed response.)_

---

## 9. Integrity and Cleanup Verification — **PASS**

- `.env` and `apps/api/src/ai/config/ai.config.ts` remain unchanged (`AI_LANGGRAPH_ENABLED=false`).
- `appointments` (`28`), `appt_1794326167014_b54pvhh` (`RESCHEDULED`, `version=2`), `ai_scheduling_booking_operations` (`0`), and all `17` `tenant-kinergy-main` knowledge documents remain untouched.
- No secrets or raw model reasoning appear in R4 evidence.

---

## 10. Outstanding Defects and Limitations

1. **Defect 1 (High — Routing):** `SchedulingRoutingClassifierService` only runs `isDeterministicInformationalFallback()` when LLM extraction fails, allowing `qwen3:4b` to misclassify `"¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?"` as `CANCEL_APPOINTMENT`.
2. **Defect 2 (High — Availability Graph):** `CHECK_AVAILABILITY` (`"¿Qué horarios hay disponibles para evaluación con Therapist Demo el 2026-12-28?"`) passed the entire natural-language sentence into `scheduling.clarification` client lookup instead of rendering `AVAILABILITY_SLOTS`.
3. **Defect 3 (High — Active-Workflow Switch):** Informational questions sent while `hasActiveWorkflow=true` are hijacked by `source=ACTIVE_WORKFLOW` when extraction returns `UNKNOWN`/`AMBIGUOUS`, instead of routing to RAG.
4. **Defect 4 (High — Frontend Visual Error):** Terminal `FAILED` status sets `"Error al generar la respuesta."` only inside `.sr-only` without rendering a visually visible error banner/toast.

---

## 11. Authorization Decision for `DEMO-04.2.2` / `DEMO-04.2.3`

**NOT AUTHORIZED (`REJECTED`).** Do not proceed to `DEMO-04.2.2` or `DEMO-04.2.3` until Defects 1–4 above are remediated and re-verified in the live browser.
