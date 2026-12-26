# DEMO-05.4.1 — Live Booking Verification Readiness Report

**Audit Type:** Strictly Read-Only Pre-Verification Audit  
**Date:** 2026-12-26  
**Verdict:** **`READY WITH LIMITATIONS`**

> [!IMPORTANT]
> **No Database or Application State Mutated:** No SQL was executed, no appointments were created/modified/cancelled, no services were started/stopped, and no `.env` files or feature-flag defaults (`AI_LANGGRAPH_ENABLED=false`, `RECURRENCE_API_ENABLED=false`) were altered.

---

## 1. Environment Readiness Findings

| Component                                | Endpoint / Binary                          | Observed Status            | Notes                                                                                                                                                                                    |
| :--------------------------------------- | :----------------------------------------- | :------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **PostgreSQL (`kinergy-demo-postgres`)** | `127.0.0.1:5433` (`kinergy_dev`)           | **REACHABLE & UP TO DATE** | Container `Up 3 hours (healthy)`; `pnpm prisma migrate status` reports 41 migrations, `Database schema is up to date!`.                                                                  |
| **Ollama**                               | `127.0.0.1:11434` (`ollama.exe` installed) | **UNREACHABLE (Stopped)**  | `ollama.exe` is installed at `C:\Users\MI EQUIPO\AppData\Local\Programs\Ollama\ollama.exe`, but the daemon is not running; `qwen3:4b` and `bge-m3` could not be queried via `/api/tags`. |
| **Backend API**                          | `127.0.0.1:3000` (`/api/v1/health`)        | **NOT RUNNING**            | TCP connect to `127.0.0.1:3000` failed.                                                                                                                                                  |
| **Frontend Web SPA**                     | `127.0.0.1:4200`                           | **NOT RUNNING**            | TCP connect to `127.0.0.1:4200` failed.                                                                                                                                                  |

### Required Process-Scoped Overrides for `DEMO-05.4.2` (Local Demo Process Only)

Repository defaults in `.env` and `apps/api/src/config/env.validation.ts` keep `AI_LANGGRAPH_ENABLED=false` and `RECURRENCE_API_ENABLED=false`. When `DEMO-05.4.2` starts the local API process, it must apply these **process-scoped** environment variables without modifying `.env`:

- `AI_ENABLED=true`
- `AI_LLM_PROVIDER=ollama`
- `AI_EMBEDDING_PROVIDER=ollama`
- `AI_OLLAMA_BASE_URL=http://127.0.0.1:11434`
- `AI_CHAT_MODEL=qwen3:4b`
- `AI_EMBEDDING_MODEL=bge-m3:latest`
- `AI_LANGGRAPH_ENABLED=true`
- `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`

---

## 2. Real Runtime Booking Path & Verification

Source inspection confirms the following end-to-end runtime chain:

1. **Frontend Assistant Submission:** `ChatWorkspace` (`apps/web/src/modules/intelligence/assistant/components/chat-workspace.tsx`) → `useGenerationLifecycle.submitMessage` (`apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`) → `POST /api/v1/ai/conversations` and `POST /api/v1/ai/conversations/:id/turns`.
2. **Backend Conversation & Routing:** `AiConversationController` (`apps/api/src/ai/conversation/ai-conversation.controller.ts`) → `RAGTurnPipelineAdapter.executeTurn` (`apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts`) → `SchedulingRoutingClassifierService.classifyTurn` → `SchedulingTurnRouterService.executeSchedulingTurn` (`DEFAULT_FACILITY_TIMEZONE = 'America/La_Paz'`).
3. **Checkpoint Recovery & NL Slot Selection:** `SchedulingConversationContinuityService` + `SchedulingWorkflowRecoveryPolicy` retain `phase: 'COMPLETED'` + `validatedState.availabilityResult` across turns. `SchedulingClarificationGraph.extractNode` (`apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`) invokes `SchedulingSlotSelectionResolver` (`apps/api/src/ai/agent/services/scheduling-slot-selection.resolver.ts`), mapping unique Spanish NL selections directly to `handleStructuredActionExtract` (`SELECT_SLOT`), promoting `CHECK_AVAILABILITY` → `CREATE_APPOINTMENT` → `prepare_booking` (`PROPOSAL_CONFIRMATION`).
4. **Confirmation & Booking Safety:** Slot selection never invokes `create_appointment`. Explicit confirmation (`"Sí, confirmo..."` or `CONFIRM_OPERATION`) routes to `executeBookingNode` → `SchedulingToolBoundaryService` → `CreateAppointmentToolHandler` → `SchedulingBookingService` (`apps/api/src/ai/agent/services/scheduling-booking.service.ts`) → `CreateAppointmentHandler` (`packages/core/src/scheduling/application/appointment/handlers/create-appointment.handler.ts`) → `PrismaAppointmentRepository.save`.
5. **Authoritative Calendar & Cache Invalidation:**
   - Upon `OPERATION_RESULT` (`CREATED`), `useGenerationLifecycle.invalidateSchedulingCachesIfMutated` invalidates `schedulingQueryKeys.all`, and `SchedulingOutcomeCard` renders `Ver en calendario` → `/scheduling`.
   - `CalendarPage` (`apps/web/src/modules/scheduling/routes/calendar-page.tsx`) queries `GET /api/v1/scheduling/appointments` → `FindAppointmentsByRangeHandler` → `PrismaAppointmentRepository.findAppointmentsByRangeForTenant` (enforcing `tenantId` and `ownershipStatus IN ('VERIFIED', 'RECONCILED')`) and renders in `FACILITY_TIMEZONE = 'America/La_Paz'` (`calendar-date.utils.ts`).

---

## 3. Seed-Data Suitability (`prisma/seeds/demo-fixtures.seed.ts`)

