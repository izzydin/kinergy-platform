# DEMO-04.2.1-R5.6.1 — Integrated Browser Regression: Policy Classification and Availability Extraction

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.1-R5.6.1` (Re-executed after `DEMO-04.2.1-R5.6.1-RECOVERY`)
- **Explicit Decision:** **`PASS`**

---

## 1. Executive Summary

Following the authorized local API restart (`DEMO-04.2.1-R5.6.1-RECOVERY`, `PID 27476`), all three `DEMO-04.2.1-R5.6.1` browser regression scenarios passed end-to-end through the real React UI, NestJS API, LangGraph router/graph, Ollama (`qwen3:4b` + `bge-m3:latest`), and PostgreSQL persistence:

1. **Scenario A (Informational RAG baseline):** Returned a grounded Spanish answer with citation (`Servicios de Kinesiología y Readaptación Funcional, p.1`) and no scheduling UI.
2. **Scenario B (Cancellation-policy classification regression):** Routed to RAG (`NON_SCHEDULING`), returned the 24-hour cancellation policy with 2 citations (`Política de Cancelación y Reprogramación de Citas`), and triggered zero client lookups or cancellation cards.
3. **Scenario C (Availability extraction regression):** Routed to `CHECK_AVAILABILITY`, resolved `Therapist Demo` via `search_professionals` (zero `search_clients` calls), executed `check_appointment_availability` for `2026-12-28`, and rendered `Horarios disponibles` (`10` of `36` slots) without any client-not-found error or mutation.

---

## 2. Explicit Decision

**`PASS`** — All three scenarios succeeded in the live browser environment with zero business mutations and full protected-appointment integrity.

---

## 3. Environment Preflight Evidence

- **API Process (`PID 27476`):** `"C:\Program Files\nodejs\node.exe" dist/apps/api/src/main.js` on port `3000`, started `22/12/2026 16:38:30` (after `dist/apps/api/src/main.js` build `12:03:18`).
- **Startup Log (`api-demo-r561-recovery.log`):** `Registered and compiled LangGraph 'scheduling.clarification' (checkpointer=postgres).`
- **Health (`GET http://127.0.0.1:3000/api/v1/health`):** `{"status":"ok","database":{"status":"connected"}}`.
- **Frontend (`http://localhost:4200/`):** `HTTP 200`, authenticated as synthetic local demo account `owner@kinergy.platform` (`tenant-kinergy-main`).
- **Ollama (`127.0.0.1:11434`):** `0.40.16` with `qwen3:4b` and `bge-m3:latest`.

---

## 4. Scenario A Results — Informational RAG Baseline

- **Conversation ID:** `f00b46bd-8acb-4cca-bd11-959ef738ebed`
- **Turn ID:** `fd8f8b9e-7419-4614-8c59-de2b9bb4adb5` (`turn_index=1`, `status=COMPLETED`)
- **Submitted Prompt:** `¿Qué debo llevar y a qué hora debo llegar para mi primera sesión de kinesiología?`
- **Rendered Assistant Response:**
  > Para su primera sesión de kinesiología, debe llevar ropa deportiva cómoda (shorts y polera transpirable) y calzado deportivo. Debe llegar con 10 minutos de anticipación para el registro en recepción clínica.
- **Citations & UI State:**
  - `Fuentes verificadas (1):` `Fuente 1: Servicios de Kinesiología y Readaptación Funcional, p.1`
  - Badges: `qwen3:4b`, `8081 ms`, `Fundamentado`
  - No scheduling card or visible error banner.
- **Screenshots:**
  - Before: `C:\Users\MI EQUIPO\.gemini\antigravity\brain\9f651886-a4f5-4940-bda8-be122bbb6297\.system_generated\steps\42\media_0.png`
  - After: `C:\Users\MI EQUIPO\.gemini\antigravity\brain\9f651886-a4f5-4940-bda8-be122bbb6297\.system_generated\steps\57\media_0.png`

---

## 5. Scenario B Results — Cancellation-Policy Classification Regression

- **Conversation ID:** `5dc17dcc-dbe4-4856-bb7c-14be33ef4739`
- **Turn ID:** `ae183bce-f6f1-4cb8-95ed-64a300f34168` (`turn_index=1`, `status=COMPLETED`)
- **Submitted Prompt:** `¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?`
- **Rendered Assistant Response:**
  > Para evitar que se descunte la sesión, debes cancelar la cita con al menos 24 horas continuas de anticipación. Si la cancelación se realiza dentro de este plazo, no genera costo alguno para el usuario.
- **Citations & UI State:**
  - `Fuentes verificadas (2):` `Fuente 1: Política de Cancelación y Reprogramación de Citas`, `Fuente 2: Política de Cancelación y Reprogramación de Citas`
  - Badges: `qwen3:4b`, `2937 ms`, `Fundamentado`
  - No client/beneficiary lookup, no cancellation proposal, and no confirmation card.
- **Screenshots:**
  - Before: `C:\Users\MI EQUIPO\.gemini\antigravity\brain\9f651886-a4f5-4940-bda8-be122bbb6297\.system_generated\steps\63\media_0.png`
  - After: `C:\Users\MI EQUIPO\.gemini\antigravity\brain\9f651886-a4f5-4940-bda8-be122bbb6297\.system_generated\steps\75\media_0.png`

---

## 6. Scenario C Results — Availability Extraction Regression

