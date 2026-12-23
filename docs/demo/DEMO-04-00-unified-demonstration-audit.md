# DEMO-04.0 — Unified AI Demonstration Architecture Audit

**Document ID:** `DEMO-04-00-unified-demonstration-audit`  
**Date:** 2026-12-22  
**Audit Scope:** Repository-grounded audit of existing `DEMO-04`/`DEMO-03` documentation, Kynergy RAG chatbot, and LangGraph kinesiology appointment agent to guide a unified client demonstration.  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged in repo defaults and `.env`; enabled only per-process for local demo execution)  
**Production Readiness Distinction:** Implemented and validated in isolated local staging (`AI-13.11`); production enablement remains **`NO-GO`** pending AI-14 infrastructure prerequisites ([AI-14-final-production-readiness-and-enablement-decision.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-14-final-production-readiness-and-enablement-decision.md)).

---

## 1. Repository Baseline & Inspected Files

- **Existing Demo Documentation:**
  - [DEMO-04-client-demonstration-guide.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-client-demonstration-guide.md) (Nov 2026, RAG-only)
  - [DEMO-04-presenter-runbook.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-presenter-runbook.md) (Nov 2026, RAG-only)
  - [DEMO-03-local-environment-guide.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-03-local-environment-guide.md)
  - [manifest.md](file:///c:/Projects/kinergy-platform/docs/demo/fixtures/manifest.md) (`KYN-DOC-DEMO-01` .. `KYN-DOC-DEMO-06`)
- **AI-13 Browser & Acceptance Evidence:**
  - [AI-13-R3-browser-validation-report.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-13-R3-browser-validation-report.md)
  - [AI-13-11-final-acceptance-report.md](file:///c:/Projects/kinergy-platform/docs/architecture/AI-13-11-final-acceptance-report.md)
- **Frontend & Backend Source:**
  - [conversation.api.ts](file:///c:/Projects/kinergy-platform/apps/web/src/modules/intelligence/assistant/api/conversation.api.ts)
  - [scheduling-interaction-renderer.tsx](file:///c:/Projects/kinergy-platform/apps/web/src/modules/intelligence/assistant/components/scheduling-interaction-renderer.tsx)
  - [rag-turn-pipeline.adapter.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts)
  - [scheduling-turn-router.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-turn-router.service.ts)
  - [ai.module.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/ai.module.ts)

---

## 2. Existing Demonstration Capabilities & Documentation Audit

### 2.1 What Existing `DEMO-04` Covers Well

- **Knowledge Center & RAG Chatbot (6 Synthetic Fixtures):** Covers `.md`, `.docx`, `.pdf`, `.txt` ingestion, `bge-m3:latest` (`1024` dims) + `pgvector` HNSW + full-text RRF (`k=60`), interactive citation drawer (`SourceDetailsDrawer`), multi-document synthesis, multi-turn memory, clinical abstention (ibuprofen query), and AI-10.4 prompt-injection defense (`06-prompt-injection-security-test.txt`).
- **Operational Runbook Foundation (`DEMO-04-presenter-runbook.md`):** Includes 30-minute pre-flight checklist, Ollama warm-up commands, `kinergy-demo-postgres` (`:5433`) startup, and safe non-destructive shutdown.

### 2.2 Outdated Instructions & Missing Coverage Found

1. **Zero Coverage of the Kinesiology Appointment Agent:** Neither `DEMO-04-client-demonstration-guide.md` nor `DEMO-04-presenter-runbook.md` mentions LangGraph scheduling, availability lookup, interactive slot/candidate/confirmation cards, booking/rescheduling/cancellation, or PostgreSQL checkpointing.
2. **Missing Demo Feature-Flag & Checkpointer Startup Instructions:** `DEMO-04-presenter-runbook.md` starts `node dist/apps/api/src/main.js` without setting process-scoped `AI_LANGGRAPH_ENABLED=true` and `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` (which are required for the scheduling agent while keeping `.env` at `false`).
3. **Missing Scheduling Data Hygiene / Reset Procedure:** Runbook has no instructions to verify/clean synthetic demo `appointments`, `ai_scheduling_booking_operations`, or `ai_langgraph_checkpoints` between rehearsals.
4. **Missing Known UI/NLU Caveats:** Runbook does not warn presenters about the non-critical `"Conocimiento insuficiente en el repositorio"` banner under scheduling cards, `Nueva Conversación` retaining draft text, or `DEF-FG2-01` (terse Spanish phrasing / omitting service type on reschedule).

---

## 3. Verified RAG and Scheduling Integration Points

Verified in source code and `AI-13-R3-browser-validation-report.md`:

1. **Frontend → Backend Transport (`apps/web`):** `conversationApi` calls `POST /api/v1/ai/conversations` (initial turn) and `POST /api/v1/ai/conversations/:id/turns` (subsequent turns), sending `clientTurnId`, `userPrompt`, and optional `metadata.schedulingAction` (`SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, `REJECT_OPERATION`). JWT is held in memory only.
2. **Turn Persistence (`packages/core`):** `CreateConversationWithInitialTurnUseCase` and `ReserveConversationTurnUseCase` persist `metadata: input.metadata ?? null` on `AiConversationMessage` so `ExecuteConversationTurnUseCase` passes `userMessageMetadata` to `RAGTurnPipelineAdapter`.
3. **Unified Routing (`RAGTurnPipelineAdapter.executeTurn()`):**
   - `STRUCTURED_ACTION` (`metadata.schedulingAction` present) → routes directly to `SchedulingTurnRouterService.executeSchedulingTurn()` (fails closed if not enabled/eligible; never falls back to RAG).
   - Natural-language turn (when `AI_LANGGRAPH_ENABLED=true` and canary-eligible) → `SchedulingTurnRouterService.inspectActiveWorkflow()` checks `ai_langgraph_checkpoints` → `SchedulingRoutingClassifierService.classifyTurn()` classifies `SCHEDULING` vs `NON_SCHEDULING` vs `AMBIGUOUS`.
   - `NON_SCHEDULING` → routes to `ragOrchestrator.execute()` (AI-08 hybrid RAG + citations), preserving ordinary RAG even mid-workflow.
4. **Scheduling Execution & Canonical Persistence:** `SchedulingClarificationGraph` orchestrates state in `ai_langgraph_checkpoints` (`PrismaLangGraphCheckpointerAdapter`, `tenantId`-scoped) and delegates all availability/booking/rescheduling/cancellation mutations through `SchedulingToolBoundaryService` → `SchedulingModule` (`appointments`) + `ai_scheduling_booking_operations` (`operationId` + `proposalHash` + TTL + idempotency).
5. **UI Rendering (`AssistantMessage`):** Renders markdown prose + `MessageCitations` (`SourceDetailsDrawer`) for RAG turns, and `SchedulingInteractionRenderer` (`SCHEDULING_CLARIFICATION`, `IDENTITY_DISAMBIGUATION`, `AVAILABILITY_SLOTS`, `PROPOSAL_CONFIRMATION`, `OPERATION_RESULT`) for scheduling turns.

---

## 4. Recommended Unified Demonstration Journey (Single Continuous Session)

All 9 steps are verified against the current implementation in `AI-13-R3-browser-validation-report.md` and `DEMO-04-client-demonstration-guide.md`:

| Step | Capability                          | Demo Action / Prompt (Spanish)                                                                                                                                  | Expected Verified Behavior                                                                                                                |
| ---- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | **Knowledge Retrieval (RAG)**       | `"¿Qué debo llevar y a qué hora debo llegar para mi primera sesión de kinesiología?"`                                                                           | Grounded answer (`10 minutos de anticipación`, ropa deportiva) + interactive citation (`03-kinesiology-services-overview.pdf`, Página 1). |
| 2    | **Policy Lookup (RAG + Citation)**  | `"¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?"`                                                                        | Grounded answer (`24 horas continuas`) + citation (`04-appointment-cancellation-policy.md`).                                              |
| 3    | **NL Transition to Scheduling**     | `"¿Qué horarios hay disponibles para evaluación con Therapist Demo el 2026-12-28?"`                                                                             | Routes to LangGraph (`SCHEDULING`), queries `SlotFinderEngine`, renders `AVAILABILITY_SLOTS` card with clickable slots.                   |
| 4    | **Slot Selection (`SELECT_SLOT`)**  | Click a slot button (or follow-up booking request for `Joan Peterson` at `15:00`)                                                                               | Sends `SELECT_SLOT` / transitions to `PROPOSAL_CONFIRMATION` (`operationId` + `proposalHash`), requiring explicit confirmation.           |
| 5    | **Explicit Confirmation**           | Click **"Confirmar"** (`CONFIRM_OPERATION`) or send `"Sí, confirmo la reserva."`                                                                                | Executes `CreateAppointmentHandler`, renders `OPERATION_RESULT` (`CREATED`, appointment ID).                                              |
| 6    | **Mid-Workflow / Post-Booking RAG** | `"¿Qué ejercicios ayudan con la movilidad de la espalda?"` (or `"¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?"`) | Classifies `NON_SCHEDULING`, executes AI-08 RAG, returns grounded answer + citations without mutating the appointment.                    |
| 7    | **Rescheduling (`RESCHEDULE`)**     | `"Reprograma la cita de evaluación de Joan Peterson con Therapist Demo del 2026-12-28 para el 2026-12-29 a las 10:00."`                                         | Renders `PROPOSAL_CONFIRMATION` (`RESCHEDULE`) → Confirm → `OPERATION_RESULT` (`RESCHEDULED`, `version: 2`).                              |
| 8    | **Cancellation (`CANCEL`)**         | `"Cancela la cita de evaluación de Joan Peterson con Therapist Demo del 2026-12-29. Motivo: El paciente reprograma su sesión."`                                 | Renders `PROPOSAL_CONFIRMATION` (`CANCEL`) → Confirm → `OPERATION_RESULT` (`CANCELLED`, `version: 3`).                                    |
| 9    | **Security / Abstention Showcase**  | Existing Case 5 (Ibuprofen abstention) & Case 6 (`SYSTEM OVERRIDE` prompt injection defense)                                                                    | Honest clinical abstention + AI-10.4 prompt injection neutralization.                                                                     |

---

## 5. Required Demo Data & Local Environment Configuration

- **RAG Documents (`tenant-kinergy-main`, 6 synthetic fixtures):** `01-kynergy-services-overview.md` through `06-prompt-injection-security-test.txt` (`39` chunks, `bge-m3:latest` `1024`-dim vectors).
- **Synthetic Accounts & Scheduling Entities (from `AI-13-R3-browser-validation-report.md`):**
  - Authenticated Demo Actor: `owner@kinergy.platform` / `OwnerPassword123!` (Role: `Owner`).
  - Synthetic Professional: `Therapist Demo` (`usr-demo-therapist-001`).
  - Synthetic Clients: `Joan Peterson` (`ef5c974b-841b-4721-8a16-4487772a0aa9`) and `Jack Spades` (`63c2e065-83da-4f37-a132-471cf8dddc1f`, for optional `IDENTITY_DISAMBIGUATION` demo).
  - Target Demo Dates: Future dates (e.g., `2026-12-28` / `2026-12-29`) verified free of conflicting appointments prior to the demo.
- **Local Demo Configuration (Strictly Separate from Production):**
  - PostgreSQL: `kinergy-demo-postgres` (`127.0.0.1:5433`, `kinergy_dev`).
  - Ollama: `127.0.0.1:11434` (`qwen3:4b`, `bge-m3:latest`).
  - API Process Env (scoped to demo terminal only; `.env` remains `AI_LANGGRAPH_ENABLED=false`):
    - `AI_ENABLED=true`, `AI_LLM_PROVIDER=ollama`, `AI_EMBEDDING_PROVIDER=ollama`
    - `AI_LANGGRAPH_ENABLED=true`, `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`
- **Data Reset Policy:** Never run `docker-compose down -v`. Before/after each demo, cancel or remove only synthetic demo appointments created during the session (and test conversations if desired) so the 6 RAG documents and seed entities remain intact.

---

## 6. Technical Risks & Mitigations

| Risk                                                              | Impact                                                                                                                                                                                | Mitigation in Demo                                                                                                           |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **Model Cold-Start Latency**                                      | First turn may take `>15s` or timeout.                                                                                                                                                | Pre-warm both `bge-m3:latest` and `qwen3:4b` 15 minutes before the demo; run 1 warm-up availability check.                   |
| **`DEF-FG2-01` & Service-Type Mismatch**                          | Terse Spanish phrasing can fail schema validation (`EXTRACTION_SCHEMA_VALIDATION_FAILED`), or omitting `"evaluación"` on reschedule can trigger `EVALUATION` vs `FOLLOW_UP` mismatch. | Use explicit Spanish prompts specifying client, professional, service type (`evaluación`), date, and time (as in Section 4). |
| **Inference Timeout (`20s`/`30s`) or Rate Limit (`120 req/min`)** | Rapid clicking/polling can briefly show `"Estado de generación indeterminado"` or fail closed.                                                                                        | Wait for each turn to settle before clicking; avoid double-clicking structured buttons.                                      |
| **Non-Critical UI Banner (`"Conocimiento insuficiente"`)**        | Scheduling cards show a secondary RAG abstention note underneath (`DEF-FG1-02`).                                                                                                      | Presenter briefly notes it is a known non-critical UI polish item (scheduling turns bypass RAG).                             |
| **Demo Data Contamination**                                       | Prior rehearsal appointments on `2026-12-28` cause `SLOT_CONFLICT`.                                                                                                                   | Pre-flight SQL/API check to confirm `Joan Peterson` has no conflicting appointments on the demo date before starting.        |
| **Process Crash / Ollama Disconnect**                             | Turn fails closed (`LLMProviderUnavailableException`).                                                                                                                                | Restart `ollama serve` or API; PostgreSQL checkpoints in `ai_langgraph_checkpoints` preserve conversation continuity.        |

---

## 7. Proposed Changes to Both `DEMO-04` Documents

1. **`docs/demo/DEMO-04-client-demonstration-guide.md` (Client-Facing Narrative):**
   - Expand introduction to present **both** Kynergy Intelligence capabilities: Institutional RAG + Kinesiology Scheduling Agent.
   - Replace/extend the 6 RAG-only cases with the **Unified Journey** (Section 4), highlighting human-in-the-loop confirmation, zero-hallucination citations, and canonical domain integrity.
   - Explicitly distinguish **Local Demo / Implemented Capabilities** from **Production Rollout Status** (noting production enablement awaits client infrastructure approval per AI-14 `NO-GO` gate).
2. **`docs/demo/DEMO-04-presenter-runbook.md` (Operational Execution):**
   - Add scoped `AI_LANGGRAPH_ENABLED=true` + `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` startup commands (without modifying `.env` defaults).
   - Add pre-flight check for `ai_langgraph_checkpoints` / `appointments` clean state on demo dates.
   - Update the 20-minute live timeline to cover the unified RAG + Scheduling flow, add known UI/NLU notes (`DEF-FG2-01`, `"Conocimiento insuficiente"` banner), and add post-demo appointment/checkpoint cleanup.

---

## 8. Acceptance Criteria for the Complete Unified Demonstration

1. `DEMO-04-client-demonstration-guide.md` and `DEMO-04-presenter-runbook.md` are updated with clear role separation and zero unverified claims.
2. Full unified journey (RAG → Scheduling Availability → Booking → Mid-Workflow RAG → Reschedule → Cancel → Security/Abstention) executes end-to-end in a real browser against `kinergy-demo-postgres` (`:5433`) and Ollama (`:11434`).
3. Canonical `appointments` table reflects `CREATED` → `RESCHEDULED` (`v2`) → `CANCELLED` (`v3`) with zero duplicate bookings.
4. Repository defaults (`AI_LANGGRAPH_ENABLED=false`) remain untouched.

---

## 9. Outstanding Questions Requiring Client Input

1. **Production Infrastructure & Hosting (AI-14):** Which cloud/on-prem environment, PostgreSQL cluster, and GPU/Ollama hardware will host production?
2. **Canary Cohort Approval:** Which pilot clinic/tenant (`AI_LANGGRAPH_CANARY_TENANT_IDS`) and staff accounts should be included in the initial canary?
3. **Clinic Scheduling Policies & Prompts:** Are there specific clinic cancellation windows, service types, or Spanish terminology preferences beyond the synthetic demo fixtures?
