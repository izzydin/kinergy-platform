# DEMO-05.0 — End-to-End Appointment Booking Readiness Audit

**Audit Type:** Strictly Read-Only Readiness Audit  
**Date:** 2026-12-26  
**Scope:** Conversational scheduling entry point, LangGraph orchestration, appointment domain invariants & persistence, calendar integration, and verification evidence for a complete natural-language appointment-booking demonstration.

---

## 1. Executive Verdict

**Verdict: `NOT READY`**

The core scheduling and conversational infrastructure is **substantially implemented**: `RAGTurnPipelineAdapter`, `SchedulingRoutingClassifierService`, `SchedulingTurnRouterService`, `SchedulingClarificationGraph`, `SchedulingBookingService`, `CreateAppointmentHandler`, `PrismaAppointmentRepository`, the chat `SchedulingInteractionRenderer` suite, and `CalendarPage` all exist and respect Clean/Hexagonal Architecture boundaries.

However, **four concrete blockers** prevent a reliable, live client demonstration of the complete 9-step journey (_chat → availability slots → slot selection → confirmation → persisted appointment → visible in calendar_):

1. **Facility Timezone Split (`America/La_Paz` vs `America/New_York`):** Chat/LangGraph hardcodes `America/La_Paz` (UTC-4) while the Calendar UI hardcodes `America/New_York` (UTC-5 in winter), causing appointments booked via chat (e.g., `10:00`) to appear shifted by 1 hour (`09:00 AM`) on the calendar.
2. **Missing Calendar Cache Invalidation After Chat Booking:** `useGenerationLifecycle` does not invalidate `schedulingQueryKeys` when `OPERATION_RESULT` (`CREATED`) is received, and `useAppointmentsList` uses `staleTime: 30 * 1000`. Navigating from Chat to Calendar within 30 seconds without a manual page reload can display stale pre-booking data.
3. **Natural-Language Slot Selection Routing Gap:** After `CHECK_AVAILABILITY` returns `AVAILABILITY_SLOTS`, clicking a UI slot button (`SELECT_SLOT`) promotes the intent to `CREATE_APPOINTMENT`, but typing a natural-language slot selection (e.g., _"quiero el de las 10:00"_) without repeating _"agendar"_ leaves `effectiveIntent` as `CHECK_AVAILABILITY` in `mergeExtractionWithPriorState`, re-running availability instead of advancing to `prepare_booking`.
4. **Unverified Live HTTP-to-DB & Browser Mutating Flow:** No test currently verifies `POST /api/v1/ai/conversations` → `POST /api/v1/ai/conversations/:id/turns` → `GET /api/v1/scheduling/appointments` → `CalendarPage` rendering in a live browser (`r3-3-backend-smoke.integration.spec.ts` invokes `RAGTurnPipelineAdapter.executeTurn` in-process, and `DEMO-04` was strictly non-mutating).

> [!IMPORTANT]
> `AI_LANGGRAPH_ENABLED=false` and `RECURRENCE_API_ENABLED=false` remain the repository defaults (`apps/api/src/config/env.validation.ts`). Any live demo must enable `AI_LANGGRAPH_ENABLED=true` and `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` **only** in the local demo API process environment, preserving repository defaults.

---

## 2. Current End-to-End Workflow Diagram