| Entity                               | Seeded Identifier / Value                                                                                        | Suitability                                                                            |
| :----------------------------------- | :--------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------- |
| **Actor (Login)**                    | `owner@kinergy.platform` (or `reception.demo@kinergy.platform` / `usr-demo-reception-001`)                       | Full scheduling & AI conversation permissions.                                         |
| **Client**                           | **Jane Doe** (`cli-seed-jane-01`, `ACTIVE`)                                                                      | Guaranteed by `demo-fixtures.seed.ts`.                                                 |
| **Professional**                     | **Therapist Demo** (`usr-demo-therapist-001`, `therapist.demo@kinergy.platform`)                                 | `IdentityProfessionalLookupAdapter` resolves `"Therapist Demo"` from email local-part. |
| **Active Rooms**                     | `room-seed-kinesio-01` (`Room 1 - Kinesiology Therapy Suite`, `AVAILABLE`), `room-seed-consult-02` (`AVAILABLE`) | Both active and bookable.                                                              |
| **Service Type**                     | `TREATMENT` (60 min standard duration per `DefaultAppointmentDurationPolicy`)                                    | Supported by `AppointmentTypeEnum` and `SchedulingClarificationGraph`.                 |
| **Pre-Existing Seeded Appointments** | `2026-10-02`, `2026-11-03`, `2026-11-04`                                                                         | No conflicts in January 2027.                                                          |

---

## 4. Proposed Safe Test Scenario

- **Target Date:** `2027-01-05` (Tuesday — 10 days after `2026-12-26`, within `BookingWindowPolicy` bounds of `>= 2 hours` and `<= 90 days`).
- **Local Time (`America/La_Paz`, UTC-4):** `10:00` – `11:00`
- **Canonical UTC Persistence:** `2027-01-05T14:00:00.000Z` – `2027-01-05T15:00:00.000Z`
- **Pre-Test Read-Only Verification Endpoint:**
  `GET /api/v1/scheduling/appointments?startDate=2027-01-05T04:00:00.000Z&endDate=2027-01-06T03:59:59.999Z` (confirm 0 pre-existing appointments on `2027-01-05`).
- **Conversational Flow:**
  1. `"Hola, ¿qué horarios hay disponibles para Jane Doe con Therapist Demo el 2027-01-05 para tratamiento?"` → `AVAILABILITY_SLOTS`
  2. `"Prefiero el de las diez."` (or `"Me sirve el segundo horario."` depending on offered list) → `PROPOSAL_CONFIRMATION` (`10:00` / `2027-01-05T14:00:00.000Z`)
  3. `"Sí, confirmo la reserva."` → `OPERATION_RESULT` (`CREATED`, returns `appointmentId`)

---

## 5. Mutation and Cleanup Safeguards

1. **Unique Identification:** Capture the exact `appointmentId` from the `OPERATION_RESULT` payload (and `GET /api/v1/scheduling/appointments` response for `2027-01-05` with `clientId = 'cli-seed-jane-01'`).
2. **Distinguishing from Seeded Records:** All seeded appointments are in Oct–Nov 2026; `2027-01-05` has zero seeded records.
3. **Single-Creation Verification:** Assert `GET /api/v1/scheduling/appointments` for `2027-01-05` returns `length === 1` matching `appointmentId` and `status === 'SCHEDULED'`.
4. **Duplicate / Retry Safety:** `PrismaSchedulingBookingOperationStoreAdapter` (`ai_scheduling_booking_operations` + `pg_advisory_xact_lock`) and `CreateAppointmentHandler` (`BookingIdempotencyPolicy` + `ConflictDetectionService`) prevent duplicate creation on retry or same-slot re-confirmation.
5. **Post-Verification Cleanup:** Cancel the exact test appointment via the standard application API (`POST /api/v1/scheduling/appointments/:id/cancel` with an operational test-cleanup reason) or, if hard removal is desired in local `kinergy_dev`, delete only the exact `appointmentId` row (and its `ai_scheduling_booking_operations` / `ai_langgraph_checkpoints` rows scoped to that `conversationId`) rather than broad table truncation.

---

## 6. Browser Verification Procedure & Instrumentation

- **Instrumentation:** Chrome DevTools via the `browser` subagent (DOM assertions, network/console inspection, screenshots).
- **Procedure:**
  1. Navigate to `http://localhost:4200/` and log in with `owner@kinergy.platform`.
  2. Open `/intelligence/chat` and start a new conversation.
  3. Send the `2027-01-05` availability prompt; verify `AvailabilitySlotSelector` renders `America/La_Paz` slots.
  4. Send natural-language Spanish slot selection; verify `SchedulingProposalConfirmation` renders `10:00` (`America/La_Paz`) without creating an appointment.
  5. Confirm explicitly; verify `SchedulingOutcomeCard` renders `Cita agendada` and `Ver en calendario`.
  6. Click `Ver en calendario` (navigates to `/scheduling` without browser reload) and advance/navigate calendar to `2027-01-05`.
  7. Verify `Jane Doe` / `10:00 AM – 11:00 AM` renders in Day/Week/Month view.

---

## 7. Known Risks and Unresolved Prerequisites

- **Services Not Running:** Ollama (`11434`), API (`3000`), and Web (`4200`) must be started before `DEMO-05.4.2`, and `qwen3:4b` + `bge-m3:latest` must be confirmed loaded in Ollama.
- **LLM Extraction Latency:** Cold-start `qwen3:4b` inference can approach turn budget limits; warm up Ollama before running the browser test.
- **Client Tenant Note:** `Client` records do not carry a `tenantId` column (`ClientModuleLookupAdapter`); `Appointment` enforces `tenantId` strictly.
