# AI-13 Remediation 3 — R3.4: Browser-to-Backend Scheduling Workflow Validation Report

**Date:** 2026-12-21  
**Status:** PASSED (All 3 scheduling workflows, structured actions, browser refresh/recovery, and ordinary RAG regression validated end-to-end through the real React browser application)  
**Scope:** Real React 18 + Vite SPA (`http://localhost:4200`) → Real NestJS API (`http://localhost:3000/api/v1`, scoped with `AI_LANGGRAPH_ENABLED=true`, `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`) → Real PostgreSQL 16 + `pgvector` (`127.0.0.1:5433`, `kinergy_dev`) → Real Ollama (`qwen3:4b` + `bge-m3:latest`).

---

## 1. Browser Test Environment Summary

| Component                       | Configuration / Identifier                                                                    | Isolation & Safety                                                                                                                                                     |
| ------------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Frontend (`apps/web`)**       | Vite dev server at `http://localhost:4200` (`VITE_API_BASE_URL=http://localhost:3000/api/v1`) | Local workstation only                                                                                                                                                 |
| **Backend (`apps/api`)**        | Built `dist/apps/api/src/main.js` on `http://localhost:3000/api/v1`                           | Scoped daemon with `AI_LANGGRAPH_ENABLED=true` & `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`; `.env` and `DEFAULT_AI_CONFIG` left at `false`; daemon stopped after R3.4 |
| **Authenticated Staging Actor** | `owner@kinergy.platform` (Role: `Owner`, UI login via `/auth/login`)                          | Synthetic staging account; JWT held in memory only (cleared on reload)                                                                                                 |
| **PostgreSQL + `pgvector`**     | `kinergy-demo-postgres` (`127.0.0.1:5433`, `kinergy_dev`)                                     | Synthetic data only; all R3.4 rows cleaned up after verification                                                                                                       |
| **Ollama Inference**            | `http://127.0.0.1:11434` (`qwen3:4b` + `bge-m3:latest`)                                       | Local GPU inference                                                                                                                                                    |

---

## 2. Critical Browser-to-Backend Integration Defects Discovered & Fixed

Running through the real HTTP browser pipeline (`POST /api/v1/ai/conversations/:id/turns` → `AiTurnGenerationWorker` → `ExecuteConversationTurnUseCase` → `RAGTurnPipelineAdapter`) uncovered two critical defects that direct backend unit/integration tests had missed:

1. **User Message `metadata.schedulingAction` Dropped During Turn Reservation (CRITICAL — FIXED):**
   - **Root Cause:** `ReserveConversationTurnUseCase` (`packages/core/src/ai/application/use-cases/reserve-conversation-turn.use-case.ts`) and `CreateConversationWithInitialTurnUseCase` (`packages/core/src/ai/application/use-cases/create-conversation-with-initial-turn.use-case.ts`) hashed `input.metadata` for idempotency but omitted `metadata: input.metadata ?? null` when calling `AiConversationMessage.create(...)`. As a result, `ExecuteConversationTurnUseCase` loaded `userMessage.metadata === null`, stripping `metadata.schedulingAction` before `RAGTurnPipelineAdapter`.
   - **Symptom Observed:** Clicking `AVAILABILITY_SLOTS` (`SELECT_SLOT`) triggered a time-range parse error; clicking `Rechazar` (`REJECT_OPERATION`) did not reject the proposal.
   - **Fix:** Persisted `metadata: input.metadata ?? null` on `AiConversationMessage.create(...)` in both use cases, rebuilt `core` and `api`, and verified both `SELECT_SLOT` and `REJECT_OPERATION` end-to-end in the browser.

2. **Candidate Disambiguation Field Mismatch (`IDENTITY_DISAMBIGUATION` vs `SCHEDULING_CLARIFICATION`) (CRITICAL — FIXED):**
   - **Root Cause:** `SchedulingTurnRouterService.mapStateToUiInteraction` (`apps/api/src/ai/agent/services/scheduling-turn-router.service.ts`) only mapped `clar.field === 'client' || clar.field === 'professional'` to `IDENTITY_DISAMBIGUATION`, whereas `SchedulingClarificationGraph` emits `clar.field === 'beneficiary'` or `'assignedProfessional'`.
   - **Symptom Observed:** Disambiguating `'Jack'` rendered `SCHEDULING_CLARIFICATION` quick-reply buttons instead of `IDENTITY_DISAMBIGUATION`, causing the UI to send plain `userPrompt: "Jack Spades (ACTIVE)"` without `SELECT_CANDIDATE` and loop.
   - **Fix:** Updated `SchedulingTurnRouterService` to map `'client' | 'beneficiary'` → `entityRole: 'CLIENT'` and `'professional' | 'assignedProfessional'` → `entityRole: 'PROFESSIONAL'` (`IDENTITY_DISAMBIGUATION`). Verified `SELECT_CANDIDATE` resolves `Jack Spades` cleanly into `PROPOSAL_CONFIRMATION`.