```mermaid
flowchart TD
    U["User in ChatWorkspace (/intelligence/chat)"] -->|"useGenerationLifecycle.submitMessage"| API["AiConversationController<br/>POST /api/v1/ai/conversations & /:id/turns"]
    API -->|"IRAGTurnPipelinePort"| PIPE["RAGTurnPipelineAdapter.executeTurn"]
    PIPE -->|"AI_LANGGRAPH_ENABLED=false (default)"| RAG["AI-08 RAG Pipeline"]
    PIPE -->|"structured schedulingAction"| RTR["SchedulingTurnRouterService.executeSchedulingTurn"]
    PIPE -->|"NL + AI_LANGGRAPH_ENABLED=true"| CLS["SchedulingRoutingClassifierService.classifyTurn"]
    CLS -->|"NON_SCHEDULING"| RAG
    CLS -->|"AMBIGUOUS"| AMB["Clarification response (no graph)"]
    CLS -->|"SCHEDULING"| RTR

    RTR -->|"SchedulingConversationContinuityService"| GRAPH["SchedulingClarificationGraph"]
    GRAPH --> EXT["extractNode<br/>(NL extractor or handleStructuredActionExtract)"]
    EXT -->|"AWAITING_CONFIRMATION + confirm/reject"| CONF["handleConfirmationNode"]
    EXT -->|"gather/clarify"| NORM["normalizeNode (SchedulingEntityNormalizerService)"]
    NORM -->|"READY_FOR_ACTION"| RES["resolveEntitiesNode (SchedulingIdentityResolverService)"]

    RES -->|"CHECK_AVAILABILITY"| AVAIL["checkAvailabilityNode → SchedulingAvailabilityService → SlotFinderEngine"]
    AVAIL -->|"AVAILABILITY_SLOTS"| UI_AVAIL["AvailabilitySlotSelector (UI)"]
    UI_AVAIL -->|"Click slot: SELECT_SLOT action"| API
    UI_AVAIL -.->|"NL reply without 'agendar' (GAP)"| AVAIL

    RES -->|"CREATE_APPOINTMENT"| PREP["prepareBookingNode → check_appointment_availability"]
    PREP -->|"PROPOSAL_CONFIRMATION (READY_FOR_CONFIRMATION)"| UI_CONF["SchedulingProposalConfirmation (UI)"]
    UI_CONF -->|"CONFIRM_OPERATION or NL 'Sí, confirmo'"| CONF
    CONF -->|"CONFIRMED"| EXEC["executeBookingNode → CreateAppointmentToolHandler"]
    EXEC -->|"SchedulingBookingService → CreateAppointmentHandler"| DB[("PostgreSQL: appointments<br/>status=SCHEDULED, ownershipStatus=VERIFIED")]
    EXEC -->|"OPERATION_RESULT (CREATED)"| UI_OUT["SchedulingOutcomeCard (UI)"]
    UI_OUT -.->|"No schedulingQueryKeys invalidation (GAP)"| CAL["CalendarPage (/scheduling/calendar)"]
    CAL -->|"GET /api/v1/scheduling/appointments<br/>(America/New_York vs America/La_Paz GAP)"| DB
```

---

## 3. Component and Service Responsibility Map

| Lifecycle Stage                      | Frontend                                                    | API / Transport                                                                 | Application / Orchestration                                                                           | Domain / Ports / Persistence                                                            |
| :----------------------------------- | :---------------------------------------------------------- | :------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------- |
| **Chat Entry & State**               | `ChatWorkspace`, `useGenerationLifecycle`                   | `AiConversationController` (`POST /api/v1/ai/conversations`, `POST /:id/turns`) | `CreateConversationWithInitialTurnUseCase`, `ReserveConversationTurnUseCase`                          | `IAiConversationRepositoryPort`                                                         |
| **Intent & Turn Routing**            | `useGenerationLifecycle` (`schedulingAction` metadata)      | `AiConversationResponseMapper` (`schedulingInteraction`)                        | `RAGTurnPipelineAdapter`, `SchedulingRoutingClassifierService`, `SchedulingTurnRouterService`         | `ISchedulingIntentExtractorPort` (`SchedulingIntentExtractorService`)                   |
| **Workflow Continuity**              | —                                                           | —                                                                               | `SchedulingConversationContinuityService`, `LangGraphExecutionService`                                | `ILangGraphCheckpointerProvider` (`PrismaLangGraphCheckpointerAdapter` / `InMemory...`) |
| **Graph & Normalization**            | —                                                           | —                                                                               | `SchedulingClarificationGraph`, `SchedulingEntityNormalizerService`                                   | `AppointmentTypeEnum`, `SchedulingAgentState`                                           |
| **Client & Professional Resolution** | `SchedulingInteractionRenderer` (`IDENTITY_DISAMBIGUATION`) | `schedulingAction: SELECT_CANDIDATE`                                            | `SchedulingIdentityResolverService`, `ClientModuleLookupAdapter`, `IdentityProfessionalLookupAdapter` | `IClientFacade` (`ClientModule`), `SearchUsersUseCase` (`IdentityModule`)               |
| **Availability & Slot Selection**    | `AvailabilitySlotSelector`                                  | `schedulingAction: SELECT_SLOT`                                                 | `SchedulingAvailabilityService`, `CheckAppointmentAvailabilityToolHandler`                            | `SlotFinderEngine`, `DefaultAppointmentDurationPolicy`, `BookingWindowPolicy`           |
| **Confirmation & Idempotency**       | `SchedulingProposalConfirmation`                            | `schedulingAction: CONFIRM_OPERATION` / `REJECT_OPERATION`                      | `SchedulingConfirmationRecognizer`, `SchedulingBookingOperationLifecycle`                             | `ISchedulingBookingOperationStorePort` (`PrismaSchedulingBookingOperationStoreAdapter`) |
| **Appointment Creation**             | `SchedulingOutcomeCard`                                     | —                                                                               | `CreateAppointmentToolHandler`, `SchedulingBookingService`, `CreateAppointmentHandler`                | `Appointment.create`, `ConflictDetectionService`, `PrismaAppointmentRepository`         |
| **Calendar Visibility**              | `CalendarPage`, `WeekViewGrid`, `useAppointmentsList`       | `AppointmentsController` (`GET /api/v1/scheduling/appointments`)                | `FindAppointmentsByRangeHandler`, `AppointmentsController.enrichAppointmentDtos`                      | `PrismaAppointmentRepository.findAppointmentsByRangeForTenant`                          |