- **Conversation ID:** `0bf8b8ac-aac1-4bf0-9fa3-ef935cf1c28b`
- **Turn ID:** `148e11f3-8a98-4376-9819-fc4979f8ea1e` (`turn_index=1`, `status=COMPLETED`)
- **Submitted Prompt:** `¿Qué horarios hay disponibles para evaluación con Therapist Demo el 2026-12-28?`
- **Rendered Assistant Response:**
  > Hay disponibilidad con Therapist Demo el 2026-12-28 (America/La_Paz): ... Mostrando 10 de 36 horarios encontrados. Estos horarios son opciones disponibles al momento de la consulta. Todavía no se ha creado ni reservado ninguna cita.
- **Interaction Card & UI State:**
  - Region: `Horarios disponibles` (`Therapist Demo · 2026-12-28 | America/La_Paz`), 10 read-only slot buttons rendered (none clicked), footer `Availability is point-in-time and will be re-verified before booking.`
  - Badges: `langgraph-scheduling`, `990 ms` (with standard `Sin evidencia directa` badge/box below because `citations` is empty on scheduling turns).
  - Zero client-not-found errors.
- **Screenshots:**
  - Before: `C:\Users\MI EQUIPO\.gemini\antigravity\brain\9f651886-a4f5-4940-bda8-be122bbb6297\.system_generated\steps\81\media_0.png`
  - After: `C:\Users\MI EQUIPO\.gemini\antigravity\brain\9f651886-a4f5-4940-bda8-be122bbb6297\.system_generated\steps\93\media_0.png`

---

## 7. Internal Routing / Extraction Evidence

- **API Log (`api-demo-r561-recovery.log`):**
  - **Scenarios A & B:** Zero `SchedulingToolBoundaryService` or `SchedulingConversationContinuityService` entries; both executed `RAGOrchestratorService` with `qwen3:4b` and persisted citations (`1` and `2` respectively).
  - **Scenario C (`L508–510`):**
    - `SchedulingToolBoundaryService`: `tool=search_professionals outcome=SUCCESS durationMs=57` (no `search_clients` call).
    - `SchedulingToolBoundaryService`: `tool=check_appointment_availability outcome=SUCCESS durationMs=827`.
    - `SchedulingConversationContinuityService`: `Continuity STARTED_NEW_WORKFLOW (NO_CHECKPOINT): conversation=0bf8b8ac-aac1-4bf0-9fa3-ef935cf1c28b ... status=COMPLETED`.
- **Note on Scenario B Extractor Output:** `SchedulingRoutingClassifierService` does not log the raw internal `SchedulingIntentExtractorService` intent on `NON_SCHEDULING` turns. Therefore, the live `NON_SCHEDULING` / RAG classification outcome is directly verified, while resilience against an extractor `CANCEL_APPOINTMENT` misclassification is established by `R5.1`/`R5.5` automated tests rather than directly observed in stdout.

---

## 8. Browser Screenshots and Retained Logs

- **Browser Recording:** `C:\Users\MI EQUIPO\.gemini\antigravity\brain\9f651886-a4f5-4940-bda8-be122bbb6297\recording.mp4`
- **API Log:** `C:\Users\MI EQUIPO\.gemini\antigravity\brain\9f4b8904-3ea0-4b85-b51a-126fed281265\scratch\api-demo-r561-recovery.log`
- **Screenshots:** `steps/{42,57,63,75,81,93}/media_0.png` under `C:\Users\MI EQUIPO\.gemini\antigravity\brain\9f651886-a4f5-4940-bda8-be122bbb6297\.system_generated\`.

---

## 9. PostgreSQL Persistence Evidence

- `ai_conversation_turns`: all 3 turns persisted with `turn_index = 1`, `status = 'COMPLETED'`.
- `ai_conversation_messages`: each turn has `USER` (`status='SUCCESS'`, `is_canonical=false`) and `ASSISTANT` (`status='SUCCESS'`, `is_canonical=true`).
- `ai_conversation_citations`: Scenario A = `1`, Scenario B = `2`, Scenario C = `0`.

---

## 10. Appointment and Booking-Operation Before/After Counts

| Resource                                      | Preflight | Post-Test |                                               Delta |
| --------------------------------------------- | --------: | --------: | --------------------------------------------------: |
| `appointments`                                |      `28` |      `28` |                                                 `0` |
| `ai_scheduling_booking_operations`            |       `0` |       `0` |                                                 `0` |
| `ai_langgraph_checkpoints`                    |      `40` |      `46` | `+6` (from Scenario C read-only availability graph) |
| `knowledge_documents` (`tenant-kinergy-main`) |      `17` |      `17` |                                                 `0` |

---

## 11. Protected Appointment Integrity Verification

- `appt_1794326167014_b54pvhh`: Present and unchanged (`status: "RESCHEDULED"`, `type: "TREATMENT"`, `startTime: "2026-12-28T18:00:00.000Z"`, `endTime: "2026-12-28T19:00:00.000Z"`).

---

## 12. Unexpected Behavior, Limitations, and Unverified Assertions

1. **Scenario B internal extractor output:** Not logged to stdout on `NON_SCHEDULING` turns (verified in `R5.1`/`R5.5` tests).
2. **Scenario C UI footer:** `AssistantMessage` renders the `Sin evidencia directa` / `Conocimiento insuficiente en el repositorio` box below `Horarios disponibles` because `langgraph-scheduling` messages have `citations: []` (cosmetic/non-blocking).
3. **Background 404 feedback probe:** On initial load of a new assistant message, `GET .../feedback` returns HTTP `404` (`AI_FEEDBACK_NOT_FOUND`) as expected when no feedback has been submitted yet.

---

## 13. Recommendation

**`R5.6.2` is AUTHORIZED** to proceed.
