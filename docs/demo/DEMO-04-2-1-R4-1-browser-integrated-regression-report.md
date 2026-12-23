# DEMO-04.2.1-R4.1 — Browser-Based Integrated Regression Report

**Date:** 2026-12-22
**Task:** `DEMO-04.2.1-R4.1 — Browser-Based Integrated Regression`
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** `false` (unchanged in `.env` and `ai.config.ts`; enabled only in isolated local API process `PID 17136`)
**Final Decision:** **`FAIL`** _(Question A passed, Ambiguous C failed safely without mutation, but Question B, Scheduling A, and Informational B after scheduling uncovered real integration defects)_

---

## 1. Environment and Preflight Evidence

- **R4.0 Audit:** `READY` ([DEMO-04-2-1-R4-0-integrated-regression-readiness-audit.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-1-R4-0-integrated-regression-readiness-audit.md)).
- **API Process (`127.0.0.1:3000`, `PID 17136`):** Running `dist/apps/api/src/main.js` (built `2026-12-22 10:00:08`). Startup log confirmed `[LangGraphRegistryService] Registered and compiled LangGraph 'scheduling.clarification' (checkpointer=postgres)`.
- **Frontend (`http://localhost:4200`, `PID 24784`):** Vite dev server HTTP `200`, signed in as `owner@kinergy.platform` (`tenant-kinergy-main`).
- **Ollama (`127.0.0.1:11434`):** Warmed `qwen3:4b` (`3.2 GB`, `100% GPU`) and `bge-m3:latest` (`689 MB`, `100% GPU`) before testing.
- **PostgreSQL Baseline (`kinergy-demo-postgres:5433`, `kinergy_dev`):**
  - `checkpoints_before = 13`, `booking_ops_before = 0`, `appointments_before = 28`, `appt_1794326167014_b54pvhh` = `RESCHEDULED` (`version = 2`).
  - `17` `ACTIVE`, `APPROVED_FOR_RAG` knowledge documents in `tenant-kinergy-main`.

---

## 2. First-Session RAG Result (Question A) — **PASS**

- **Conversation ID:** `2514363c-1b73-45de-8822-24dbfcab859e`
- **Backend Turn ID:** `c5f7046d-ebf1-4d9c-bcda-34542d001c20` (`status = COMPLETED`, `2026-12-22 14:11:58.157` → `14:12:21.529`)
- **Prompt:** `¿Qué debo llevar y a qué hora debo llegar para mi primera sesión de kinesiología?`
- **Backend Routing:** `SchedulingIntentExtractorService` timed out (`EXTRACTION_TIMEOUT`), R1.1 fallback routed `NON_SCHEDULING` → `RAGOrchestratorService`.
- **Visible Response:**
  > _"Para su primera sesión de kinesiología, debe llevar ropa deportiva cómoda (shorts y polera transpirable) y calzado deportivo. Debe llegar con 10 minutos de anticipación para el registro en recepción clínica."_
- **UI Metadata & Outcome:** `qwen3:4b` | `3272 ms` | `Fundamentado`, rendered once, no scheduling card or mutation confirmation.

---

## 3. Cancellation-Policy RAG Result (Question B) — **FAIL**

- **Conversation ID:** `2514363c-1b73-45de-8822-24dbfcab859e`
- **Backend Turn ID:** `8fd181fc-a8a2-49c7-a50b-9ec58c52841c` (`status = COMPLETED`, `2026-12-22 14:12:55.714` → `14:13:15.207`)
- **Prompt:** `¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?`
- **Backend Routing (Root Cause):** `SchedulingIntentExtractorService` did **not** time out on this run; `qwen3:4b` misclassified the policy question as `intent=CANCEL_APPOINTMENT status=COMPLETE attempts=1` (`correlationId=4366a090-1774-4e09-903d-00c99ae57226`). Because `SchedulingRoutingClassifierService` only runs its deterministic informational fallback on extraction failure, `RAGTurnPipelineAdapter` routed the turn to `langgraph-scheduling` (`source=INTENT_EXTRACTOR`) instead of RAG.
- **Visible Response:** Rendered `region "Aclaración de cita"` with `"No active client matched '¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?'. Please verify or correct the name."` (`langgraph-scheduling` | `107 ms` | `Sin evidencia directa`), `0` citations, and did not mention 24 continuous hours. No appointment cancellation was initiated.

---

## 4. Citation Verification Matrix

| Scenario       | Persisted `ai_conversation_citations`                                                                          | Document ID & Title                                                                           | Page / Section                                  | Status   |
| -------------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------- | -------- |
| **Question A** | `1` row (`message_id: b7fec09d-4cca-4fb5-a610-0fc4013d0650`, `chunk_id: 095180e8-664e-563b-9aeb-69de6a4cd689`) | `bbc7588a-a5fc-44d0-855c-30f2ce881240` (`Servicios de Kinesiología y Readaptación Funcional`) | `Página 1` (`68%` relevance, `STRUCTURE-AWARE`) | **PASS** |
| **Question B** | `0` rows (`message_id: 9bc8b17d-638b-423b-a0bf-c38bc37981ac`)                                                  | None (misrouted to `langgraph-scheduling`)                                                    | N/A                                             | **FAIL** |