---

## 4. Completed Functionality (Verified by Source Inspection)

### 4.1 Conversational Entry Point & Intent Distinction

- **Chat-to-API Contract:** `CreateConversationRequestDto` and `ReserveTurnRequestDto` (`apps/api/src/ai/conversation/dtos/ai-conversation.dtos.ts`) accept `metadata?: Record<string, unknown>`, validated by `AiConversationController.assertValidSchedulingActionMetadata` against `schedulingTurnActionMetadataSchema`.
- **Response Metadata Propagation:** `AiConversationResponseMapper.toMessageHistoryResponse` (`apps/api/src/ai/conversation/mappers/ai-conversation-response.mapper.ts:151-159`) validates `m.metadata['schedulingInteraction']` against `schedulingUiInteractionSchema` and exposes it to the frontend.
- **Intent Classification:** `SchedulingRoutingClassifierService` (`apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts`) distinguishes:
  - **Informational questions:** `CLINICAL_INFO_QUESTION_PATTERN`, `INFORMATIONAL_POLICY_OR_PREP_PATTERN`, `COMPOUND_CLINICAL_QUESTION_PATTERN` → routed to `NON_SCHEDULING` (AI-08 RAG), even as mid-workflow interruptions.
  - **New appointment requests (`CREATE_APPOINTMENT`), availability queries (`CHECK_AVAILABILITY`), cancellation (`CANCEL_APPOINTMENT`), rescheduling (`RESCHEDULE_APPOINTMENT`):** classified via `ISchedulingIntentExtractorPort` (`SchedulingIntentExtractorService`).
  - **Booking confirmation / rejection:** deterministic `SchedulingConfirmationRecognizer` in `AWAITING_CONFIRMATION` phase and structured `CONFIRM_OPERATION` / `REJECT_OPERATION` actions.
  - **Slot selection (UI button):** structured `SELECT_SLOT` action handled deterministically in `SchedulingClarificationGraph.handleStructuredActionExtract` (`apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts:390-467`).
  - **Ambiguous turns:** routed to `AMBIGUOUS` clarification without falling back to RAG or mutating state.

### 4.2 Scheduling Lifecycle & Clean Architecture Compliance

- **No Direct Prisma Access in LangGraph:** `SchedulingClarificationGraph` delegates all reads/writes through `SchedulingToolBoundaryService` → registered `ISchedulingToolHandler`s (`check_appointment_availability`, `create_appointment`, `reschedule_appointment`, `cancel_appointment`, `find_appointments`, `search_clients`, `search_professionals`).
- **Authoritative Booking Execution:** `CreateAppointmentToolHandler` (`apps/api/src/ai/agent/tools/create-appointment.tool.ts`) → `SchedulingBookingService` (`apps/api/src/ai/agent/services/scheduling-booking.service.ts`) → `CreateAppointmentHandler` (`packages/core/src/scheduling/application/appointment/handlers/create-appointment.handler.ts`).
- **Durable Idempotency & Concurrency:** `PrismaSchedulingBookingOperationStoreAdapter` (`apps/api/src/ai/agent/adapters/prisma-scheduling-booking-operation-store.adapter.ts`) uses PostgreSQL row locks (`ai_scheduling_booking_operations` with `FOR UPDATE`) and `pg_advisory_xact_lock` slot locks (`withSlotLock`), alongside `BookingIdempotencyPolicy` in `CreateAppointmentHandler`.

