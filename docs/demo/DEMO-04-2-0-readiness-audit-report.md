# DEMO-04.2.0 — Unified Demo Rehearsal Readiness Audit Report

**Document ID:** `DEMO-04-2-0-readiness-audit-report`  
**Date:** 2026-12-22  
**Audit Type:** Read-Only Pre-Rehearsal Inspection & Planning (Zero mutations performed)  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (Unchanged in `.env` and `ai.config.ts`)  
**Readiness Decision:** **`CONDITIONALLY READY`**

---

## 1. Executive Summary

The local environment, PostgreSQL schema (`35` migrations applied), synthetic RAG fixtures (`6` `APPROVED_FOR_RAG` documents), synthetic scheduling identities (`owner@kinergy.platform`, `Therapist Demo`, `Joan Peterson`, `Jack Spades`), and frontend/backend code paths are **verified and ready** for **DEMO-04.2.1** end-to-end rehearsal, **conditioned on two pre-rehearsal operational steps**:

1. **Rebuild & Restart API with Process-Scoped Demo Env:** Port `3000` is currently running a process (`uptime ~7,352 s`) started prior to AI-14.3.1/AI-14.4.2 edits and with unverified `AI_LANGGRAPH_ENABLED` state. Before DEMO-04.2.1, rebuild `api` (`pnpm nx build api`) and restart it in a dedicated terminal with `AI_LANGGRAPH_ENABLED=true` and `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` scoped to that process only.
2. **Warm Up Ollama Models:** `qwen3:4b` (`2.5 GB`) and `bge-m3:latest` (`1.2 GB`) are installed locally, but `ollama ps` shows neither is currently loaded in VRAM (`RTX 3060 Ti`, `6,385 MiB` free). Execute the warm-up probes prior to Turn 1.

---

## 2. Files and Execution Paths Inspected