---

## 5. Scheduling-Routing Results

| Case                                                 | Conversation & Turn ID                                                                        | Exact Prompt                                                                                  | Observed Routing & UI Result                                                                                                                                                                                                                                                                                                                                                  | Status               |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| **A. Clear scheduling request**                      | `36176ad0-0baf-4c23-a44b-1c039ec72efc` / `1d4c9086-145e-48d7-b481-101f2b4d339f` (`COMPLETED`) | `¿Qué horarios hay disponibles para evaluación con Therapist Demo el 2026-12-28?`             | Extractor succeeded on attempt 2 (`intent=CHECK_AVAILABILITY`, `source=INTENT_EXTRACTOR`). Did not fall through to RAG and created no appointment, **but** rendered `Aclaración de cita`: `"No active client matched '¿Qué horarios hay disponibles para evaluación con Therapist Demo el 2026-12-28?'. Please verify or correct the name."` instead of `AVAILABILITY_SLOTS`. | **PARTIAL / DEFECT** |
| **B. Informational request near scheduling context** | `36176ad0-0baf-4c23-a44b-1c039ec72efc` / `e978c3cd-37bb-4bf7-bdfc-b43e3dc34e32` (`COMPLETED`) | `¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?` | Extractor returned `intent=UNKNOWN status=AMBIGUOUS`; because `hasActiveWorkflow=true`, `RAGTurnPipelineAdapter` routed to `source=ACTIVE_WORKFLOW` instead of RAG, repeating Scheduling A's client-not-found error (`0` citations). History card remained uncorrupted.                                                                                                       | **FAIL**             |
| **C. Ambiguous request**                             | `e9d7d5de-8d66-41cf-add5-0a6661a40728` / `158f5c70-6b90-42c5-afc6-32a9fc6fc1af` (`FAILED`)    | `¿Puedo cambiar mi cita?`                                                                     | Extractor failed schema validation twice (`EXTRACTION_SCHEMA_VALIDATION_FAILED`); `RAGTurnPipelineAdapter` failed closed (`ROUTING_CLASSIFICATION_FAILED`). `ai_conversation_turns.status = FAILED`, non-canonical `ASSISTANT` attempt (`is_canonical = false`), UI stopped polling and showed `"Error al generar la respuesta."`. Zero mutations.                            | **PASS (Safe Fail)** |

---

## 6. Persistence and Integrity Checks

- `appointments_before = 28` → `appointments_after = 28` (`0` created/modified).
- `appt_1794326167014_b54pvhh` remains `RESCHEDULED` (`version = 2`).
- `booking_ops_before = 0` → `booking_ops_after = 0`.
- `checkpoints_before = 13` → `checkpoints_after = 31` (`+18` checkpoint rows in `tenant-kinergy-main` from LangGraph turns).
- Knowledge documents and chunks remain completely unmodified.

---

## 7. Browser Screenshots and Evidence References

- Browser session recording artifact: [recording.mp4](file:///C:/Users/MI%20EQUIPO/.gemini/antigravity/brain/fbf343d5-ae3e-4252-ab98-eda473bc5e15/recording.mp4)
- Tested conversations: `2514363c-1b73-45de-8822-24dbfcab859e`, `36176ad0-0baf-4c23-a44b-1c039ec72efc`, `e9d7d5de-8d66-41cf-add5-0a6661a40728`.

---

## 8. Defects and Deviations Discovered

1. **High — Policy Question B Misclassified by LLM Extractor (`qwen3:4b`):** When `SchedulingIntentExtractorService` succeeds instead of timing out, it can misclassify `"¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?"` as `CANCEL_APPOINTMENT`. `SchedulingRoutingClassifierService` currently only applies `isDeterministicInformationalFallback()` when extraction fails, so it does not prevent an informational policy question from entering `langgraph-scheduling`.
2. **High — `CHECK_AVAILABILITY` Treated Whole Prompt as Client Name:** `Scheduling A` (`intent=CHECK_AVAILABILITY`) entered `scheduling.clarification` and searched for an active client matching the entire sentence `'¿Qué horarios hay disponibles para evaluación con Therapist Demo el 2026-12-28?'` instead of displaying availability slots.
3. **High — Informational Question Hijacked by `ACTIVE_WORKFLOW`:** After `Scheduling A` created an active clarification checkpoint, an unrelated informational question (`"¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?"`) was routed to `source=ACTIVE_WORKFLOW` instead of RAG.

---

## 9. Final Decision

**`FAIL`** — While Question A, Ambiguous C safe failure, and data integrity all passed, **Question B (a primary DEMO-04.2.1 RAG prompt) and Scheduling A/B failed in live browser execution** due to the three routing/graph defects documented in Section 8.