### 4.3 Domain Invariants & Recommended Demo Appointment Type

- **Required Fields & Invariants (`Appointment.create` in `packages/core/src/scheduling/domain/appointment/appointment.aggregate.ts`):**
  - Non-empty `tenantId` (from `TrustedGraphExecutionContext.tenantId`, never client-supplied), `clientId`, `therapistId`, `roomId`, `AppointmentType`, `TimeRange`.
  - Sets `status = AppointmentStatus.SCHEDULED`, `ownershipStatus = LegacyOwnershipStatus.VERIFIED`, `version = 1`.
  - `BookingWindowPolicy` (`packages/core/src/scheduling/domain/policies/booking-window.policy.ts`) enforces **≥ 2 hours** advance notice and **≤ 90 days** horizon.
  - `ConflictDetectionService` checks therapist, room, client overlaps, turnaround buffers, therapist schedule, and room availability.
  - `PrismaAppointmentRepository.findAppointmentsByRangeForTenant` filters strictly by `tenantId` and `ownershipStatus IN ('VERIFIED', 'RECONCILED')`, excluding `UNRESOLVED` legacy rows.
- **Recommended Appointment Type for Demo:** **`TREATMENT`** (standard duration **60 min**, min 30 min, max 180 min per `DefaultAppointmentDurationPolicy`).
  - _Why:_ `GYM_SESSION` does **not** exist in `AppointmentTypeEnum` (`ASSESSMENT`, `FOLLOW_UP`, `TREATMENT`, `EVALUATION`, `RENTAL`, `GROUP_CLASS`). `SchedulingClarificationGraph` prompts explicitly for `EVALUATION`, `TREATMENT`, or `FOLLOW_UP` (`prepareBookingNode:1353`, `checkAvailabilityNode:3179`), and `"sesión de kinesiología"` maps naturally to `TREATMENT` (60 min) without hitting `FOLLOW_UP` (30 min) or `EVALUATION` (90 min) duration expectations.

### 4.4 Calendar Backend & UI Components

- `CalendarPage` (`apps/web/src/modules/scheduling/routes/calendar-page.tsx`) fetches `GET /api/v1/scheduling/appointments` via `useAppointmentsList` with `startDate`, `endDate`, and optional `therapistId`, `roomId`, `status` URL filters (all statuses including `SCHEDULED` are visible by default when `status` filter is unset).
- `AppointmentsController.listAppointments` (`apps/api/src/scheduling/controllers/appointments.controller.ts`) enforces `AuthenticationGuard`, `AuthorizationGuard`, `@Permissions('appointments.read')`, trusted `tenantId`, and enriches client/therapist display names.

---

## 5. Missing Functionality and Concrete Blockers

### Blocker 1 — Facility Timezone Mismatch Between Chat/LangGraph and Calendar

- **Exact File & Symbol:**
  - `apps/api/src/ai/agent/services/scheduling-turn-router.service.ts:33` (`DEFAULT_FACILITY_TIMEZONE = 'America/La_Paz'`)
  - `apps/web/src/modules/scheduling/utils/calendar-date.utils.ts:10` (`FACILITY_TIMEZONE = 'America/New_York'`)
  - `apps/web/src/modules/scheduling/components/week-view-grid.tsx:33` (`timeZone: 'America/New_York'`)
- **Current Behavior:** LangGraph computes availability and creates appointments using `America/La_Paz` (UTC-4 year-round), whereas `CalendarPage` and `WeekViewGrid` render UTC timestamps in `America/New_York` (UTC-5 in winter / UTC-4 in EDT).
- **Expected Behavior:** Both conversational scheduling and the calendar UI must use the same authoritative facility timezone.
- **Why It Prevents the Demo:** Booking a slot at `10:00` in chat (`14:00:00.000Z` in December) displays as **`09:00 AM`** on the calendar—an immediate visual contradiction for the client.
- **Smallest Recommended Remediation:** Align `DEFAULT_FACILITY_TIMEZONE` and `FACILITY_TIMEZONE` (including `WeekViewGrid` / `DayViewGrid` / `MonthViewGrid` hardcodings) to a single consistent facility timezone (e.g., `America/La_Paz` or `America/New_York` per business decision).