---

## 3. Initial NL Requests & Availability Workflow Evidence

- **Conversation `3b9e776e-73c3-49aa-a753-107bdbc94afb`:**
  - Turn 1 (`"¿Qué horarios hay disponibles con Therapist Demo el 2026-12-28?"`, `x-correlation-id: fe87a571-479a-4c55-87a7-b33ac9f960a3`) → `SCHEDULING_CLARIFICATION` (`field: "serviceType"`).
  - Turn 2 (`"EVALUATION"`, `x-correlation-id: 2eb875ef-c3b6-470c-b914-ca9dc263958f`) → `AVAILABILITY_SLOTS` for `Therapist Demo · 2026-12-28 · America/La_Paz` rendering 10 clickable slot buttons (`2026-12-28T08:00 (12:00 - 13:30)` .. `2026-12-28T09:30 (13:30 - 15:00)`). No appointment mutated.

---

## 4. Booking, Rescheduling & Cancellation Workflow Evidence

| Workflow                    | Conversation ID                        | Key Interactions & UI States                                                                                                                                                                                                            | Authoritative Backend / DB Outcome                                                                            |
| --------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| **Booking (Joan Peterson)** | `9158007d-ff6f-4f4f-a11e-ddfd22ec719d` | `"Quiero agendar una evaluación para Joan Peterson con Therapist Demo el 2026-12-28 a las 15:00."` → `PROPOSAL_CONFIRMATION` (`bkop_d5ecb0c0-7227-4195-b619-ddbe7cc22874`) → Confirm → `OPERATION_RESULT` (`CREATED`)                   | `appointments` row `appt_1797896920371_6t22crk` created                                                       |
| **Rescheduling**            | `6b78bade-782f-430e-a731-abb740c058f6` | `"Reprograma la cita de evaluación de Joan Peterson con Therapist Demo del 2026-12-28 para el 2026-12-29 a las 10:00."` → `PROPOSAL_CONFIRMATION` (`RESCHEDULE`) → Confirm → `OPERATION_RESULT` (`RESCHEDULED`, version `2`)            | `appt_1797896920371_6t22crk` updated to `2026-12-29 14:00:00 - 15:30:00`                                      |
| **Cancellation**            | `fd69efdd-0724-4dfd-91cb-db6e16ffd4ec` | `"Cancela la cita de Joan Peterson con Therapist Demo del 2026-12-29."` → `cancellationReason` (`"El paciente reprograma su sesión."`) → `PROPOSAL_CONFIRMATION` (`CANCEL`, `RESCHEDULED`) → Confirm → `OPERATION_RESULT` (`CANCELLED`) | `appointments` verified in PostgreSQL: `id = appt_1797896920371_6t22crk`, `status = CANCELLED`, `version = 3` |

Across the validated scheduling conversations, PostgreSQL `ai_langgraph_checkpoints` persisted **106** checkpoint rows (subsequently cleaned up along with the synthetic appointment and test conversations).

---

## 5. Structured Interaction Request / Response Evidence (Redacted)

1. **`SELECT_CANDIDATE` (Conversation `adb44fe6-135a-41c1-8ba4-da5228df6308`, `x-correlation-id: 30c1551c-f731-4070-bd03-6c0cd069f916`):**
   - `POST .../turns` payload: `{"clientTurnId":"468cfa69-11d3-49e9-9ac8-57ad700e8cd4","userPrompt":"Jack Spades (ACTIVE)","metadata":{"schedulingAction":{"actionType":"SELECT_CANDIDATE","entityRole":"CLIENT","candidateId":"63c2e065-83da-4f37-a132-471cf8dddc1f"}}}`
   - Result: Resolved `Jack Spades (ACTIVE)` cleanly and advanced to `PROPOSAL_CONFIRMATION` (`AWAITING_CONFIRMATION`).
2. **`REJECT_OPERATION` (Conversation `adb44fe6-135a-41c1-8ba4-da5228df6308`):**
   - Clicking **Rechazar** transitioned the proposal to `REJECTED` (`"Propuesta cancelada. No se ha creado ninguna cita."`) with zero appointment mutations.
3. **`SELECT_SLOT` (Conversation `3b9e776e-73c3-49aa-a753-107bdbc94afb`, `x-correlation-id: 878d9097-8444-48ee-9f24-bff8c5e6c631`):**
   - `POST .../turns` sent `{"actionType":"SELECT_SLOT","slotId":"room-seed-kinesio-01::2026-12-28T13:00:00.000Z","startTimeIso":"2026-12-28T13:00:00.000Z","endTimeIso":"2026-12-28T14:30:00.000Z","roomId":"room-seed-kinesio-01"}`.
   - After the metadata persistence fix, the backend validated it as a structured slot (rejecting the pre-restart stale availability with `VALIDATION_FAILED`: `"El horario seleccionado no pertenece a la disponibilidad vigente."`).