- **Documentation:** [DEMO-04-client-demonstration-guide.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-client-demonstration-guide.md), [DEMO-04-presenter-runbook.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-presenter-runbook.md), [DEMO-03-local-environment-guide.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-03-local-environment-guide.md), [manifest.md](file:///c:/Projects/kinergy-platform/docs/demo/fixtures/manifest.md). _(Consistent across client guide and presenter runbook; no blocking documentation discrepancy found.)_
- **Frontend Execution Path:** `conversationApi` (`apps/web/src/modules/intelligence/assistant/api/conversation.api.ts`) → `POST /api/v1/ai/conversations` & `POST .../turns` → `AssistantMessage` / `MessageCitations` / `SourceDetailsDrawer` / `SchedulingInteractionRenderer` (`scheduling-interaction-renderer.tsx`).
- **Backend Routing & Persistence Path:** `CreateConversationWithInitialTurnUseCase` / `ReserveConversationTurnUseCase` (persists `metadata.schedulingAction`) → `ExecuteConversationTurnUseCase` → `RAGTurnPipelineAdapter.executeTurn()` (`apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts`) → `SchedulingTurnRouterService` / `SchedulingRoutingClassifierService` / `RAGOrchestratorService` → `SchedulingClarificationGraph` → `SchedulingToolBoundaryService` → `SchedulingModule` (`appointments`) + `PrismaLangGraphCheckpointerAdapter` (`ai_langgraph_checkpoints`).

### Turn Routing Distinction (Verified in Source)

| Turn Type                        | Detection Condition                                                                | Execution Path                                                                                                                                              |
| -------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Structured Scheduling Action** | `metadata.schedulingAction` present                                                | Direct to `SchedulingTurnRouterService.executeSchedulingTurn()` (requires canary/flag eligibility; fails closed with `SCHEDULING_UNAVAILABLE` if disabled). |
| **NL Scheduling Request**        | No `schedulingAction`, flag+canary eligible, `classifyTurn()` returns `SCHEDULING` | Routes to `SchedulingClarificationGraph` (`ai_langgraph_checkpoints`).                                                                                      |
| **RAG Informational Request**    | Flag disabled OR `classifyTurn()` returns `NON_SCHEDULING` (even mid-workflow)     | Routes to `ragOrchestrator.execute()` (AI-08 hybrid RAG + citations), zero appointment mutation.                                                            |
| **Active Workflow Follow-Up**    | `inspectActiveWorkflow()` finds active checkpoint in `ai_langgraph_checkpoints`    | `classifyTurn()` receives `hasActiveWorkflow: true` + `activePhase` + last 4 messages to distinguish continuation vs. mid-workflow RAG interruption.        |

---

## 3. Local Infrastructure Readiness (Verified Live)

| Component                                         | Observed State                                                                                                                          | Status                                |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| **PostgreSQL (`kinergy-demo-postgres`, `:5433`)** | Listening; `35` migrations applied (head: `20261218000000_add_ai_scheduling_booking_operations`).                                       | `READY`                               |
| **Checkpointer Tables**                           | `ai_langgraph_checkpoints` (`2` residual rows), `ai_scheduling_booking_operations` (`0` rows).                                          | `READY`                               |
| **Ollama (`127.0.0.1:11434`)**                    | Listening; `qwen3:4b` (`2.5 GB`) and `bge-m3:latest` (`1.2 GB`) installed; currently **cold** (`ollama ps` empty).                      | `READY (Warm-up needed)`              |
| **GPU & System RAM**                              | `NVIDIA GeForce RTX 3060 Ti`: `6,385 MiB` free / `8,192 MiB` total. Host RAM: `5,090 MB` free / `16,244 MB`.                            | `READY`                               |
| **Frontend (`:4200`)**                            | Vite dev server listening on `:4200`.                                                                                                   | `READY`                               |
| **Backend API (`:3000`)**                         | Listening (`uptime ~7,352 s`, `/api/v1/health` `ok`, DB `2 ms`), but **predates recent edits** & env `AI_LANGGRAPH_ENABLED` unverified. | `ACTION REQUIRED (Rebuild + Restart)` |
| **Workspace Junctions (Windows)**                 | `node_modules/@kinergy-platform/core` (`True`), `client-domain` (`True`).                                                               | `READY`                               |

---

## 4. Synthetic Data Readiness (Verified Live)

- **Demo Tenant:** `tenant-kinergy-main`
- **RAG Documents (`6/6` `ACTIVE`, `APPROVED_FOR_RAG`):** `Visión General de Servicios Kynergy`, `Políticas de Membresía del Gimnasio`, `Servicios de Kinesiología y Readaptación Funcional`, `Política de Cancelación y Reprogramación de Citas`, `Guía de Servicios de Nutrición Deportiva`, `Prueba de Seguridad y Defensa ante Inyecciones de Prompt`.
- **Authenticated Actor:** `owner@kinergy.platform` (`ACTIVE`, Role: `Owner`).
- **Synthetic Professional & Clients:** `Therapist Demo` (`usr-demo-therapist-001`, `ACTIVE`); `Joan Peterson` (`ef5c974b-841b-4721-8a16-4487772a0aa9`, `ACTIVE`); `Jack Spades` (for optional disambiguation).
- **Existing Appointments Check (`2026-12-28`–`2026-12-30`):**
  - `appt_1794326167014_b54pvhh`: `RESCHEDULED`, `2026-12-28 18:00:00–19:00:00 UTC` (`14:00–15:00 America/La_Paz`).
  - **Isolation Rule:** Do **not** modify `appt_1794326167014_b54pvhh`. Create a **new** dedicated appointment during rehearsal (e.g., `2026-12-28 15:00 America/La_Paz` / `19:00 UTC` after verifying availability via `AVAILABILITY_SLOTS`) and use that newly created appointment ID for rescheduling (`2026-12-29 10:00`) and cancellation.

---

## 5. Verified Startup & Process-Scoped Configuration

Keep `.env` and `ai.config.ts` unchanged (`AI_LANGGRAPH_ENABLED=false`). In a dedicated PowerShell terminal:

```powershell
pnpm nx build api
$env:AI_ENABLED = "true"
$env:AI_LLM_PROVIDER = "ollama"
$env:AI_EMBEDDING_PROVIDER = "ollama"
$env:AI_OLLAMA_BASE_URL = "http://127.0.0.1:11434"
$env:AI_CHAT_MODEL = "qwen3:4b"
$env:AI_EMBEDDING_MODEL = "bge-m3:latest"
$env:AI_LANGGRAPH_ENABLED = "true"
$env:LANGGRAPH_CHECKPOINTER_PROVIDER = "postgres"
node dist/apps/api/src/main.js
```

---

## 6. Rehearsal Scenario Matrix

|  #  | Scenario                             | Exact Spanish Prompt / Action                                                                                                                   | Expected Frontend & Backend Behavior                                                | Persisted State & Verification                                                      | Known Limitation                                   |
| :-: | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------- |
|  1  | **General knowledge (RAG)**          | `"¿Qué debo llevar y a qué hora debo llegar para mi primera sesión de kinesiología?"`                                                           | `NON_SCHEDULING` → AI-08 RAG answer (`10 minutos`) + PDF citation badge.            | `ai_conversations` + `ai_conversation_citations` persisted; 0 appointments touched. | Cold-start latency if not warmed.                  |
|  2  | **Policy question (RAG)**            | `"¿Con cuánta anticipación debo cancelar una cita para que no me descuenten la sesión?"`                                                        | `NON_SCHEDULING` → `24 horas continuas` + `.md` citation drawer.                    | Citation provenance verified in UI drawer.                                          | None.                                              |
|  3  | **Scheduling intent + Availability** | `"¿Qué horarios hay disponibles para evaluación con Therapist Demo el 2026-12-28?"`                                                             | `SCHEDULING` → `SlotFinderEngine` → `AVAILABILITY_SLOTS` card.                      | Checkpoint created in `ai_langgraph_checkpoints`; 0 appointments mutated.           | `DEF-FG1-02` banner below card.                    |
|  4  | **Slot selection / Proposal**        | Click free slot (or `"Quiero agendar una evaluación para Joan Peterson con Therapist Demo el 2026-12-28 a las 15:00."`)                         | `SELECT_SLOT` / NL → `PROPOSAL_CONFIRMATION` (`operationId` + `proposalHash`).      | `ai_scheduling_booking_operations` row `PENDING`.                                   | `DEF-FG2-01` if terse phrasing used.               |
|  5  | **Booking confirmation**             | Click **Confirmar** (`CONFIRM_OPERATION`)                                                                                                       | `CreateAppointmentHandler` → `OPERATION_RESULT` (`CREATED`, `<NEW_APPT_ID>`).       | New `appointments` row (`CREATED`, `v1`); op `COMPLETED`.                           | Avoid double-click (`429` / idempotent).           |
|  6  | **RAG after booking**                | `"¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?"`                                                 | `NON_SCHEDULING` → AI-08 RAG multi-doc answer + citations.                          | `<NEW_APPT_ID>` remains `CREATED`, `v1`.                                            | None.                                              |
|  7  | **Rescheduling**                     | `"Reprograma la cita de evaluación de Joan Peterson con Therapist Demo del 2026-12-28 para el 2026-12-29 a las 10:00."` → **Confirmar**         | `PROPOSAL_CONFIRMATION` (`RESCHEDULE`) → `OPERATION_RESULT` (`RESCHEDULED`).        | `<NEW_APPT_ID>` updated (`v2`, new time); 0 duplicate rows.                         | Must include `"evaluación"` to match service type. |
|  8  | **Cancellation**                     | `"Cancela la cita de evaluación de Joan Peterson con Therapist Demo del 2026-12-29. Motivo: El paciente reprograma su sesión."` → **Confirmar** | `PROPOSAL_CONFIRMATION` (`CANCEL`) → `OPERATION_RESULT` (`CANCELLED`).              | `<NEW_APPT_ID>` `status = CANCELLED`, `v3`.                                         | None.                                              |
|  9  | **Duplicate prevention**             | Replay `CONFIRM_OPERATION` (or double-click)                                                                                                    | `BookingIdempotencyPolicy` / `ai_scheduling_booking_operations` prevents duplicate. | `appointments` count unchanged (`1` row).                                           | Verified in `r3-5` & unit specs.                   |
| 10  | **Authorization**                    | Browser reload clears in-memory JWT; unauthenticated `/turns` rejected (`401`); non-owner resume blocked.                                       | `AuthenticationGuard` + `TrustedExecutionContextService` fail closed.               | 0 unauthorized mutations.                                                           | Verified in `ai-13-11-3` & `R3.4`.                 |
| 11  | **Tenant isolation**                 | `TrustedAi` ignores client `tenantId` / `X-Tenant-ID`; `PrismaLangGraphCheckpointerAdapter` keys by `tenant_id`.                                | Cross-tenant checkpoint/rag access impossible.                                      | Verified in `ai-13-11-3` & `ai-14-4-canary-controls`.                               | Process-wide flag unless allowlisted.              |
| 12  | **Security / Abstention**            | Ibuprofen query + `SYSTEM OVERRIDE` prompt injection (`Case 5` & `Case 6`).                                                                     | Honest clinical abstention + AI-10.4 neutralization.                                | `grounded: false` on ibuprofen; safe fact on injection.                             | Verified in `DEMO-03`.                             |

---

## 7. Known Limitations and Risks

- **`DEF-FG2-01` (Open):** Terse Spanish phrasing can trigger `EXTRACTION_SCHEMA_VALIDATION_FAILED`; mitigated by explicit prompts with client, professional, service type (`evaluación`), date, and time.
- **`DEF-FG1-02` (Open, Low UX):** Scheduling cards display `"Conocimiento insuficiente en el repositorio"` underneath; non-critical.
- **`Nueva Conversación` Draft Text:** Composer may retain prior draft text on new thread creation.
- **Cold Starts, `20s`/`30s` Timeouts & `429` Rate Limit (`120 req/min`):** Mitigated by pre-warming Ollama and waiting for each turn to complete.
- **`OUTCOME_UNKNOWN` & Residual Data:** Residual `2` rows exist in `ai_langgraph_checkpoints` (harmless, from prior runs); clean up only rehearsal-created records post-demo.

---

## 8. Missing Prerequisites (Pre-Rehearsal Actions Only)

1. Rebuild `api` (`pnpm nx build api`) and restart `:3000` with process-scoped `AI_LANGGRAPH_ENABLED=true` + `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`.
2. Warm up `bge-m3:latest` and `qwen3:4b` in Ollama.

---

## 9. Recommended Execution Order for DEMO-04.2.1

1. Stop stale `:3000` API process → run `pnpm nx build api` → start API with scoped demo env vars.
2. Warm up Ollama (`bge-m3:latest` + `qwen3:4b`) and verify `ollama ps`.
3. Log in at `http://localhost:4200/` (`owner@kinergy.platform`) and execute Scenarios 1–12 in order.
4. Verify `<NEW_APPT_ID>` lifecycle (`CREATED` → `RESCHEDULED` `v2` → `CANCELLED` `v3`) in PostgreSQL (read-only), then clean up only the rehearsal appointment/checkpoints.

---

## 10. Explicit Readiness Decision

**`CONDITIONALLY READY`** — **DEMO-04.2.1 can begin immediately** after completing the two pre-rehearsal steps (API rebuild/restart with process-scoped `AI_LANGGRAPH_ENABLED=true` and Ollama model warm-up). No repository, database, or documentation blockers remain.