### Blocker 2 — Calendar Query Cache Not Invalidated After Chat Booking

- **Exact File & Symbol:**
  - `apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`
  - `apps/web/src/modules/scheduling/hooks/use-scheduling-queries.ts:20-29` (`useAppointmentsList`, `staleTime: 30 * 1000`)
- **Current Behavior:** When `useGenerationLifecycle` reconciles a completed turn containing `schedulingInteraction.kind === 'OPERATION_RESULT'` (`CREATED` / `RESCHEDULED` / `CANCELLED`), it only invalidates `conversationQueryKeys` / `aiAssistantKeys`. It never invalidates `schedulingQueryKeys`.
- **Expected Behavior:** Completing a mutating scheduling operation in chat invalidates `schedulingQueryKeys.all` (or `appointments` & `agenda` keys) so `CalendarPage` fetches the newly persisted appointment immediately upon navigation without requiring a manual browser reload.
- **Why It Prevents the Demo:** If the presenter opens the Calendar before or within 30 seconds of booking in Chat and navigates back in the SPA, TanStack Query serves the stale cached list without the new appointment.
- **Smallest Recommended Remediation:** In `useGenerationLifecycle`, when the reconciled assistant message contains `metadata.schedulingInteraction?.kind === 'OPERATION_RESULT'`, call `queryClient.invalidateQueries({ queryKey: schedulingQueryKeys.all })`. Optionally add a `"Ver en calendario"` navigation link on `SchedulingOutcomeCard` when `outcome === 'CREATED'`.

### Blocker 3 — Natural-Language Slot Selection After `CHECK_AVAILABILITY`

- **Exact File & Symbol:**
  - `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts:3778-3803` (`mergeExtractionWithPriorState`)
- **Current Behavior:** If the user initiates with `CHECK_AVAILABILITY`, receives `AVAILABILITY_SLOTS`, and then types a slot choice in natural language (e.g., _"Quiero el de las 10:00"_) instead of clicking the `AvailabilitySlotSelector` button (`SELECT_SLOT`), the LLM may return `intent = 'UNKNOWN'`. `mergeExtractionWithPriorState` sets `effectiveIntent = latestIntent === 'UNKNOWN' ? priorIntent : latestIntent`, keeping `CHECK_AVAILABILITY` and routing back to `check_availability` instead of `prepare_booking`.
- **Expected Behavior:** Providing a time/slot selection while `validatedState.availabilityResult` is present should promote `CHECK_AVAILABILITY` → `CREATE_APPOINTMENT` (mirroring `SELECT_SLOT` in `handleStructuredActionExtract`).
- **Why It Prevents the Demo:** During a live natural-language demo, if the user or presenter types the slot choice instead of clicking the button, the agent loops on availability instead of requesting confirmation.
- **Smallest Recommended Remediation:** In `mergeExtractionWithPriorState` (or `extractNode`), when `priorState.intent === 'CHECK_AVAILABILITY'`, `priorState.validatedState.availabilityResult?.slots.length > 0`, and `latestIntent === 'UNKNOWN'` with a `requestedTime` (or slot selection signal), promote `effectiveIntent` to `'CREATE_APPOINTMENT'`.

### Blocker 4 — `prepareBookingNode` Missing-Time Clarification Uses Text Card Instead of `AVAILABILITY_SLOTS`

- **Exact File & Symbol:**
  - `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts:1404-1431` (`prepareBookingNode`)
- **Current Behavior:** When a user starts with _"Quiero agendar una cita..."_ (`CREATE_APPOINTMENT`) without a time, `prepareBookingNode` calls `check_appointment_availability` internally and returns `SCHEDULING_CLARIFICATION` with a plain-text slot list (`candidateOptions: []`) rather than `validatedState.availabilityResult` (`AVAILABILITY_SLOTS` interactive buttons).
- **Expected Behavior (for interactive slot selection):** Either start the demo with an availability query (`CHECK_AVAILABILITY`) so `AvailabilitySlotSelector` renders, or populate `availabilityResult` in `prepareBookingNode` when slots are returned.
- **Why It Prevents the Demo:** If the demo starts with _"Quiero agendar..."_ without a time, the user does not get clickable slot buttons (`AvailabilitySlotSelector`).
- **Smallest Recommended Remediation:** Either script the demo to ask for availability first (Step 4 → 5 → 6 via `AvailabilitySlotSelector`), or return `availabilityResult` alongside `clarification` in `prepareBookingNode` when `requestedTime24h` is missing.