4. **`CONFIRM_OPERATION` (Conversation `9158007d-ff6f-4f4f-a11e-ddfd22ec719d`, `x-correlation-id: 89077632-3a41-4039-9d96-bf001796c25d`):**
   - `POST .../turns` sent `{"actionType":"CONFIRM_OPERATION","operationId":"bkop_d5ecb0c0-7227-4195-b619-ddbe7cc22874","proposalHash":"162f212fda288cdc1ed202d254b77792ef1f621f03af14dabbbf668fd3daed13"}`.
   - Result: `OPERATION_RESULT` (`CREATED`, `appt_1797896920371_6t22crk`).

---

## 6. Continuity, Browser Refresh, and Ordinary RAG Regression

- **Browser Refresh & Auth Boundary (Conversation `86608635-1fe8-40d1-9968-d337c1d09116`):** Reloading (`F5`) cleared the in-memory JWT and redirected to `/auth/login?redirect=%2Fintelligence%2Fchat%2F86608635-1fe8-40d1-9968-d337c1d09116`. Re-authenticating restored the conversation history and sidebar cleanly.
- **Standalone Ordinary RAG (Conversation `d9526c41-4418-40b7-8658-5fa414f0cca4`):** `"¿Qué es una contractura muscular?"` (`x-correlation-id: a6cbcd51-45a2-4c60-9801-56e137d64567`) routed to RAG (`qwen3:4b`, `8551 ms`, `finishReason: INSUFFICIENT_EVIDENCE`, honest abstention, no scheduling card).
- **Mid-Workflow RAG Interruption (Conversation `86608635-1fe8-40d1-9968-d337c1d09116`):** `"¿Qué ejercicios ayudan con la movilidad de la espalda?"` routed to RAG (`qwen3:4b`, `9394 ms`, `Fundamentado`, `Fuentes verificadas (2): Visión General de Servicios Kynergy`) without mutating any appointment.

---

## 7. Non-Critical Observations & Remaining UX/Operational Notes

| #   | Severity               | Observation                                                                                                | Reproduction / Context                                                                                                                                                                                         |
| --- | ---------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Low (UX)               | Scheduling responses render `"Conocimiento insuficiente en el repositorio"` underneath the scheduling card | Assistant scheduling turns carry `isGrounded: false, retrievalCount: 0`, triggering the RAG abstention banner in the message card                                                                              |
| 2   | Low (UX)               | `Nueva Conversación` does not clear composer text if populated                                             | Clicking `Nueva Conversación` opens a blank thread while keeping prior draft text in the input box                                                                                                             |
| 3   | Medium (NLU)           | Rescheduling without specifying service type can trigger service-type mismatch                             | `"Reprograma la cita de Joan Peterson..."` (without `"evaluación"`) extracted `FOLLOW_UP` vs existing `EVALUATION`, returning `"No es posible cambiar el tipo de servicio al reprogramar una cita existente."` |
| 4   | Medium (Infra/Polling) | Occasional `20s` LLM extraction timeouts & `429 Too Many Requests` (`120 req/min`)                         | Rapid sequential turns/polling on local `qwen3:4b` occasionally hit `20s` timeout or `120 req/min` rate limit, briefly showing `"Estado de generación indeterminado. Verificando con el servidor..."`          |

---

## 8. Post-Fix Verification & Cleanup

- **TypeScript (`tsc --noEmit -p tsconfig.base.json`):** Passed (`0` errors).
- **ESLint (`nx lint core`, `nx lint api`):** Passed (`0` errors).
- **Core Turn Use-Case Tests (`reserve-conversation-turn.use-case.spec.ts`, `create-conversation-with-initial-turn.use-case.spec.ts`):** `2/2` suites, `26/26` tests passed.
- **Database Cleanup:** Deleted synthetic appointment `appt_1797896920371_6t22crk`, `3` booking operations, `368` checkpoint writes, `118` checkpoints, and `10` test conversations from `kinergy_dev`.
- **Browser Screenshots (Subagent Artifacts):** Captured for `AVAILABILITY_SLOTS`, ordinary RAG, `IDENTITY_DISAMBIGUATION`, `PROPOSAL_CONFIRMATION` (Book, `SELECT_CANDIDATE`, Reschedule, Cancel), and `OPERATION_RESULT` (`CREATED`, `RESCHEDULED`, `CANCELLED`).