### Non-Blocking Operational Constraint — Professional Display Name Derivation

- **Exact File & Symbol:** `apps/api/src/ai/agent/adapters/identity-professional-lookup.adapter.ts:16-24` (`formatDisplayNameFromEmail`)
- **Behavior:** Staff display names are derived from email local-part (`therapist.demo@kinergy.platform` → `"Therapist Demo"`). Prompts must refer to `"Therapist Demo"` (or `"Trainer Demo"` for `usr-demo-trainer-002`) unless a user profile name field is introduced.

---

## 6. Existing Tests and Evidence

| Test / Report                                                                                                                                                                                              | Classification                                               | What It Verifies                                                                                                                                                                                                                                                                                           | What Remains Unverified                                                                                                                     |
| :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/api/src/ai/agent/__tests__/r3-3-backend-smoke.integration.spec.ts`                                                                                                                                   | **Real PostgreSQL + Live LLM Inference (`qwen3:4b`)**        | In-process `RAGTurnPipelineAdapter.executeTurn`: `CHECK_AVAILABILITY` → `AVAILABILITY_SLOTS`; `CREATE_APPOINTMENT` → `PROPOSAL_CONFIRMATION` → `"Sí, confirmo"` → `OPERATION_RESULT` persisted in `prisma.appointment` (`SCHEDULED`); `RESCHEDULE`; `CANCEL`; `SELECT_CANDIDATE`; `REJECT_OPERATION`; RAG. | HTTP transport (`AiConversationController` → `AppointmentsController`), `SELECT_SLOT` → `CREATE_APPOINTMENT` with live LLM, and browser UI. |
| `apps/api/src/ai/agent/__tests__/r1-2-structured-action-dispatch.integration.spec.ts`, `r1-3-*`, `r1-4-*`, `r1-5-*`                                                                                        | **LangGraph Integration Test (Mocked/Controlled Extractor)** | `SELECT_SLOT`, `SELECT_CANDIDATE`, `CONFIRM_OPERATION`, `REJECT_OPERATION`, NL confirmation, lifecycle consistency.                                                                                                                                                                                        | Live HTTP + real browser + calendar display.                                                                                                |
| `apps/api/src/ai/agent/__tests__/ai-13-6-acceptance.integration.spec.ts`, `ai-13-8-4-idempotency-concurrency.spec.ts`                                                                                      | **Repository / Service Integration Test**                    | `SchedulingBookingService` + `PrismaSchedulingBookingOperationStoreAdapter` idempotency, slot locks, `CreateAppointmentHandler`.                                                                                                                                                                           | Frontend & HTTP calendar query.                                                                                                             |
| `packages/core/src/scheduling/application/appointment/appointment-lifecycle.integration.spec.ts`                                                                                                           | **Application / Domain Integration Test**                    | `CreateAppointmentHandler`, `BookingWindowPolicy`, `ConflictDetectionService`, `Appointment` invariants.                                                                                                                                                                                                   | AI/LangGraph and frontend.                                                                                                                  |
| `apps/web/src/modules/intelligence/assistant/__tests__/scheduling-e2e-acceptance.spec.tsx`, `scheduling-confirmation-lifecycle.component.spec.tsx`, `scheduling-interactive-components.component.spec.tsx` | **Unit / Component Test with Mocks (`jest.mock`)**           | `AvailabilitySlotSelector`, `SchedulingProposalConfirmation`, `SchedulingOutcomeCard`, `useGenerationLifecycle` state transitions with mocked `conversationApi`.                                                                                                                                           | Real API calls, real cache invalidation to `CalendarPage`.                                                                                  |
| `apps/web/src/modules/scheduling/routes/__tests__/calendar-page.spec.tsx`                                                                                                                                  | **Unit / Component Test with Mocks (`jest.mock`)**           | `CalendarPage` rendering, filters, view switching with mocked `schedulingApi`.                                                                                                                                                                                                                             | Real API `GET /api/v1/scheduling/appointments` after chat booking.                                                                          |
| `docs/demo/DEMO-04-2-6-integrated-browser-regression-report.md`                                                                                                                                            | **Browser-to-API Verification (Non-Mutating Only)**          | Live browser RAG + scheduling clarification + RAG interruption + privacy guard in `DEMO-04`.                                                                                                                                                                                                               | **Zero** browser-to-API evidence for mutating booking or calendar visibility of a chat-created appointment.                                 |

---

## 7. Required Implementation Tasks (Dependency Order)

1. **DEMO-05.1 — Align Facility Timezone Across Backend & Calendar:**
   - Unify `DEFAULT_FACILITY_TIMEZONE` (`scheduling-turn-router.service.ts`) and `FACILITY_TIMEZONE` (`calendar-date.utils.ts`, `week-view-grid.tsx`, and any sibling day/month grid components) to the single agreed facility timezone.
2. **DEMO-05.2 — Invalidate Calendar Query Cache on Chat Booking Outcome:**
   - Update `useGenerationLifecycle` (`apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`) to invalidate `schedulingQueryKeys.all` when `OPERATION_RESULT` (`CREATED`, `RESCHEDULED`, `CANCELLED`) is reconciled.
   - Add an optional `"Ver en calendario"` link/button on `SchedulingOutcomeCard` for `CREATED` outcomes.
3. **DEMO-05.3 — Harden NL Slot Selection Follow-Up Transition:**
   - Update `SchedulingClarificationGraph.mergeExtractionWithPriorState` so a natural-language time/slot selection following `CHECK_AVAILABILITY` promotes `CHECK_AVAILABILITY` → `CREATE_APPOINTMENT` even when `latestIntent === 'UNKNOWN'`.
4. **DEMO-05.4 — End-to-End HTTP + Browser Verification:**
   - Run an HTTP-to-DB integration test (`AiConversationController` → `AppointmentsController`) and a live browser E2E rehearsal against local PostgreSQL + Ollama `qwen3:4b` confirming the persisted appointment renders at the exact expected date/time in `CalendarPage`.

---

## 8. Recommended Test Strategy

1. **Unit / Component Tests (Fast):**
   - `apps/api`: Add unit test in `scheduling-clarification.graph.spec.ts` for NL slot selection after `CHECK_AVAILABILITY` (`latestIntent === 'UNKNOWN'` + `requestedTime` → `CREATE_APPOINTMENT` → `prepare_booking`).
   - `apps/web`: Add test in `scheduling-e2e-acceptance.spec.tsx` verifying `queryClient.invalidateQueries` is called for `schedulingQueryKeys.all` when `OPERATION_RESULT` (`CREATED`) is received.
2. **HTTP-to-DB Integration Test (`RUN_OLLAMA_LIVE_TESTS=true`):**
   - Extend or add an integration spec exercising `POST /api/v1/ai/conversations` → `POST /api/v1/ai/conversations/:id/turns` (`SELECT_SLOT` + `CONFIRM_OPERATION`) → `GET /api/v1/scheduling/appointments?startDate=...&endDate=...` and asserting the returned appointment `startTime`, `status === 'SCHEDULED'`, and `tenantId`.
3. **Live Browser Verification (Playwright / Manual Dry Run):**
   - Start local Postgres (`5433`), Ollama (`qwen3:4b`, `bge-m3:latest`), API with `AI_LANGGRAPH_ENABLED=true` & `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`, and Vite web app; execute the full 9-step scenario and verify the appointment card on `CalendarPage` without manual browser reload.

---

## 9. Proposed Client Demonstration Scenario

**Preconditions (Local Demo Process Only):**

- Seeded fixtures (`prisma/seeds/demo-fixtures.seed.ts`): Client `Joan Peterson`, Professional `Therapist Demo` (`usr-demo-therapist-001`), active Room(s), logged in as `owner@kinergy.platform` or `reception.demo@kinergy.platform`.
- Date chosen ≥ 2 hours in the future and ≤ 90 days ahead (`BookingWindowPolicy`), e.g., next business day.

**9-Step Script:**

1. **Start Conversation:** User opens `/intelligence/chat` and sends:  
   `"Hola, quiero ver qué horarios hay disponibles para Joan Peterson con Therapist Demo el [YYYY-MM-DD] para una sesión de kinesiología (tratamiento)."`
2. **Intent Identified:** `SchedulingRoutingClassifierService` routes to `CHECK_AVAILABILITY`.
3. **Information Validated:** `SchedulingClarificationGraph` normalizes date and `TREATMENT` (60 min) and resolves `Joan Peterson` and `Therapist Demo`.
4. **Availability Checked:** `checkAvailabilityNode` invokes `SchedulingAvailabilityService` (`SlotFinderEngine`).
5. **Slots Presented:** UI renders `AvailabilitySlotSelector` (`AVAILABILITY_SLOTS`) with available times.
6. **User Selects Slot:** User clicks e.g. `10:00` (`SELECT_SLOT` structured action).
7. **Explicit Confirmation Requested:** `prepareBookingNode` revalidates the slot and UI renders `SchedulingProposalConfirmation` (`PROPOSAL_CONFIRMATION`) with client, therapist, service (`TREATMENT`), and time slot.
8. **Backend Creates Appointment:** User clicks **"Confirmar reserva"** (`CONFIRM_OPERATION`); `SchedulingBookingService` → `CreateAppointmentHandler` persists `Appointment` (`status: SCHEDULED`, `ownershipStatus: VERIFIED`); UI renders `SchedulingOutcomeCard` (`OPERATION_RESULT`).
9. **Calendar Displays Appointment:** User navigates to `/scheduling/calendar` (without reloading); `CalendarPage` displays the newly created `Joan Peterson` / `Therapist Demo` appointment at the exact matching local time (`10:00 AM`).

---

## 10. Explicit Risks and Unresolved Business Decisions

1. **Authoritative Facility Timezone Decision:** Product/operations must confirm whether the demo and canonical facility timezone is `America/La_Paz` (UTC-4) or `America/New_York` (UTC-5/UTC-4) before fixing Blocker 1.
2. **Demo Mutation Cleanup:** Unlike `DEMO-04` (non-mutating), `DEMO-05` creates real `Appointment` rows in PostgreSQL. Repeated rehearsals on the same date/time will trigger `SLOT_CONFLICT` unless test bookings are cancelled/reset between runs.
3. **LLM Latency & Cold Start:** `qwen3:4b` extraction + RAG can take 10–18s per turn on local GPU (`DEMO-04-presenter-runbook.md`); Ollama must be warmed up prior to the demo, and `AI_LANGGRAPH_EXECUTION_TIMEOUT_MS` / `DEFAULT_SCHEDULING_TURN_BUDGET_MS` headroom must be respected.
4. **Client Tenant Isolation Note:** As documented in `ClientModuleLookupAdapter` (`apps/api/src/ai/agent/adapters/client-module-lookup.adapter.ts:13-14`), the `Client` table in `prisma/schema.prisma` does not currently carry a `tenantId` column; `Appointment` enforces `tenantId` strictly, while client lookup relies on `IClientFacade`.
5. **Production Feature Flag Boundary:** `AI_LANGGRAPH_ENABLED` and `RECURRENCE_API_ENABLED` must remain `false` by default in repository config; production enablement remains gated separately (`AI-14`).

---

## Shortest Safe Implementation Path

To take the repository from its current state to a verified end-to-end client demonstration:

1. **Unify the facility timezone constant** across `SchedulingTurnRouterService` (`DEFAULT_FACILITY_TIMEZONE`) and `apps/web/src/modules/scheduling` (`FACILITY_TIMEZONE` in `calendar-date.utils.ts` and `week-view-grid.tsx`).
2. **Invalidate `schedulingQueryKeys.all`** inside `useGenerationLifecycle` whenever an assistant message reconciles with `schedulingInteraction.kind === 'OPERATION_RESULT'`.
3. **Promote `CHECK_AVAILABILITY` → `CREATE_APPOINTMENT`** in `SchedulingClarificationGraph.mergeExtractionWithPriorState` when the user supplies a time/slot in natural language after `AVAILABILITY_SLOTS`.
4. **Verify end-to-end** with one HTTP-to-DB integration test and one live browser rehearsal (with `AI_LANGGRAPH_ENABLED=true` scoped to the demo process only) confirming the booked appointment appears at the exact time on `CalendarPage` without a manual reload.
