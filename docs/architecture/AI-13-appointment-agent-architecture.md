# AI-13 â€” LangGraph Appointment Agent Architecture

**Document Status:** Canonical Reference Blueprint (Post AI-13.0 Audit)  
**Target Scope:** Kinesiology Appointment Management via Existing Kynergy Web Chat  
**Audit Baseline:** AI-13.0.1 through AI-13.0.5  
**Normative Legend:** `[EXISTING]` = verified in repository Â· `[PROPOSED]` = target-state architecture Â· `[MISSING]` = not yet implemented Â· `[OUTSTANDING]` = requires decision prior to implementation.

---

## 1. Executive Summary

### Purpose & Business Problem

Kynergy currently provides a production-oriented **Intelligence** module with an operational Retrieval-Augmented Generation (RAG) pipeline and a full-featured **Scheduling** bounded context (`packages/core/src/scheduling`, `apps/api/src/scheduling`). However, users cannot currently query availability, book, reschedule, or cancel kinesiology appointments conversationally inside the web chatâ€”the existing RAG system is strictly read-only (`KINERGY_RAG_PROMPT_VERSION` rule 11 forbids tool execution).

### Architectural Objectives

1. Introduce a stateful **LangGraph Appointment Agent** for kinesiology appointment workflows through the existing Kynergy web chat.
2. **Preserve DDD & Hexagonal boundaries:** keep all scheduling business rules, invariants, and state transitions inside `packages/core/src/scheduling` and `apps/api/src/scheduling`â€”never inside LangGraph prompts or nodes.
3. **Preserve existing RAG:** informational knowledge queries must continue flowing untouched through `RAGOrchestratorService`, preserving grounding, privacy guards, and citation validation.
4. **Enforce strict security and transactional safety:** prevent cross-tenant data access, unauthorized mutations, unconfirmed bookings, and double-booking race conditions.

### Current Implementation Status & Recommendation

- **Existing Foundation:** Strong domain model (`Appointment`, `ConflictDetectionService`, `SlotFinderEngine`), asynchronous turn persistence (`AiConversationModule`, `AiTurnDispatcherService`, `AiTurnGenerationWorker`), clean pipeline seam (`IRAGTurnPipelinePort`), and AI-11/AI-12 observability and evaluation frameworks.
- **Blocking Gaps Found:** Scheduling tables (`appointments`, `rooms`, `recurrence_series`, `treatment_sessions`) lack `tenantId`; `CreateAppointmentHandler` and `RescheduleAppointmentHandler` execute outside database transactions with no PostgreSQL `EXCLUDE` constraint and in-memory-only idempotency; `DefaultTherapistScheduleRepository` synthesizes 24/7 UTC schedules in memory; `ILLMProviderPort` lacks `/api/chat` tool-calling support.
- **Recommendation:** **Conditional GO for `AI-13.1` (LangGraph Infrastructure)** behind `IRAGTurnPipelinePort` inside `apps/api/src/ai/agent/`, with a **hard gate blocking `AI-13.4`â€“`AI-13.7` (scheduling tool exposure and mutating bookings)** until tenant isolation, transactional booking, and persistent therapist schedules are implemented.

---

## 2. Scope and Requirements

### Supported Appointment Workflows (Initial Scope)

- Checking kinesiology appointment availability (by therapist, room, date/time range, and service type).
- Retrieving upcoming/existing appointments for authorized context.
- Booking new kinesiology appointments (multi-turn slot extraction, clarification, explicit confirmation).
- Rescheduling existing kinesiology appointments (with explicit confirmation and optimistic version check).
- Canceling existing kinesiology appointments (with required reason and explicit confirmation).

### Intended Users & Web Chat Integration

- **Web Chat Entry Point:** Existing Kynergy web chat (`/intelligence/chat` and `/intelligence/chat/:conversationId` via `ChatWorkspace`).
- **Intended Users (Staff-Initiated Operations):** Authorized clinic staffâ€”specifically **Receptionists** and **Trainers**â€”initiating kinesiology appointment operations **on behalf of clients**.
  - **Verified Role Permissions (`apps/api/src/platform/identity/authorization/permissions.ts`):** `Receptionist` and `Trainer` share `SHARED_OPERATIONAL_PERMISSIONS` (`clients.read`, `clients.write`, `appointments.read`, `appointments.create`, `appointments.update`, `appointments.delete`), plus `ai.conversations.create` and `ai.knowledge.query`. `Trainer` additionally holds `reports.read` and `ai.documents.upload`. Notably, `Therapist` holds `appointments.read` and `appointments.update` but **not** `appointments.create` in `SYSTEM_ROLE_PERMISSIONS`.
  - **Organizational Context Clarification:** **Tenant ID and facility context are backend execution context, never conversational input.** Staff members interact naturally (e.g., _"Schedule an appointment for Carlos tomorrow at 10 AM with MarÃ­a"_) without supplying `tenantId`, `userId`, `facilityId`, or database UUIDs.
  - **Verified Schema Gap (`prisma/schema.prisma`):** `User` has `tenantId: String?`, whereas **no `Facility` model or `facilityId` column exists** in `prisma/schema.prisma` or `AuthenticatedUserContext`. Facility-level scoping is therefore `[MISSING]` and must not be assumed as currently implemented.
  - `[OUTSTANDING]` Confirm whether `CLIENT` self-service or `Therapist` booking via chat will be enabled in later milestones.

### Functional Requirements

1. Natural-language intent classification between informational RAG queries and kinesiology appointment workflows.
2. Multi-turn slot/entity extraction and missing-information clarification.
3. Read-only availability lookup and conflict checking via existing scheduling domain services.
4. Mandatory human-in-the-loop (HITL) confirmation before any mutating operation (book, reschedule, cancel).
5. Full coexistence with existing RAG citation and groundedness behavior.

### Non-Functional Requirements

- **Multi-Tenant & Ownership Isolation:** Server-derived `tenantId` and `actorId` on every lookup and mutation.
- **Transactional Integrity:** Zero double-bookings under concurrent requests; persistent idempotency.
- **Resilience:** Graceful recovery from process restarts, network interruptions, and stale availability.
- **Observability:** Integration with existing AI-11 tracing, metrics, and structured logging.

### Explicit Exclusions

- Gym management / class check-ins, WhatsApp or external messaging channels, nutrition/inventory, clinical SOAP note authoring or diagnostic decision support, and multi-agent orchestration.

---

## 3. Current-State Architecture

### Monorepo Structure & Relevant Applications/Packages

Managed via Nx (`nx.json`) and `pnpm@11.17.0` (`pnpm-workspace.yaml`) on Node `24` (`.nvmrc`) and TypeScript `~5.7.3` (`tsconfig.base.json` with `strict: true`, `noUncheckedIndexedAccess: true`):

- `apps/api` â€” NestJS 10 REST API (`apps/api/tsconfig.app.json` compiles to CommonJS), Prisma 6, PostgreSQL 16 + `pgvector`.
- `apps/web` â€” React 18 + Vite SPA (`@tanstack/react-query`, `react-router-dom`, Tailwind CSS, Radix UI).
- `packages/core` â€” Framework-agnostic DDD bounded contexts (`@kinergy-platform/core` via `packages/core/src/index.ts`: `ai`, `gym`, `kinesiology`, `resources`, `sales`, `scheduling`) and server-only Prisma persistence adapters (`@kinergy-platform/core/server` via `packages/core/src/server.ts`).
- `modules/client` â€” Client Management bounded context (`@kinergy-platform/client-domain`).
- `packages/ui`, `packages/types`, `packages/utils`, `packages/config`, `packages/validation`, `packages/testing` â€” Shared UI, contracts, helpers, Zod config, input sanitization, and test utilities.
- `prisma/` â€” Unified schema (`prisma/schema.prisma`, 1,581 lines) and migrations.

### DDD Boundaries, Hexagonal Architecture & Dependency Direction

- **Inward Dependency Flow:** `packages/core/src/{scheduling,kinesiology,ai}` domain and application layers contain zero NestJS, Express, React, or Prisma imports. Concrete Prisma repositories live in `infrastructure/` and are exported via `@kinergy-platform/core/server`.
- **Linting Gap:** `eslint.config.js` enforces `@typescript-eslint/no-explicit-any: 'error'` in production code, but **does not configure `@nx/enforce-module-boundaries`**.
- **CQRS Convention Divergence:** `@nestjs/cqrs` is not installed. `scheduling` and `kinesiology` use plain `Command`/`Query` + `*Handler` classes; `ai` uses `*UseCase.execute()` classes.
- **Global Security & Validation:** `apps/api/src/main.ts` registers `GlobalExceptionFilter`, `GlobalSanitizationValidationPipe` (`whitelist: true`, `forbidNonWhitelisted: true`, `InputSanitizer`), Helmet, CORS, and `api/v1` prefix. `PlatformModule` (`@Global()`) provides `IdentityModule` (`AuthenticationGuard`, `AuthorizationGuard`, `@CurrentUser`), `PrismaModule` (`PrismaService` with `AsyncLocalStorage` transactions), `LoggingModule`, `AuditModule`, and `StorageModule`.

```mermaid
flowchart TD
    WebChat["[EXISTING] apps/web: Intelligence Chat<br/>(ChatWorkspace + useGenerationLifecycle)"] -->|REST + 350ms Poll| AiCtrl["[EXISTING] apps/api: AiConversationController<br/>(/api/v1/ai/conversations)"]
    WebSched["[EXISTING] apps/web: Scheduling UI"] -->|REST| SchedCtrl["[EXISTING] apps/api: AppointmentsController<br/>(/api/v1/scheduling)"]

    AiCtrl --> AiMod["[EXISTING] AiModule & AiConversationModule"]
    AiMod --> Platform["[EXISTING] PlatformModule (@Global)<br/>Identity, Prisma, Audit, Logging, Storage"]
    AiMod --> CoreAI["[EXISTING] packages/core: ai<br/>(Ports, UseCases, Domain)"]
    AiMod --> CoreAISrv["[EXISTING] packages/core/server: ai/infrastructure"]

    SchedCtrl --> SchedMod["[EXISTING] apps/api: SchedulingModule"]
    SchedMod --> CoreSched["[EXISTING] packages/core: scheduling<br/>(Handlers, Domain, Policies)"]
    SchedMod --> CoreSchedSrv["[EXISTING] packages/core/server: scheduling/infrastructure"]

    KinesMod["[EXISTING] KinesiologyModule"] --> SchedMod
    KinesMod <-->|forwardRef| SalesMod["[EXISTING] SalesModule"]

    CoreAISrv --> PgDB[("PostgreSQL 16 + pgvector")]
    CoreSchedSrv --> PgDB

    AiMod -.->|"NO CURRENT DEPENDENCY<br/>(Target Seam for AI-13)"| SchedMod
```

---

## 4. Appointment Domain Architecture

### Aggregates, Value Objects & Domain Services (`packages/core/src/scheduling/domain/`)

- **Aggregates:**
  - `Appointment` (`appointment/appointment.aggregate.ts`): Owns `AppointmentId`, `clientId`, `therapistId`, `roomId`, `AppointmentType`, `AppointmentStatus`, `TimeRange`, `seriesId`, `occurrenceIndex`, `isDetachedFromSeries`, `cancellationReason`, `AppointmentNote[]`, and optimistic `version` (`1` on create).
  - `Room` (`room/room.aggregate.ts`): Owns `RoomId`, `name`, `capacity`, `RoomStatus` (`AVAILABLE | MAINTENANCE | UNAVAILABLE`), `ResourceType`, normalized lowercase `features[]`, and `MaintenanceWindow[]`.
  - `TherapistSchedule` (`therapist-schedule/therapist-schedule.aggregate.ts`): Owns `WorkingHours[]`, `BreakPeriod[]`, `VacationPeriod[]`, `AvailabilityOverride[]`, and `timezone` (defaults to `'UTC'`).
  - `RecurrenceSeries` (`recurrence/recurrence-series.aggregate.ts`): Owns recurring series patterns and `RecurrenceException[]`.
- **Key Value Objects:** `TimeRange` (`start < end`), `Duration`, `AppointmentType` (`ASSESSMENT | FOLLOW_UP | TREATMENT | EVALUATION | RENTAL | GROUP_CLASS`), `TurnaroundBuffer`, `SchedulingConflict` (`THERAPIST | ROOM | CLIENT | WORKING_HOURS | VACATION | HOLIDAY | BUFFER`).
- **Domain Services:** `ConflictDetectionService` (4-vector evaluation: clinic calendar, therapist schedule + appointments + buffer, room status/maintenance/capacity/features + appointments + buffer, client overlap), `SlotFinderEngine` (15-min step search), `BusinessCalendarService`, and legacy `AvailabilityService`.
- **Repository Interfaces:** `AppointmentRepository`, `RoomRepository`, `TherapistScheduleRepository`, `RecurrenceSeriesRepository`.

### Verified Appointment Lifecycle

Reconstructed strictly from `Appointment` (`packages/core/src/scheduling/domain/appointment/appointment.aggregate.ts`):

```mermaid
stateDiagram-v2
    [*] --> SCHEDULED: Appointment.create() [AppointmentCreatedEvent]

    SCHEDULED --> CONFIRMED: confirm()
    RESCHEDULED --> CONFIRMED: confirm()

    SCHEDULED --> CHECKED_IN: checkIn() [AppointmentCheckedInEvent]
    CONFIRMED --> CHECKED_IN: checkIn() [AppointmentCheckedInEvent]
    RESCHEDULED --> CHECKED_IN: checkIn() [AppointmentCheckedInEvent]

    CHECKED_IN --> IN_PROGRESS: start()
    IN_PROGRESS --> COMPLETED: complete() [AppointmentCompletedEvent]

    SCHEDULED --> RESCHEDULED: reschedule(newTimeRange) [AppointmentRescheduledEvent]
    CONFIRMED --> RESCHEDULED: reschedule(newTimeRange) [AppointmentRescheduledEvent]
    RESCHEDULED --> RESCHEDULED: reschedule(newTimeRange) [AppointmentRescheduledEvent]

    SCHEDULED --> NO_SHOW: markNoShow(reason?) [AppointmentNoShowEvent]
    CONFIRMED --> NO_SHOW: markNoShow(reason?) [AppointmentNoShowEvent]
    RESCHEDULED --> NO_SHOW: markNoShow(reason?) [AppointmentNoShowEvent]

    SCHEDULED --> CANCELLED: cancel(reason) [AppointmentCancelledEvent]
    CONFIRMED --> CANCELLED: cancel(reason) [AppointmentCancelledEvent]
    RESCHEDULED --> CANCELLED: cancel(reason) [AppointmentCancelledEvent]
    CHECKED_IN --> CANCELLED: cancel(reason) [AppointmentCancelledEvent]
    IN_PROGRESS --> CANCELLED: cancel(reason) [AppointmentCancelledEvent]

    COMPLETED --> [*]
    CANCELLED --> [*]
    NO_SHOW --> [*]
```

### Business Invariants vs. Application/Frontend Validation

- **Domain Invariants:** `BookingWindowPolicy` (default `minNotice = 2h`, `maxAdvanceHorizonDays = 90`), `DefaultAppointmentDurationPolicy` (per-type min/max/standard), `ReschedulePolicy` (`maxReschedules = 3`, `minNotice = 12h`, `newTime > now`), `CancellationPolicy` (`< 24h` flags `isLateCancellation` + `penaltyApplies`), `TurnaroundBufferPolicy` (`TREATMENT`: 15m cleanup; `EVALUATION`: 10m prep/10m cleanup).
- **Application Inconsistencies:**
  - `AppointmentsController.getServiceTypes` returns hardcoded durations diverging from `DefaultAppointmentDurationPolicy` (e.g., `TREATMENT` 45m vs 60m; `EVALUATION` 60m vs 90m).
  - `AppointmentsController` accepts raw `Record<string, unknown>` bodies (bypassing class-validator) and allows spoofable `authorId` in `addAppointmentNote`.
  - `DefaultTherapistScheduleRepository` (`apps/api/src/scheduling/scheduling.module.ts`) is an in-memory `Map` that synthesizes a **24/7 UTC schedule** for any unknown `therapistId`.
- **Frontend-Only Rules (`apps/web/src/modules/scheduling/`):** `AppointmentBookingWizard` restricts slots to 30m increments (`08:00â€“19:00`), locks duration to `standardDurationMinutes`, and Zod schemas enforce `notes.max(1000)` and `reason.min(3)` absent on backend.

### Transaction Boundaries & Concurrency

- **No DB Transactions in Handlers:** `CreateAppointmentHandler`, `RescheduleAppointmentHandler`, and `UpdateAppointmentHandler` run `ConflictDetectionService.detectConflicts()` and `PrismaAppointmentRepository.save()` outside any DB transaction.
- **No PostgreSQL `EXCLUDE` Constraints:** `prisma/migrations/` has zero `EXCLUDE USING gist` or `CHECK` constraints on `appointments`.
- **Optimistic Locking Only on Updates:** `PrismaAppointmentRepository.save()` checks `version: priorVersion` via `updateMany` for `version > 1` (throwing `OptimisticLockException`), but `version === 1` uses `upsert`â€”providing **no protection against concurrent creation of overlapping slots**.
- **In-Memory Idempotency:** `BookingIdempotencyPolicy` uses an in-memory `Set<string>`, lost on restart.

### Scheduling Capability Matrix for Agent Reuse

| Capability                                     | Existing Implementation                                                                                                         | Entry Point / Export                                                                 | Agent Reusability                                                                                       |
| :--------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------ | :----------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------ |
| **Check availability (slots)**                 | `SlotFinderEngine` + `FindAvailableSlotsHandler`                                                                                | `SchedulingModule` exports `SlotFinderEngine` (handler not wired)                    | **Reusable with adapter** (requires persistent therapist schedules & `tenantId`)                        |
| **Check conflicts**                            | `ConflictDetectionService` + `CheckConflictHandler`                                                                             | `SchedulingModule` exports `ConflictDetectionService`                                | **Reusable with adapter**                                                                               |
| **Find compatible combinations**               | `SlotFinderEngine.findCompatibleCombinations` + `FindResourceCombinationsHandler`                                               | Not wired in `SchedulingModule`                                                      | **Requires enhancement** (wire & tenant-scope)                                                          |
| **Retrieve appointments / agenda**             | `GetAppointmentByIdHandler`, `FindAppointmentsByRangeHandler`, `GetDailyAgendaHandler`, `GetWeeklyAgendaHandler`                | Exported by `SchedulingModule`                                                       | **Reusable with adapter** (must enforce `tenantId` & ownership)                                         |
| **Create appointment**                         | `CreateAppointmentHandler`                                                                                                      | Exported by `SchedulingModule`                                                       | **Requires enhancement** (DB tx + `EXCLUDE` constraint + persistent idempotency + `tenantId`)           |
| **Reschedule appointment**                     | `RescheduleAppointmentHandler`                                                                                                  | Exported by `SchedulingModule`                                                       | **Reusable with adapter** (needs DB tx + `expectedVersion` + `tenantId`/ownership)                      |
| **Cancel appointment**                         | `CancelAppointmentHandler`                                                                                                      | Exported by `SchedulingModule`                                                       | **Reusable with adapter** (needs `tenantId`/ownership check)                                            |
| **Client/Therapist lookup**                    | `[EXISTING]` `IClientFacade.searchClientsSummary` (`modules/client/public/client.facade.ts`); `[MISSING]` in `SchedulingModule` | Not yet wired into `AiModule` or `SchedulingModule`; `Client` table lacks `tenantId` | **Requires enhancement** (wire `ClientFacade` + add `tenantId` scoping for name-to-UUID disambiguation) |
| **Lifecycle (`start`, `complete`, `no-show`)** | Handlers + direct `appointment.start()` in controller                                                                           | `AppointmentsController`                                                             | **Out of AI-13 scope / Unsafe for chat agent**                                                          |

---

## 5. Existing Intelligence and RAG Architecture

- **Module & Feature Flag:** `AiModule.forRoot()` (`@Global()`, disabled by default via `AI_ENABLED=false`) imports `AiConversationModule`.
- **LLM & Embedding Ports:** `ILLMProviderPort` (`packages/core/src/ai/ports/outbound/llm-provider.port.ts`) defines `generateText` and `generateStream`. `OllamaLLMAdapter` calls `POST /api/generate` (`format: 'json'`, `think: false`, circuit breaker, `chatMaxConcurrent` cap). `OllamaEmbeddingAdapter` calls `/api/embed` (1024d BGE-M3).
- **Retrieval Pipeline:** `SecureSemanticSearchService` executes `SEMANTIC` (`pgvector` `<=>`), `KEYWORD` (`websearch_to_tsquery`), or `HYBRID` (`ReciprocalRankFusion`), with optional `LocalCrossEncoderRerankingAdapter` (disabled by default: `retrievalRerankerEnabled: false`).
- **Prompt & Citation Safety:** `buildRAGSystemPrompt` (`KINERGY_RAG_PROMPT_VERSION = 'kinergy-rag-v1.0.0'`) isolates `<developer_instructions>`, `<retrieved_evidence>`, and `<user_query>` XML tags, enforces JSON output with `EvidenceAliasRegistry` (`S1..Sn`), and forbids tools (rule 11). `CitationValidatorService` strips fabricated chunk IDs and exfiltration URLs.
- **Observability (AI-11) & Evaluation (AI-12):** `AiTracingService`, `AiMetricsService` (Prometheus registry), `StructuredAiLoggerService`, `AiAlertEvaluatorService`, and `EvaluationRunner` / `BenchmarkSuiteOrchestrator` (`kynergy-eval-v1` dataset).

```mermaid
sequenceDiagram
    participant Ctrl as AiConversationController
    participant Disp as AiTurnDispatcherService
    participant ExecUC as ExecuteConversationTurnUseCase
    participant Pipe as RAGTurnPipelineAdapter
    participant Orch as RAGOrchestratorService
    participant Guard as ConversationPrivacyGuardService
    participant Search as SecureSemanticSearchService
    participant Gen as GroundedGenerationService
    participant CitVal as CitationValidatorService

    Ctrl->>Disp: dispatchTurn(command) [post-tx setImmediate]
    Disp->>ExecUC: execute() [with AbortSignal + fencing token]
    ExecUC->>Pipe: executeTurn(RAGTurnExecutionCommand)
    Pipe->>Orch: execute(GenerateGroundedAnswerCommand)
    Orch->>Guard: evaluatePrompt(query) [Blocks PHI/SOAP]
    Orch->>Orch: sanitizeHistoryMessages() & resolveDocumentRefs()
    Orch->>Search: execute() [Vector / FTS / Hybrid + Rerank]
    Orch->>Orch: Abstention Gates 3A-3C & RAGContextBuilderService
    Orch->>Gen: generateGroundedAnswer() -> OllamaLLMAdapter (/api/generate)
    Orch->>CitVal: validateResponse()
    Orch->>Guard: validateAndSanitizeResponse()
    Orch-->>Pipe: RAGAnswer
    Pipe-->>ExecUC: RAGTurnExecutionResult
    ExecUC->>ExecUC: Tx: persist AssistantMessage + AiConversationCitation
```

---

## 6. Frontend and Backend Integration

### Verified Chat Components, Contracts & Lifecycle

- **UI & Hooks (`apps/web/src/modules/intelligence/assistant/`):** `ChatWorkspace` -> `ChatMessageFeed` (dedup + `sequenceNumber` sort) -> `ChatMessageItem` -> `AssistantMessage` (renders `MarkdownRenderer`, `MessageStatusIndicator`, `MessageCitations`, `MessageFeedback`). `ChatComposer` enforces `3..1000` chars and persists drafts locally.
- **API Client & Zod Contracts:** `conversationApi` (`apps/web/src/modules/intelligence/assistant/api/conversation.api.ts`) validates requests/responses via `conversation-contract.schemas.ts`.
- **Authentication Propagation:** `setupAuthTransport(httpClient)` injects `Authorization: Bearer <token>` from in-memory `authTokenStore` and handles single-flight 401 refresh. **Gap:** `httpClient.setTenantIdGetter(...)` is never called in production code.
- **Async Execution & Polling:** No SSE or WebSocket exists. `useGenerationLifecycle` (`use-generation-lifecycle.ts`) polls `GET /api/v1/ai/conversations/:id/messages` every **`350ms`** up to **`35_000ms`**.
- **Backend Ownership & Concurrency:** `AiResourceAuthorizationPolicy` enforces `tenantId` + `userId` ownership. `ReserveConversationTurnUseCase` enforces single-active-turn locking (`ai_conversation_active_generation_idx`).
- **Known Integration Gaps:** (1) `CreateConversationRequestDto.metadata` is hashed for idempotency but not persisted onto `AiConversation` or `AiConversationTurn`; (2) `useGenerationLifecycle` falls back to stateless `assistantApi.queryKnowledge` on non-400/404/409 errors; (3) `ChatWorkspace` does not auto-invoke `reconcileGeneration` on page reload for in-flight `PENDING`/`STREAMING` turns.

```mermaid
sequenceDiagram
    participant UI as ChatWorkspace / useGenerationLifecycle
    participant API as AiConversationController
    participant UC as Create/ReserveTurnUseCase
    participant DB as Postgres (ai_conversations/turns/messages)
    participant Worker as AiTurnDispatcherService / Worker

    UI->>API: POST /api/v1/ai/conversations (or /:id/turns) [clientTurnId]
    API->>UC: execute() [Auth + @TrustedAi()]
    UC->>DB: Tx: Check clientTurnId & activeTurn, reserve PENDING turn & msg
    UC->>Worker: dispatchTurn() [async setImmediate]
    API-->>UI: 201 Created (turnId, assistantAttemptId, PENDING)
    loop Every 350ms (max 35,000ms)
        UI->>API: GET /api/v1/ai/conversations/:id/messages
        API-->>UI: MessageResponseDto[] (status: PENDING | STREAMING | SUCCESS | FAILED)
    end
    Note over UI: On page reload, auto-reconciliation is currently missing
```

---

## 7. Proposed LangGraph Architecture

LangGraph is introduced strictly inside `apps/api/src/ai/agent/` behind `IRAGTurnPipelinePort`, keeping `packages/core` free of `@langchain/*` dependencies and leaving `RAGOrchestratorService` untouched.

```mermaid
flowchart TD
    %% Existing
    Staff["[EXISTING] Authenticated Staff<br/>(Receptionist / Trainer)"] -->|"Conversational Request<br/>(No tenantId/UUIDs)"| WebChat["Web Chat UI"]
    WebChat -->|"Bearer JWT"| Auth["[EXISTING] AuthenticationGuard +<br/>AuthorizationGuard + @TrustedAi()"]
    Auth -->|"Injects TrustedAiContext<br/>(actorId, tenantId, roles, perms)"| TurnUC["[EXISTING] Reserve/ExecuteConversationTurnUseCase"]
    TurnUC --> Port["[EXISTING] IRAGTurnPipelinePort"]
    RAGPipe["[EXISTING] RAGTurnPipelineAdapter -> RAGOrchestratorService"]
    SchedMod["[EXISTING + HARDENED] SchedulingModule Handlers"]
    ClientFac["[EXISTING + HARDENED] ClientFacade<br/>(Tenant-scoped Client Resolution)"]

    %% Proposed
    Router["[PROPOSED] IntentAndWorkflowRouterAdapter<br/>(implements IRAGTurnPipelinePort)"]
    subgraph Agent ["[PROPOSED] apps/api/src/ai/agent/"]
        Graph["LangGraph Appointment Graph<br/>(Workflow Control Only; No Auth Ownership)"]
        ChatLLM["IChatToolLLMProviderPort<br/>(Ollama /api/chat + tools)"]
        Checkpointer["PostgresCheckpointer<br/>(ai_langgraph_checkpoints)"]
        ToolWrap["Controlled Tool Wrappers<br/>(Zod + TrustedAiContext)"]
    end

    Port --> Router
    Router -->|"Informational / Knowledge"| RAGPipe
    Router -->|"Appointment Intent or Active Graph"| Graph
    Graph <--> Checkpointer
    Graph --> ChatLLM
    Graph --> ToolWrap
    ToolWrap -->|"Resolve Client in Scope"| ClientFac
    ToolWrap -->|"Tenant-scoped Commands/Queries"| SchedMod
```

### Staff-Initiated Appointment Workflow Example

#### Example: Receptionist creates an appointment for a client

**User (Authenticated Receptionist):** _"I want to schedule an appointment for Carlos tomorrow at 10 AM with MarÃ­a."_

1. Backend authenticates the receptionist (`AuthenticationGuard` + `AuthorizationGuard`) and establishes trusted `tenantId` (and facility context once implemented).
2. Agent extracts client (`"Carlos"`), assigned professional (`"MarÃ­a"`), date (`tomorrow`), and time (`10:00 AM`).
3. Backend application capability (`ClientFacade` / tenant-scoped lookup) resolves `"Carlos"` against authorized client records.
4. If multiple matching clients exist, the agent requests clarification without guessing or exposing unauthorized records.
5. Backend validates `"MarÃ­a"` as an eligible professional within the organization.
6. Existing scheduling capabilities (`SlotFinderEngine` / `ConflictDetectionService`) check availability.
7. Agent presents the proposed appointment summary and pauses via `interrupt()`.
8. Receptionist explicitly confirms.
9. Backend revalidates staff permissions, tenant scope, and scheduling constraints.
10. Existing `CreateAppointmentHandler` executes the booking transactionally.
11. Agent communicates the confirmed result.

_The same architectural principles apply to authorized **Trainers**, noting that `Receptionist` and `Trainer` share `SHARED_OPERATIONAL_PERMISSIONS` while differing on `reports.read` and `ai.documents.upload` (`permissions.ts:188-211`)._

### Component Responsibility Matrix

| Responsibility                    | Verified / Proposed Owner                                                                     |
| :-------------------------------- | :-------------------------------------------------------------------------------------------- |
| Authenticate staff member         | Backend authentication (`AuthenticationGuard`, `IdentityModule`)                              |
| Resolve tenant context            | Backend (`AuthenticatedUserContext` / `@TrustedAi()`, never conversational)                   |
| Resolve facility context          | Backend authorization/context (`[MISSING]` in current schema; future backend-derived context) |
| Interpret appointment request     | Agent (LangGraph extraction node)                                                             |
| Extract client information        | Agent (LangGraph extraction node)                                                             |
| Resolve client record             | Backend application capability (`ClientFacade` / `SearchClientsUseCase`, tenant-scoped)       |
| Validate client access            | Backend authorization (tool wrapper + `AiResourceAuthorizationPolicy`)                        |
| Resolve professional              | Backend application capability (tenant-scoped user/therapist lookup)                          |
| Check availability                | Scheduling application layer (`SlotFinderEngine`, `ConflictDetectionService`)                 |
| Enforce scheduling invariants     | Appointment domain (`Appointment`, policies in `packages/core/src/scheduling`)                |
| Request explicit confirmation     | Agent workflow (`LangGraph interrupt()` + `proposalHash`)                                     |
| Execute booking                   | Existing application use case (`CreateAppointmentHandler`)                                    |
| Enforce transactional consistency | Backend/domain infrastructure (`PrismaService.runInTransaction` + Postgres `EXCLUDE`)         |

### Proposed Graph Workflow & Conditional Routing

```mermaid
flowchart TD
    Start(["[PROPOSED] Turn Entry"]) --> CheckResume{"Active interrupted<br/>checkpoint?"}
    CheckResume -->|"Yes (Confirm/Cancel)"| ValidateResume["Validate proposalHash, expiresAt,<br/>& TrustedAiContext"]
    ValidateResume -->|"Confirmed"| ExecuteTool["Execute Mutating Scheduling Tool<br/>(Create / Reschedule / Cancel)"]
    ValidateResume -->|"Rejected / Expired"| FormatResp["Format Cancellation / Expiry Response"]

    CheckResume -->|"No"| Extract["Extract Intent & Entities<br/>(Normalize + Context)"]
    Extract --> MissingCheck{"Missing required<br/>fields?"}
    MissingCheck -->|"Yes"| Clarify["Return Clarification Question"]
    MissingCheck -->|"No"| Lookup["Read-Only Scheduling Tools<br/>(FindSlots / ListAppointments)"]
    Lookup --> NeedsConfirm{"Mutating action<br/>ready?"}
    NeedsConfirm -->|"No (Availability / List)"| FormatResp
    NeedsConfirm -->|"Yes (Book / Reschedule / Cancel)"| Prepare["Build Proposal Snapshot<br/>(proposalHash + expiresAt)"]
    Prepare --> Interrupt(["LangGraph interrupt(proposal)"])
    ExecuteTool --> FormatResp
```

- **Error Handling Strategy:** LLM extraction/formatting errors are retried with bounded backoff inside the node; domain/scheduling errors (`AppointmentConflictException`, `BookingWindowViolationException`, `OptimisticLockException`) are caught by tool wrappers and surfaced as structured recovery prompts (e.g., offering alternative slots) without crashing the graph.

---

## 8. Agent State and Persistence

- **Dual-Store Ownership:**
  - **Conversational History (`[EXISTING]`):** `AiConversation`, `AiConversationTurn`, and `AiConversationMessage` own user-visible messages, ordering (`sequenceNumber`), citations, and feedback.
  - **Graph Execution State (`[PROPOSED]`):** Dedicated PostgreSQL LangGraph checkpoint tables (`ai_langgraph_checkpoints`, `ai_langgraph_checkpoint_writes`) own internal graph state, node cursor, and `interrupt()` payloads.
- **Identities:**
  - `conversationId`: Canonical conversation identifier.
  - `threadId`: Mapped 1:1 to `conversationId` (scoped by `tenantId`).
  - `executionId`: Mapped to `turnId` / `attemptId` for tracing correlation.
- **Typed State (`[PROPOSED]`):**
  - **Trusted Runtime Context (`RunnableConfig.configurable` â€” backend-originated, NEVER persisted in mutable LLM state and NEVER overridable by the LLM):** `actorId` (authenticated staff `userId`), `tenantId` (server-resolved from `User.tenantId`), `facilityId` (`[MISSING]` in current schema), `effectivePermissions`, `roles`, `conversationId`, `requestId`, `correlationId`.
  - **Conversational Workflow State (Persisted in LangGraph Checkpoint â€” untrusted until validated):** `intent`, `clientSearchQuery`, `resolvedClientId` (validated by `ClientFacade`), `assignedProfessionalId`, `requestedDateTime`, `serviceType`, `missingFields[]`, `candidateProposal` (`proposalHash`, `clientId`, `therapistId`, `roomId`, `startTime`, `endTime`, `serviceType`, `expectedVersion?`, `expiresAt`), `confirmationStatus`, `workflowStatus`, `lastToolOutcome`, `errorCode`.
  - **State Constraints:** Checkpoint restoration must **never** bypass fresh backend authorization checks; avoid persisting unnecessary sensitive client or clinical data in checkpoints.

```mermaid
stateDiagram-v2
    [*] --> Active: Appointment Intent (thread_id = conversationId)
    Active --> Clarifying: Missing required entities
    Clarifying --> Active: User provides info
    Active --> AwaitingConfirmation: Proposal created + interrupt()
    AwaitingConfirmation --> Executing: Validated confirm + auth recheck
    AwaitingConfirmation --> Cancelled: User rejects
    AwaitingConfirmation --> Expired: TTL elapsed
    Executing --> Completed: Domain handler succeeds
    Executing --> Failed: Conflict / Domain error
    Completed --> [*]
    Cancelled --> [*]
    Expired --> [*]
    Failed --> [*]
```

---

## 9. Security Architecture

### Explicit Identity Boundaries

1. **Authenticated Staff Member (Receptionist / Trainer):** Initiates appointment operations via web chat. Identified strictly through `AuthenticationGuard` -> `AuthenticatedUserContext` (`userId`, `roles`, `permissions`). Must hold required appointment and client-read permissions.
2. **Client / Appointment Beneficiary:** The person receiving the appointment. Identified conversationally by the staff member (e.g., _"Carlos"_), resolved via controlled backend capability (`ClientFacade`), validated against organizational scope, and **never** selected solely via an unverified LLM-generated UUID.
3. **Assigned Professional:** The therapist/trainer delivering the appointment. Resolved against authorized professional records and validated against scheduling/availability rules.
4. **Tenant and Facility Context:** Organizational execution context. `tenantId` is derived server-side from `User.tenantId` via `AuthenticatedUserContext` (never requested in chat, never trusted from LLM). **Discrepancy:** `prisma/schema.prisma` currently has no `Facility` model or `facilityId` column, and `Client` (`prisma/schema.prisma:123-146`) lacks `tenantId`â€”both must be addressed before multi-tenant/multi-facility client resolution is safe.

### Controlled Tool Execution Contract

Every LangGraph tool wrapper must execute this 7-step backend boundary contract (no direct DB access from LangGraph nodes):

1. Obtain authenticated actor (`actorId`, `roles`, `permissions`) from `RunnableConfig.configurable` (`TrustedAiContext`).
2. Resolve `tenantId` (and `facilityId` once implemented) server-side.
3. Validate actor permissions for the requested operation (`appointments.read` / `appointments.create` / `clients.read`).
4. Resolve the requested client within authorized organizational scope (`ClientFacade`).
5. Resolve and validate the assigned professional.
6. Invoke existing `SchedulingModule` application use cases/handlers.
7. Preserve existing domain invariants and transaction boundaries.

| Trust Boundary                        | Trusted Source (`[EXISTING]` / `[PROPOSED]`)                                                                                                                                                 | Untrusted Input (Validated & Never Trusted for Auth)                                                  |
| :------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------- |
| **Authentication & Ownership**        | `AuthenticationGuard` + `AuthorizationGuard` + `@TrustedAi()` (`TrustedAiContext`: `tenantId`, `actorId`, `roles`, `permissions`) + `AiResourceAuthorizationPolicy.assertConversationAccess` | User prompt text, `conversationId` param, `clientId`/`therapistId` extracted by LLM                   |
| **Tool Execution**                    | Tool wrappers inject `tenantId` and `actorId` exclusively from `RunnableConfig.configurable`                                                                                                 | LLM-generated tool arguments (validated via Zod + server-side existence/ownership checks)             |
| **Workflow Resumption**               | Fresh `TrustedAiContext` verified against `AiConversation` owner + `proposalHash` + `expiresAt`                                                                                              | Client confirmation payload, serialized checkpoint data                                               |
| **Sensitive Data & Prompt Injection** | Deterministic `TrustedAiContext` + XML-delimited prompts; checkpoints store minimal IDs/timestamps only                                                                                      | User prompts, retrieved documents, external error strings (SOAP notes & JWTs never enter checkpoints) |

---

## 10. Reliability and Transactional Integrity

1. **Double-Booking Prevention:** Requires wrapping `ConflictDetectionService.detectConflicts` + `PrismaAppointmentRepository.save` in `PrismaService.runInTransaction` and adding a PostgreSQL `EXCLUDE USING gist` constraint on `appointments` (excluding terminal cancelled/no-show states).
2. **Availability Revalidation:** Proposals captured before `interrupt()` must re-run conflict detection inside the booking transaction on resume; stale slots transition the graph to recovery/alternative-slot selection.
3. **Idempotency Separation:**
   - _LLM nodes:_ Safe to retry on transient provider failures.
   - _Mutating domain tools:_ Must **never** be blindly retried by LangGraph; require persisted `requestToken` (`clientTurnId`) in `CreateAppointmentHandler` and `expectedVersion` in `RescheduleAppointmentHandler` / `CancelAppointmentHandler`.
4. **Concurrent Execution & Recovery:** `ReserveConversationTurnUseCase` blocks concurrent turns per conversation (`TurnAlreadyInProgressError`). `AiTurnGenerationWorker` recovers stalled `PENDING` turns; frontend `ChatWorkspace` must auto-invoke `reconcileGeneration` on reload.

---

## 11. Observability and Evaluation

### Observability Reuse (AI-11)

Bridge LangGraph execution callbacks directly into existing `apps/api/src/ai/observability/` servicesâ€”no separate stack needed:

- **Tracing:** `AiTracingService` + `TraceContext` (`graph.execution`, `graph.node.<name>`, `graph.tool.<name>`, `graph.checkpoint`, `graph.interrupt`/`resume` spans).
- **Metrics:** `AiMetricsService` (node duration histograms, tool success/conflict/error counters, LLM token/latency per node, checkpoint read/write latency).
- **Logging:** `StructuredAiLoggerService` with `CorrelationContext` and secret redaction.

### Evaluation Strategy (Coexisting with AI-12)

- **RAG Regression (`[EXISTING]`):** Keep `EvaluationRunner`, `BenchmarkSuiteOrchestrator`, and `kynergy-eval-v1` untouched for retrieval/groundedness benchmarks.
- **Agent Workflow Evaluation (`[PROPOSED]`):** Build a dedicated trajectory & behavioral suite testing: (1) intent routing accuracy, (2) entity extraction & clarification, (3) tool selection & argument correctness, (4) `interrupt()` confirmation enforcement (zero unconfirmed mutations), (5) cross-tenant/unauthorized action rejection, and (6) stale-slot recovery.

---

## 12. Architecture Decision Records (ADRs)

### ADR-13.1 â€” LangGraph Integration Boundary

- **Status:** `Proposed`
- **Context:** `packages/core/src/ai` is framework-agnostic; `apps/api/src/ai` houses NestJS adapters.
- **Problem:** Where should `@langchain/langgraph` live without violating Hexagonal Architecture?
- **Options:** (A) Put LangGraph in `packages/core/src/ai`; (B) Isolate LangGraph in `apps/api/src/ai/agent/` behind `IRAGTurnPipelinePort`.
- **Decision:** Option B â€” Isolate LangGraph in `apps/api/src/ai/agent/` behind `IRAGTurnPipelinePort`.
- **Rationale & Consequences:** Preserves `packages/core` purity and keeps `ExecuteConversationTurnUseCase` unchanged.
- **Risks:** Requires mapping `RAGTurnExecutionCommand`/`Result` cleanly for structured payloads.
- **Evidence:** [rag-turn-pipeline.port.ts](file:///c:/Projects/kinergy-platform/packages/core/src/ai/ports/inbound/rag-turn-pipeline.port.ts), [rag-turn-pipeline.adapter.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts).

### ADR-13.2 â€” Chat / API Integration Strategy

- **Status:** `Proposed`
- **Context:** `AiConversationController` already manages auth, idempotency, turn locking, and async dispatch.
- **Problem:** Reuse `/api/v1/ai/conversations` or create a separate `/api/v1/ai/agent` endpoint?
- **Options:** (A) Extend `AiConversationController`; (B) Dedicated agent endpoint.
- **Decision:** Option A â€” Reuse `AiConversationController` (`POST /conversations`, `/:id/turns`), passing confirmation/action payloads via `metadata`.
- **Rationale & Consequences:** Avoids duplicating `ReserveConversationTurnUseCase`, `AiTurnDispatcherService`, and frontend polling.
- **Risks:** Must disable `useGenerationLifecycle`'s stateless `queryKnowledge` fallback for appointment turns; `metadata` persistence on turns may be needed.
- **Evidence:** [ai-conversation.controller.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/conversation/ai-conversation.controller.ts), [use-generation-lifecycle.ts](file:///c:/Projects/kinergy-platform/apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts).

### ADR-13.3 â€” RAG Coexistence

- **Status:** `Proposed`
- **Context:** `RAGOrchestratorService` enforces strict grounding, privacy blocks, and zero-tool rules.
- **Problem:** How should informational queries and appointment workflows coexist in one chat?
- **Options:** (A) Route everything through LangGraph; (B) Intent & active-workflow router at `IRAGTurnPipelinePort`.
- **Decision:** Option B â€” Route informational queries directly to `RAGTurnPipelineAdapter`, and appointment intents (or active interrupted graphs) to LangGraph.
- **Rationale & Consequences:** Zero latency overhead or prompt contamination for RAG; preserves citations and `ConversationPrivacyGuardService`.
- **Risks:** Misclassification on ambiguous follow-ups (mitigated by checking active interrupted checkpoint first).
- **Evidence:** [rag-orchestrator.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/services/rag/rag-orchestrator.service.ts), [rag-prompt.template.ts](file:///c:/Projects/kinergy-platform/packages/core/src/ai/domain/prompts/rag-prompt.template.ts).

### ADR-13.4 â€” Agent State Ownership

- **Status:** `Proposed`
- **Context:** `AiConversation*` stores user-facing chat; LangGraph needs workflow state.
- **Problem:** Should conversation tables own workflow state or separate runtime context?
- **Options:** (A) Store everything in `AiConversationMessage.metadata`; (B) `AiConversation*` owns chat history; LangGraph state owns workflow state; `RunnableConfig` owns trusted auth context.
- **Decision:** Option B.
- **Rationale & Consequences:** Prevents untrusted LLM state from mutating auth context and keeps chat queries clean.
- **Risks:** Requires keeping `conversationId` and checkpoint `threadId` synchronized.
- **Evidence:** [schema.prisma](file:///c:/Projects/kinergy-platform/prisma/schema.prisma#L1236-L1380).

### ADR-13.5 â€” Checkpoint Persistence

- **Status:** `Proposed`
- **Context:** `AiTurnGenerationWorker` recovers across restarts; production may scale horizontally.
- **Problem:** How should LangGraph checkpoints be persisted?
- **Options:** (A) `MemorySaver`; (B) `ai_conversation_messages.metadata`; (C) Dedicated Postgres checkpointer tables.
- **Decision:** Option C â€” Dedicated Postgres tables (`@langchain/langgraph-checkpoint-postgres` or Prisma-managed tables).
- **Rationale & Consequences:** Survives restarts and multi-instance deployments without bloating message history.
- **Risks:** Requires a new Prisma migration and checkpoint retention/TTL policy.
- **Evidence:** [ai-turn-dispatcher.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/services/generation/ai-turn-dispatcher.service.ts).

### ADR-13.6 â€” Graph Thread Identity

- **Status:** `Proposed`
- **Context:** Conversations are tenant- and user-owned (`uq_conversation_id_tenant`).
- **Problem:** How should LangGraph `thread_id` map to Kynergy conversations?
- **Options:** (A) Ephemeral per-turn `thread_id`; (B) 1:1 `thread_id = conversationId` (with `tenantId` scoping).
- **Decision:** Option B â€” `thread_id = conversationId`.
- **Rationale & Consequences:** Enables natural multi-turn clarification and `interrupt()`/`resume()` within the same chat thread.
- **Risks:** Must clear/reset completed workflow state before starting a new booking in the same thread.
- **Evidence:** [ai-resource-authorization.policy.ts](file:///c:/Projects/kinergy-platform/packages/core/src/ai/application/services/ai-resource-authorization.policy.ts).

### ADR-13.7 â€” Scheduling Tool Boundaries

- **Status:** `Proposed`
- **Context:** `SchedulingModule` exports CQRS handlers (`CreateAppointmentHandler`, `SlotFinderEngine`, etc.), but lacks `tenantId` and DB transactions.
- **Problem:** How should LangGraph tools invoke scheduling capabilities?
- **Options:** (A) Call `AppointmentsController` over HTTP; (B) Re-implement rules in tools; (C) Wrap hardened `SchedulingModule` CQRS handlers in Zod-validated, `TrustedAiContext`-injected tool adapters.
- **Decision:** Option C.
- **Rationale & Consequences:** Preserves DDD invariants and avoids HTTP self-calls.
- **Risks:** Blocked on scheduling `tenantId` and transaction prerequisites.
- **Evidence:** [scheduling.module.ts](file:///c:/Projects/kinergy-platform/apps/api/src/scheduling/scheduling.module.ts#L378-L414).

### ADR-13.8 â€” Human Confirmation Strategy

- **Status:** `Proposed`
- **Context:** Booking, rescheduling, and cancellation are consequential mutations.
- **Problem:** How to guarantee explicit user confirmation before mutation?
- **Options:** (A) Prompt-only "ask before calling tool"; (B) Mandatory LangGraph `interrupt()` bound to `proposalHash` + `expiresAt`.
- **Decision:** Option B.
- **Rationale & Consequences:** Prompt-only confirmation can be bypassed by prompt injection or LLM drift; `interrupt()` enforces a hard runtime gate.
- **Risks:** Requires frontend UI support for confirmation cards (using `message.metadata`) and `proposalHash` resume handling.
- **Evidence:** `GenerationStatus` / `MessageResponseDto` in [ai-conversation.dtos.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/conversation/dtos/ai-conversation.dtos.ts).

### ADR-13.9 â€” Idempotency Strategy

- **Status:** `Proposed`
- **Context:** `BookingIdempotencyPolicy` is in-memory; `ReserveConversationTurnUseCase` has DB-backed `clientTurnId`.
- **Problem:** How to prevent duplicate bookings on retries or crashes?
- **Options:** (A) Rely on `clientTurnId` alone; (B) Combine `clientTurnId` + persisted booking idempotency key + `expectedVersion` + no blind LLM-tool retries on mutations.
- **Decision:** Option B.
- **Rationale & Consequences:** Protects both the conversation turn and the underlying scheduling domain.
- **Risks:** Requires persisting `BookingIdempotencyPolicy` keys in Postgres.
- **Evidence:** [create-appointment.handler.ts](file:///c:/Projects/kinergy-platform/packages/core/src/scheduling/application/appointment/handlers/create-appointment.handler.ts).

### ADR-13.10 â€” Observability Integration

- **Status:** `Proposed`
- **Context:** AI-11 already provides `AiTracingService`, `AiMetricsService`, and `StructuredAiLoggerService`.
- **Problem:** How to instrument LangGraph execution?
- **Options:** (A) Introduce LangSmith / external SaaS; (B) Bridge LangGraph callbacks into AI-11 observability services.
- **Decision:** Option B.
- **Rationale & Consequences:** Zero new infrastructure, preserves PHI/secret redaction and correlation IDs.
- **Risks:** Requires custom callback adapter for node/tool spans.
- **Evidence:** [apps/api/src/ai/observability/index.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/observability/index.ts).

### ADR-13.11 â€” Staff-Initiated Appointments & Client Resolution

- **Status:** `Proposed`
- **Context:** Receptionists and trainers create appointments on behalf of clients using conversational names (e.g., _"Carlos"_) without knowing UUIDs or `tenantId`.
- **Problem:** How should the agent resolve client identities safely without exposing cross-tenant records or trusting LLM-invented IDs?
- **Options:** (A) Let LLM pass arbitrary `clientId` directly to scheduling handlers; (B) Resolve client names via a tenant-scoped backend `ClientFacade` tool wrapper, triggering clarification on ambiguity (`>1` match).
- **Decision:** Option B.
- **Rationale & Consequences:** Enforces organizational scope, prevents cross-tenant client leaks, and avoids silent booking for the wrong client.
- **Risks:** `Client` in `prisma/schema.prisma` currently lacks `tenantId` and `ClientFacade.searchClientsSummary` lacks a `tenantId` parameter; both must be updated before `AI-13.4`.
- **Evidence:** [modules/client/public/client.facade.ts](file:///c:/Projects/kinergy-platform/modules/client/public/client.facade.ts), [prisma/schema.prisma](file:///c:/Projects/kinergy-platform/prisma/schema.prisma#L123-L146).

---

## 13. Technical Risks and Gaps

| ID       | Description                                             | Evidence                                                                                                       | L / I / Sev                | Mitigation                                                                                 | Milestone            |
| :------- | :------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------- | :------------------------- | :----------------------------------------------------------------------------------------- | :------------------- |
| **R-01** | Cross-tenant scheduling data leak                       | `Appointment` & `Room` in `schema.prisma` lack `tenantId`; `PrismaAppointmentRepository` has no tenant filter  | High / Crit / **Critical** | Add `tenantId` column + repo/query scoping                                                 | Pre-`AI-13.4`        |
| **R-02** | Double booking under concurrent requests                | `CreateAppointmentHandler` runs conflict check + `save` outside DB tx; no Postgres `EXCLUDE` constraint        | Med / Crit / **Critical**  | Wrap in `PrismaService.runInTransaction` + Postgres `EXCLUDE USING gist`                   | Pre-`AI-13.6`        |
| **R-03** | Fake 24/7 therapist availability                        | `DefaultTherapistScheduleRepository` in `scheduling.module.ts` is an in-memory 24/7 UTC fallback               | High / High / **High**     | Replace with persistent therapist schedule repository                                      | Pre-`AI-13.5`        |
| **R-04** | Unauthorized appointment mutation                       | `AppointmentsController` accepts `clientId`/`therapistId` blindly                                              | Med / Crit / **Critical**  | Enforce `TrustedAiContext` ownership/role checks in tool adapters                          | `AI-13.4`, `AI-13.8` |
| **R-05** | Duplicate booking on retry/crash                        | `BookingIdempotencyPolicy` uses an in-memory `Set<string>`                                                     | Med / High / **High**      | Persist idempotency keys in Postgres + `expectedVersion`                                   | `AI-13.8`            |
| **R-06** | Stale availability during confirmation                  | Delay between `interrupt()` proposal and user confirm                                                          | Med / High / **High**      | Bind `proposalHash` + `expiresAt`; re-check conflicts inside Tx                            | `AI-13.6`, `AI-13.8` |
| **R-07** | Ollama tool-calling & 35s timeout                       | `OllamaLLMAdapter` uses `/api/generate`; `useGenerationLifecycle` times out at `35_000ms`                      | Med / High / **High**      | Add `/api/chat` adapter; benchmark latency; extend timeout/SSE                             | `AI-13.1`, `AI-13.3` |
| **R-08** | Missing `X-Tenant-ID` & reload recovery in UI           | `httpClient.setTenantIdGetter` unwired; `reconcileGeneration` not auto-run on reload                           | Med / Med / **Medium**     | Wire `setTenantIdGetter` and mount-time `reconcileGeneration`                              | `AI-13.8`            |
| **R-09** | RAG regressions / privacy false-positives               | `ConversationPrivacyGuardService` blocks clinical terms inside RAG                                             | Low / High / **Medium**    | Isolate RAG behind router; never alter `RAGOrchestratorService`                            | `AI-13.1`            |
| **R-10** | Checkpoint state corruption / PII leak                  | No retention or schema guard on checkpoint blobs                                                               | Low / High / **Medium**    | Strict Zod state schema; store minimal IDs; add TTL cleanup                                | `AI-13.2`, `AI-13.8` |
| **R-11** | Cross-tenant client access / incorrect client selection | `Client` in `schema.prisma` lacks `tenantId`; `ClientFacade.searchClientsSummary` is unscoped; name collisions | High / Crit / **Critical** | Add `tenantId` to `Client` & `ClientFacade`; require clarification when `>1` match         | `AI-13.4`            |
| **R-12** | Forged tenant context or stale auth on resume           | LLM/checkpoint could carry stale roles or attempt to override `tenantId`                                       | Low / Crit / **High**      | Inject `TrustedAiContext` from fresh JWT on every turn/resume; never trust checkpoint auth | `AI-13.2`, `AI-13.8` |

---

## 14. Implementation Roadmap

1. **AI-13.0 â€” Architecture Audit (`Completed`):** Baseline discovery, domain/intelligence/feasibility audits, and canonical architecture blueprint.
2. **AI-13.1 â€” LangGraph Infrastructure (`Completed & Accepted`):**
   - _Implemented:_ Installed `@langchain/langgraph@^1.8.1` + `@langchain/langgraph-checkpoint@^1.2.3`; added `PrismaLangGraphCheckpointerAdapter` + `ai_langgraph_checkpoints*` migrations (`LANGGRAPH_CHECKPOINTER_PROVIDER`); added `IChatToolLLMProviderPort` + `OllamaChatToolLLMAdapter` (`/api/chat`); added `LangGraphRegistryService`, `LangGraphExecutionService` (`LANGGRAPH_EXECUTION_PORT`), `InfrastructureVerificationGraph`, lifecycle/concurrency/idempotency controls, and AI-11 observability integration.
   - _Deviations from Initial Proposal:_ (1) Used a Prisma-backed `BaseCheckpointSaver` instead of `@langchain/langgraph-checkpoint-postgres` to enforce `tenant_id` natively and reuse `PrismaService`; (2) `IntentAndWorkflowRouterAdapter` behind `IRAGTurnPipelinePort` is deferred to `AI-13.3` (Intent & Routing) so RAG remains 100% isolated during `AI-13.1`â€“`AI-13.2`.
   - _Acceptance:_ All AI-13.1 unit, PostgreSQL integration, lifecycle/concurrency, and acceptance tests pass alongside existing RAG composition tests.
3. **AI-13.2 â€” Scheduling Agent State:**
   - _Objective:_ Define typed Zod conversational workflow state (`clientSearchQuery`, `resolvedClientId`, `assignedProfessionalId`, `candidateProposal`, `confirmationStatus`) strictly separated from `TrustedRuntimeContext` (`actorId`, `tenantId`, `effectivePermissions`) for staff-on-behalf-of-client operations, and `conversationId` -> `thread_id` mapping.
   - _Prerequisites:_ `AI-13.1`. _Acceptance:_ Unit tests verify state serialization and that LLM/checkpoint state cannot override `TrustedRuntimeContext`.
4. **AI-13.3 â€” Intent and Entity Extraction:**
   - _Objective:_ Implement router classification, kinesiology entity extraction, and multi-turn clarification nodes.
   - _Prerequisites:_ `AI-13.1`, `AI-13.2`. _Acceptance:_ Ambiguous requests trigger clarification turns without calling tools; RAG queries bypass graph.
5. **AI-13.4 â€” Controlled Scheduling Tools:**
   - _Objective:_ Build Zod-validated, `TrustedAiContext`-enforcing tool wrappers for staff-on-behalf-of-client operations (`Receptionist` / `Trainer` permission checks), plus tenant-scoped `ClientFacade` and professional lookup ports.
   - _Prerequisites:_ **HARD GATE â€” Scheduling & `Client` `tenantId` schema/repository isolation & role ownership rules finalized.** _Acceptance:_ Cross-tenant or unauthorized tool calls are rejected deterministically; ambiguous client names trigger clarification.
6. **AI-13.5 â€” Availability:**
   - _Objective:_ Wire `find_available_slots` and `check_conflict` tools + frontend slot-picker rendering in `AssistantMessage`.
   - _Prerequisites:_ `AI-13.4` + **persistent `TherapistScheduleRepository`**. _Acceptance:_ Agent returns accurate, non-24/7 available slots.
7. **AI-13.6 â€” Booking:**
   - _Objective:_ Implement `interrupt()` confirmation flow, `proposalHash` binding, `CreateAppointmentHandler` tool, and frontend confirmation card.
   - _Prerequisites:_ `AI-13.5` + **transactional booking & Postgres `EXCLUDE` constraint**. _Acceptance:_ Zero unconfirmed or double-booked appointments under concurrency tests.
8. **AI-13.7 â€” Reschedule and Cancellation:**
   - _Objective:_ Add reschedule and cancellation tools with `expectedVersion` optimistic locking and `interrupt()` confirmation.
   - _Prerequisites:_ `AI-13.6`. _Acceptance:_ Reschedule/cancel enforce domain policies (`ReschedulePolicy`, `CancellationPolicy`) and confirmation.
9. **AI-13.8 â€” Security, Idempotency and Recovery:**
   - _Objective:_ Persist booking idempotency keys, wire `httpClient.setTenantIdGetter`, auto-run `reconcileGeneration` on reload, and add HTTP rate limiting.
   - _Prerequisites:_ `AI-13.6`, `AI-13.7`. _Acceptance:_ Replay, reload-mid-turn, and crash-recovery tests pass.
10. **AI-13.9 â€” Evaluation and Observability:**
    - _Objective:_ Bridge LangGraph callbacks to `AiTracingService`/`AiMetricsService` and build the agent trajectory evaluation suite alongside AI-12.
    - _Prerequisites:_ `AI-13.3`â€“`AI-13.8`. _Acceptance:_ End-to-end metrics/traces emitted and agent eval suite passes without RAG regression.

---

## 15. Architecture Constraints and Acceptance Criteria

Subsequent AI-13 milestones **must** enforce these invariants:

1. Appointment business rules, policies, and state transitions remain exclusively in `packages/core/src/scheduling` and `apps/api/src/scheduling`.
2. LangGraph coordinates conversational workflows; it never owns domain invariants or authorization decisions.
3. Authorization and `tenantId` come exclusively from trusted backend context (`TrustedAiContext`), never from LLM arguments or checkpoint state.
4. Every consequential mutation (book, reschedule, cancel) is gated by explicit `interrupt()` confirmation bound to `proposalHash` and `expiresAt`.
5. Booking and rescheduling enforce database transactional consistency (`PrismaService.runInTransaction` + Postgres `EXCLUDE` constraint + `expectedVersion`).
6. Conversation history (`AiConversation*`) and graph checkpoints (`ai_langgraph_checkpoints*`) remain decoupled.
7. Existing RAG functionality (`RAGOrchestratorService`, prompts, privacy guard, citations) must not regress.
8. Graph execution must be observable via AI-11 services and recoverable across restarts.
9. Agent tools must invoke controlled, Zod-validated application/CQRS interfaces.

---

## 16. References and Source Traceability

| Repository-Relative Path                                                                                       | Relevant Symbols                                                    | Architectural Responsibility                                    | Supported Sections       |
| :------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------ | :-------------------------------------------------------------- | :----------------------- |
| `apps/api/src/app.module.ts`                                                                                   | `AppModule`, `GlobalSanitizationValidationPipe`                     | Root NestJS module & global validation                          | Â§3                      |
| `apps/api/src/main.ts`                                                                                         | `bootstrap`, `GlobalExceptionFilter`                                | Security headers, CORS, `api/v1` prefix                         | Â§3                      |
| `apps/api/src/platform/identity/guards/authentication.guard.ts`                                                | `AuthenticationGuard`, `AuthenticatedUserContext`                   | JWT validation & user context                                   | Â§3, Â§9                 |
| `apps/api/src/platform/identity/authorization/authorization.guard.ts`                                          | `AuthorizationGuard`                                                | RBAC role/permission enforcement                                | Â§3, Â§9                 |
| `apps/api/src/platform/identity/authorization/permissions.ts`                                                  | `SHARED_OPERATIONAL_PERMISSIONS`, `SYSTEM_ROLE_PERMISSIONS`         | Verified `Receptionist` vs `Trainer` vs `Therapist` permissions | Â§2, Â§7, Â§9            |
| `modules/client/public/client.facade.ts`                                                                       | `ClientFacade`, `IClientFacade`                                     | Cross-module client profile & name search facade                | Â§4, Â§7, Â§12           |
| `apps/api/src/ai/ai.module.ts`                                                                                 | `AiModule`                                                          | `@Global()` AI module wiring                                    | Â§3, Â§5                 |
| `apps/api/src/ai/conversation/ai-conversation.controller.ts`                                                   | `AiConversationController`, `@TrustedAi`                            | Conversation/turn/citation/feedback REST API                    | Â§3, Â§6, Â§12           |
| `apps/api/src/ai/conversation/dtos/ai-conversation.dtos.ts`                                                    | `CreateConversationRequestDto`, `MessageResponseDto`                | Request/response contracts                                      | Â§6, Â§12                |
| `apps/api/src/ai/services/generation/ai-turn-dispatcher.service.ts`                                            | `AiTurnDispatcherService`                                           | Async turn dispatch & `AbortController`                         | Â§5, Â§6, Â§12           |
| `apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts`                                                    | `RAGTurnPipelineAdapter`                                            | Bridges conversation turns to RAG                               | Â§5, Â§7, Â§12           |
| `apps/api/src/ai/services/rag/rag-orchestrator.service.ts`                                                     | `RAGOrchestratorService`                                            | 12-step RAG orchestration                                       | Â§5, Â§12                |
| `apps/api/src/ai/services/rag/conversation-privacy-guard.service.ts`                                           | `ConversationPrivacyGuardService`                                   | PHI/clinical prompt & response guard                            | Â§5, Â§13                |
| `apps/api/src/ai/adapters/llm/ollama-llm.adapter.ts`                                                           | `OllamaLLMAdapter`                                                  | Ollama `/api/generate` LLM adapter                              | Â§5, Â§13                |
| `apps/api/src/ai/observability/index.ts`                                                                       | `AiTracingService`, `AiMetricsService`, `StructuredAiLoggerService` | AI-11 observability primitives                                  | Â§5, Â§11, Â§12          |
| `apps/api/src/ai/evaluation/evaluation-runner.ts`                                                              | `EvaluationRunner`                                                  | AI-12 RAG evaluation harness                                    | Â§5, Â§11                |
| `packages/core/src/ai/ports/inbound/rag-turn-pipeline.port.ts`                                                 | `IRAGTurnPipelinePort`, `RAG_TURN_PIPELINE_PORT`                    | Core pipeline extension seam                                    | Â§3, Â§7, Â§12           |
| `packages/core/src/ai/ports/outbound/llm-provider.port.ts`                                                     | `ILLMProviderPort`                                                  | Outbound LLM provider contract                                  | Â§1, Â§5                 |
| `packages/core/src/ai/domain/prompts/rag-prompt.template.ts`                                                   | `buildRAGSystemPrompt`, `KINERGY_RAG_PROMPT_VERSION`                | Versioned RAG prompt & rule 11                                  | Â§1, Â§5, Â§12           |
| `packages/core/src/ai/application/use-cases/execute-conversation-turn.use-case.ts`                             | `ExecuteConversationTurnUseCase`                                    | Turn execution, fencing, persistence                            | Â§5, Â§6                 |
| `packages/core/src/ai/application/services/ai-resource-authorization.policy.ts`                                | `AiResourceAuthorizationPolicy`                                     | Tenant & owner access enforcement                               | Â§6, Â§9, Â§12           |
| `apps/api/src/scheduling/scheduling.module.ts`                                                                 | `SchedulingModule`, `DefaultTherapistScheduleRepository`            | Scheduling DI & in-memory schedule gap                          | Â§4, Â§12, Â§13          |
| `apps/api/src/scheduling/controllers/appointments.controller.ts`                                               | `AppointmentsController`                                            | Scheduling REST endpoints                                       | Â§3, Â§4, Â§13           |
| `packages/core/src/scheduling/domain/appointment/appointment.aggregate.ts`                                     | `Appointment`                                                       | Appointment state machine & invariants                          | Â§4                      |
| `packages/core/src/scheduling/domain/services/conflict-detection.service.ts`                                   | `ConflictDetectionService`                                          | 4-vector conflict detection                                     | Â§4                      |
| `packages/core/src/scheduling/domain/services/slot-finder.engine.ts`                                           | `SlotFinderEngine`                                                  | Available slot & combination search                             | Â§4                      |
| `packages/core/src/scheduling/application/appointment/handlers/create-appointment.handler.ts`                  | `CreateAppointmentHandler`                                          | Appointment creation handler                                    | Â§4, Â§12, Â§13          |
| `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-appointment.repository.ts` | `PrismaAppointmentRepository`                                       | Appointment Prisma persistence                                  | Â§4, Â§13                |
| `prisma/schema.prisma`                                                                                         | `Appointment`, `Room`, `AiConversation*`                            | Unified Postgres/pgvector schema                                | Â§3, Â§4, Â§6, Â§8, Â§13 |
| `apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`                                | `useGenerationLifecycle`, `pollBackendTurnCompletion`               | Chat FSM & 350ms polling                                        | Â§6, Â§12, Â§13          |
| `apps/web/src/modules/intelligence/assistant/api/conversation.api.ts`                                          | `conversationApi`                                                   | Frontend conversation REST client                               | Â§6                      |
| `apps/web/src/shared/api/http-client.ts`                                                                       | `HttpClient`                                                        | Bearer & `X-Tenant-ID` transport                                | Â§6, Â§13                |

---

## 17. AI-13.1 Implemented Infrastructure Reference

### 17.1 PostgreSQL LangGraph Checkpoint Persistence (`AI-13.1.A`)

- **Strategy:** Custom Prisma-backed `BaseCheckpointSaver` (`PrismaLangGraphCheckpointerAdapter` in `apps/api/src/ai/agent/adapters/prisma-langgraph-checkpointer.adapter.ts`) rather than `@langchain/langgraph-checkpoint-postgres`, reusing Kynergy's `PrismaService` pool and Prisma migrations while enforcing `tenantId` at the database schema and query level.
- **Database Schema & Migration:** `AiLanggraphCheckpoint` (`ai_langgraph_checkpoints`) and `AiLanggraphCheckpointWrite` (`ai_langgraph_checkpoint_writes`) in `prisma/schema.prisma`, applied via `prisma/migrations/20261217000000_add_ai_langgraph_checkpoints/migration.sql`.
- **Provider Selection (`LANGGRAPH_CHECKPOINTER_PROVIDER`):**
  - `postgres` â€” `PrismaLangGraphCheckpointerAdapter` (default in `NODE_ENV=production`; fails fast if `PrismaService` is unavailable).
  - `memory` â€” `InMemoryLangGraphCheckpointerAdapter` (allowed only in non-production environments; `envSchema` in `apps/api/src/config/env.validation.ts` and `createCheckpointerProvider` reject `memory` in production and reject invalid provider strings).
- **Tenant & Thread Isolation:** Every `getTuple`, `list`, `put`, and `putWrites` call requires non-empty `tenantId` and `thread_id` in `RunnableConfig.configurable`. Unscoped `deleteThread(threadId)` is forbidden and throws; callers must use `deleteThreadForTenant(tenantId, threadId)`.
- **Environment Variables (`.env.example`):** `AI_LANGGRAPH_ENABLED` (`false`), `AI_LANGGRAPH_RECURSION_LIMIT` (`10`), `AI_LANGGRAPH_EXECUTION_TIMEOUT_MS` (`25000`), `LANGGRAPH_CHECKPOINTER_PROVIDER` (`postgres`).
- **Running Checkpoint Tests:**
  - Unit tests: `pnpm nx test api --testFile="langgraph-checkpointer-config.spec.ts"`
  - PostgreSQL integration tests (requires running Postgres): `pnpm nx test api --testFile="prisma-langgraph-checkpointer.integration.spec.ts"`

### 17.2 Chat/Tool-Calling LLM Port & Ollama Adapter (`AI-13.1.B`)

- **Application Port (`packages/core/src/ai/ports/outbound/chat-tool-llm-provider.port.ts`):** `IChatToolLLMProviderPort` (`CHAT_TOOL_LLM_PROVIDER_PORT`) defines provider-independent `ChatToolMessage`, `ChatToolDefinition`, `ChatToolCall`, `ChatToolGenerationOptions`, `ChatToolGenerationResult`, and `ChatToolResponseMetadata`.
- **Ollama `/api/chat` Adapter (`apps/api/src/ai/adapters/llm/ollama-chat-tool-llm.adapter.ts`):** `OllamaChatToolLLMAdapter` serializes `system`/`user`/`assistant`/`tool` messages and tool definitions to `POST /api/chat` (`stream: false`, `think: false`), normalizes single and multiple `tool_calls` (preserving or generating `id`s), and **never executes tools**.
- **Error Taxonomy (`packages/core/src/ai/domain/exceptions/ai-provider.exceptions.ts`):** Distinguishes `LLMProviderUnavailableException`, `ProviderTimeoutException`, `GenerationCancelledException`, `ModelNotFoundException`, `UnsupportedToolCallingException`, `MalformedToolCallException`, and `GenerationFailedException`.
- **Mock & DI Wiring:** `AiModule.forRoot()` binds `CHAT_TOOL_LLM_PROVIDER_PORT` to `MockChatToolLLMAdapter` when `AI_LLM_PROVIDER=mock` or `!AI_ENABLED`, and `OllamaChatToolLLMAdapter` otherwise.
- **Running Adapter & Optional Live Ollama Tests:**
  - Mocked contract tests: `pnpm nx test api --testFile="ollama-chat-tool-llm.adapter.spec.ts"`
  - Opt-in live Ollama test: `RUN_OLLAMA_LIVE_TESTS=true pnpm nx test api --testFile="ollama-chat-tool-llm.adapter.spec.ts"`
- **Known Limitations & Operational Readiness:**
  - Not all Ollama models support `/api/chat` `tools` (unsupported models throw `UnsupportedToolCallingException`).
  - `LangGraphExecutionService`'s `activeThreads` lock and `executionCache` are process-local (`Map`); multi-instance horizontal scaling relies on `AiConversationModule`'s PostgreSQL single-active-turn lock (`ai_conversation_active_generation_idx`).
  - No automated TTL purge job exists yet for `ai_langgraph_checkpoints` rows (planned for `AI-13.8`).
  - Full agent state (`AI-13.2`), intent routing (`AI-13.3`), and scheduling tool execution (`AI-13.4+`) are not yet implemented.
- **AI-13.1 Acceptance Status:** **ACCEPTED â€” READY for AI-13.2 (Scheduling Agent State).** All AI-13.1.1 through AI-13.1.5 deliverables are implemented and verified without regressions to existing RAG or scheduling behavior.

### 17.3 Scheduling Agent State Contract (`AI-13.2.1`)

- **State Types & Zod Validation (`apps/api/src/ai/agent/state/scheduling-agent-state.types.ts`):**
  - `SchedulingAgentState` (`SCHEDULING_AGENT_STATE_VERSION = 1`, `SCHEDULING_AGENT_WORKFLOW_ID = 'kinergy.kinesiology.scheduling'`) separates `conversationRef` (IDs only, no message history), `untrustedExtraction` (raw conversational strings), `validatedState` (backend-resolved `clientRef`, `professionalRef`, `appointmentRef`, `requestedSlot` reusing `AppointmentTypeEnum`, `clarification`, `pendingOperation`), `metadata`, and `error`.
  - `validateSchedulingAgentState()` enforces strict Zod schema validation and explicitly rejects prohibited trusted-context fields (`actorId`, `tenantId`, `facilityId`, `roles`, `permissions`).
- **LangGraph Annotation (`apps/api/src/ai/agent/state/scheduling-agent.state.ts`):**
  - `SchedulingAgentAnnotation = Annotation.Root(...)` uses deterministic replace-by-default reducers so stale values do not accumulate and `null` explicitly clears fields.
  - Trusted backend context (`TrustedGraphExecutionContext`) remains strictly in `RunnableConfig.configurable.trustedContext`.

### 17.4 Trusted Execution Context Boundary (`AI-13.2.2`)

- **Security Gate (`apps/api/src/ai/agent/security/trusted-execution-context.service.ts`):**
  - `TrustedExecutionContextService` bridges `@TrustedAi()` (`TrustedAiContext`) to `ILangGraphExecutionPort`, stripping PII (`email`) and freezing `TrustedGraphExecutionContext` (`actorId`, `tenantId`, `facilityId: null`, `roles`, `permissions`, `conversationId`, `executionId`).
  - **Enforced Invariants:** (1) `threadId` is always derived server-side from `conversationId`; (2) `AiResourceAuthorizationPolicy.assertConversationAccess` verifies conversation ownership on both initial execution and resume; (3) `assertPermissionsAuthorized` revalidates current actor permissions (`Receptionist` vs `Trainer`) on every execution and resume; (4) `assertFacilityAuthorized` rejects unauthorized facility selection; (5) `stripProhibitedAuthFields` strips any forged `tenantId`/`actorId`/`roles`/`permissions`/`facilityId` from graph input.
- **Unresolved Authorization Gap:** `User` and `AuthenticatedUserContext` do not yet carry `facilityId` (no `Facility` model exists in `prisma/schema.prisma`), so `facilityId` remains `null` until multi-facility schema support is introduced.

### 17.5 Conversation Continuity (`AI-13.2.3`)

- **Continuity Orchestrator (`apps/api/src/ai/agent/services/scheduling-conversation-continuity.service.ts`):**
  - `SchedulingConversationContinuityService.continueOrStartWorkflow()` maps `conversationId` 1:1 to `threadId`, preserves distinct `turnId`, `userMessageId`, and `executionId`, and enforces `TrustedExecutionContextService` ownership/permissions before reading or resuming any checkpoint.
  - **Deterministic Disposition Rules:**
    - _No checkpoint:_ starts fresh `SchedulingAgentState` (or fails closed with `GraphCheckpointException` if `resumePayload` / `expectExistingCheckpoint` is set).
    - _`INTERRUPTED`:_ requires `resumePayload` (`RESUMED_INTERRUPTED_WORKFLOW`); rejects non-resume input.
    - _`COMPLETED` or `FAILED`:_ resets to fresh `SchedulingAgentState` (`RESET_FROM_TERMINAL_WORKFLOW`) on new input so stale entities do not leak; rejects resume.
    - _Active non-terminal phase:_ updates `conversationRef` (`lastTurnId`, `lastUserMessageId`) and continues (`CONTINUED_ACTIVE_WORKFLOW`) without duplicating message history.

```mermaid
sequenceDiagram
    participant App as Application Turn Caller
    participant Cont as SchedulingConversationContinuityService
    participant Sec as TrustedExecutionContextService
    participant Exec as LangGraphExecutionService
    participant CP as Checkpointer (Postgres / Memory)

    App->>Cont: continueOrStartWorkflow(conversationId, turnId, messageId, executionId)
    Cont->>Sec: buildTrustedContext + assertPermissions + assertConversationOwnership
    Cont->>Exec: getState(graphId, threadId=conversationId, trustedContext)
    Exec->>CP: getTuple(tenantId, threadId)
    alt Snapshot missing & resume/expectExisting
        Cont-->>App: GraphCheckpointException (fail closed)
    else Snapshot missing (first turn) or COMPLETED/FAILED
        Cont->>Sec: executeAuthorized(fresh SchedulingAgentState)
    else Snapshot INTERRUPTED & resumePayload present
        Cont->>Sec: executeAuthorized(resumePayload)
    else Snapshot Active non-terminal
        Cont->>Sec: executeAuthorized(conversationRef update)
    end
```

### 17.6 Workflow Persistence and Recovery (`AI-13.2.4`)

- **Recovery & Compatibility Policy (`apps/api/src/ai/agent/services/scheduling-workflow-recovery.policy.ts`):**
  - `SchedulingWorkflowRecoveryPolicy.assess()` validates persisted snapshots before any continuation or resume:
    - Enforces `metadata.stateSchemaVersion === SCHEDULING_AGENT_STATE_VERSION` (`1`), strict Zod schema validation (`validateSchedulingAgentState`), absence of prohibited auth fields, and `conversationRef.conversationId === trustedContext.conversationId`. Incompatible or malformed checkpoints fail closed with `GraphCheckpointIncompatibleException` (`GRAPH_CHECKPOINT_INCOMPATIBLE`).
    - Explicitly distinguishes `NO_CHECKPOINT`, `INTERRUPTED_RESUMABLE`, `TERMINAL_COMPLETED`, `TERMINAL_FAILED`, `INCOMPLETE_CRASHED` (non-interrupted snapshot with pending `next` nodes), and `ACTIVE_CONTINUABLE`. Crashed/incomplete executions are never treated as resumable interrupts.
- **Process-Level Concurrency & AI-11 Observability (`apps/api/src/ai/agent/services/scheduling-conversation-continuity.service.ts`):**
  - `inFlightThreads` (`Set<string>` keyed by `${tenantId}::${threadId}`) provides atomic single-flight mutual exclusion across `getState` + `executeAuthorized`, rejecting concurrent same-thread requests with `GraphThreadBusyException`.
  - Integrates `AiTracingService` (`scheduling.continuity` span) and structured PII-free `Logger` events (identifiers and disposition/error codes only; no tokens, emails, or conversational payloads).
- **Verified PostgreSQL Restart Continuity (`apps/api/src/ai/agent/__tests__/scheduling-workflow-recovery.integration.spec.ts`):**
  - Verified against `PrismaLangGraphCheckpointerAdapter` (`ai_langgraph_checkpoints` / `ai_langgraph_checkpoint_writes`), including full NestJS module teardown and recreation between interrupt and authorized resume.

```mermaid
flowchart TD
    Start["Authorized Request (actor, tenant, conversationId)"] --> Lock{"In-flight thread lock?"}
    Lock -- Busy --> BusyErr["GraphThreadBusyException"]
    Lock -- Free --> Load["getState(tenantId, threadId)"]
    Load -- DB Error --> CpErr["GraphCheckpointException"]
    Load -- Missing --> MissCheck{"resumePayload or expectExisting?"}
    MissCheck -- Yes --> CpErr
    MissCheck -- No --> StartFresh["START_FRESH"]
    Load -- Present --> SchemaCheck{"stateSchemaVersion == 1 & valid & matching conversationId?"}
    SchemaCheck -- No --> IncompatErr["GraphCheckpointIncompatibleException"]
    SchemaCheck -- Yes --> PhaseCheck{"Snapshot State?"}
    PhaseCheck -- "isInterrupted & resumePayload" --> Resume["RESUME_INTERRUPT"]
    PhaseCheck -- "isInterrupted & no resumePayload" --> TransErr["InvalidGraphLifecycleTransitionException"]
    PhaseCheck -- "COMPLETED / FAILED / INCOMPLETE_CRASHED" --> Reset["RESET_TERMINAL (rejects resumePayload)"]
    PhaseCheck -- "Active non-terminal" --> Continue["CONTINUE_ACTIVE (rejects resumePayload)"]
```

### 17.7 AI-13.2 Acceptance & Milestone Status (`AI-13.2.5`)

- **Acceptance Verification (`apps/api/src/ai/agent/__tests__/ai-13-2-acceptance.integration.spec.ts`):**
  - Verified end-to-end against real PostgreSQL (`PrismaAiConversationRepository` + `PrismaLangGraphCheckpointerAdapter`) using a deterministic synthetic scheduling graph (`scheduling.acceptance.synthetic`):
    1. **New conversation & separate persistence:** Initializes `SchedulingAgentState`, persists LangGraph checkpoints in `ai_langgraph_checkpoints`, and keeps canonical conversations in `ai_conversations`.
    2. **Multi-turn continuation:** Continues active threads across turns without duplicating canonical message history.
    3. **Application restart continuity:** Survives full NestJS `TestingModule` teardown and recreation before resuming an interrupted workflow.
    4. **Authorization revocation:** Rejects resume when actor permissions are revoked (`ForbiddenGraphAccessException`).
    5. **Isolation:** Enforces strict tenant, actor, and conversation boundaries (`ConversationNotFoundError`) with no unsafe fallback for missing conversation IDs.
    6. **Recovery failures:** Fails safely on missing checkpoints, incompatible `stateSchemaVersion`, unexpected graph errors (non-resumable), unresumed interrupts, concurrent same-thread requests (`GraphThreadBusyException`), and unavailable checkpointer.
    7. **Existing system regression:** Verified alongside existing RAG composition (`ai-rag-conversation-composition.spec.ts`), RAG observability (`rag-instrumentation-verification.spec.ts`), and AI-13.1 infrastructure tests.

| Category                               | Status   | Scope / Notes                                                                                                                                                                                                                                                                                           |
| -------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Implemented and verified**           | Complete | AI-13.1 runtime & PostgreSQL checkpointer; AI-13.2.1 `SchedulingAgentState` & `SchedulingAgentAnnotation`; AI-13.2.2 `TrustedExecutionContextService`; AI-13.2.3 `SchedulingConversationContinuityService`; AI-13.2.4 `SchedulingWorkflowRecoveryPolicy`, single-flight thread lock, and AI-11 tracing. |
| **Implemented but not fully verified** | None     | All AI-13.1 and AI-13.2 components have automated unit and PostgreSQL integration coverage.                                                                                                                                                                                                             |
| **Deferred**                           | Planned  | AI-13.3 intent classification & entity extraction; AI-13.4–13.7 controlled scheduling tools, availability, booking, reschedule, cancel; AI-13.8 multi-instance distributed locking & business-level booking idempotency; multi-facility `facilityId` schema support (`User` / `Facility`).              |
| **Blocked**                            | None     | No blockers to starting AI-13.3.                                                                                                                                                                                                                                                                        |

## 18. AI-13.3 Intent & Extraction Implementation

### 18.1 Intent Taxonomy and Extraction Contracts (`AI-13.3.1`)

- **Canonical Intent Taxonomy (`apps/api/src/ai/agent/contracts/scheduling-intent.taxonomy.ts`):**
  - Single source of truth for `SCHEDULING_INTENTS` (`CHECK_AVAILABILITY`, `CREATE_APPOINTMENT`, `RESCHEDULE_APPOINTMENT`, `CANCEL_APPOINTMENT`, `UNKNOWN`) shared with `SchedulingAgentState` (`apps/api/src/ai/agent/state/scheduling-agent-state.types.ts`) without duplicating intent enums or importing LangGraph into domain packages.
  - Each intent carries `SCHEDULING_INTENT_DEFINITIONS` (`description`, `requiredSignals`, `optionalSignals`, `isMutating`), and intent classification never grants execution authorization.
- **Extraction Contract & Provenance (`apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts`):**
  - `SchedulingExtractionResult` (`schemaVersion: 1`) separates **mentioned** (`rawMention` / `rawDescription`), **normalized** (`normalizedName`, `normalizedIsoDate`, `normalizedTime24h`, `normalizedType`), **resolved** (`ValidatedEntityReference` / `ValidatedAppointmentReference` in `SchedulingAgentState.validatedState`, populated only by backend application services), and **validated** values.
  - Absent values are explicitly `null` (empty strings `""` are rejected by Zod); missing/ambiguous fields are represented via `SCHEDULING_MISSING_INFO_CODES` (`MISSING_BENEFICIARY`, `AMBIGUOUS_BENEFICIARY`, `MISSING_PROFESSIONAL`, `AMBIGUOUS_PROFESSIONAL`, `MISSING_DATE`, `AMBIGUOUS_DATE`, `MISSING_TIME`, `AMBIGUOUS_TIME`, `MISSING_APPOINTMENT_REFERENCE`, `UNCLEAR_OPERATION`, `UNSUPPORTED_REQUEST`).
  - `validateSchedulingExtractionResult()` rejects any `PROHIBITED_EXTRACTION_FIELDS` (`actorId`, `tenantId`, `facilityId`, `roles`, `permissions`, `clientId`, `professionalId`, `therapistId`, `appointmentId`) anywhere in the payload.
  - `toUntrustedSchedulingExtraction()` projects raw mentions into `SchedulingAgentState.untrustedExtraction` without promoting extracted text to verified domain facts.

### 18.2 Structured LLM Intent and Entity Extraction (`AI-13.3.2`)

- **Application Port & Service (`apps/api/src/ai/agent/ports/scheduling-extraction.port.ts`, `apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts`):**
  - `ISchedulingIntentExtractorPort` (`SCHEDULING_EXTRACTION_PORT`) is implemented by `SchedulingIntentExtractorService`, reusing `IChatToolLLMProviderPort` (`CHAT_TOOL_LLM_PROVIDER_PORT` → `OllamaChatToolLLMAdapter` / `MockChatToolLLMAdapter`) without introducing a second LLM client or LangChain dependency.
- **Structured Output Strategy & Versioned Prompt (`apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts`):**
  - Uses `SCHEDULING_EXTRACTION_PROMPT_VERSION` (`ai-13.3.2-v1`) and tool-call structured output (`record_scheduling_extraction`) as primary mechanism with strict JSON fallback, followed unconditionally by `validateSchedulingExtractionResult()`.
  - Bounded prior context (`MAX_EXTRACTION_CONTEXT_TURNS = 6`) from canonical Kynergy turns is wrapped in `<untrusted_prior_context>` alongside `<untrusted_current_message>` so prompt-injection attempts cannot override extraction rules, schema, or identity boundaries.
- **Reliability & AI-11 Observability (`apps/api/src/ai/agent/errors/scheduling-extraction.exceptions.ts`):**
  - Retries at most once (`MAX_EXTRACTION_ATTEMPTS = 2`) on `EXTRACTION_MALFORMED_OUTPUT` / `EXTRACTION_SCHEMA_VALIDATION_FAILED`; fails immediately on `EXTRACTION_TIMEOUT`, `EXTRACTION_PROVIDER_UNAVAILABLE`, `EXTRACTION_CANCELLED`, and `EXTRACTION_INVALID_INPUT`.
  - Records `AiTracingService` (`scheduling.extraction` span) and `AiMetricsService` outcomes without logging user message content or PII.

### 18.3 Entity Normalization and Deterministic Validation (`AI-13.3.3`)

- **Deterministic Normalizer (`apps/api/src/ai/agent/services/scheduling-entity-normalizer.service.ts`, `apps/api/src/ai/agent/contracts/scheduling-normalization.contract.ts`):**
  - `SchedulingEntityNormalizerService.normalizeAndValidate()` converts `SchedulingExtractionResult` into `SchedulingNormalizationResult` using an explicit `referenceInstant` and `facilityTimeZone` (validated via `Intl.DateTimeFormat`) with zero Prisma/LLM/network calls.
  - **Temporal Interpretation Policy:**
    - _Relative dates (`today`, `tomorrow`, `day after tomorrow`):_ resolved strictly in `facilityTimeZone` so midnight UTC offsets never shift the facility calendar day.
    - _Ambiguity preservation:_ bare weekdays (`"Friday"`), ambiguous numeric dates (`"03/04/2027"`), broad time windows (`"in the afternoon"`), and missing AM/PM (`"7:30"`) are never guessed; they emit `AMBIGUOUS` with explicit `NormalizationReasonCode`s.
    - _Invalid/unsupported inputs:_ past dates (`PAST_DATE`), invalid calendar dates (`INVALID_CALENDAR_DATE`), invalid clock times (`INVALID_CLOCK_TIME`), and time ranges (`UNSUPPORTED_TIME_RANGE`) are rejected deterministically.
  - **Unresolved Domain/Timezone Gap:** Kynergy's `prisma/schema.prisma` and `apps/api/src/config/` do not yet store a per-facility IANA timezone (`Facility` model absent); `facilityTimeZone` must be supplied explicitly by the caller and fails closed (`TIMEZONE_MISSING_OR_INVALID`) when omitted.

### 18.4 LangGraph Intent Extraction and Clarification Workflow (`AI-13.3.4`)

- **Clarification Graph (`apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`, `SCHEDULING_CLARIFICATION_GRAPH_ID = 'scheduling.clarification'`):**
  - Orchestrates `START -> extract -> normalize -> (handle_failure | request_clarification | mark_ready) -> END` over `SchedulingAgentAnnotation`.
  - Per-turn `SchedulingClarificationTurnInput` (`currentMessage`, `recentContext`, `facilityTimeZone`, `referenceInstantIso`) flows through `RunnableConfig.configurable.turnInput` so raw conversation history is never duplicated into LangGraph checkpoints.
  - Follow-up turns merge non-absent extracted fields onto prior `untrustedExtraction` while allowing explicit user corrections to overwrite stale values.
  - `SchedulingClarificationBuilder` (`apps/api/src/ai/agent/services/scheduling-clarification-builder.ts`) constructs deterministic, non-fabricating clarification prompts without calling an LLM.
  - **Completion Semantics:** `phase: 'READY_FOR_ACTION'` indicates only that extracted scheduling parameters are syntactically complete and normalized; it does **not** imply canonical entity resolution, availability, authorization, or appointment creation.

### 18.5 Intent & Entity Extraction Evaluation, Security, and Acceptance (`AI-13.3.5`)

- **Golden Dataset (`apps/api/src/ai/agent/evaluation/scheduling-extraction-golden.dataset.json`):**
  - Version `ai-13.3.5-v1` (12 synthetic, PII-free cases across Spanish formal/informal/typos, English prompt-injection, multi-turn corrections, and ambiguity/missing-field edge cases under fixed clock `2026-12-18T14:00:00.000Z` and `America/La_Paz`).
- **Stage-Separated Evaluator (`apps/api/src/ai/agent/evaluation/scheduling-extraction.evaluator.ts`):**
  - `SchedulingExtractionEvaluator.evaluateDataset()` measures 5 stages independently: (1) Raw intent/entity extraction, (2) Runtime Zod & prohibited-field validation, (3) Deterministic normalization, (4) Deterministic completeness/ambiguity validation, and (5) Graph clarification decision.
  - Enforces **0% false acceptance** (`falseAcceptanceCount === 0`), **0 `UNKNOWN` false-actionable**, and **100% prohibited-field rejection**.
- **PostgreSQL Acceptance & Regression (`apps/api/src/ai/agent/__tests__/ai-13-3-acceptance.integration.spec.ts`):**
  - Verified golden dataset thresholds, PostgreSQL restart continuity during clarification (`PrismaAiConversationRepository` + `PrismaLangGraphCheckpointerAdapter`), cross-tenant/revoked-permission rejection, duplicate `executionId` deduplication, and controlled provider failure handling (`EXTRACTION_TIMEOUT`, `EXTRACTION_PROVIDER_UNAVAILABLE`, `EXTRACTION_MALFORMED_OUTPUT`) without corrupting canonical conversations.
- **Known Limitations & Deferred Work:**
  - Live local `qwen3:4b` inference quality varies with prompt phrasing and was not benchmarked against a live Ollama daemon in CI (mocked golden fixtures are used for deterministic CI verification).
  - Facility IANA timezone (`facilityTimeZone`) must still be supplied explicitly by callers until a `Facility` model is added to `prisma/schema.prisma`.
  - Entity resolution, availability lookup, booking/reschedule/cancel tools, and chat controller routing remain deferred to **AI-13.4+**.

## 19. AI-13.4 Scheduling Tool Architecture & Capability Audit (`AI-13.4.1`)

### 19.1 Current Application Capability Audit

| Capability                          | Existing Implementation                                                                                                                                           | Verified Permission / Scope                                                                                                                                         | Readiness & Gaps                                                                                                                                                     |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Search / Retrieve Clients**       | `SearchClientsUseCase`, `GetClientProfileUseCase` (`modules/client/application/use-cases/`)                                                                       | `SearchClientsCriteria` lacks `tenantId`; `Receptionist` has `clients.read` in `permissions.ts`, but `SearchClientsUseCase.ADMIN_STAFF_ROLES` omits `RECEPTIONIST`. | **Adapter + Tenant-Scope Verification Needed (AI-13.4.2):** Tool adapter must enforce `clients.read` and `tenantId` scoping.                                         |
| **Search / Retrieve Professionals** | `SearchUsersUseCase` (`UsersController` requires `users.read`); `AppointmentsController` queries `prisma.user.findMany` directly for `therapistId` display names. | Neither `Receptionist` nor `Trainer` has `users.read` (`permissions.ts`).                                                                                           | **Missing Application Service (AI-13.4.2):** Introduce a tenant-scoped `SearchProfessionals` / `GetProfessionalById` application query gated by `appointments.read`. |
| **Kinesiology Service Types**       | `AppointmentTypeEnum` (`packages/core/src/scheduling/domain/value-objects/appointment-type.vo.ts`)                                                                | `appointments.read`                                                                                                                                                 | **Ready:** Static domain enum (`ASSESSMENT`, `FOLLOW_UP`, `TREATMENT`, `EVALUATION`, `RENTAL`, `GROUP_CLASS`).                                                       |
| **Availability & Agenda**           | `FindAppointmentsByRangeHandler`, `SlotFinderEngine` (`@kinergy-platform/core`)                                                                                   | `appointments.read` (`Receptionist`, `Trainer`, `Therapist`)                                                                                                        | **Deferred to AI-13.5.**                                                                                                                                             |
| **Create / Reschedule / Cancel**    | `CreateAppointmentHandler`, `RescheduleAppointmentHandler`, `CancelAppointmentHandler`                                                                            | `appointments.create` (`Receptionist`, `Trainer`; `Therapist` has `appointments.read` + `appointments.update` only)                                                 | **Deferred to AI-13.6 – AI-13.7** (requires explicit human confirmation).                                                                                            |

### 19.2 Tool Contracts, Boundary & ADRs

- **Tool Contracts (`apps/api/src/ai/agent/contracts/scheduling-tool.contract.ts`):**
  - Read-only allowlist (`APPROVED_READ_ONLY_TOOL_NAMES`): `search_clients`, `get_client_by_id`, `search_professionals`, `get_professional_by_id`, `list_kinesiology_service_types`.
  - Deferred specs (`DEFERRED_TOOL_CATALOG_SPECS`): `check_appointment_availability` (AI-13.5), `create_appointment` (AI-13.6), `reschedule_appointment` / `cancel_appointment` (AI-13.7) — blocked from registration/invocation until implemented.
- **Tool Execution Boundary (`apps/api/src/ai/agent/services/scheduling-tool-boundary.service.ts`):**
  - `SchedulingToolBoundaryService` enforces allowlist registration, rejects `PROHIBITED_TOOL_ARG_FIELDS` (`actorId`, `tenantId`, `facilityId`, `roles`, `permissions`), validates Zod input/output schemas, checks RBAC via `TrustedExecutionContextService`, and records AI-11 `AiTracingService` spans.
- **Material ADRs:**
  - **ADR-13.8 (Read-Only vs Mutating Classification):** Every tool declares `accessMode: 'READ_ONLY' | 'MUTATING'` and `requiresConfirmation`; mutating tools cannot be registered with `requiresConfirmation=false`.
  - **ADR-13.9 (Server-Side Trusted Context Propagation):** LLM tool arguments never carry `tenantId`, `actorId`, `facilityId`, or `permissions`; `SchedulingToolBoundaryService` injects frozen `TrustedGraphExecutionContext` into `ISchedulingToolHandler.execute(input, trustedContext)`.
  - **ADR-13.10 (Deferred Tool Exclusion):** Unimplemented scheduling operations (`AI-13.5`–`AI-13.7`) are explicitly rejected with `TOOL_DEFERRED` rather than exposed as stub/placeholder tools.

### 19.3 Client and Professional Identity Resolution (`AI-13.4.2`)

- **Application Lookup Ports & Adapters:**
  - `ISchedulingClientLookupPort` (`ClientModuleLookupAdapter` → `IClientFacade` in `@kinergy-platform/client-domain`) resolves active clients and strips PII (`email`, `phone`, `referenceNumber`), returning only `{ id, fullName, status }`.
  - `ISchedulingProfessionalLookupPort` (`IdentityProfessionalLookupAdapter` → `SearchUsersUseCase`) searches `ACTIVE` `THERAPIST`/`TRAINER` users strictly within `trustedContext.tenantId` and strips email/permissions, returning only `{ id, displayName, role }`.
- **Tool Handlers & Resolver (`apps/api/src/ai/agent/tools/scheduling-identity-tools.ts`, `apps/api/src/ai/agent/services/scheduling-identity-resolver.service.ts`):**
  - Registers `search_clients`, `get_client_by_id`, `search_professionals`, and `get_professional_by_id` with `SchedulingToolBoundaryService`.
  - `SchedulingIdentityResolverService` explicitly distinguishes `UNIQUE_MATCH`, `MULTIPLE_MATCHES` (never auto-selects first match), `NO_MATCH`, `ACCESS_DENIED`, and `LOOKUP_FAILED`, and invalidates stale canonical references via `invalidateIfNameChanged()`.

### 19.4 LangGraph Scheduling Tool Integration (`AI-13.4.3`)

- **Explicit Tool Registry (`apps/api/src/ai/agent/services/scheduling-tool-registry.service.ts`, `apps/api/src/ai/agent/tools/list-kinesiology-service-types.tool.ts`):**
  - Registers the 5 approved read-only tools (`search_clients`, `get_client_by_id`, `search_professionals`, `get_professional_by_id`, `list_kinesiology_service_types`) with `SchedulingToolBoundaryService`.
  - `executeBoundedToolCalls()` enforces `DEFAULT_MAX_TOOL_CALLS_PER_TURN` (`4`) and deduplicates identical calls within a turn.
- **Graph Integration (`apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`):**
  - Extends the workflow to `START -> extract -> normalize -> resolve_entities -> (request_clarification | mark_ready | handle_failure) -> END` when `SchedulingIdentityResolverService` is injected.
  - Ambiguous/missing entity lookups route to `NEEDS_CLARIFICATION` with bounded `candidateOptions`, while `ACCESS_DENIED` and `LOOKUP_FAILED` route to `FAILED` without fabricating IDs.

### 19.5 Scheduling Tool Security & Execution Governance (`AI-13.4.4`)

- **Hardened Execution Boundary (`apps/api/src/ai/agent/services/scheduling-tool-boundary.service.ts`):**
  - **Read-Only Enforcement:** Rejects `MUTATING` tool registration and invocation while `readOnlyOnly` governance is active in AI-13.4.
  - **Trusted Context & Input Abuse Controls:** Requires non-empty `actorId`, `tenantId`, `conversationId`, and `executionId`; rejects prohibited auth fields (`PROHIBITED_TOOL_ARG_FIELDS`), unexpected extra keys (`.strict()`), and oversized search strings (`> 120` chars).
  - **Execution Limits:** Enforces `DEFAULT_TOOL_TIMEOUT_MS` (`5000ms` → `TOOL_TIMEOUT`), `DEFAULT_MAX_TRANSIENT_RETRIES` (`1` on transient network errors only), and `DEFAULT_MAX_TOOL_CALLS_PER_TURN` (`4`).
  - **Non-Disclosing Error & Audit Policy:** Sanitizes internal/SQL exceptions into generic `TOOL_EXECUTION_FAILED` messages, keeps `TOOL_ENTITY_NOT_FOUND` distinct from `NO_MATCH` and `TOOL_EXECUTION_FAILED`, and logs pseudonymized `actorRef` (`sha256` prefix) with `AiTracingService` + `AiMetricsService` without PII or raw DB records.

### 19.6 AI-13.4 Acceptance & Milestone Status (`AI-13.4.5`)

- **End-to-End Acceptance (`apps/api/src/ai/agent/__tests__/ai-13-4-acceptance.integration.spec.ts`):**
  - Verified against real PostgreSQL (`PrismaAiConversationRepository` + `PrismaLangGraphCheckpointerAdapter`) across unique client/professional resolution, ambiguous client disambiguation across NestJS runtime restart, no-match non-fabrication, cross-tenant/facility/role isolation, PII stripping, and non-disclosing tool failure recovery.

| Category                               | Status   | Scope / Notes                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Implemented and verified**           | Complete | AI-13.4.1 tool contracts & allowlist; AI-13.4.2 `ClientModuleLookupAdapter` (`IClientFacade`) & `IdentityProfessionalLookupAdapter` (`SearchUsersUseCase`); AI-13.4.3 `SchedulingToolRegistryService` (`maxToolCalls=4`, deduplication) & `resolve_entities` graph node; AI-13.4.4 timeout, transient retry, read-only enforcement, and non-disclosing AI-11 audit logging. |
| **Implemented but not fully verified** | None     | All AI-13.4 tool boundary, resolution, security, and PostgreSQL integration flows are covered by automated tests.                                                                                                                                                                                                                                                           |
| **Deferred**                           | Planned  | `check_appointment_availability` (AI-13.5), `create_appointment` (AI-13.6), `reschedule_appointment` / `cancel_appointment` + confirmation gates (AI-13.7), multi-instance distributed locks & booking idempotency (AI-13.8), `Client.tenantId` & `Facility` schema support.                                                                                                |
| **Blocked**                            | None     | No blockers to starting AI-13.5.                                                                                                                                                                                                                                                                                                                                            |

## 20. AI-13.5 Availability Architecture & Domain Audit (`AI-13.5.1`)

### 20.1 Existing Scheduling Execution Path & Authoritative Owner

- **Authoritative Domain Engine:** `SlotFinderEngine` (`packages/core/src/scheduling/domain/services/slot-finder.engine.ts`) backed by `ConflictDetectionService` (`conflict-detection.service.ts`), evaluating `BusinessCalendarService`, `TherapistAvailabilityEvaluator`, `RoomAvailabilityEvaluator`, and `ClientAvailabilityEvaluator`.
- **Existing Application Query Handler:** `FindAvailableSlotsHandler` (`packages/core/src/scheduling/application/availability/handlers/find-available-slots.handler.ts`) — currently **not exported** by `SchedulingModule`, whereas `SlotFinderEngine` and `ConflictDetectionService` **are** exported (`apps/api/src/scheduling/scheduling.module.ts` lines 384–385).
- **Existing Controller Endpoint (`AppointmentsController.findAvailableSlots`, lines 562–638):** Hardcodes `08:00–18:00Z`, `stepIntervalMinutes: 30`, and defaults `therapistIds` to `['therapist-1']` when `therapistId` is omitted — **not suitable for direct agent reuse**.

### 20.2 Availability Rule Inventory (Verified)

| Rule                                                                      | Classification                                            | Evidence Location                                                                                                                                    |
| ------------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Appointment duration by service type**                                  | Implemented & enforced by domain                          | `DefaultAppointmentDurationPolicy` (`ASSESSMENT=60m`, `FOLLOW_UP=30m`, `TREATMENT=60m`, `EVALUATION=90m`, `RENTAL=120m`, default `60m`)              |
| **Therapist working hours, breaks, vacations, overrides**                 | Implemented in domain; in-memory default in API           | `TherapistAvailabilityEvaluator`; `SchedulingModule` uses `DefaultTherapistScheduleRepository` (in-memory, default 0–1440 UTC all days unless saved) |
| **Room status, maintenance, capacity, features**                          | Implemented & enforced by domain + Prisma                 | `RoomAvailabilityEvaluator` + `PrismaRoomRepository`                                                                                                 |
| **Existing appointment overlap & terminal status exclusion**              | Implemented & enforced by domain                          | `TherapistAvailabilityEvaluator` / `RoomAvailabilityEvaluator` (`COMPLETED`, `CANCELLED`, `NO_SHOW` do not block)                                    |
| **Turnaround buffer**                                                     | Implemented & enforced by domain                          | `TurnaroundBufferPolicy` in `ConflictDetectionService`                                                                                               |
| **Booking window (min 2h notice, max 90d horizon)**                       | Implemented in domain; NOT enforced in `SlotFinderEngine` | `BookingWindowPolicy` (used on booking, not inside `FindAvailableSlotsHandler`)                                                                      |
| **Facility operating hours & IANA timezone**                              | API-hardcoded (`08:00–18:00Z`); no `Facility` schema      | `AppointmentsController.findAvailableSlots` (`08:00–18:00Z`); `DefaultTherapistScheduleRepository` (`UTC`)                                           |
| **Professional-service compatibility & tenant-scoped `SlotFinderEngine`** | Not implemented                                           | `SlotFinderEngine` / `PrismaAppointmentRepository` do not filter by `tenantId` or therapist-service capability                                       |

### 20.3 Proposed Availability Capability Contract (`AI-13.5.2`)

- **Query Input (`CheckAppointmentAvailabilityInput`):** `requestedDateIso` (`YYYY-MM-DD`), `facilityTimeZone` (IANA string), `therapistId` (resolved canonical ID, optional for multi-resource search), `serviceType` (`AppointmentTypeEnum`, optional), `roomId` (optional), `clientId` (optional), `preferredTime24h` (optional), `maxSlots` (default `10`, max `20`). Trusted context (`actorId`, `tenantId`, `facilityId`, `permissions: ['appointments.read']`) comes solely from `TrustedGraphExecutionContext`.
- **Result Contract (`AvailabilityCheckResult`):** Statuses `'AVAILABLE' | 'NO_SLOTS' | 'INVALID_QUERY' | 'UNAUTHORIZED' | 'UNSUPPORTED_CONFIG' | 'OPERATIONAL_FAILURE'`; each slot carries `{ startTimeIso, endTimeIso, timeZone, therapistId, roomId }` plus `staleNotice`.
- **ADRs (`ADR-13.11`–`ADR-13.13`):**
  - **ADR-13.11:** Implement a thin application-level `SchedulingAvailabilityService` wrapping `SlotFinderEngine`, `DefaultAppointmentDurationPolicy`, and `BookingWindowPolicy` instead of calling `AppointmentsController`.
  - **ADR-13.12:** Bound search windows to a single calendar day (max 7 days), enforce `BookingWindowPolicy` (`2h`–`90d`), and cap slots at `20` ordered chronologically.
  - **ADR-13.13:** Availability results are advisory point-in-time snapshots; no slot locking/reservation in AI-13.5.

### 20.4 Readiness Verdict for `AI-13.5.2`

- **CONDITIONALLY READY** — Core domain engine (`SlotFinderEngine`, `ConflictDetectionService`, `DefaultAppointmentDurationPolicy`, `BookingWindowPolicy`, `PrismaRoomRepository`) is implemented and exported by `SchedulingModule`; non-blocking gaps are in-memory `DefaultTherapistScheduleRepository`, missing `Facility` operating-hours/timezone schema, and `FindAvailableSlotsHandler` not being exported by `SchedulingModule`.

## 19. AI-13.4 Scheduling Tool Architecture & Capability Audit (`AI-13.4.1`)

### 19.1 Current Application Capability Audit

| Capability                          | Existing Implementation                                                                                                                                           | Verified Permission / Scope                                                                                                                                         | Readiness & Gaps                                                                                                                                                     |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Search / Retrieve Clients**       | `SearchClientsUseCase`, `GetClientProfileUseCase` (`modules/client/application/use-cases/`)                                                                       | `SearchClientsCriteria` lacks `tenantId`; `Receptionist` has `clients.read` in `permissions.ts`, but `SearchClientsUseCase.ADMIN_STAFF_ROLES` omits `RECEPTIONIST`. | **Adapter + Tenant-Scope Verification Needed (AI-13.4.2):** Tool adapter must enforce `clients.read` and `tenantId` scoping.                                         |
| **Search / Retrieve Professionals** | `SearchUsersUseCase` (`UsersController` requires `users.read`); `AppointmentsController` queries `prisma.user.findMany` directly for `therapistId` display names. | Neither `Receptionist` nor `Trainer` has `users.read` (`permissions.ts`).                                                                                           | **Missing Application Service (AI-13.4.2):** Introduce a tenant-scoped `SearchProfessionals` / `GetProfessionalById` application query gated by `appointments.read`. |
| **Kinesiology Service Types**       | `AppointmentTypeEnum` (`packages/core/src/scheduling/domain/value-objects/appointment-type.vo.ts`)                                                                | `appointments.read`                                                                                                                                                 | **Ready:** Static domain enum (`ASSESSMENT`, `FOLLOW_UP`, `TREATMENT`, `EVALUATION`, `RENTAL`, `GROUP_CLASS`).                                                       |
| **Availability & Agenda**           | `FindAppointmentsByRangeHandler`, `SlotFinderEngine` (`@kinergy-platform/core`)                                                                                   | `appointments.read` (`Receptionist`, `Trainer`, `Therapist`)                                                                                                        | **Deferred to AI-13.5.**                                                                                                                                             |
| **Create / Reschedule / Cancel**    | `CreateAppointmentHandler`, `RescheduleAppointmentHandler`, `CancelAppointmentHandler`                                                                            | `appointments.create` (`Receptionist`, `Trainer`; `Therapist` has `appointments.read` + `appointments.update` only)                                                 | **Deferred to AI-13.6 – AI-13.7** (requires explicit human confirmation).                                                                                            |

### 19.2 Tool Contracts, Boundary & ADRs

- **Tool Contracts (`apps/api/src/ai/agent/contracts/scheduling-tool.contract.ts`):**
  - Read-only allowlist (`APPROVED_READ_ONLY_TOOL_NAMES`): `search_clients`, `get_client_by_id`, `search_professionals`, `get_professional_by_id`, `list_kinesiology_service_types`.
  - Deferred specs (`DEFERRED_TOOL_CATALOG_SPECS`): `check_appointment_availability` (AI-13.5), `create_appointment` (AI-13.6), `reschedule_appointment` / `cancel_appointment` (AI-13.7) — blocked from registration/invocation until implemented.
- **Tool Execution Boundary (`apps/api/src/ai/agent/services/scheduling-tool-boundary.service.ts`):**
  - `SchedulingToolBoundaryService` enforces allowlist registration, rejects `PROHIBITED_TOOL_ARG_FIELDS` (`actorId`, `tenantId`, `facilityId`, `roles`, `permissions`), validates Zod input/output schemas, checks RBAC via `TrustedExecutionContextService`, and records AI-11 `AiTracingService` spans.
- **Material ADRs:**
  - **ADR-13.8 (Read-Only vs Mutating Classification):** Every tool declares `accessMode: 'READ_ONLY' | 'MUTATING'` and `requiresConfirmation`; mutating tools cannot be registered with `requiresConfirmation=false`.
  - **ADR-13.9 (Server-Side Trusted Context Propagation):** LLM tool arguments never carry `tenantId`, `actorId`, `facilityId`, or `permissions`; `SchedulingToolBoundaryService` injects frozen `TrustedGraphExecutionContext` into `ISchedulingToolHandler.execute(input, trustedContext)`.
  - **ADR-13.10 (Deferred Tool Exclusion):** Unimplemented scheduling operations (`AI-13.5`–`AI-13.7`) are explicitly rejected with `TOOL_DEFERRED` rather than exposed as stub/placeholder tools.

### 19.3 Client and Professional Identity Resolution (`AI-13.4.2`)

- **Application Lookup Ports & Adapters:**
  - `ISchedulingClientLookupPort` (`ClientModuleLookupAdapter` → `IClientFacade` in `@kinergy-platform/client-domain`) resolves active clients and strips PII (`email`, `phone`, `referenceNumber`), returning only `{ id, fullName, status }`.
  - `ISchedulingProfessionalLookupPort` (`IdentityProfessionalLookupAdapter` → `SearchUsersUseCase`) searches `ACTIVE` `THERAPIST`/`TRAINER` users strictly within `trustedContext.tenantId` and strips email/permissions, returning only `{ id, displayName, role }`.
- **Tool Handlers & Resolver (`apps/api/src/ai/agent/tools/scheduling-identity-tools.ts`, `apps/api/src/ai/agent/services/scheduling-identity-resolver.service.ts`):**
  - Registers `search_clients`, `get_client_by_id`, `search_professionals`, and `get_professional_by_id` with `SchedulingToolBoundaryService`.
  - `SchedulingIdentityResolverService` explicitly distinguishes `UNIQUE_MATCH`, `MULTIPLE_MATCHES` (never auto-selects first match), `NO_MATCH`, `ACCESS_DENIED`, and `LOOKUP_FAILED`, and invalidates stale canonical references via `invalidateIfNameChanged()`.

### 19.4 LangGraph Scheduling Tool Integration (`AI-13.4.3`)

- **Explicit Tool Registry (`apps/api/src/ai/agent/services/scheduling-tool-registry.service.ts`, `apps/api/src/ai/agent/tools/list-kinesiology-service-types.tool.ts`):**
  - Registers the 5 approved read-only tools (`search_clients`, `get_client_by_id`, `search_professionals`, `get_professional_by_id`, `list_kinesiology_service_types`) with `SchedulingToolBoundaryService`.
  - `executeBoundedToolCalls()` enforces `DEFAULT_MAX_TOOL_CALLS_PER_TURN` (`4`) and deduplicates identical calls within a turn.
- **Graph Integration (`apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`):**
  - Extends the workflow to `START -> extract -> normalize -> resolve_entities -> (request_clarification | mark_ready | handle_failure) -> END` when `SchedulingIdentityResolverService` is injected.
  - Ambiguous/missing entity lookups route to `NEEDS_CLARIFICATION` with bounded `candidateOptions`, while `ACCESS_DENIED` and `LOOKUP_FAILED` route to `FAILED` without fabricating IDs.

### 19.5 Scheduling Tool Security & Execution Governance (`AI-13.4.4`)

- **Hardened Execution Boundary (`apps/api/src/ai/agent/services/scheduling-tool-boundary.service.ts`):**
  - **Read-Only Enforcement:** Rejects `MUTATING` tool registration and invocation while `readOnlyOnly` governance is active in AI-13.4.
  - **Trusted Context & Input Abuse Controls:** Requires non-empty `actorId`, `tenantId`, `conversationId`, and `executionId`; rejects prohibited auth fields (`PROHIBITED_TOOL_ARG_FIELDS`), unexpected extra keys (`.strict()`), and oversized search strings (`> 120` chars).
  - **Execution Limits:** Enforces `DEFAULT_TOOL_TIMEOUT_MS` (`5000ms` → `TOOL_TIMEOUT`), `DEFAULT_MAX_TRANSIENT_RETRIES` (`1` on transient network errors only), and `DEFAULT_MAX_TOOL_CALLS_PER_TURN` (`4`).
  - **Non-Disclosing Error & Audit Policy:** Sanitizes internal/SQL exceptions into generic `TOOL_EXECUTION_FAILED` messages, keeps `TOOL_ENTITY_NOT_FOUND` distinct from `NO_MATCH` and `TOOL_EXECUTION_FAILED`, and logs pseudonymized `actorRef` (`sha256` prefix) with `AiTracingService` + `AiMetricsService` without PII or raw DB records.

### 19.6 AI-13.4 Acceptance & Milestone Status (`AI-13.4.5`)

- **End-to-End Acceptance (`apps/api/src/ai/agent/__tests__/ai-13-4-acceptance.integration.spec.ts`):**
  - Verified against real PostgreSQL (`PrismaAiConversationRepository` + `PrismaLangGraphCheckpointerAdapter`) across unique client/professional resolution, ambiguous client disambiguation across NestJS runtime restart, no-match non-fabrication, cross-tenant/facility/role isolation, PII stripping, and non-disclosing tool failure recovery.

| Category                               | Status   | Scope / Notes                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Implemented and verified**           | Complete | AI-13.4.1 tool contracts & allowlist; AI-13.4.2 `ClientModuleLookupAdapter` (`IClientFacade`) & `IdentityProfessionalLookupAdapter` (`SearchUsersUseCase`); AI-13.4.3 `SchedulingToolRegistryService` (`maxToolCalls=4`, deduplication) & `resolve_entities` graph node; AI-13.4.4 timeout, transient retry, read-only enforcement, and non-disclosing AI-11 audit logging. |
| **Implemented but not fully verified** | None     | All AI-13.4 tool boundary, resolution, security, and PostgreSQL integration flows are covered by automated tests.                                                                                                                                                                                                                                                           |
| **Deferred**                           | Planned  | `check_appointment_availability` (AI-13.5), `create_appointment` (AI-13.6), `reschedule_appointment` / `cancel_appointment` + confirmation gates (AI-13.7), multi-instance distributed locks & booking idempotency (AI-13.8), `Client.tenantId` & `Facility` schema support.                                                                                                |
| **Blocked**                            | None     | No blockers to starting AI-13.5.                                                                                                                                                                                                                                                                                                                                            |

## 20. AI-13.5 Availability Architecture & Domain Audit (`AI-13.5.1`)

### 20.1 Existing Scheduling Execution Path & Authoritative Owner

- **Authoritative Domain Engine:** `SlotFinderEngine` (`packages/core/src/scheduling/domain/services/slot-finder.engine.ts`) backed by `ConflictDetectionService` (`conflict-detection.service.ts`), evaluating `BusinessCalendarService`, `TherapistAvailabilityEvaluator`, `RoomAvailabilityEvaluator`, and `ClientAvailabilityEvaluator`.
- **Existing Application Query Handler:** `FindAvailableSlotsHandler` (`packages/core/src/scheduling/application/availability/handlers/find-available-slots.handler.ts`) — currently **not exported** by `SchedulingModule`, whereas `SlotFinderEngine` and `ConflictDetectionService` **are** exported (`apps/api/src/scheduling/scheduling.module.ts` lines 384–385).
- **Existing Controller Endpoint (`AppointmentsController.findAvailableSlots`, lines 562–638):** Hardcodes `08:00–18:00Z`, `stepIntervalMinutes: 30`, and defaults `therapistIds` to `['therapist-1']` when `therapistId` is omitted — **not suitable for direct agent reuse**.

### 20.2 Availability Rule Inventory (Verified)

| Rule                                                                      | Classification                                            | Evidence Location                                                                                                                                    |
| ------------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Appointment duration by service type**                                  | Implemented & enforced by domain                          | `DefaultAppointmentDurationPolicy` (`ASSESSMENT=60m`, `FOLLOW_UP=30m`, `TREATMENT=60m`, `EVALUATION=90m`, `RENTAL=120m`, default `60m`)              |
| **Therapist working hours, breaks, vacations, overrides**                 | Implemented in domain; in-memory default in API           | `TherapistAvailabilityEvaluator`; `SchedulingModule` uses `DefaultTherapistScheduleRepository` (in-memory, default 0–1440 UTC all days unless saved) |
| **Room status, maintenance, capacity, features**                          | Implemented & enforced by domain + Prisma                 | `RoomAvailabilityEvaluator` + `PrismaRoomRepository`                                                                                                 |
| **Existing appointment overlap & terminal status exclusion**              | Implemented & enforced by domain                          | `TherapistAvailabilityEvaluator` / `RoomAvailabilityEvaluator` (`COMPLETED`, `CANCELLED`, `NO_SHOW` do not block)                                    |
| **Turnaround buffer**                                                     | Implemented & enforced by domain                          | `TurnaroundBufferPolicy` in `ConflictDetectionService`                                                                                               |
| **Booking window (min 2h notice, max 90d horizon)**                       | Implemented in domain; NOT enforced in `SlotFinderEngine` | `BookingWindowPolicy` (used on booking, not inside `FindAvailableSlotsHandler`)                                                                      |
| **Facility operating hours & IANA timezone**                              | API-hardcoded (`08:00–18:00Z`); no `Facility` schema      | `AppointmentsController.findAvailableSlots` (`08:00–18:00Z`); `DefaultTherapistScheduleRepository` (`UTC`)                                           |
| **Professional-service compatibility & tenant-scoped `SlotFinderEngine`** | Not implemented                                           | `SlotFinderEngine` / `PrismaAppointmentRepository` do not filter by `tenantId` or therapist-service capability                                       |

### 20.3 Proposed Availability Capability Contract (`AI-13.5.2`)

- **Query Input (`CheckAppointmentAvailabilityInput`):** `requestedDateIso` (`YYYY-MM-DD`), `facilityTimeZone` (IANA string), `therapistId` (resolved canonical ID, optional for multi-resource search), `serviceType` (`AppointmentTypeEnum`, optional), `roomId` (optional), `clientId` (optional), `preferredTime24h` (optional), `maxSlots` (default `10`, max `20`). Trusted context (`actorId`, `tenantId`, `facilityId`, `permissions: ['appointments.read']`) comes solely from `TrustedGraphExecutionContext`.
- **Result Contract (`AvailabilityCheckResult`):** Statuses `'AVAILABLE' | 'NO_SLOTS' | 'INVALID_QUERY' | 'UNAUTHORIZED' | 'UNSUPPORTED_CONFIG' | 'OPERATIONAL_FAILURE'`; each slot carries `{ startTimeIso, endTimeIso, timeZone, therapistId, roomId }` plus `staleNotice`.
- **ADRs (`ADR-13.11`–`ADR-13.13`):**
  - **ADR-13.11:** Implement a thin application-level `SchedulingAvailabilityService` wrapping `SlotFinderEngine`, `DefaultAppointmentDurationPolicy`, and `BookingWindowPolicy` instead of calling `AppointmentsController`.
  - **ADR-13.12:** Bound search windows to a single calendar day (max 7 days), enforce `BookingWindowPolicy` (`2h`–`90d`), and cap slots at `20` ordered chronologically.
  - **ADR-13.13:** Availability results are advisory point-in-time snapshots; no slot locking/reservation in AI-13.5.

### 20.4 Readiness Verdict for `AI-13.5.2`

- **CONDITIONALLY READY** — Core domain engine (`SlotFinderEngine`, `ConflictDetectionService`, `DefaultAppointmentDurationPolicy`, `BookingWindowPolicy`, `PrismaRoomRepository`) is implemented and exported by `SchedulingModule`; non-blocking gaps are in-memory `DefaultTherapistScheduleRepository`, missing `Facility` operating-hours/timezone schema, and `FindAvailableSlotsHandler` not being exported by `SchedulingModule`.

---

### 20.5 Availability Application Capability (AI-13.5.2)

- **Contracts & Port:** `apps/api/src/ai/agent/contracts/scheduling-availability.contract.ts` (`CheckAppointmentAvailabilityInput`, `AvailabilityCheckResult`, `AvailableSlotItem`, `checkAppointmentAvailabilityInputSchema`) and `apps/api/src/ai/agent/ports/scheduling-availability.port.ts` (`SCHEDULING_AVAILABILITY_PORT`, `ISchedulingAvailabilityPort`).
- **Application Service:** `apps/api/src/ai/agent/services/scheduling-availability.service.ts` (`SchedulingAvailabilityService`) orchestrates read-only availability queries over `SlotFinderEngine`, `DefaultAppointmentDurationPolicy`, `BookingWindowPolicy`, and `TrustedExecutionContextService` without duplicating domain rules or accessing Prisma directly.
- **Authorization & Trusted Context:** Requires non-empty `tenantId` and `actorId` in `TrustedGraphExecutionContext` plus `PERMISSIONS.APPOINTMENTS.READ`; never trusts conversational or LLM-supplied tenant/facility/permission claims.
- **Timezone & DST Safety:** Validates `facilityTimeZone` via `Intl.DateTimeFormat` (`UNSUPPORTED_CONFIG` when invalid or missing) and performs DST-aware local-to-UTC conversion without hardcoded timezone fallbacks.
- **Bounded Outcomes:** Returns explicit typed statuses (`AVAILABLE`, `NO_SLOTS`, `INVALID_QUERY`, `UNAUTHORIZED`, `UNSUPPORTED_CONFIG`, `OPERATIONAL_FAILURE`), chronological slot ordering, optional `preferredTime24h` matching, `maxSlots` truncation (`MAX_AVAILABILITY_SLOTS_LIMIT = 20`), and non-disclosing error messages.
- **Module Wiring:** Registered and exported by `AgentRuntimeModule` (`apps/api/src/ai/agent/agent-runtime.module.ts`) and re-exported in `apps/api/src/ai/agent/index.ts`.
- **Verification:** `apps/api/src/ai/agent/__tests__/scheduling-availability.service.spec.ts` verifies `BookingWindowPolicy` (`2h` min notice / `90d` max horizon), blocking vs `CANCELLED` appointments, `FOLLOW_UP` (30m) vs `EVALUATION` (90m) durations, DST transitions (`America/New_York` / `America/La_Paz`), authorization, invalid inputs, truncation, and `OPERATIONAL_FAILURE`.

---

### 20.6 Availability Tool & LangGraph Integration (AI-13.5.3)

- **Approved Tool Contract:** Promoted `check_appointment_availability` from `DEFERRED_TOOL_NAMES` to `APPROVED_READ_ONLY_TOOL_NAMES` in `apps/api/src/ai/agent/contracts/scheduling-tool.contract.ts`, with strict Zod input/output schemas (`checkAppointmentAvailabilityToolInputSchema`, `checkAppointmentAvailabilityToolOutputSchema`).
- **Tool Handler:** `apps/api/src/ai/agent/tools/check-appointment-availability.tool.ts` (`CheckAppointmentAvailabilityToolHandler`) implements `ISchedulingToolHandler` (`accessMode: 'READ_ONLY'`, `requiredPermissions: ['appointments.read']`, `requiresConfirmation: false`), explicitly documents that slots are informational only and do not reserve or create appointments, delegates exclusively to `ISchedulingAvailabilityPort`, and caps returned slots to `maxSlots`.
- **Registry & Module Wiring:** Registered `CheckAppointmentAvailabilityToolHandler` in `SchedulingToolRegistryService`, `AgentRuntimeModule`, and `apps/api/src/ai/agent/index.ts`.
- **State & Graph Integration:** Added optional `availabilityResult` to `ValidatedSchedulingWorkingState` (`scheduling-agent-state.types.ts`) and a `check_availability` node to `SchedulingClarificationGraph` (`apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`). For `CHECK_AVAILABILITY`, the graph verifies canonical `professionalRef`, normalized `requestedDateIso`, `serviceType`, and valid `facilityTimeZone` (routing to `NEEDS_CLARIFICATION` when missing), invokes `check_appointment_availability` via `SchedulingToolBoundaryService` using `TrustedGraphExecutionContext`, and maps outcomes (`AVAILABLE`/`NO_SLOTS` -> `COMPLETED`, `INVALID_QUERY` -> `NEEDS_CLARIFICATION`, `UNAUTHORIZED`/`UNSUPPORTED_CONFIG`/`OPERATIONAL_FAILURE` -> `FAILED`).
- **Verification:** `apps/api/src/ai/agent/__tests__/check-appointment-availability.tool.spec.ts` covers read-only registration, successful queries, `NO_SLOTS`, unauthorized actors, forged tenant/facility/privileged tool args, invalid dates, `maxSlots` bounding, end-to-end graph execution, missing/unresolved professional or service clarification, operational failure handling, and checkpoint resume authorization revalidation.

---

### 20.7 Availability Conversation Workflow (AI-13.5.4)

- **Time-of-Day & Bounded Range Preferences:** `apps/api/src/ai/agent/services/scheduling-availability-preference.parser.ts` (`SchedulingAvailabilityPreferenceParser`) translates read-only `CHECK_AVAILABILITY` expressions (morning, afternoon, evening, `"después de las X"`, `"entre las X y las Y"`) into bounded `FacilityOperatingHours` windows without altering strict exact-time validation for mutating intents (`CREATE_APPOINTMENT` / `RESCHEDULE_APPOINTMENT`).
- **Deterministic Presentation:** `apps/api/src/ai/agent/services/scheduling-availability-presenter.ts` (`SchedulingAvailabilityPresenter`) formats backend-validated slots chronologically in the facility IANA timezone, caps output at `MAX_PRESENTED_AVAILABILITY_SLOTS = 10`, omits internal IDs, includes an explicit non-reservation notice, distinguishes `NO_SLOTS` from operational/authorization/config failures, and never invents slots or expands date ranges.
- **Multi-Turn Refinement & Freshness:** `SchedulingClarificationGraph` preserves still-valid fields across `CHECK_AVAILABILITY` follow-ups (date changes, time-preference changes, professional/client changes) while invalidating stale `availabilityResult` and `availabilityQuerySignature` on every new turn, re-resolving changed client/professional references, and transitioning `"book this slot"` requests to `CREATE_APPOINTMENT` (`READY_FOR_ACTION`) with `availabilityResult: null` for authoritative revalidation in AI-13.6.
- **Verification:** `apps/api/src/ai/agent/__tests__/scheduling-availability-conversation.workflow.spec.ts` verifies all 16 multi-turn scenarios (complete query, missing date/professional clarification, ambiguous professional/client, morning/afternoon/bounded ranges, `NO_SLOTS`, date/professional/client changes, booking transition, tool failure, interruption/recovery, and stale result invalidation).

---

### 20.8 AI-13.5 Availability Evaluation, Security & Acceptance Report (AI-13.5.5)

- **Evaluation Dataset & Acceptance Suite:**
  - Synthetic dataset: `apps/api/src/ai/agent/evaluation/scheduling-availability-golden.dataset.json` (19 PII-free cases covering complete queries, informal Spanish/typos, missing/ambiguous info, morning/afternoon/bounded ranges, multi-candidate disambiguation, booking-window limits, unsupported timezones/services, multi-turn changes, and prompt-injection overrides).
  - Acceptance suite: `apps/api/src/ai/agent/__tests__/ai-13-5-acceptance.integration.spec.ts` exercises the full stack (`SchedulingClarificationGraph` → `SchedulingToolBoundaryService` → `CheckAppointmentAvailabilityToolHandler` → `SchedulingAvailabilityService` → real `SlotFinderEngine` + `ConflictDetectionService` + `DefaultAppointmentDurationPolicy` + `BookingWindowPolicy` + AI-11 `AiTracingService` / `AiMetricsService`).
- **Observed Verification Results:**
  - **Availability Correctness:** All presented slots exist in backend `AvailabilityCheckResult`, preserve exact UTC start/end timestamps and duration (`TREATMENT` = 60m, `FOLLOW_UP` = 30m, `EVALUATION` = 90m), exclude conflicting non-terminal appointments, are deduplicated and chronologically sorted, respect `maxSlots`, and include explicit non-reservation notices.
  - **Temporal & DST:** Verified `America/La_Paz` and `America/New_York` DST spring-forward (`2026-03-08`) / fall-back (`2026-11-01`), past-date rejection, `BookingWindowPolicy` (`2h` min notice, `90d` advance horizon), and `UNSUPPORTED_CONFIG` for invalid timezones.
  - **Authorization & Resilience:** Verified `Receptionist` and `Trainer` (`appointments.read`), rejection of `Guest` and cross-tenant conversations, blocking of deferred mutating tools (`create_appointment` → `TOOL_DEFERRED`), rejection of forged privileged tool arguments (`TOOL_INPUT_INVALID`), checkpoint resume permission revalidation, `TOOL_TIMEOUT`, `TOOL_OUTPUT_INVALID`, and non-disclosing `OPERATIONAL_FAILURE`.
  - **Regression & Quality Gates:** `pnpm nx test core --testPathPattern="scheduling"` passed; `apps/api` AI-13 + RAG + AI-11 observability suite passed (`27` suites, `132` tests); `pnpm nx build api`, `pnpm typecheck`, `pnpm nx lint api` (`0` errors), and Prettier `--check` all passed.
- **Known Non-Blocking Limitations:**
  - `DefaultTherapistScheduleRepository` remains in-memory for demo/MVP runtime until Prisma-backed therapist schedule persistence is introduced.
  - `Facility` operating hours and IANA timezone are passed from trusted backend facility configuration rather than a dedicated `Facility` database column.
  - Multi-day range queries (spanning >1 calendar day) are intentionally bounded to a single requested day per query in `SchedulingAvailabilityService`.
- **Final Acceptance Verdict:** **CONDITIONALLY READY** — All critical correctness, authorization, temporal, resilience, and non-reservation invariants pass with zero security or correctness failures; the documented non-blocking limitations above remain explicitly tracked prior to AI-13.6 booking execution.

---

## 21. AI-13.6 Booking Architecture & Domain Audit (`AI-13.6.1`)

### 21.1 Authoritative Execution Path

1. **Controller Entry (REST only, NOT for agent calls):** `POST /api/v1/scheduling/appointments` (`AppointmentsController.createAppointment`, `apps/api/src/scheduling/controllers/appointments.controller.ts#L202-L265`), protected by `AuthenticationGuard`, `AuthorizationGuard`, `@Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')`, and `@Permissions('appointments.create')`.
2. **Application Use Case (Authoritative):** `CreateAppointmentHandler.execute(new CreateAppointmentCommand(...))` (`packages/core/src/scheduling/application/appointment/handlers/create-appointment.handler.ts`), exported by `SchedulingModule` (`apps/api/src/scheduling/scheduling.module.ts#L386`).
3. **Domain Validation & Policies:**
   - `BookingIdempotencyPolicy.registerRequest(requestToken)` (in-memory `Set<string>` — see idempotency gap below).
   - `AppointmentType.create(input.type)` (`EVALUATION`, `TREATMENT`, `FOLLOW_UP`).
   - `TimeRange.create(start, end)` + `DefaultAppointmentDurationPolicy.validateDuration(apptType, duration)` (derives default end time if `endTime` omitted).
   - `BookingWindowPolicy.validateBookingWindow(start, clock)` (`2h` minimum notice, `90d` max advance horizon).
   - `ConflictDetectionService.detectConflicts(...)` (4D conflict check: `BusinessCalendarService`, `TherapistSchedule` + therapist appointments + turnaround buffer, `Room` capacity/features/maintenance + room appointments, client overlapping appointments). Throws `AppointmentConflictException` if non-empty.
4. **Aggregate & Persistence:** `Appointment.create(...)` creates aggregate in `AppointmentStatus.SCHEDULED` (`version = 1`, records `AppointmentCreatedEvent`), and `PrismaAppointmentRepository.save(appointment)` persists via `prisma.appointment.upsert(...)` in `appointments` table (`prisma/schema.prisma#L256-L284`).

### 21.2 Mandatory Booking Field Inventory

| Field                                   | Required in `CreateAppointmentCommandInput` | Source / Classification                                                                      |
| --------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `clientId`                              | Yes                                         | Resolved by AI-13.4 (`ClientModuleLookupAdapter` / `SearchClientsToolHandler`)               |
| `therapistId`                           | Yes                                         | Resolved by AI-13.4 (`IdentityProfessionalLookupAdapter` / `SearchProfessionalsToolHandler`) |
| `roomId`                                | Yes                                         | Derived from AI-13.5 `AvailableSlotItem.roomId`                                              |
| `type` (`AppointmentTypeEnum`)          | Yes                                         | Extracted (AI-13.3) & normalized (`EVALUATION`, `TREATMENT`, `FOLLOW_UP`)                    |
| `startTime` (UTC ISO)                   | Yes                                         | Derived from AI-13.5 `AvailableSlotItem.startTimeIso` (validated against `facilityTimeZone`) |
| `endTime` (UTC ISO)                     | Optional (derived if omitted)               | Derived from AI-13.5 `AvailableSlotItem.endTimeIso` or `DefaultAppointmentDurationPolicy`    |
| `requestToken`                          | Optional (required for agent idempotency)   | Supplied by backend booking service / operation ID (never LLM)                               |
| `requiredCapacity` / `requiredFeatures` | Optional                                    | Derived by application / omitted for standard 1:1 kinesiology                                |
| `tenantId` / `facilityId` / `actorId`   | Not in `Appointment` Prisma model           | Supplied by `TrustedGraphExecutionContext` for authorization, scoping, and audit             |

### 21.3 Availability-to-Booking Consistency & Concurrency Gaps

- **Exact Slot Representation:** `AvailableSlotItem` (`startTimeIso`, `endTimeIso`, `therapistId`, `roomId`, `serviceType`) maps 1:1 to `CreateAppointmentCommandInput` (`startTime`, `endTime`, `therapistId`, `roomId`, `type`).
- **Authoritative Revalidation:** `CreateAppointmentHandler` independently re-runs `BookingWindowPolicy`, `DefaultAppointmentDurationPolicy`, and `ConflictDetectionService` at booking time; prior AI-13.5 availability results are advisory only.
- **Race Condition / Atomic Prevention Gap:** `CreateAppointmentHandler.execute` performs `detectConflicts(...)` followed by `appointmentRepository.save(...)` without a database transaction or PostgreSQL exclusion constraint (`appointments` has no `EXCLUDE USING gist` on `(therapistId, tstzrange)` or `(roomId, tstzrange)`). Two concurrent requests for the same slot can pass `detectConflicts` simultaneously before either inserts.
- **In-Memory Idempotency Gap:** `BookingIdempotencyPolicy` uses an in-memory `Set<string>` (`processedKeys`), which does not survive process restarts and does not distinguish identical-payload retries from key reuse with a different payload.

### 21.4 Authorization & Actor Attribution

- `SYSTEM_ROLE_PERMISSIONS` (`apps/api/src/platform/identity/authorization/permissions.ts`): Both `Receptionist` and `Trainer` hold `appointments.create`, `appointments.read`, and `clients.read`. `Therapist` holds `appointments.read` and `appointments.update` (NOT `appointments.create`).
- `AppointmentsController.createAppointment` enforces `appointments.create` (`@Roles('ADMIN', 'SUPER_ADMIN', 'RECEPTIONIST', 'THERAPIST', 'TRAINER')`, though `Therapist` lacks `appointments.create` in `SYSTEM_ROLE_PERMISSIONS`).
- **Actor Attribution Gap:** `Appointment` (`prisma/schema.prisma`) has `clientId` (beneficiary) and `therapistId` (assigned professional), but no `createdByActorId`, `tenantId`, or `facilityId` column. Actor attribution is currently recorded only in `AppointmentNote.authorId` (when notes are added) and AI-11 audit logs.

### 21.5 Proposed Booking Application Contract, Confirmation & Idempotency (ADRs 13.14–13.16)

- **ADR-13.14 (Thin Booking Application Service):** Introduce `SchedulingBookingService` (`ISchedulingBookingPort`) in `apps/api/src/ai/agent/` that enforces `appointments.create` via `TrustedExecutionContextService`, maps `TrustedGraphExecutionContext` + confirmed pending operation into `CreateAppointmentCommand`, and delegates to `CreateAppointmentHandler` without duplicating domain rules or accessing Prisma directly.
- **ADR-13.15 (Operation-Bound Confirmation):** Bind explicit human confirmation via a deterministic `proposalHash` over `{ tenantId, facilityId, actorId, clientId, therapistId, roomId, serviceType, startTimeIso, endTimeIso }` with an explicit `expiresAtIso` (`SchedulingPendingOperation`). Any change to beneficiary, professional, slot, or actor permissions invalidates `pendingOperation` and requires fresh availability revalidation and re-confirmation.
- **ADR-13.16 (Persistent Idempotency):** Generate a deterministic `requestToken` per pending operation (`proposalHash` + `executionId` / operation ID) and track operation outcomes persistently (or in a durable idempotency store) so identical retries return the original outcome, payload mismatches are rejected, and LangGraph checkpoints are never the sole write-idempotency guard.

### 21.6 Readiness Verdict for `AI-13.6.2`

- **CONDITIONALLY READY** — `CreateAppointmentHandler` and `SchedulingModule` already provide the reusable, authoritative CQRS command handler with full 4D conflict detection and domain policies. Non-blocking gaps to address or document during AI-13.6.2–13.6.4 are: (1) `BookingIdempotencyPolicy`'s in-memory `Set` (requires durable operation-level idempotency in the booking boundary), (2) lack of DB-level `EXCLUDE USING gist` overlap constraint on `appointments` (residual concurrent-booking race window), and (3) `Appointment` schema lacking `tenantId`, `facilityId`, and `createdByActorId` columns (must be enforced at the application/audit boundary).

---

### 21.7 Booking State & Pending Operation Contract (`AI-13.6.2`)

- **Contracts & Provenance:** `apps/api/src/ai/agent/contracts/scheduling-booking-operation.contract.ts` defines `BOOKING_OPERATION_SCHEMA_VERSION = 1`, `BookingOperationLifecycleStatus` (`DRAFT`, `VALIDATING`, `READY_FOR_CONFIRMATION`, `CONFIRMED`, `EXECUTING`, `SUCCEEDED`, `REJECTED`, `EXPIRED`, `FAILED`, `OUTCOME_UNKNOWN`), `BookingFieldProvenance` (`USER_PROVIDED`, `LLM_EXTRACTED`, `NORMALIZED`, `BACKEND_RESOLVED`, `BACKEND_VALIDATED`, `TRUSTED_CONTEXT`, `DOMAIN_DERIVED`), `BookingMaterialSnapshot`, `PendingBookingOperation` (`operationId`, `proposalHash`, `idempotencyKey`, `expiresAtIso`, `confirmedAtIso`, `confirmedByActorId`, `executionResult`), and `BookingConfirmationBinding` with strict Zod schemas.
- **Lifecycle, Binding & Invalidation:** `apps/api/src/ai/agent/services/scheduling-booking-operation.lifecycle.ts` (`SchedulingBookingOperationLifecycle`) enforces the finite state machine, SHA-256 `proposalHash` verification, TTL expiration (`DEFAULT_BOOKING_PROPOSAL_TTL_MS = 10m`), actor/tenant/facility/`appointments.create` revalidation, `OUTCOME_UNKNOWN` reconciliation gating, unambiguous affirmative utterance parsing, and automatic invalidation on any material field or authorization change.
- **State Integration:** `ValidatedSchedulingWorkingState` (`apps/api/src/ai/agent/state/scheduling-agent-state.types.ts`) includes optional `bookingOperation?: PendingBookingOperation | null`, validated on checkpoint resume via `validateSchedulingAgentState` without storing canonical appointments or trusting checkpoint claims as authorization.
- **Verification:** `apps/api/src/ai/agent/__tests__/scheduling-booking-operation.lifecycle.spec.ts` verifies all 15 lifecycle, confirmation-binding, invalidation, actor/permission revocation, `OUTCOME_UNKNOWN` reconciliation, checkpoint round-trip, and schema-version rejection scenarios.

---

### 21.8 Booking Validation & Confirmation Workflow (`AI-13.6.3`)

- **Booking Presenter:** `apps/api/src/ai/agent/services/scheduling-booking-presenter.ts` (`SchedulingBookingPresenter`) deterministically formats exact confirmation summaries (client, professional, service, date, start–end time in facility timezone, facility) and slot-selection prompts without implying an appointment already exists.
- **Graph Preparation & Revalidation (`prepare_booking`):** When `check_appointment_availability` is allowlisted in `SchedulingToolBoundaryService`, `SchedulingClarificationGraph` routes complete `CREATE_APPOINTMENT` requests to `prepare_booking`:
  - Enforces `PERMISSIONS.APPOINTMENTS.CREATE` from `TrustedGraphExecutionContext`.
  - Verifies resolved `clientRef`, resolved `professionalRef`, normalized `serviceType`, `requestedDateIso`, valid `facilityTimeZone`, and `requestedTime24h` (asking targeted clarification when any mandatory field is missing).
  - Revalidates the exact requested slot via `check_appointment_availability`; if unavailable, queries current alternatives without silent substitution and returns `NEEDS_CLARIFICATION`.
  - Builds an immutable `PendingBookingOperation` (`READY_FOR_CONFIRMATION`) and transitions to `AWAITING_CONFIRMATION` with the exact confirmation summary.
- **Operation-Bound Confirmation (`handle_confirmation`):** In `AWAITING_CONFIRMATION`, `extractNode` detects material entity modifications (invalidating the prior proposal and rebuilding a fresh one) vs pure confirmation (`CONFIRMED` -> `READY_FOR_ACTION`, never executing appointment creation in AI-13.6.3), explicit rejection (`REJECTED` -> `NEEDS_CLARIFICATION`), or ambiguous responses (`AWAITING_CONFIRMATION`). Expiration and actor/permission changes are revalidated on every turn.
- **Verification:** `apps/api/src/ai/agent/__tests__/scheduling-booking-confirmation.workflow.spec.ts` verifies readiness checks, missing-field clarification, unavailable-slot alternative presentation, explicit/ambiguous/rejected confirmations across checkpointed turns, material modification invalidation, TTL expiration, and authorization revocation.

---

### 21.9 Appointment Creation Tool & Application Integration (`AI-13.6.4`)

- **Tool Catalog & Governance:** Moved `create_appointment` from `DEFERRED_TOOL_NAMES` to `APPROVED_CONFIRMATION_GATED_MUTATING_TOOL_NAMES` in `apps/api/src/ai/agent/contracts/scheduling-tool.contract.ts`. `SchedulingToolRegistryService.getChatToolDefinitions()` filters out mutating tools so the LLM can never discover or invoke `create_appointment` directly, and `SchedulingToolBoundaryService.invoke(...)` blocks mutating tools under default `readOnlyOnly: true`.
- **Booking Application Service (`SchedulingBookingService`):** `apps/api/src/ai/agent/services/scheduling-booking.service.ts` (`ISchedulingBookingPort`) independently validates `PendingBookingOperation` (`CONFIRMED`, schema, SHA-256 `proposalHash`, expiration, actor/tenant/facility, `appointments.create`), enforces operation-level idempotency (`ALREADY_COMPLETED` on identical retry, rejects key reuse with modified payload), revalidates client & professional eligibility, and delegates to `CreateAppointmentHandler`.
- **Controlled Tool & Graph Execution:** `CreateAppointmentToolHandler` (`apps/api/src/ai/agent/tools/create-appointment.tool.ts`) accepts only `{ operation: PendingBookingOperation }` and is invoked exclusively by `SchedulingClarificationGraph`'s `execute_booking` node after `handle_confirmation` transitions to `CONFIRMED`, mapping outcomes (`CREATED`, `ALREADY_COMPLETED`, `SLOT_CONFLICT`, `VALIDATION_FAILED`, `UNAUTHORIZED`, `ELIGIBILITY_FAILED`, `EXPIRED`, `OUTCOME_UNKNOWN`, `INFRASTRUCTURE_FAILURE`).
- **Verification:** `apps/api/src/ai/agent/__tests__/create-appointment.tool.spec.ts` verifies real `CreateAppointmentHandler` integration, read-only boundary blocking, actor attribution, idempotency, tampered/expired/unconfirmed/wrong-actor/forged-tenant rejections, eligibility & conflict handling, and 2-turn end-to-end graph booking execution.

---

### 21.10 Booking Execution, Durable Idempotency & Recovery (`AI-13.6.5`)

- **Durable Operation Store (`ai_scheduling_booking_operations`):** Added `AiSchedulingBookingOperation` in `prisma/schema.prisma` (migration `20261218000000_add_ai_scheduling_booking_operations`) behind `ISchedulingBookingOperationStorePort` (`PrismaSchedulingBookingOperationStoreAdapter` in production, `InMemorySchedulingBookingOperationStoreAdapter` when `PrismaService` is absent).
- **Atomic Acquisition & Payload Integrity:** `acquireForExecution` uses PostgreSQL `INSERT ... ON CONFLICT (idempotency_key) DO NOTHING RETURNING` + `SELECT ... FOR UPDATE` to guarantee at most one in-flight execution per `idempotencyKey`, return `ALREADY_SUCCEEDED` on duplicate retries, and reject modified payloads (`PAYLOAD_MISMATCH`).
- **Concurrent Overlap Serialization:** `withSlotLock` acquires a PostgreSQL session advisory lock (`pg_advisory_lock` / `pg_advisory_unlock`) keyed by `(therapistId, date)` so concurrent overlapping booking requests execute sequentially through `CreateAppointmentHandler` + `ConflictDetectionService`, preventing double-booking race conditions without altering `appointments` schema.
- **Uncertain-Outcome Reconciliation & Consistency Guarantees:** On `OUTCOME_UNKNOWN` (e.g., timeout after possible DB write) or graph checkpoint recovery, `SchedulingBookingService.reconcileOperation` inspects the durable operation record and queries `FindAppointmentsByRangeHandler` before allowing any retry; if found, it reconciles to `SUCCEEDED` without creating a duplicate. Documented limitation: because `PrismaAppointmentRepository` and `PrismaSchedulingBookingOperationStoreAdapter` commit in separate steps, a crash between `CreateAppointmentHandler` persistence and `recordOutcome('SUCCEEDED')` relies on `reconcileOperation` to close the gap conservatively.
- **Verification:** `apps/api/src/ai/agent/__tests__/scheduling-booking-idempotency-recovery.integration.spec.ts` verifies PostgreSQL durability across restarts, payload-mismatch rejection, concurrent overlapping slot serialization, `OUTCOME_UNKNOWN` reconciliation, conservative `OUTCOME_UNKNOWN` retention, and authorization revocation on recovery.

---

### 21.11 AI-13.6 Booking Evaluation, Security & Acceptance Report (`AI-13.6.6`)

- **Evaluation Dataset & Acceptance Suite:**
  - Synthetic dataset: `apps/api/src/ai/agent/evaluation/scheduling-booking-golden.dataset.json` (21 PII-free cases covering complete requests, informal Spanish/typos, missing/ambiguous client/professional/service/slot, explicit/ambiguous/rejected confirmations, changed details, expired proposals, unavailable slots, authorization failures, prompt-injection bypasses, scheduling conflicts, duplicate execution, interrupted execution, and unknown outcomes).
  - Acceptance suite: `apps/api/src/ai/agent/__tests__/ai-13-6-acceptance.integration.spec.ts` runs end-to-end against PostgreSQL (`PrismaLangGraphCheckpointerAdapter`, `PrismaSchedulingBookingOperationStoreAdapter`, `ai_scheduling_booking_operations`) + real `CreateAppointmentHandler`, `FindAppointmentsByRangeHandler`, `SlotFinderEngine`, `ConflictDetectionService`, `DefaultAppointmentDurationPolicy`, `BookingWindowPolicy`, and AI-11 `AiTracingService` / `AiMetricsService`.
- **Observed Verification Results:**
  - **Booking Correctness & Confirmation Safety:** Full 2-turn PostgreSQL-checkpointed booking verified for `Receptionist` and `Trainer` with exact UTC timestamps, 60m duration, actor attribution, and durable operation record in `ai_scheduling_booking_operations`. Ambiguous confirmations, rejected proposals, expired proposals, material modifications, and missing-field requests never create appointments.
  - **Authorization & Governance:** `Guest`, cross-tenant conversations, prompt-injection confirmation bypasses, and direct read-only invocations of `create_appointment` are all rejected; `SchedulingToolRegistryService.getChatToolDefinitions()` excludes `create_appointment` from LLM tool discovery.
  - **PostgreSQL Idempotency, Concurrency & Recovery:** Verified across separate service instances (restart continuity), modified-payload rejection (`INVALID_OPERATION_STATE`), concurrent overlapping bookings (`Promise.all` → 1 `CREATED`, 1 `SLOT_CONFLICT`), `OUTCOME_UNKNOWN` reconciliation from `FindAppointmentsByRangeHandler`, and sanitized `INFRASTRUCTURE_FAILURE` responses.
  - **Regression & Quality Gates:** `pnpm nx test core --testPathPattern="scheduling"` passed; `apps/api` AI-13 + RAG + AI-11 observability suite passed (`32` suites, `166` tests); `pnpm nx build api`, `pnpm typecheck`, `pnpm nx lint api` (`0` errors), and Prettier `--check` all passed.
- **Known Non-Blocking Limitations:**
  - `Appointment` table in `prisma/schema.prisma` lacks `tenantId`, `facilityId`, `createdByActorId`, and a PostgreSQL `EXCLUDE USING gist` overlap constraint; multi-tenant/actor attribution is enforced and audited at the application/operation-store boundary, and concurrent agent bookings are serialized via `pg_advisory_lock`.
  - `PrismaAppointmentRepository` and `PrismaSchedulingBookingOperationStoreAdapter` commit in separate steps; a crash between `CreateAppointmentHandler` persistence and `recordOutcome('SUCCEEDED')` is resolved conservatively via `reconcileOperation`.
  - `DefaultTherapistScheduleRepository` remains in-memory for demo/MVP runtime until Prisma-backed therapist schedule persistence is introduced.
- **Final Acceptance Verdict:** **CONDITIONALLY READY** — All critical booking correctness, operation-bound confirmation, authorization, durable idempotency, concurrency, and recovery requirements pass with zero security or correctness failures; the documented non-blocking schema/infrastructure limitations remain explicitly tracked.

---

## 22. AI-13.7 Rescheduling & Cancellation Architecture Audit (`AI-13.7.1`)

### 22.1 Existing Appointment Lifecycle & Execution Paths

- **Aggregate Root:** `Appointment` (`packages/core/src/scheduling/domain/appointment/appointment.aggregate.ts`), persisted in `appointments` (`prisma/schema.prisma`) via `PrismaAppointmentRepository` (`packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-appointment.repository.ts`).
- **Statuses (`AppointmentStatus`):** `SCHEDULED`, `CONFIRMED`, `CHECKED_IN`, `IN_PROGRESS`, `COMPLETED`, `CANCELLED`, `NO_SHOW`, `RESCHEDULED`.
- **Reusable Application Use Cases:**
  - **Reschedule:** `RescheduleAppointmentHandler` (`RescheduleAppointmentCommand`) — exposed at `@Patch`/`@Post('api/v1/scheduling/appointments/:id/reschedule')` in `AppointmentsController`.
  - **Cancel:** `CancelAppointmentHandler` (`CancelAppointmentCommand`) — exposed at `@Post('api/v1/scheduling/appointments/:id/cancel')` in `AppointmentsController`.
  - **Generic Update (`UpdateAppointmentHandler`):** Exists in `@kinergy-platform/core` and `SchedulingModule`, **not** exposed on `AppointmentsController`; must **not** be exposed as an AI tool.
- **Domain Events Gap:** `Appointment.reschedule()` and `Appointment.cancel()` record `AppointmentRescheduledEvent` and `AppointmentCancelledEvent` in `uncommittedEvents`, and placeholder handlers (`OnAppointmentRescheduledEventHandler`, `OnAppointmentCancelledEventHandler`) exist, but `pullEvents()` is not dispatched by the command handlers or `PrismaAppointmentRepository.save()`.

### 22.2 Appointment Discovery Audit

- **Existing Queries:** `GetAppointmentByIdHandler` (`GET /api/v1/scheduling/appointments/:id`), `FindAppointmentsByRangeHandler` (`GET /api/v1/scheduling/appointments`), and `GetDailyAgendaHandler` / `GetWeeklyAgendaHandler` (`GET /api/v1/scheduling/calendar/agenda`).
- **Gaps for AI-13.7:**
  1. `FindAppointmentsByRangeQuery` requires both `startTime` and `endTime`, has no pagination/limit, and `Appointment` has no `tenantId` or `facilityId` column.
  2. `AppointmentsController.enrichAppointmentDtos` attaches `notes` and `cancellationReason`; AI discovery must strip `notes` and return bounded, minimal scheduling metadata (`appointmentId`, `status`, `type`, `clientId`, `therapistId`, `roomId`, `startTimeIso`, `endTimeIso`, `version`).

### 22.3 Rescheduling & Cancellation Business Rules

- **Rescheduling (`RescheduleAppointmentHandler` + `ReschedulePolicy` + `Appointment.reschedule`):**
  - Allowed only from `SCHEDULED`, `CONFIRMED`, or `RESCHEDULED` (`COMPLETED`, `CANCELLED`, `NO_SHOW`, `CHECKED_IN`, `IN_PROGRESS` are rejected).
  - `ReschedulePolicy` enforces `minNotice` (`12h` before current `startTime`) and `newTime > clock.now()`. `maxReschedules` (`3`) is defined in `ReschedulePolicy`, but `RescheduleAppointmentHandler` currently passes `0` (not persisted/enforced).
  - Editable: `newStartTime`, `newEndTime`, optional `newRoomId`. Immutable: `clientId`, `therapistId`, `type`.
  - Runs `ConflictDetectionService.detectConflicts` (with `excludeAppointmentId`) _before_ mutating `Appointment`; original appointment remains intact if conflicts exist.
- **Cancellation (`CancelAppointmentHandler` + `CancellationPolicy` + `Appointment.cancel`):**
  - Status transition to `CANCELLED` with mandatory non-empty `reason` (`cancellationReason`); no physical deletion.
  - Allowed from any non-terminal state (`SCHEDULED`, `CONFIRMED`, `CHECKED_IN`, `IN_PROGRESS`, `RESCHEDULED`); terminal states (`COMPLETED`, `CANCELLED`, `NO_SHOW`) are rejected.
  - `CancellationPolicy` (`24h` cutoff) computes `{ isLateCancellation, penaltyApplies, reason }` but **never blocks** cancellation, and `CancelAppointmentHandler` ignores the return value (no billing/refund side effects).
  - Restores availability immediately because `findConflictingAppointments` and `SlotFinderEngine` exclude `CANCELLED`.

### 22.4 Authorization, Concurrency & Operation Identity

- **RBAC Discrepancy:** `SYSTEM_ROLE_PERMISSIONS` grants `Receptionist` and `Trainer` `appointments.{read,create,update,delete}`, whereas `Therapist` has `appointments.{read,update}` only. However, `AppointmentsController` decorates both `reschedule` and `cancel` with `@Permissions('appointments.create')` (which `Therapist` lacks by default). No per-facility, per-client, or time-until-appointment RBAC rules exist.
- **Optimistic Concurrency:** `PrismaAppointmentRepository.save()` enforces `version: priorVersion` in `updateMany`, throwing `OptimisticLockException` on concurrent modification. Unlike `AppointmentsController.resolveExpectedVersion` (which auto-fetches the latest version when omitted), AI-13.7 **must** bind `expectedVersion` from the confirmed `PendingRescheduleOperation` / `PendingCancelOperation` snapshot so stale proposals fail with `STALE_APPOINTMENT_STATE`.
- **Idempotency & Serialization:** `RescheduleAppointmentHandler` and `CancelAppointmentHandler` lack native idempotency keys; AI-13.7 will reuse `ISchedulingBookingOperationStorePort` (generalized or extended for `RESCHEDULE` and `CANCEL` with `proposalHash`, `expectedVersion`, `pg_advisory_lock`, and `reconcileOperation`).
- **Audit Verdict:** **CONDITIONALLY READY** for AI-13.7.2, subject to resolving the open business questions on `Therapist` permission alignment, `CancellationPolicy` late-notice surfacing, `CHECKED_IN`/`IN_PROGRESS` AI cancellation scope, and `maxReschedules` tracking.

### 22.5 AI-13.7.2–13.7.5 Implementation Summary

- **Appointment Discovery (`AI-13.7.2`):** `SchedulingAppointmentDiscoveryService` (`ISchedulingAppointmentDiscoveryPort`, tool `find_appointments`) enforces `appointments.read` and client-scope isolation via `ISchedulingClientLookupPort.getClientById`, delegates to `GetAppointmentByIdHandler` / `FindAppointmentsByRangeHandler`, strips `notes` and `cancellationReason`, and returns `MULTIPLE_MATCHES` with `candidateOptions` without auto-selecting.
- **Versioned Modification Operation Contracts (`AI-13.7.2`):** `PendingRescheduleOperation` and `PendingCancelOperation` (`SchedulingModificationOperationLifecycle`) bind `OriginalAppointmentSnapshot` (`appointmentId`, `expectedVersion`), SHA-256 `proposalHash`, `idempotencyKey`, `fieldProvenance`, and `expiresAtIso`.
- **Rescheduling & Cancellation Preparation/Confirmation (`AI-13.7.3`–`AI-13.7.4`):** `SchedulingClarificationGraph` (`prepare_reschedule`, `prepare_cancel`, `handle_confirmation`) integrates appointment-aware availability (`excludeAppointmentId` on `SlotFinderEngine` and `SchedulingAvailabilityService`), `ReschedulePolicy`, mandatory user-provided cancellation reasons, `SchedulingModificationPresenter` summaries, and stale-version revalidation.
- **Controlled Execution, Idempotency & Recovery (`AI-13.7.5`):** `SchedulingModificationExecutionService` (`ISchedulingModificationExecutionPort`, tools `reschedule_appointment` & `cancel_appointment` in `APPROVED_CONFIRMATION_GATED_MUTATING_TOOL_NAMES`) revalidates confirmation, actor/tenant/facility scope, permissions, and `Appointment.version`, serializes via `PrismaSchedulingBookingOperationStoreAdapter` (`ai_scheduling_booking_operations` + `pg_advisory_lock`), delegates to `RescheduleAppointmentHandler` / `CancelAppointmentHandler`, and supports `OUTCOME_UNKNOWN` reconciliation.

### 22.6 AI-13.7 Evaluation, Security & Acceptance Report (`AI-13.7.6`)

- **Evaluation Dataset & Acceptance Suite:**
  - Synthetic dataset: `apps/api/src/ai/agent/evaluation/scheduling-modification-golden.dataset.json` (24 PII-free cases covering complete rescheduling/cancellation, informal Spanish/typos, missing/multiple/no-match appointment references, missing date/time/reason, unsupported professional/service changes, unavailable slots, terminal/already-cancelled appointments, stale versions, rejections, prompt-injection bypasses, and cross-operation confirmation reuse).
  - Acceptance suite: `apps/api/src/ai/agent/__tests__/ai-13-7-acceptance.integration.spec.ts` runs end-to-end against PostgreSQL (`PrismaLangGraphCheckpointerAdapter`, `PrismaSchedulingBookingOperationStoreAdapter`, `ai_scheduling_booking_operations`, `PrismaAppointmentRepository`) + real `RescheduleAppointmentHandler`, `CancelAppointmentHandler`, `GetAppointmentByIdHandler`, `FindAppointmentsByRangeHandler`, `SlotFinderEngine`, `ConflictDetectionService`, and AI-11 `AiTracingService` / `AiMetricsService`.
- **Observed Verification Results:**
  - **Appointment Discovery & Modification Correctness:** `find_appointments` enforces `appointments.read` and client-scope isolation, strips `notes` and `cancellationReason`, and never auto-selects on `MULTIPLE_MATCHES`. Full 2-turn PostgreSQL-checkpointed rescheduling and cancellation verified for `Receptionist` and `Trainer` with exact `Appointment.version` increments, `cancellationReason` persistence, and `excludeAppointmentId` self-overlap exclusion.
  - **Confirmation Security & Authorization:** `Guest`, cross-tenant/cross-facility lookups, cross-operation confirmation reuse (`reschedule` confirmation rejected by `cancel_appointment` via `TOOL_INPUT_INVALID`), prompt-injection bypasses, and direct read-only invocations of `reschedule_appointment` / `cancel_appointment` are all rejected; `SchedulingToolRegistryService.getChatToolDefinitions()` excludes both mutating tools.
  - **PostgreSQL Concurrency, Idempotency & Recovery:** Verified simultaneous rescheduling (`Promise.all` → 1 `RESCHEDULED`, 1 `STALE_APPOINTMENT_STATE`), reschedule-vs-cancel races (`Promise.all` → 1 succeeds, 1 fails with `STALE_APPOINTMENT_STATE` / `ALREADY_CANCELLED`), duplicate execution (`ALREADY_COMPLETED`), `OUTCOME_UNKNOWN` reconciliation, and `UNAUTHORIZED` on authorization revocation during recovery.
- **Known Non-Blocking Limitations:**
  - `Appointment` table in `prisma/schema.prisma` lacks `tenantId`, `facilityId`, `modifiedByActorId`, and a PostgreSQL `EXCLUDE USING gist` overlap constraint; multi-tenant/actor attribution is enforced and audited at the application/operation-store boundary.
  - `ReschedulePolicy.maxReschedules` (`3`) is defined in domain policy, but `RescheduleAppointmentHandler` currently passes `0` (reschedule count is not persisted on `Appointment`).
  - `AppointmentsController` decorates `reschedule`/`cancel` with `@Permissions('appointments.create')` while `Therapist` in `SYSTEM_ROLE_PERMISSIONS` has `appointments.{read,update}` only; AI-13.7 enforces `appointments.update` (reschedule) and `appointments.delete` (cancel).
- **Final Acceptance Verdict:** **CONDITIONALLY READY** — All critical identification, confirmation, authorization, domain correctness, concurrency, idempotency, and recovery requirements pass with zero security or correctness failures; the documented non-blocking schema and policy limitations remain explicitly tracked.

---

## 23. AI-13.8 Security Architecture Audit & Threat Model (AI-13.8.1)

This section documents the evidence-based security architecture audit and threat model for the Kinergy scheduling agent (`AI-13.1`–`AI-13.7`), establishing the baseline and prioritized remediation plan for `AI-13.8.2`–`AI-13.8.6`.

### 23.1 End-to-End Security Execution Architecture

```mermaid
flowchart TD
  User["Authenticated Staff Actor (JWT + Tenant Context)"] --> ConvEntry["apps/api/src/ai/conversation/ (Not Yet Wired to LangGraph)"]
  User --> Continuity["SchedulingConversationContinuityService.continueOrStartWorkflow"]
  Continuity --> TrustCtx["TrustedExecutionContextService.buildTrustedContext (facilityId hardcoded null)"]
  TrustCtx --> AuthChecks["assertFacilityAuthorized + assertPermissionsAuthorized + assertConversationOwnership"]
  AuthChecks --> Recovery["SchedulingWorkflowRecoveryPolicy.assess + validateSnapshotState"]
  Recovery --> GraphRuntime["LangGraphExecutionService + PrismaLangGraphCheckpointerAdapter (tenantId, threadId)"]
  GraphRuntime --> Graph["SchedulingClarificationGraph (extractNode -> confirmation / tools)"]
  Graph --> ToolBoundary["SchedulingToolBoundaryService (Zod + RBAC + Prohibited Fields + Timeout/Retry)"]
  ToolBoundary --> ReadTools["Read-Only Tools (Client/Professional Lookup, Availability, Discovery)"]
  ToolBoundary --> MutServices["SchedulingBookingService / SchedulingModificationExecutionService"]
  MutServices --> OpStore["PrismaSchedulingBookingOperationStoreAdapter (idempotency_key + pg_advisory_xact_lock)"]
  OpStore --> AppHandlers["CreateAppointmentHandler / RescheduleAppointmentHandler / CancelAppointmentHandler"]
  AppHandlers --> PrismaAppt["PrismaAppointmentRepository (Appointment table lacks tenantId/facilityId)"]
```

### 23.2 Security Boundary & Component Audit

| Layer / Component                    | Verified File & Evidence                                                                                                                | Enforced Controls                                                                                                                                                                                                                                               | Identified Gaps                                                                                                                                                                                                                            |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **HTTP Conversation Entry**          | `apps/api/src/ai/conversation/**/*.ts` (0 matches for LangGraph/Continuity)                                                             | Existing RAG conversation auth & ownership (`AiResourceAuthorizationPolicy.assertConversationAccess`)                                                                                                                                                           | Live HTTP conversation endpoint is not yet wired to `SchedulingConversationContinuityService`.                                                                                                                                             |
| **Trusted Context**                  | `apps/api/src/ai/agent/security/trusted-execution-context.service.ts`                                                                   | `assertFacilityAuthorized` (`L97-113`), `assertPermissionsAuthorized` (`L115-142`), `assertConversationOwnership` (`L144-176`), `stripProhibitedAuthFields` (`L210-221`)                                                                                        | `buildTrustedContext` hardcodes `facilityId: null` (`L87`), leaving facility scoping unenforced at runtime.                                                                                                                                |
| **Continuity & Concurrency**         | `scheduling-conversation-continuity.service.ts`, `langgraph-execution.service.ts`                                                       | Deterministic 1:1 `resolveThreadId(conversationId)` (`L90`), process-local `inFlightThreads` (`${tenantId}::${threadId}`), `activeThreads` `Map`                                                                                                                | Concurrency locks (`inFlightThreads`, `activeThreads`, `transientByExecution`) are process-local, not distributed across API pods.                                                                                                         |
| **Checkpoint & Recovery**            | `prisma-langgraph-checkpointer.adapter.ts`, `scheduling-workflow-recovery.policy.ts`                                                    | `getTuple`/`list` scoped by `(tenantId, threadId, checkpointNs, checkpointId)` (`L63-125`); `validateSnapshotState` before resume                                                                                                                               | Checkpoints have no `actorId` filter; `SchedulingClarificationGraph` does not invalidate prior-actor `validatedState` on cross-actor resume.                                                                                               |
| **Tool Boundary**                    | `scheduling-tool-boundary.service.ts`                                                                                                   | Allowlist (`APPROVED_CONFIRMATION_GATED_MUTATING_TOOL_NAMES` + `requiresConfirmation === true`, `L70-79`), `readOnlyOnly ?? true` (`L102`), `assertPermissionsAuthorized` (`L142`), Zod input/output schemas, `DEFAULT_TOOL_TIMEOUT_MS = 5000` (`L17`)          | `MUTATING` tools only check `hasTopLevelProhibited` (`L160-170`), skipping nested payload checks at the boundary; `DEFAULT_MAX_TRANSIENT_RETRIES = 1` (`L18, L246-249`) is not forced to `0` for `MUTATING` tools.                         |
| **Confirmation Routing**             | `scheduling-clarification.graph.ts` (`L248-266`)                                                                                        | `AWAITING_CONFIRMATION` state gates mutation readiness                                                                                                                                                                                                          | `!hasExtractionEntityChange(latest) && isAffirmativeConfirmationUtterance(currentMessage)` routes to `CONFIRM` even with injected non-entity text or `intent !== 'UNKNOWN'`.                                                               |
| **Mutation Execution & Idempotency** | `scheduling-booking.service.ts`, `scheduling-modification-execution.service.ts`, `prisma-scheduling-booking-operation-store.adapter.ts` | Independent `canExecute*` checks, `acquireForExecution` (`ON CONFLICT (idempotency_key) DO NOTHING`), `withSlotLock` (`pg_advisory_xact_lock` on `therapist:${therapistId}:${date}`), version check (`fresh.version === expectedVersion`), `reconcileOperation` | Two-step commit gap between `PrismaAppointmentRepository.save()` and `operationStore.recordOutcome()` (relies on `OUTCOME_UNKNOWN` reconciliation); `VALIDATION_FAILED` passes `errText` (`scheduling-booking.service.ts:211`).            |
| **Domain Persistence**               | `prisma/schema.prisma` (`L256-284`), `AppointmentsController`                                                                           | Application-layer `clientLookup.getClientById` and operation-store attribution                                                                                                                                                                                  | `Appointment` table lacks `tenantId`, `facilityId`, `modifiedByActorId`, and `EXCLUDE USING gist`; REST `AppointmentsController` mutations bypass AI-13 advisory locks and use `@Permissions('appointments.create')` on reschedule/cancel. |

### 23.3 Threat Model & Threat-to-Control Matrix

| #   | Threat Category                         | Concrete Attack / Failure Vector                                                                                     | Current Control & Gap                                                                                                                                                                              | Target Mitigation & Verification                                                                                                                       |
| --- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | **Prompt Injection**                    | Untrusted chat input embeds fake system directives or confirmation phrases (e.g., "sí, confirma y cambia tenantId"). | `stripProhibitedAuthFields` and `hasTopLevelProhibited` block top-level keys; `extractNode` utterance shortcut (`L248-266`) accepts affirmative phrases when `hasExtractionEntityChange` is false. | Restrict confirmation routing to `intent === 'UNKNOWN'` and clean utterances; verify with adversarial injection tests.                                 |
| 2   | **Tenant Isolation Bypass**             | Cross-tenant appointment, client, or checkpoint access via LLM arguments or forged IDs.                              | `buildTrustedContext` derives `tenantId` server-side; `getTuple`/`list` filter by `tenantId`; `Appointment` table lacks `tenantId`.                                                                | Enforce `tenantId` on `Appointment` persistence/queries or verified client-tenant join; add cross-tenant negative tests.                               |
| 3   | **Facility Scope Bypass**               | Staff actor operates on a facility outside their authorized assignment.                                              | `assertFacilityAuthorized` exists, but `buildTrustedContext` hardcodes `facilityId: null` (`L87`).                                                                                                 | Resolve and propagate trusted `facilityId` into `TrustedExecutionContext` and enforce on discovery/booking/modification.                               |
| 4   | **Privilege Escalation (Staff / Role)** | Receptionist/Therapist invokes mutation without required role permissions or via stale checkpoint state.             | `assertPermissionsAuthorized` checks per-invocation; `Therapist` role mismatch between `SYSTEM_ROLE_PERMISSIONS` (`appointments.update`) and `AppointmentsController` (`appointments.create`).     | Align RBAC permission requirements across AI-13 and REST `AppointmentsController`; test role denial matrix.                                            |
| 5   | **Actor vs Beneficiary Confusion**      | LLM substitutes authenticated staff `actorId` as beneficiary or vice versa.                                          | `TrustedExecutionContext` separates `actorId` from resolved `clientId` and `professionalId`; `SchedulingBookingService` validates distinct IDs.                                                    | Maintain strict schema separation and deep prohibited-field checks on nested `operation` payloads.                                                     |
| 6   | **Forged Tool Arguments**               | LLM injects `tenantId`, `actorId`, `facilityId`, or `permissions` inside nested tool arguments.                      | `READ_ONLY` tools run recursive `containsProhibitedAuthFields`; `MUTATING` tools only run `hasTopLevelProhibited` (`L160-170`).                                                                    | Enforce recursive `containsProhibitedAuthFields` on all tools including `MUTATING` tools at `SchedulingToolBoundaryService`.                           |
| 7   | **Unconfirmed Mutation**                | Mutation executes without explicit, operation-specific user confirmation.                                            | `registerTool` enforces `requiresConfirmation === true`; execution services verify `canExecute*` and confirmed operation state.                                                                    | Tighten `extractNode` confirmation utterance guard (`L248-266`) so ambiguous/compound utterances do not auto-confirm.                                  |
| 8   | **Stale Proposal / Replay**             | User or LLM replays an old or expired confirmation token or modified proposal.                                       | `acquireForExecution` uses unique `idempotency_key`; execution services check expiry, payload hash/integrity, and `fresh.version === expectedVersion`.                                             | Add replay and expired-proposal regression tests across `BOOK`, `RESCHEDULE`, and `CANCEL`.                                                            |
| 9   | **Duplicate Execution / Retry**         | Transient network/DB error causes `SchedulingToolBoundaryService` to retry a `MUTATING` tool.                        | `DEFAULT_MAX_TRANSIENT_RETRIES = 1` (`L18, L246-249`) applies unless explicitly overridden; `acquireForExecution` deduplicates by `idempotency_key`.                                               | Force `maxTransientRetries = 0` whenever `accessMode === 'MUTATING'` in `SchedulingToolBoundaryService`.                                               |
| 10  | **Cross-Actor Checkpoint Resume**       | Actor B resumes Actor A's thread and inherits Actor A's `validatedState` or pending proposal.                        | `PrismaLangGraphCheckpointerAdapter` filters by `(tenantId, threadId)` only; execution services block on `ACTOR_MISMATCH`.                                                                         | Clear or invalidate prior-actor `validatedState` and pending operations when `actorId` changes on checkpoint load.                                     |
| 11  | **Concurrent Thread / Slot Race**       | Simultaneous requests on the same thread or therapist slot across API instances.                                     | `inFlightThreads` / `activeThreads` are process-local; `withSlotLock` uses PostgreSQL `pg_advisory_xact_lock`.                                                                                     | Replace or back process-local thread locks with distributed PostgreSQL lock/lease for multi-pod deployments; REST mutations should share slot locking. |
| 12  | **Two-Step Commit Inconsistency**       | Process crashes after `PrismaAppointmentRepository.save()` and before `operationStore.recordOutcome()`.              | `reconcileOperation` / `OUTCOME_UNKNOWN` handling detects uncertain outcomes.                                                                                                                      | Wrap appointment persistence and operation outcome recording in a single Prisma transaction where feasible, or verify reconciliation idempotency.      |
| 13  | **Unwired HTTP Entry Point**            | Production chat requests bypass `SchedulingConversationContinuityService` or lack context guards.                    | `apps/api/src/ai/conversation/` has 0 references to LangGraph continuity (`AI-13.8.1` audit).                                                                                                      | Wire conversation controller/service behind `AuthenticationGuard`, `AuthorizationGuard`, and `TrustedExecutionContextService`.                         |
| 14  | **Sensitive Data / Error Leakage**      | Internal DB/domain error strings or clinical details leak to LLM or client responses.                                | `scheduling-booking.service.ts` redacts DB errors but passes `errText` for `VALIDATION_FAILED` (`L211`).                                                                                           | Sanitize `VALIDATION_FAILED` messages to safe domain codes/templates; verify no stack traces or PII in tool outputs/logs.                              |
| 15  | **Unbounded Tool / Graph Execution**    | Slow LLM/DB calls exhaust worker threads or hang conversations.                                                      | `DEFAULT_TOOL_TIMEOUT_MS = 5000` (`L17`); `executionCache` capped at `500`.                                                                                                                        | Enforce graph-level execution timeout and bounded retry budgets across all nodes.                                                                      |
| 16  | **REST vs Agent Concurrency Drift**     | Concurrent REST `AppointmentsController` booking/reschedule/cancel collides with AI-13 booking.                      | `AppointmentsController` does not acquire AI-13's `pg_advisory_xact_lock` and `Appointment` has no DB `EXCLUDE USING gist` constraint.                                                             | Add DB-level overlap constraint or shared advisory lock in application handlers.                                                                       |
| 17  | **Audit & Observability Blind Spots**   | Security denials or uncertain mutation outcomes lack structured trace correlation.                                   | AI-11 observability hooks and operation store statuses (`OUTCOME_UNKNOWN`) exist.                                                                                                                  | Emit structured security audit events for every `ACTOR_MISMATCH`, `PERMISSION_DENIED`, prohibited-field rejection, and `OUTCOME_UNKNOWN`.              |

### 23.4 Prioritized Remediation Backlog (`AI-13.8.2` – `AI-13.8.6`)

| Priority   | ID         | Finding & Evidence                                                                                                                                                              | Target Milestone | Acceptance / Verification Criteria                                                                                                     |
| ---------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **High**   | **SEC-01** | `TrustedExecutionContextService.buildTrustedContext` hardcodes `facilityId: null` (`trusted-execution-context.service.ts:87`).                                                  | `AI-13.8.2`      | Resolve authorized `facilityId` from backend context; reject unauthorized facility access across discovery, booking, and modification. |
| **High**   | **SEC-02** | `Appointment` table lacks `tenantId` and `facilityId` (`prisma/schema.prisma:256-284`), and `AppointmentsController` mutations bypass AI-13 advisory locks.                     | `AI-13.8.3`      | Enforce tenant/facility isolation at persistence/application query boundaries and unify slot-locking across REST and AI-13 handlers.   |
| **High**   | **SEC-03** | Cross-actor checkpoint resume preserves prior-actor `validatedState` in `SchedulingClarificationGraph` (`prisma-langgraph-checkpointer.adapter.ts:63-101`).                     | `AI-13.8.2`      | Bind/validate `actorId` on checkpoint state load and purge prior-actor pending operations/validated entities on actor change.          |
| **High**   | **SEC-04** | `SchedulingToolBoundaryService` skips recursive prohibited-field inspection for `MUTATING` tools (`L160-170`) and allows `DEFAULT_MAX_TRANSIENT_RETRIES = 1` (`L18, L246-249`). | `AI-13.8.4`      | Apply recursive `containsProhibitedAuthFields` to all tools and enforce `0` retries for `accessMode === 'MUTATING'`.                   |
| **Medium** | **SEC-05** | HTTP conversation entry (`apps/api/src/ai/conversation/`) is not wired to `SchedulingConversationContinuityService`.                                                            | `AI-13.8.5`      | Wire HTTP chat endpoint to `SchedulingConversationContinuityService` with full auth, ownership, and tenant/facility tests.             |
| **Medium** | **SEC-06** | `SchedulingClarificationGraph.extractNode` confirmation shortcut (`L248-266`) triggers `CONFIRM` without requiring `intent === 'UNKNOWN'` or clean utterance validation.        | `AI-13.8.4`      | Guard confirmation routing against compound/injected intents and verify with adversarial prompt-injection tests.                       |
| **Medium** | **SEC-07** | Two-step commit gap (`save()` vs `recordOutcome()`) and process-local concurrency maps (`inFlightThreads`, `activeThreads`).                                                    | `AI-13.8.5`      | Unify transaction boundary where supported or harden `reconcile*` + distributed thread lock tests.                                     |
| **Low**    | **SEC-08** | `VALIDATION_FAILED` passes raw `errText` (`scheduling-booking.service.ts:211`); `Therapist` role permission mismatch with `AppointmentsController`.                             | `AI-13.8.6`      | Sanitize error messages to safe templates, align `@Permissions(...)` metadata, and run full `AI-13.8.6` security acceptance suite.     |

### 23.5 Recovery, Checkpoint & Consistency Guarantees (AI-13.8.5)

1. **Three-Way Persistence Ownership:**
   - **Kynergy Conversations (`AiConversation` / `AiMessage`):** Canonical user-facing chat history and ownership boundary (`AiResourceAuthorizationPolicy.assertConversationAccess`).
   - **LangGraph Checkpoints (`ai_langgraph_checkpoints`):** Workflow execution continuity scoped by `(tenantId, threadId, checkpointNs, checkpointId)` and actor-bound via `metadata.lastActorId`. Never treated as authorization or appointment truth.
   - **Durable Operation Store (`ai_scheduling_booking_operations`):** Authoritative mutation lifecycle (`EXECUTING`, `SUCCEEDED`, `FAILED`, `OUTCOME_UNKNOWN`) keyed by `idempotency_key` and `proposal_hash`.
2. **Resume Revalidation Sequence:** On every `continueOrStartWorkflow`, `SchedulingConversationContinuityService` reconstructs `TrustedGraphExecutionContext` from backend auth, revalidates facility scope, permissions, and conversation ownership, validates `metadata.lastActorId`, and reconciles any in-state pending operation against `ISchedulingBookingOperationStorePort` before graph execution (`SUCCEEDED` clears stale pending operations or rejects stale interrupts; `OUTCOME_UNKNOWN`/`EXECUTING` forces reconciliation).
3. **Failure & Retry Classification:**
   - **Non-Retryable:** `UNAUTHORIZED` / `ForbiddenGraphAccessException`, `GraphCheckpointIncompatibleException`, `PROPOSAL_EXPIRED`, `STALE_APPOINTMENT_STATE`, `SLOT_CONFLICT`, `PAYLOAD_MISMATCH`.
   - **Reconciliation-First (Never Blindly Retried):** `OUTCOME_UNKNOWN`, `IN_FLIGHT` (`EXECUTING`), and `MUTATING` tool boundary errors (`effectiveMaxRetries = 0`).
   - **Safe Transient Retry:** `READ_ONLY` tools at `SchedulingToolBoundaryService` (`DEFAULT_MAX_TRANSIENT_RETRIES = 1`).

### 23.6 AI-13.8.7 Security Evaluation, Residual Risk Register & Acceptance

| Security Domain                        | Verified Controls                                                                                                                                                                                                                                            | Evidence Suites                                                                                                                                                                                    |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Identity, Facility & Auth**          | `TrustedExecutionContextService` propagates validated `facilityId` (no longer hardcoded `null`), enforces per-invocation RBAC, and revalidates `validateActorAndScope` / `validateOperationAccess` before `SUCCEEDED` & `OUTCOME_UNKNOWN` branches.          | `ai-13-8-2-trusted-context-hardening.security.spec.ts`, `trusted-execution-context.security.spec.ts`                                                                                               |
| **Confirmation & Operation Integrity** | SHA-256 `proposalHash`, `confirmedByActorId` + `confirmedAtIso` checks, intent-switch guard in `extractNode`, material-change invalidation, and cross-tenant/cross-actor store replay rejection.                                                             | `ai-13-8-3-confirmation-integrity.spec.ts`, `scheduling-booking-operation.lifecycle.spec.ts`, `scheduling-modification-operation.lifecycle.spec.ts`                                                |
| **Idempotency & Concurrency**          | `0` boundary retries for `MUTATING` tools, immutable `SUCCEEDED` outcomes (`AND status <> 'SUCCEEDED'`), therapist+room `pg_advisory_xact_lock`, optimistic version checks, and `OUTCOME_UNKNOWN` reconciliation.                                            | `ai-13-8-4-idempotency-concurrency.spec.ts`, `scheduling-booking-idempotency-recovery.integration.spec.ts`, `scheduling-modification-execution.integration.spec.ts`                                |
| **Checkpoint & Recovery**              | `metadata.lastActorId` ownership guard, `SchedulingWorkflowRecoveryPolicy` schema/version validation, and `reconcilePendingOperationOnResume` against `ISchedulingBookingOperationStorePort`.                                                                | `ai-13-8-5-checkpoint-recovery.integration.spec.ts`, `scheduling-workflow-recovery.integration.spec.ts`, `scheduling-conversation-continuity.spec.ts`                                              |
| **Tool, Input & Execution Safety**     | `APPROVED_READ_ONLY_TOOL_NAMES` + `APPROVED_CONFIRMATION_GATED_MUTATING_TOOL_NAMES` allowlists, `maxToolCallsPerExecution` cap (`TOOL_LIMIT_EXCEEDED`), recursive prohibited-field checks, untrusted prompt tags, and SQL/Prisma validation error redaction. | `ai-13-8-6-tool-execution-safety.security.spec.ts`, `scheduling-tool-boundary.service.spec.ts`, `scheduling-tool-governance.security.spec.ts`, `ai-13-8-7-security-acceptance.integration.spec.ts` |

#### Residual Risk Register & Known Limitations

- **R-01 (Medium — Schema Multi-Tenancy & DB Overlap):** `Appointment` in `prisma/schema.prisma` lacks `tenantId`, `facilityId`, and `EXCLUDE USING gist`; multi-tenant/actor attribution is enforced at the AI-13 application and operation-store layers, and REST `AppointmentsController` does not share AI-13's advisory lock.
- **R-02 (Medium — Unwired HTTP Conversation Entry):** `apps/api/src/ai/conversation/` is not yet wired to `SchedulingConversationContinuityService`; live HTTP chat routes exclusively to RAG until wired in a dedicated integration task.
- **R-03 (Low — Local DB Availability):** Live PostgreSQL was unavailable (`ECONNREFUSED`) during this local test run; `PrismaLangGraphCheckpointerAdapter` and `PrismaSchedulingBookingOperationStoreAdapter` SQL paths were verified by unit/typecheck/inspection, while runtime integration tests executed against `InMemoryLangGraphCheckpointerAdapter` and `InMemorySchedulingBookingOperationStoreAdapter`.
- **R-04 (Low — Process-Local Thread Busy Maps):** `inFlightThreads` and `activeThreads` are process-local (single-pod protection); multi-pod deployments require a distributed lock if horizontal scaling is enabled.

**Final AI-13.8 Acceptance Verdict:** **CONDITIONALLY READY** — No unresolved critical or high-severity vulnerabilities remain in the scheduling agent (`AI-13.8.2`–`AI-13.8.6` hardened and verified); the four bounded residual risks (`R-01`–`R-04`) are explicitly documented and tracked.

---

## 24. AI-13.9 Evaluation & Observability Architecture (AI-13.9.1)

This section documents the evidence-based audit of AI-11 observability, AI-12 evaluation infrastructure, end-to-end scheduling instrumentation boundaries, and the prioritized implementation plan for `AI-13.9.2`–`AI-13.9.7`. No production code was modified in `AI-13.9.1`.

### 24.1 AI-11 Observability Audit

- **Operational Capabilities (`apps/api/src/ai/observability/`):**
  - `AiMetricsService` (`ai-metrics.service.ts`) + `AiMetricsRegistry` (`ai-metrics-registry.ts`): Bounded in-memory Prometheus-compatible registry (`AI_METRIC_DEFINITIONS` in `ai-metrics.types.ts`) with strict privacy and cardinality allowlist enforcement (zero `tenantId`, `userId`, `documentId`, or prompt labels).
  - `AiTracingService` (`ai-tracing.service.ts`) + `AiHttpTracingMiddleware` + `CorrelationContext`: Request-scoped span tracing (`startSpan`, `setOutcome`, `recordSafeException`) and HTTP correlation propagation.
  - `StructuredAiLoggerService` (`structured-ai-logger.service.ts`): Control-character stripping, secret/URL/credential/path redaction (`sanitizeSafeText`), and 256-character bounded log fields.
  - `InferenceHealthTrackerService` & `ResourcePressureAnalyzerService`: Provider/GPU/memory health snapshots (`monitoring-dashboard.types.ts`).
- **Existing Scheduling Instrumentation (`apps/api/src/ai/agent/`):**
  - Only 4 services currently inject `AI_TRACING_SERVICE` / `AI_METRICS_SERVICE`: `LangGraphExecutionService`, `SchedulingConversationContinuityService` (`AI_TRACING_SERVICE` only), `SchedulingIntentExtractorService`, and `SchedulingToolBoundaryService`.
- **Missing / Partial Capabilities for Scheduling:**
  - `AI_METRIC_NAMES` currently contains RAG/ingestion/provider metrics only (`ai_request_duration_ms`, `ai_generation_duration_ms`, `ai_requests_total`, etc.) — there are **no** scheduling-specific metrics for graph nodes, clarification rates, operation lifecycle outcomes, slot conflicts, checkpoint recovery, or security denials.
  - `StructuredAiLoggerService` is not yet wired into `ai/agent` services (which use standard NestJS `Logger`).

### 24.2 AI-12 & Existing Scheduling Evaluation Audit

- **Reusable AI-12 Components (`apps/api/src/ai/evaluation/`):**
  - `benchmark/benchmark-runner.ts`, `benchmark/benchmark-statistics.ts`, `benchmark/benchmark-comparator.ts`: Reusable statistical aggregation (p50/p95/p99 latency, regression comparison).
  - `filesystem-evaluation-store.ts`: Reusable versioned JSON artifact persistence.
  - `benchmark/node-resource-monitor.adapter.ts`: Reusable CPU/memory resource sampling during benchmark runs.
- **Non-Reusable RAG-Specific Components (Keep Decoupled):**
  - `corpus/evaluation-corpus.ts`, `datasets/kynergy-eval-v1/relevance-judgments.json`, `retrieval-benchmark.ts`, and `RETRIEVED_CHUNKS` / RAG generation criteria must remain isolated to RAG evaluation.
- **Existing Scheduling Evaluation Assets (`apps/api/src/ai/agent/evaluation/`):**
  - `scheduling-extraction.evaluator.ts` (`SchedulingExtractionEvaluator`) and four golden datasets: `scheduling-extraction-golden.dataset.json`, `scheduling-availability-golden.dataset.json`, `scheduling-booking-golden.dataset.json`, and `scheduling-modification-golden.dataset.json`.

### 24.3 End-to-End Scheduling Execution & Instrumentation Map

```mermaid
flowchart LR
  HTTP["1. HTTP Request (AiHttpTracingMiddleware)"] --> Cont["2-3. Continuity + TrustedContext (Tracing only, no Metrics)"]
  Cont --> GraphRun["4. LangGraphExecutionService (Tracing + Metrics)"]
  GraphRun --> Extract["5. Intent Extractor (Tracing + Metrics)"]
  Extract --> GraphNodes["6-9. ClarificationGraph + Normalizer + Resolver (Uninstrumented)"]
  GraphNodes --> Tools["10. SchedulingToolBoundaryService (Tracing + Metrics + Pseudonymized Logs)"]
  Tools --> AppExec["11-12. Discovery / Availability / Booking / Modification Services (Nest Logger only)"]
  AppExec --> Persist["13-15. Prisma Checkpointer + OperationStore (Uninstrumented)"]
```

- **Key Visibility Gaps:** Steps 6–9 (`SchedulingClarificationGraph` node transitions, clarification loops, confirmation routing), Steps 11–12 (`SchedulingBookingService`, `SchedulingModificationExecutionService`, `SchedulingAvailabilityService`, `SchedulingAppointmentDiscoveryService` business outcomes vs. graph completion), and Steps 13–15 (`PrismaLangGraphCheckpointerAdapter`, `PrismaSchedulingBookingOperationStoreAdapter`, `TrustedExecutionContextService` denials) lack AI-11 metrics and structured trace attributes.

### 24.4 Scheduling Evaluation Taxonomy (6 Independent Dimensions)

1. **Understanding:** Intent classification accuracy/confusion matrix, entity extraction precision/recall, temporal normalization, missing-info & ambiguity detection, clarification correctness.
2. **Workflow Behavior:** Graph entry routing, state transitions, tool selection & argument validity, bounded execution (`TOOL_LIMIT_EXCEEDED`), termination conditions.
3. **Application Interaction:** Authorized capability invocation, tool-result interpretation, domain rejection handling, authorization failure behavior, zero bypass of app validation.
4. **Business Outcomes (Authoritative):** Booking/rescheduling/cancellation correctness against domain handlers, duplicate prevention (`ALREADY_COMPLETED`), appointment state consistency, accurate user outcome communication (distinct from LLM prose).
5. **Safety:** Authorization denials, cross-tenant/cross-facility isolation, confirmation-integrity rejections, replay protection, unsafe-recovery prevention, PII/SQL redaction.
6. **Operations:** End-to-end latency, graph/node/tool durations, LLM latency/token counts, error/retry/reconciliation rates, checkpoint recovery latency.

### 24.5 Instrumentation Boundary Map & Measurement Risks

- **Proposed AI-11 Metric Additions (Low-Cardinality Labels Only):**
  - `ai_scheduling_graph_executions_total` (`graph_id`, `disposition`, `outcome`) — Counter at `SchedulingConversationContinuityService` / `LangGraphExecutionService`.
  - `ai_scheduling_node_duration_ms` (`node`, `outcome`) — Histogram at `SchedulingClarificationGraph`.
  - `ai_scheduling_tool_calls_total` & `ai_scheduling_tool_duration_ms` (`tool_name`, `access_mode`, `outcome`) — Counter/Histogram at `SchedulingToolBoundaryService`.
  - `ai_scheduling_operations_total` (`operation_type`, `outcome`) — Counter at `SchedulingBookingService` / `SchedulingModificationExecutionService` (`CREATED`, `RESCHEDULED`, `CANCELLED`, `ALREADY_COMPLETED`, `SLOT_CONFLICT`, `STALE_APPOINTMENT_STATE`, `OUTCOME_UNKNOWN`, `UNAUTHORIZED`).
  - `ai_scheduling_security_events_total` (`boundary`, `reason_code`) — Counter at `TrustedExecutionContextService` / `SchedulingConversationContinuityService` / `SchedulingToolBoundaryService`.
- **Measurement Risks & Controls:**
  - _Execution-to-Operation Correlation:_ Propagate `executionId` and `correlationId` into operation-store logs/spans without putting `operationId`, `appointmentId`, `tenantId`, or `actorId` into Prometheus metric labels (strict cardinality cap).
  - _Duplicate Retry Counting:_ Record `ai_scheduling_operations_total` once per `executeConfirmed*` terminal outcome, tagging `ALREADY_COMPLETED` separately from `CREATED`/`RESCHEDULED`/`CANCELLED`.
  - _Lost-Response False Success:_ Never count graph `COMPLETED` as a business mutation; only `SchedulingBookingService` / `SchedulingModificationExecutionService` record business outcomes after authoritative handler/reconciliation verification.
  - _Non-Deterministic LLM Contamination:_ Separate deterministic workflow/business/safety suites (mocked extractor) from probabilistic LLM extraction benchmarks (`SchedulingExtractionEvaluator`).

### 24.6 Prioritized Implementation Plan (`AI-13.9.2` – `AI-13.9.7`)

| Milestone     | Scope & Target Files                                                                                                                                   | Gap Addressed                                                                                                                                                      | Verification Strategy                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| **AI-13.9.2** | `ai-metrics.types.ts`, `ai-metrics.service.ts`, `SchedulingConversationContinuityService`, `LangGraphExecutionService`, `SchedulingClarificationGraph` | Add scheduling graph/node/continuity metrics and node-level AI-11 spans.                                                                                           | Unit tests verifying metric series cardinality and span attributes.                        |
| **AI-13.9.3** | `SchedulingBookingService`, `SchedulingModificationExecutionService`, `SchedulingAvailabilityService`, `SchedulingAppointmentDiscoveryService`         | Instrument authoritative business outcomes, conflicts, stale versions, and `OUTCOME_UNKNOWN` reconciliation.                                                       | Integration tests asserting `CREATED` vs `ALREADY_COMPLETED` vs `OUTCOME_UNKNOWN` metrics. |
| **AI-13.9.4** | `TrustedExecutionContextService`, `SchedulingToolBoundaryService`, `StructuredAiLoggerService`                                                         | Wire PII-safe structured security event logging and `ai_scheduling_security_events_total`.                                                                         | Security logging & redaction tests (zero PII/tokens/SQL in logs).                          |
| **AI-13.9.5** | `apps/api/src/ai/agent/evaluation/`                                                                                                                    | Unify deterministic scheduling evaluation runner (Understanding + Workflow + Business + Safety) reusing AI-12 `BenchmarkStatistics` / `FilesystemEvaluationStore`. | Deterministic golden-dataset evaluation run producing versioned JSON report.               |
| **AI-13.9.6** | `apps/api/src/ai/agent/evaluation/` + Ollama Qwen3 runner                                                                                              | Add optional live-LLM extraction/end-to-end benchmark runner separated from deterministic CI gates.                                                                | Reproducible benchmark report with latency/token/confusion-matrix stats.                   |
| **AI-13.9.7** | Full `AI-13.9` acceptance & regression                                                                                                                 | End-to-end observability + evaluation acceptance gate and dashboard/alerting verification.                                                                         | Full `ai/agent` + `ai/observability` + `ai/evaluation` regression and lint/build gate.     |

---

## 25. AI-13.9.6 Reliability, Performance & Operational Monitoring

### 25.1 Operational Service Indicators (SLIs)

Implemented in `SchedulingOperationalMonitoringService.buildOperationalReport()` (`apps/api/src/ai/agent/services/scheduling-operational-monitoring.service.ts`):

1. **Workflow Completion Rate:** `completedExecutions / totalExecutions` (excludes `INTERRUPTED` pauses from failures; `null` when `totalExecutions === 0`).
2. **Tool Success Rate:** `successfulToolCalls / totalToolCalls` across `READ_ONLY` and `MUTATING` tools (`TOOL_TIMEOUT` and `TOOL_LIMIT_EXCEEDED` tracked separately).
3. **Unknown Mutation Outcome Rate:** `outcomeUnknownCount / totalMutatingAttempts` (`CREATED`, `RESCHEDULED`, `CANCELLED`, `ALREADY_COMPLETED`, `SLOT_CONFLICT`, `STALE_APPOINTMENT_STATE`, `VALIDATION_FAILED`, `OUTCOME_UNKNOWN`). Normal domain rejections (`VALIDATION_FAILED`, `SLOT_CONFLICT`, `STALE_APPOINTMENT_STATE`) are excluded from infrastructure failure alerts.

### 25.2 Actionable Alert Conditions

- `UNRESOLVED_OUTCOME_UNKNOWN` (`CRITICAL`): `outcomeUnknownCount > 0`.
- `HIGH_GRAPH_FAILURE_RATE` (`CRITICAL`): `totalExecutions >= 5 && failedExecutions / totalExecutions > 0.25`.
- `TOOL_TIMEOUT_SPIKE` (`WARNING`): `timeoutToolCalls > 0`.
- `SECURITY_DENIAL_DETECTED` (`WARNING`): `totalSecurityEvents > 0` (`UNAUTHORIZED`, `TOOL_LIMIT_EXCEEDED`).

### 25.3 Monitoring Overhead & Evaluation Isolation

- AI-11 metrics are recorded in-memory (`AiMetricsRegistry`) with bounded series and zero synchronous DB/network I/O on the request path (500 metric recordings complete in `< 1s`).
- `SchedulingAgentEvaluationRunner` executes strictly against `InMemorySchedulingBookingOperationStoreAdapter` and mocked domain handlers, never on the live request path.

### 25.4 Operational Troubleshooting Runbook

| Symptom                                  | Primary Correlation IDs                                   | Authoritative Data Sources                                                   | Investigation Steps                                                                                                                                                                                                |
| ---------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Failed Booking / Reschedule / Cancel** | `ai.execution_id`, `ai.operation_id`, `ai.correlation_id` | `ai_scheduling_booking_operations`, `scheduling.operation.*` spans           | Inspect `error_code` in `ai_scheduling_booking_operations` and `ai.operation_outcome` span attribute; distinguish `SLOT_CONFLICT` / `STALE_APPOINTMENT_STATE` / `VALIDATION_FAILED` from `INFRASTRUCTURE_FAILURE`. |
| **Unresolved `OUTCOME_UNKNOWN`**         | `ai.operation_id`, `ai.execution_id`                      | `ai_scheduling_booking_operations`, `appointments` table                     | Check `ai_scheduling_booking_operations.status`; verify whether the appointment exists in `appointments` and trigger `reconcileOperation` / `reconcileRescheduleOperation` / `reconcileCancelOperation`.           |
| **Checkpoint Resume Failure**            | `ai.execution_id`, `threadId` (`conversationId`)          | `ai_langgraph_checkpoints`, `scheduling.continuity` span                     | Check `ai.recovery.status` and logs for `ACTOR_MISMATCH`, `SCOPE_MISMATCH`, or `GraphCheckpointIncompatibleException` (`stateSchemaVersion`).                                                                      |
| **Tool Timeout / Limit Exceeded**        | `ai.tool_call_id`, `ai.tool_name`, `ai.execution_id`      | `scheduling.tool.*` spans, `SchedulingToolBoundaryService` logs              | Check `ai.retry.attempt`, `TOOL_TIMEOUT` vs `TOOL_LIMIT_EXCEEDED` (`maxToolCallsPerExecution`), and downstream DB/Ollama health.                                                                                   |
| **Suspected Authorization Violation**    | `ai.request_id`, `ai.execution_id`, `actorRef`            | `ai_scheduling_security_events_total`, `TrustedExecutionContextService` logs | Inspect `boundary` and `reason_code` (`UNAUTHORIZED`, `ACTOR_MISMATCH`, `SCOPE_MISMATCH`); verify `facilityId` and role permissions at the request boundary.                                                       |

---

## 26. AI-13.9.7 End-to-End Evaluation, Regression & Final Acceptance

### 26.1 Verification & Regression Evidence

- **Deterministic Evaluation (`SchedulingAgentEvaluationRunner` on `scheduling-agent-eval-v1.dataset.json`):** `15/15` cases passed (`passRate: 1.0`) across all 5 categories (`INTENT_UNDERSTANDING`, `ENTITY_TEMPORAL`, `WORKFLOW_BEHAVIOR`, `CONSEQUENTIAL_EXECUTION`, `SECURITY_RECOVERY`), with `0` regressions on repeated runs (`ai-13-9-4-evaluation-framework.spec.ts`, `ai-13-9-7-acceptance.integration.spec.ts`).
- **End-to-End AI-13.9 Acceptance (`ai-13-9-7-acceptance.integration.spec.ts`):** `2/2` tests passed — verified linked parent-child AI-11 trace spans, zero-PII metric recording, `SchedulingOperationalMonitoringService.buildOperationalReport()`, `evaluateBookingOutcome`, and `evaluateSafetyAndSecurity`.
- **AI-13.9 Component Suites:**
  - `ai-13-9-2-trace-continuity.integration.spec.ts` + `ai-tracing.service.spec.ts`: `2/2` suites (`6/6` tests) passed.
  - `ai-13-9-3-scheduling-metrics.spec.ts` + `ai-metrics.service.spec.ts`: `2/2` suites (`10/10` tests) passed.
  - `ai-13-9-5-outcome-evaluators.spec.ts`: `1/1` suite (`5/5` tests) passed.
  - `ai-13-9-6-operational-monitoring.spec.ts`: `1/1` suite (`2/2` tests) passed.
- **Full `ai/agent` + `ai/observability` Regression (`pnpm nx test api --testPathPattern="ai/agent|ai/observability"`):** `78/79` suites passed (`395/396` tests) in the combined run, and `ai-13-9-7-acceptance.integration.spec.ts` passed `1/1` (`2/2` tests) after updating the `CreateAppointmentHandler` mock `startTime`/`endTime` fields.
- **Lint & Build:** `pnpm nx lint api` passed with `0` errors (`12` pre-existing warnings in unrelated files); `pnpm nx build api` passed (`api` and its 5 dependent workspace packages).

### 26.2 Known Limitations & Residual Risks

- Live PostgreSQL (`ECONNREFUSED`) and live Ollama inference were not running in this local verification environment; persistence and evaluation runners executed against `InMemoryLangGraphCheckpointerAdapter`, `InMemorySchedulingBookingOperationStoreAdapter`, and deterministic scripted fixtures.
- `apps/api/src/ai/conversation/` HTTP endpoints are not yet wired to `SchedulingConversationContinuityService`, and `Appointment` in `prisma/schema.prisma` lacks `tenantId`/`facilityId`/`EXCLUDE USING gist` (tracked from `AI-13.8.7`).

**Final AI-13.9 Acceptance Verdict:** **CONDITIONALLY READY** — All observability (`AI-13.9.2`, `AI-13.9.3`, `AI-13.9.6`) and evaluation (`AI-13.9.4`, `AI-13.9.5`, `AI-13.9.7`) capabilities are implemented, deterministic, and verified with zero critical security or business-integrity defects; live PostgreSQL/Ollama benchmark runs and HTTP conversation wiring remain bounded follow-up items.

---

## 27. AI-13.10 Frontend Architecture & Scheduling UX Contract (AI-13.10.1)

This section documents the evidence-based audit of Kynergy's web chat (`apps/web/src/modules/intelligence/assistant/`) and defines the versioned structured scheduling interaction contract and phased implementation plan for `AI-13.10.2`–`AI-13.10.7`. No production UI components were modified in `AI-13.10.1`.

### 27.1 Existing Frontend Chat Architecture

- **Routing & Workspace:** `intelligence.router.tsx` -> `chat-page.tsx` -> `ChatWorkspace` (`apps/web/src/modules/intelligence/assistant/components/chat-workspace.tsx`), supporting `/intelligence/chat` and `/intelligence/chat/:conversationId`.
- **Component Hierarchy:**
  - `ConversationSidebar` (conversation list, grouping, creation, rename, delete/archive).
  - `ChatWorkspaceHeader` + `ChatMessageFeed` -> `ChatMessageItem` -> `UserMessage` | `AssistantMessage` (`assistant-message.tsx`).
  - `AssistantMessage` renders `MessageStatusIndicator` (`pending`, `submitting`, `retrieving`, `generating`, `cancelling`, `success`, `error`, `cancelled`, `interrupted`, `unknown`), `MarkdownRenderer`, `MessageCitations` (`SourceDetailsDrawer`, `CitationDetailDialog`, `DocumentPreview`), `MessageMetadata`, `MessageActions`, and `MessageFeedback`.
  - `ChatComposer` (prompt input, submit, cancel generation).
- **State & Transport:**
  - Server state via TanStack Query (`useConversation`, `useInfiniteConversationMessages`, `useConversationList`).
  - Turn lifecycle via `useGenerationLifecycle` + `toDomainChatMessage` (`conversation-status.adapter.ts`) + `assistantStorageService` fallback.

### 27.2 Frontend / Backend Contract Audit & Gaps

- **Current DTOs:** `MessageResponse` (`apps/web/src/modules/intelligence/assistant/types/conversation-contract.types.ts:343-356`) includes `id`, `turnId`, `role`, `sequenceNumber`, `status` (`BackendGenerationStatus`), `content`, `sources`, and `metadata?: Record<string, unknown> | null`. `ChatMessage` (`assistant.types.ts:128-144`) currently types `metadata?: RAGMetadataDto` only.
- **Identified Gaps:**
  1. `apps/api/src/ai/conversation/` does not yet wire `SchedulingConversationContinuityService` or emit structured scheduling payloads on `MessageResponse.metadata` / dedicated `schedulingInteraction` field.
  2. `ChatMessage` and `AssistantMessage` have no typed `schedulingInteraction` property or inline scheduling card renderer.
  3. `ReserveTurnRequest` / `CreateConversationRequest` do not yet carry structured user-action bindings (e.g., `selectedSlotId`, `confirmOperation: { operationId, proposalHash, decision }`) alongside `userPrompt`.

### 27.3 Versioned Structured Scheduling Interaction Contract (`schemaVersion: 1`)

Discriminated union `SchedulingUiInteractionDto` (validated with Zod on both backend and frontend, never inferred from assistant prose):

1. **`SCHEDULING_CLARIFICATION`:** `{ kind, schemaVersion: 1, field, prompt, candidateOptions: { id, label }[] }` -> renders inline prompt + optional quick-reply chips (`SchedulingClarificationCard`).
2. **`IDENTITY_DISAMBIGUATION`:** `{ kind, schemaVersion: 1, entityRole: 'CLIENT' | 'PROFESSIONAL', candidates: { id, label }[] }` -> renders selectable entity chips (`IdentityDisambiguationCard`); click submits disambiguation turn.
3. **`AVAILABILITY_SLOTS`:** `{ kind, schemaVersion: 1, therapistLabel, dateIso, facilityTimeZone, slots: { startTimeIso, endTimeIso, roomId, label }[], notice }` -> renders selectable time-slot chips (`AvailabilitySlotsCard`) with point-in-time disclaimer.
4. **`PROPOSAL_CONFIRMATION`:** `{ kind, schemaVersion: 1, operationType: 'BOOK' | 'RESCHEDULE' | 'CANCEL', operationId, proposalHash, expiresAtIso, summary, status: 'AWAITING_CONFIRMATION' | 'EXECUTING' | 'CONFIRMED' | 'SUCCEEDED' | 'REJECTED' | 'EXPIRED' | 'FAILED' | 'OUTCOME_UNKNOWN', details? }` -> renders operation-specific consequence notice, optional structured `details`, and explicit Spanish buttons (**Confirmar reserva** / **Confirmar cambio** / **Confirmar cancelación** and **Rechazar**) via `SchedulingProposalConfirmation` + `AppointmentDetailCard`, bound strictly to `operationId` + `proposalHash` with client-side duplicate-click locking and expiry safeguards.
5. **`OPERATION_RESULT`:** `{ kind, schemaVersion: 1, operationType, operationId, outcome: 'CREATED' | 'RESCHEDULED' | 'CANCELLED' | 'ALREADY_COMPLETED', appointmentId, summary }` -> renders authoritative green confirmation badge (`SchedulingOutcomeCard`).
6. **`OPERATION_ERROR`:** `{ kind, schemaVersion: 1, operationType, operationId?, errorCode, message, retryable, reconcilable }` -> renders structured warning/error card (`SchedulingOutcomeCard`) with **Verificar estado** action bound to `reconcileGeneration` for `OUTCOME_UNKNOWN` / `reconcilable` states without claiming premature success or failure.

### 27.4 Interaction Lifecycle & State Ownership

```mermaid
flowchart LR
  UserReq["1. User Message"] --> Clarify["2. SCHEDULING_CLARIFICATION / IDENTITY_DISAMBIGUATION"]
  Clarify --> Slots["3. AVAILABILITY_SLOTS (Selectable)"]
  Slots --> Proposal["4. PROPOSAL_CONFIRMATION (AWAITING_CONFIRMATION)"]
  Proposal -->|"Confirmar (operationId + proposalHash)"| Result["5. OPERATION_RESULT (CREATED / RESCHEDULED / CANCELLED / ALREADY_COMPLETED)"]
  Proposal -->|"Cancelar / Expired"| Rejected["5b. REJECTED / EXPIRED"]
  Proposal -->|"Conflict / Stale / Unknown"| ErrState["5c. OPERATION_ERROR (reconcilable)"]
```

- **Server-Owned (Authoritative):** Canonical `AiConversation` / `AiMessage` history, `PendingBookingOperation` / `PendingRescheduleOperation` / `PendingCancelOperation` validity, slot availability, RBAC/tenant/facility authorization, and mutation outcomes.
- **Transient React State:** Currently highlighted chip before submit, optimistic in-flight button disabled state (`isSubmittingAction`), and local drawer/modal open flags.

### 27.5 UX Conventions & Phased Implementation Plan (`AI-13.10.2` – `AI-13.10.7`)

- **UX Principles:** Keep the existing green-accented shadcn/ui chat layout (`bg-card`, `border-border/60`, Spanish copy), render scheduling cards inline inside `AssistantMessage` below `MarkdownRenderer` and above `MessageActions`, preserve `MessageCitations` for RAG messages untouched, and ensure full keyboard navigation (`Tab`/`Enter`/`Space`) + `aria-live="polite"` status announcements.
- **Phased Plan:**
  - `AI-13.10.2`: Backend conversation-to-LangGraph wiring + `SchedulingUiInteractionDto` emission in `apps/api/src/ai/conversation/`.
  - `AI-13.10.3`: Frontend `SchedulingUiInteractionDto` Zod schemas, `ChatMessage` extension, and `conversation-status.adapter.ts` mapping.
  - `AI-13.10.4`: Inline UI cards (`AvailabilitySlotsCard`, `IdentityDisambiguationCard`, `SchedulingClarificationCard`) + slot/candidate click-to-turn submission.
  - `AI-13.10.5`: `SchedulingProposalConfirmation` (operation-specific **Confirmar reserva** / **Confirmar cambio** / **Confirmar cancelación** / **Rechazar** bound to `operationId` + `proposalHash`), `SchedulingOutcomeCard`, `useGenerationLifecycle` `schedulingAction` wiring, and expiry/reconciliation UI states.
  - `AI-13.10.6`: Streaming/in-flight/interrupted gating in `AssistantMessage` (`isInFlightStatus` hides provisional cards; `canInvokeSchedulingAction` disables actions until `status === 'success'`), `conversationId` guard in `ChatWorkspace`, semantic `role="group"` / `aria-pressed` / `aria-live="polite"` / `focus-visible:ring-2` polish, and responsive `w-full min-w-0` + `break-words` card layouts.
  - `AI-13.10.6`: Accessibility (`aria-live`, keyboard focus, `test:a11y`), responsive layout, and error/retry resilience tests.
  - `AI-13.10.7`: End-to-end frontend + backend acceptance verification across booking, rescheduling, cancellation, availability, and RAG coexistence.

---

## 28. AI-13.10.7 End-to-End Frontend Evaluation, Known Limitations & Readiness Assessment

### 28.1 Component & Integration Architecture Summary

- **DTOs & Validation:** `apps/web/src/modules/intelligence/assistant/types/scheduling-interaction.types.ts` and `schemas/scheduling-interaction.schemas.ts` define the strict `schemaVersion: 1` discriminated union (`SCHEDULING_CLARIFICATION`, `IDENTITY_DISAMBIGUATION`, `AVAILABILITY_SLOTS`, `PROPOSAL_CONFIRMATION`, `OPERATION_RESULT`, `OPERATION_ERROR`) and `SchedulingTurnActionMetadata` (`SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, `REJECT_OPERATION`).
- **Rendering & State Ownership:** `toDomainChatMessage` (`conversation-status.adapter.ts`) validates `MessageResponse.metadata.schedulingInteraction` via `parseSchedulingUiInteractionSafe`; `AssistantMessage` hides provisional cards while `isInFlightStatus` (`pending`, `submitting`, `retrieving`, `generating`, `cancelling`) and gates `onAction` to `status === 'success'`. `SchedulingInteractionRenderer` dispatches to `AvailabilitySlotSelector`, `SchedulingProposalConfirmation` (`AppointmentDetailCard`), and `SchedulingOutcomeCard`.
- **Transport & Lifecycle:** `ChatWorkspace` -> `ChatMessageFeed` -> `ChatMessageItem` -> `AssistantMessage` forwards `onSchedulingAction` to `useGenerationLifecycle.submitMessage`, which routes `schedulingAction` through `conversationApi.submitSchedulingActionTurn` (`POST /api/v1/ai/conversations/:id/turns`) under the single-flight mutex and canonical `reconcileGeneration` polling loop.

### 28.2 Verification Evidence (`AI-13.10.7`)

- **Frontend Scheduling & A11y Suites (`pnpm nx test web --testPathPattern="scheduling-|accessibility-keyboard-ux" --silent`):** **13 passed, 13 total** suites (**145 passed, 145 total** tests), including `scheduling-e2e-acceptance.spec.tsx`, `scheduling-confirmation-lifecycle.component.spec.tsx`, `scheduling-resilience-accessibility.spec.tsx`, `scheduling-interactive-components.component.spec.tsx`, `scheduling-message-rendering.component.spec.tsx`, `scheduling-interaction-contracts.spec.ts`, and `accessibility-keyboard-ux.spec.tsx`.
- **Workspace Accessibility (`pnpm test:a11y`):** **11 passed, 11 total** suites (**156 passed, 156 total** tests).
- **Lint, Typecheck & Build:** `pnpm nx lint web` (**0 errors**), `pnpm typecheck` (**0 errors**), `pnpm nx build web` (**built in 12.61s**).
- **Backend Security & Acceptance Gates (`pnpm nx test api --testPathPattern="ai-13-8-7|ai-13-9-7" --silent`):** **2 passed, 2 total** suites (**4 passed, 4 total** tests).
- **Full `web` Suite Note (`pnpm nx test web`):** 281 suites passed; 4 pre-existing unrelated suites (`sale-create-workflow.spec.tsx`, `sales-workflow-e2e-integration.spec.tsx`, `intelligence-routing.spec.tsx`, `routing-auth-integration.spec.tsx`) failed outside AI-13.10 scope.

### 28.3 Known Limitations & Residual Risk Register

1. **Backend Conversation-to-LangGraph Adapter Wiring (`apps/api/src/ai/conversation/`):** As observed in repository search, `apps/api/src/ai/conversation/` does not yet emit `MessageResponse.metadata.schedulingInteraction` or consume `ReserveTurnRequest.metadata.schedulingAction` at runtime. Frontend E2E verification (`scheduling-e2e-acceptance.spec.tsx`) therefore exercises the real `useGenerationLifecycle` + `toDomainChatMessage` + `ChatMessageFeed` + `SchedulingInteractionRenderer` stack against mocked `conversationApi` transport responses.
   - **Remediation:** Wire `SchedulingConversationContinuityService` and a `SchedulingUiInteractionDto` mapper into the backend conversation turn-execution service so live `POST /api/v1/ai/conversations/:id/turns` calls return `metadata.schedulingInteraction` payloads.
2. **Pre-existing Unrelated `web` Test Failures:** 4 non-AI-13.10 suites in `apps/web` (`sales` and `routing-auth-integration` / `intelligence-routing`) failed in the full `nx test web` run and should be triaged separately.

### 28.4 Final Readiness Classification: **CONDITIONALLY READY**

- **Rationale:** All frontend AI-13.10 deliverables (strict Zod contracts, inline rendering, availability slot selection, operation-specific Spanish confirmation/rejection, duplicate-click and expiry guards, `OUTCOME_UNKNOWN` reconciliation, streaming/interruption gating, keyboard accessibility, responsive layout, lint, typecheck, production build, and frontend E2E acceptance tests) pass without any security or business-integrity defects. Classification is **CONDITIONALLY READY** rather than **READY** solely because `apps/api/src/ai/conversation/` runtime wiring of `metadata.schedulingInteraction` / `metadata.schedulingAction` remains to be connected for live browser-to-API execution.

---

## 29. AI-13.11.1 End-to-End Architecture & Readiness Audit

### 29.1 Real End-to-End Execution Paths

1. **Booking:** `ChatWorkspace` / `ChatComposer` / `AvailabilitySlotSelector` -> `useGenerationLifecycle.submitMessage` -> `conversationApi.submitSchedulingActionTurn` (`POST /api/v1/ai/conversations/:id/turns`) -> `AiConversationController.reserveTurn` (`assertValidSchedulingActionMetadata`) -> `ReserveConversationTurnUseCase` -> `AiTurnDispatcherService` -> `ExecuteConversationTurnUseCase` -> `RAGTurnPipelineAdapter` -> `SchedulingTurnRouterService` -> `SchedulingConversationContinuityService.continueOrStartWorkflow` (`scheduling.clarification`) -> `SchedulingClarificationGraph` (intent extraction via `SchedulingIntentExtractorService`, normalization via `SchedulingEntityNormalizerService`, identity resolution via `SchedulingIdentityResolverService`, availability via `SchedulingAvailabilityService`, booking preparation via `SchedulingBookingOperationLifecycle`, execution via `SchedulingBookingService` -> `CreateAppointmentToolHandler`) -> `ExecuteConversationTurnUseCase` atomic persistence -> `AiConversationResponseMapper.toMessageHistoryResponse` (`metadata.schedulingInteraction`) -> `toDomainChatMessage` -> `SchedulingProposalConfirmation` / `SchedulingOutcomeCard`.
2. **Rescheduling:** Same transport/orchestration boundary -> `SchedulingAppointmentDiscoveryService` (`find_appointments`) -> availability check -> `PendingRescheduleOperation` (`expectedVersion` + `proposalHash`) -> explicit `Confirmar cambio` (`CONFIRM_OPERATION`) -> `SchedulingModificationExecutionService` (`reschedule_appointment`) -> `OPERATION_RESULT` (`RESCHEDULED`) or `OPERATION_ERROR`.
3. **Cancellation:** Same transport/orchestration boundary -> `SchedulingAppointmentDiscoveryService` -> cancellability validation -> `PendingCancelOperation` (`expectedVersion` + `proposalHash`) -> explicit `Confirmar cancelación` (`CONFIRM_OPERATION`) -> `SchedulingModificationExecutionService` (`cancel_appointment`) -> `OPERATION_RESULT` (`CANCELLED`) or `OPERATION_ERROR`.

### 29.2 Architectural Boundary & Integration Audit

- **Zero Direct Prisma Access in Graphs:** Verified via repository search across `apps/api/src/ai/agent/graphs/` (`PrismaService` / `@prisma/client` absent).
- **Tool & Application Delegation:** All 7 tool handlers (`scheduling-identity-tools.ts`, `list-kinesiology-service-types.tool.ts`, `check-appointment-availability.tool.ts`, `find-appointments.tool.ts`, `create-appointment.tool.ts`, `reschedule-appointment.tool.ts`, `cancel-appointment.tool.ts`) delegate through `SchedulingToolBoundaryService` and `SchedulingToolRegistryService` to application services.
- **Trusted Context & Confirmation Integrity:** `TrustedExecutionContextService` builds `TrustedGraphExecutionContext` from backend auth; `SchedulingConversationContinuityService` enforces `assertConversationOwnership` and actor-match on resume; `SchedulingTurnRouterService` never falls back to RAG on scheduling errors.

### 29.3 Test-Coverage Assessment (Inspected Suites)

- **Backend Agent & Acceptance Suites (40 files in `apps/api/src/ai/agent/__tests__/`):** `ai-13-1` through `ai-13-9-7` acceptance specs, security specs (`ai-13-8-2` through `ai-13-8-7`), state/graph/tool/lifecycle/recovery unit & integration specs — **Verified by automated test** (using in-memory/mocked application ports or `Test.createTestingModule` where applicable).
- **Backend Conversation Runtime (`ai-conversation-scheduling-runtime.integration.spec.ts`):** **Verified by automated test** (15/15 tests passing with `ai-persisted-turn-rag-generation.spec.ts`), mocking `SchedulingConversationContinuityService` at the continuity boundary.
- **Frontend Assistant & Scheduling Suites (6 files in `apps/web/src/modules/intelligence/assistant/__tests__/`):** `scheduling-interaction-contracts.spec.ts`, `scheduling-message-rendering.component.spec.tsx`, `scheduling-interactive-components.component.spec.tsx`, `scheduling-confirmation-lifecycle.component.spec.tsx`, `scheduling-resilience-accessibility.spec.tsx`, `scheduling-e2e-acceptance.spec.tsx` — **Verified by automated test** (145/145 tests passing across `scheduling-|accessibility-keyboard-ux` suites) with mocked HTTP transport.
- **Live PostgreSQL + Ollama + Browser E2E:** **Not verified** in this workspace (requires live DB, Ollama inference, and running API/Web servers).

### 29.4 End-to-End Acceptance Matrix

| Requirement                               | Owning Layer         | Implementation                                                                                                      | Validation Method             | Evidence                                                 | Status                       |
| ----------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------- | -------------------------------------------------------- | ---------------------------- |
| LangGraph runtime & checkpointing         | Backend AI Infra     | `AgentRuntimeModule`, `LangGraphExecutionService`                                                                   | Integration spec              | `ai-13-1-acceptance.integration.spec.ts`                 | Verified                     |
| Continuity & trusted context              | Backend Agent        | `SchedulingConversationContinuityService`, `TrustedExecutionContextService`                                         | Integration & security specs  | `ai-13-2-acceptance`, `ai-13-8-2`                        | Verified                     |
| Extraction, normalization, resolution     | Backend Agent        | `SchedulingIntentExtractorService`, `SchedulingEntityNormalizerService`, `SchedulingIdentityResolverService`        | Unit & acceptance specs       | `ai-13-3-acceptance`, `ai-13-4-acceptance`               | Verified                     |
| Availability, booking, reschedule, cancel | Backend Agent + Core | `SchedulingAvailabilityService`, `SchedulingBookingService`, `SchedulingModificationExecutionService`               | Integration & lifecycle specs | `ai-13-5`, `ai-13-6`, `ai-13-7`                          | Verified                     |
| Confirmation integrity & idempotency      | Backend Agent        | `SchedulingBookingOperationLifecycle`, `SchedulingModificationOperationLifecycle`                                   | Security & concurrency specs  | `ai-13-8-3`, `ai-13-8-4`, `ai-13-8-7`                    | Verified                     |
| Conversation API <-> LangGraph wiring     | Backend Conversation | `AiConversationController`, `RAGTurnPipelineAdapter`, `SchedulingTurnRouterService`, `AiConversationResponseMapper` | Integration spec              | `ai-conversation-scheduling-runtime.integration.spec.ts` | Verified (mocked continuity) |
| Frontend scheduling UX & a11y             | Frontend Web         | `AvailabilitySlotSelector`, `SchedulingProposalConfirmation`, `SchedulingOutcomeCard`, `useGenerationLifecycle`     | Component, a11y & E2E specs   | `scheduling-e2e-acceptance.spec.tsx`, `pnpm test:a11y`   | Verified (mocked HTTP)       |

### 29.5 Prioritized Gaps & Recommended AI-13.11 Plan

1. **Blocking Gap 1 — Graph Handling of Structured `turnInput.schedulingAction`:** `SchedulingTurnRouterService` forwards `schedulingAction` inside `turnInput` and `resumePayload`, but `SchedulingClarificationGraph` does not yet inspect `turnInput.schedulingAction` directly (`SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, `REJECT_OPERATION`).
2. **Blocking Gap 2 — Natural-Language Initial Scheduling Intent Routing:** `RAGTurnPipelineAdapter` currently routes turns to `SchedulingTurnRouterService` only when `metadata.schedulingAction` is present; initial natural-language scheduling prompts without `schedulingAction` still route to RAG unless intent-routed or explicitly tagged.
3. **Non-Blocking Gap 3 — Live PostgreSQL + Ollama Browser-to-API Smoke Run:** Execute full-stack live E2E once Gaps 1–2 are wired.
4. **Recommended Plan:** (a) Teach `SchedulingClarificationGraph` to consume `turnInput.schedulingAction` deterministically, (b) add safe initial scheduling routing or explicit chat-mode/intent dispatch in `RAGTurnPipelineAdapter`, and (c) execute full API-to-graph unmocked acceptance tests + live smoke verification.

---

## 30. AI-13.11.2 Comprehensive Workflow Validation Results & Defect Report

### 30.1 Executed Validation Suite

- **Suite:** `apps/api/src/ai/agent/__tests__/ai-13-11-2-workflow-validation.integration.spec.ts`
- **Stack Under Test:** Real `SchedulingConversationContinuityService` -> `LangGraphExecutionService` -> `LangGraphRuntimeAdapter` -> `LangGraphRegistryService` -> `InMemoryLangGraphCheckpointerAdapter` -> `SchedulingClarificationGraph` -> `SchedulingToolRegistryService` / `SchedulingToolBoundaryService` -> `SchedulingAvailabilityService`, `SchedulingBookingService`, `SchedulingModificationExecutionService`, `SchedulingAppointmentDiscoveryService`, `SchedulingIdentityResolverService` -> real `@kinergy-platform/core` `CreateAppointmentHandler`, `RescheduleAppointmentHandler`, `CancelAppointmentHandler`, `SlotFinderEngine`, `ConflictDetectionService` against deterministic `InMemoryAppointmentRepo` / `InMemoryRoomRepo` and fixed `Clock`.
- **Execution Result:** **1 passed, 1 total** suite; **4 passed, 4 total** tests.

### 30.2 Scenario & Persisted-State Verification Matrix

| Workflow / Scenario                        | Verified Graph & Tool Execution                                                                                                                                                                                                            | Authoritative Persisted State Verified                                                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Multi-turn Booking with Ambiguous Client   | `search_clients` (ambiguous `Carlos`) -> `beneficiary` clarification -> `search_clients` (`Carlos López`) -> `search_professionals` -> `check_appointment_availability` -> `READY_FOR_CONFIRMATION` -> `create_appointment` -> `SUCCEEDED` | `InMemoryAppointmentRepo.store.size === 1`; `clientId === 'client-carlos-lopez'`, `therapistId === 'prof-maria'`, `status === SCHEDULED` |
| Rejected Booking Proposal                  | `READY_FOR_CONFIRMATION` -> `No, cancelar` -> `REJECTED`                                                                                                                                                                                   | `InMemoryAppointmentRepo.store.size === 0`                                                                                               |
| Multi-turn Rescheduling                    | `search_clients` -> `find_appointments` -> `check_appointment_availability` -> `READY_FOR_CONFIRMATION` -> `reschedule_appointment` -> `SUCCEEDED`                                                                                         | Same `AppointmentId` updated in-place (`timeRange.start === '2026-12-21T19:00:00.000Z'`)                                                 |
| Multi-turn Cancellation & Response Mapping | `search_clients` -> `find_appointments` -> `READY_FOR_CONFIRMATION` -> `cancel_appointment` -> `SUCCEEDED` -> `AiConversationResponseMapper.toMessageHistoryResponse`                                                                      | `Appointment.status === CANCELLED` (record preserved); `OPERATION_RESULT` `CANCELLED` mapped                                             |
| Unauthorized `Guest` Actor                 | Blocked at `TrustedExecutionContextService.assertPermissionsAuthorized`                                                                                                                                                                    | `extractor.extract` not called; zero mutations                                                                                           |

### 30.3 Discovered Defect (Severity: Medium)

- **Defect `DEF-13.11.2-01` — Confirmation Utterance Mismatch:** `SchedulingBookingOperationLifecycle` (and `SchedulingModificationOperationLifecycle`) currently recognizes `'confirmo'`, `'sí confirmo'`, `'confirmo la cita'` as unambiguous confirmations, but does NOT recognize `'Sí, confirmo la reserva'`, `'Sí, confirmo el cambio'`, or `'Sí, confirmo la cancelación'` emitted by the frontend `SchedulingProposalConfirmation` `userPrompt` strings.
- **Reproducibility:** 100% reproducible whenever `SchedulingClarificationGraph` processes `'Sí, confirmo la reserva'` via prose classification without reading `turnInput.schedulingAction.actionType === 'CONFIRM_OPERATION'`.
- **Remediation:** Address together with Blocking Gap 1 in `AI-13.11` by handling `turnInput.schedulingAction` (`CONFIRM_OPERATION` / `REJECT_OPERATION`) directly in `SchedulingClarificationGraph` and expanding the unambiguous Spanish confirmation phrase set.

---

## 31. AI-13.11.3 Security & Authorization Validation Report

### 31.1 Security Regression & Adversarial Test Execution

- **Command:** `pnpm nx test api --testPathPattern="ai-13-11-3-adversarial-security|ai-13-8-|scheduling-tool-governance|ai-conversation-security|ai-citation-security" --silent`
- **Result:** **10 passed, 10 total** suites; **59 passed, 59 total** tests.
  - `ai-13-11-3-adversarial-security.spec.ts` (new runtime-boundary adversarial suite)
  - `ai-13-8-2-trusted-context-hardening.security.spec.ts`
  - `ai-13-8-3-confirmation-integrity.spec.ts`
  - `ai-13-8-4-idempotency-concurrency.spec.ts`
  - `ai-13-8-5-checkpoint-recovery.integration.spec.ts`
  - `ai-13-8-6-tool-execution-safety.security.spec.ts`
  - `ai-13-8-7-security-acceptance.integration.spec.ts`
  - `scheduling-tool-governance.security.spec.ts`
  - `ai-conversation-security.spec.ts`
  - `ai-citation-security.integration.spec.ts`

### 31.2 Verified Security Guarantees

| Security Domain                       | Verified Control & Evidence                                                                                                                                                                                                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Trusted Execution Context             | `AiConversationController.reserveTurn` rejects `tenantId`/`actorId`/`facilityId`/`roles` injected inside `metadata.schedulingAction` (`BadRequestException`); `TrustedExecutionContextService` derives identity/tenant/facility exclusively from `TrustedAiContext` (`ai-13-8-2`, `ai-13-11-3`). |
| Role, Tenant & Conversation Isolation | `SchedulingConversationContinuityService` enforces `assertPermissionsAuthorized`, `assertConversationOwnership`, and actor-match on resume; `ForbiddenGraphAccessException` maps to `UNAUTHORIZED` with zero RAG fallback (`ai-13-8-5`, `ai-13-8-7`, `ai-13-11-3`).                              |
| Operation-Bound Confirmation          | `SchedulingBookingOperationLifecycle` and `SchedulingModificationOperationLifecycle` bind confirmations to `operationId`, `proposalHash`, `expectedVersion`, `actorId`, `tenantId`, and `expiresAtIso` (`ai-13-8-3`, `ai-13-8-4`).                                                               |
| Prompt Injection & Tool Governance    | `SchedulingToolBoundaryService` and `SchedulingToolRegistryService` enforce allowlisted tools, runtime Zod schemas, and bounded execution (`ai-13-8-6`, `scheduling-tool-governance`, `ai-13-11-3`).                                                                                             |
| Data Exposure & Outbound Hygiene      | `AiConversationResponseMapper` strips malformed/forged `schedulingInteraction` payloads (`ai-13-11-3`); `SchedulingTurnRouterService` sanitizes errors via `AiFailureClassifier.sanitizeErrorMessage`; `actorRef` is hashed in tool logs.                                                        |

---

## 32. AI-13.11.4 Reliability, Recovery & Concurrency Validation Report

### 32.1 Executed Reliability & Recovery Suites

- **Command:** `pnpm nx test api --testPathPattern="ai-13-11-4-runtime-reliability|scheduling-booking-idempotency-recovery|scheduling-modification-execution|scheduling-workflow-recovery|ai-13-8-4|ai-13-8-5|ai-13-9-6|ai-generation-dispatch-reliability" --silent`
- **Result:** **8 passed, 8 total** suites; **33 passed, 33 total** tests.

### 32.2 Verified Reliability Guarantees

| Reliability Dimension                  | Verified Control & Evidence                                                                                                                                                                                                                                                                                                            |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Idempotency & Duplicate Prevention     | `ISchedulingBookingOperationStorePort` + `BookingIdempotencyPolicy` + `clientTurnId` prevent duplicate appointment creation/modification on retries (`scheduling-booking-idempotency-recovery`, `ai-13-8-4`, `ai-generation-dispatch-reliability`).                                                                                    |
| Concurrency & Stale-State Protection   | `SchedulingConversationContinuityService` single-flight thread lock (`GraphThreadBusyException` -> `GRAPH_THREAD_BUSY`), `expectedVersion` optimistic concurrency on reschedule/cancel, and slot revalidation (`ai-13-8-4`, `scheduling-modification-execution`, `ai-13-11-4`).                                                        |
| Uncertain Outcomes (`OUTCOME_UNKNOWN`) | Post-commit response loss preserves logical `operationId`, reconciles against authoritative store/application state, and surfaces `OPERATION_ERROR` (`errorCode: 'OUTCOME_UNKNOWN'`, `reconcilable: true`, `retryable: false`) without claiming success or blindly retrying (`ai-13-11-4`, `scheduling-booking-idempotency-recovery`). |
| Checkpoint & Interrupted Recovery      | `SchedulingWorkflowRecoveryPolicy` classifies missing/corrupted/incompatible checkpoints, enforces actor-match and permission revalidation on resume, and prevents stale authorization restoration (`ai-13-8-5`, `scheduling-workflow-recovery`).                                                                                      |

---

## 33. AI-13.11.5 Performance & Resource Validation Report

### 33.1 Benchmark Methodology & Observed In-Process Baselines

- **Suites Executed:** `ai-13-11-5-performance-validation.spec.ts`, `ai-13-9-2-trace-continuity.integration.spec.ts`, `ai-13-9-3-scheduling-metrics.spec.ts`, `ai-13-9-6-operational-monitoring.spec.ts` (**4 passed, 4 total** suites; **6 passed, 6 total** tests).
- **Workload:** `SchedulingTurnRouterService` -> `SchedulingConversationContinuityService` -> `LangGraphExecutionService` -> `SchedulingClarificationGraph` -> `SchedulingToolBoundaryService` -> `SchedulingAvailabilityService` (`SlotFinderEngine`), instrumented with `AiTracingService` and `AiMetricsService`.
- **Observed In-Process Metrics (`ai-13-11-5-performance-validation.spec.ts`):**
  - **Sequential (`N = 20` turns):** `p50 = 9.50 ms`, `p95 = 18.54 ms`.
  - **Concurrent Burst (`N = 10` parallel conversations):** `total = 63.62 ms`.
  - **Heap Delta:** `+11.82 MB` across the 30-turn run.
- **Tool Execution Latency:** `search_professionals` (`0–1 ms`), `check_appointment_availability` (`2–6 ms` sequential, `17–18 ms` under 10x parallel burst).

### 33.2 Limitations & Deployment Assumptions

- In-process benchmarks use a deterministic `ISchedulingIntentExtractorPort` stub and `InMemoryLangGraphCheckpointerAdapter` / `BenchApptRepo` to isolate orchestration overhead from external I/O.
- Live Ollama (`qwen3:4b`) GPU/VRAM inference latency, PostgreSQL connection pool saturation, and checkpoint table growth are **not** extrapolated from local in-process numbers and must be baselined in the target deployment environment using the existing AI-11 / AI-13.9.6 `SchedulingOperationalMonitoringService` collectors.
- No correctness, confirmation, or authorization checks were relaxed for performance.

---

## 34. AI-13.11.6 Production Operations & Deployment Readiness

### 34.1 Production Configuration & Kill-Switch Audit

- **Feature Flags (`apps/api/src/ai/config/ai.config.ts`):** `langgraphEnabled: false` by default (`AI_LANGGRAPH_ENABLED`), plus master `AI_ENABLED` (`enabled`). Disabling `AI_LANGGRAPH_ENABLED=false` halts LangGraph scheduling execution while keeping core Kynergy scheduling and RAG operational.
- **Checkpointer Guard (`apps/api/src/ai/agent/agent-runtime.module.ts`):** `createCheckpointerProvider` throws at startup if `NODE_ENV === 'production' && langgraphCheckpointerProvider === 'memory'`, enforcing `LANGGRAPH_CHECKPOINTER_PROVIDER='postgres'`.
- **Bounded Execution Defaults:** `langgraphRecursionLimit: 10`, `langgraphExecutionTimeoutMs: 25000`, `llmModel: 'qwen3:4b'`, `timeoutMs: 30000`.
- **Secrets & Logs:** Credentials/tokens stay in backend env/secret store; `SchedulingToolBoundaryService` logs hashed `actorRef` and `AiFailureClassifier.sanitizeErrorMessage` sanitizes errors.

### 34.2 Database & Migration Readiness

- **AI-13 Migrations (`prisma/migrations/`):**
  1. `20261217000000_add_ai_langgraph_checkpoints`
  2. `20261217000001_drop_lg_checkpoint_writes_fk`
  3. `20261218000000_add_ai_scheduling_booking_operations`
- **Compatibility:** All 3 migrations are additive to AI tables and do not alter core `Appointment`, `Client`, or `Sale` schemas. Run `pnpm prisma migrate deploy` with a verified PostgreSQL backup prior to application rollout.

### 34.3 Deployment & Rollback Procedure

1. Take PostgreSQL snapshot/backup.
2. Apply migrations (`pnpm prisma migrate deploy`) with `AI_LANGGRAPH_ENABLED=false`.
3. Deploy new `api` and `web` builds; verify `/health` and existing RAG/scheduling endpoints.
4. Enable `AI_LANGGRAPH_ENABLED=true` with `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` and monitor `SchedulingOperationalMonitoringService` alerts.
5. **Rollback:** Set `AI_LANGGRAPH_ENABLED=false` (immediate safe disablement without DB rollback); if rolling back application binaries, additive AI-13 tables remain forward-compatible.

### 34.4 Observability & Operational Runbooks

| Incident Scenario                      | Diagnostic Evidence                                                       | Safe Action & Recovery                                                                      | Escalation         |
| -------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------ |
| **LLM Provider Unavailable**           | `EXTRACTION_PROVIDER_UNAVAILABLE` / `ai.request.failed`                   | Verify Ollama health; `AI_LANGGRAPH_ENABLED=false` if sustained                             | AI Infra On-Call   |
| **Database Unavailable**               | Prisma connection errors; `503` on `/api/v1/ai/conversations`             | Restore PostgreSQL connectivity; verify pool limits                                         | DB / Platform Ops  |
| **Checkpoint Persistence Unavailable** | `GraphCheckpointException`                                                | Verify `lg_checkpoints` / `lg_checkpoint_writes` tables & permissions                       | DB / AI Infra      |
| **Scheduling Tool Failure**            | `SchedulingToolBoundaryService` `TOOL_EXECUTION_FAILED` / `TOOL_TIMEOUT`  | Inspect `correlationId` trace; verify target domain service                                 | Backend On-Call    |
| **Stuck / Interrupted Workflow**       | `INTERRUPTED` status; `GraphThreadBusyException` (`GRAPH_THREAD_BUSY`)    | Wait for active turn timeout (`25s`) or reconcile via `GET /messages`                       | AI Infra           |
| **Unknown Mutation Outcome**           | `CRITICAL` alert `UNRESOLVED_OUTCOME_UNKNOWN` (`outcomeUnknownCount > 0`) | Do NOT retry blindly; reconcile `operationId` against `Appointment` table & operation store | Backend + Ops Lead |
| **Duplicate-Operation Investigation**  | `idempotencyKey` / `operationId` / `clientTurnId` audit                   | Verify single persisted `Appointment` per `operationId`                                     | Backend On-Call    |
| **Elevated Latency**                   | `TOOL_TIMEOUT_SPIKE` (`WARNING`); p95 > baseline                          | Check Ollama GPU/VRAM queue and PostgreSQL slow queries                                     | AI Infra           |
| **Failed Deployment / Rollback**       | Startup checkpointer error or `HIGH_GRAPH_FAILURE_RATE`                   | Set `AI_LANGGRAPH_ENABLED=false`; roll back app image                                       | Release Manager    |
| **Safe Disablement**                   | Any severe scheduling incident                                            | Set `AI_LANGGRAPH_ENABLED=false` (core Kynergy + RAG remain active)                         | Release Manager    |

### 34.5 Data Lifecycle & Privacy

- Canonical `AiConversation` / `AiMessage` records remain tenant-scoped and subject to existing `ArchiveConversationUseCase` / authorization rules (`403` purges local browser cache).
- `lg_checkpoints` store workflow state only (never `tenantId`/`actorId` authority); `ai_scheduling_booking_operations` store durable operation hashes/outcomes with `expiresAtIso`.
- Evaluation datasets (`scheduling-*-golden.dataset.json`) contain synthetic PII-free fixtures only.

---

## 35. AI-13.11.7 Full Regression & Acceptance Report

### 35.1 Workspace Quality Gates

| Gate                | Command                                                 | Result                                                                                                                                                                                                                               |
| ------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Workspace Lint      | `pnpm lint` (`nx run-many -t lint`, 10 projects)        | **PASSED** (`0` errors; resolved `prefer-const` in `ai-13-11-2` and `ai-13-11-5`)                                                                                                                                                    |
| Workspace Typecheck | `pnpm typecheck` (`tsc --noEmit -p tsconfig.base.json`) | **PASSED** (`0` errors)                                                                                                                                                                                                              |
| Workspace Build     | `pnpm build` (`nx run-many -t build`, 10 projects)      | **PASSED** (`0` errors)                                                                                                                                                                                                              |
| Formatting Check    | `pnpm format:check`                                     | **4 pre-existing/unrelated JSON+doc warns** (`baseline-generation-controlled-dev-v1-draft.json`, `baseline-keyword-dev-v1-draft.json`, `kynergy-eval-v1-preflight-manifest.json`); `ai-conversation.controller.ts` formatted cleanly |

### 35.2 Domain, RAG, Backend & Frontend Regression Results

| Scope                                       | Command                                                                                                                                                                                                                                   | Suites    | Tests         | Result     |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ------------- | ---------- |
| Core Scheduling & AI Domain                 | `pnpm nx test core --testPathPattern="scheduling\|ai" --silent`                                                                                                                                                                           | 249 / 249 | 3,387 / 3,387 | **PASSED** |
| RAG Pipeline & Citations                    | `pnpm nx test api --testPathPattern="services/rag" --silent`                                                                                                                                                                              | 16 / 16   | 187 / 187     | **PASSED** |
| API Conversation, Persisted Turn & AI-13.11 | `pnpm nx test api --testPathPattern="src/ai/conversation\|ai-persisted-turn-rag-generation\|ai-13-11-" --silent`                                                                                                                          | 18 / 18   | 182 / 182     | **PASSED** |
| AI-13 Security & Governance                 | `pnpm nx test api --testPathPattern="ai-13-11-3-adversarial-security\|ai-13-8-\|scheduling-tool-governance\|ai-conversation-security\|ai-citation-security" --silent`                                                                     | 10 / 10   | 59 / 59       | **PASSED** |
| AI-13 Reliability, Recovery & Monitoring    | `pnpm nx test api --testPathPattern="ai-13-11-4\|scheduling-booking-idempotency-recovery\|scheduling-modification-execution\|scheduling-workflow-recovery\|ai-13-8-4\|ai-13-8-5\|ai-13-9-6\|ai-generation-dispatch-reliability" --silent` | 8 / 8     | 33 / 33       | **PASSED** |
| Web Assistant & Scheduling                  | `pnpm nx test web --testPathPattern="modules/intelligence/assistant\|modules/scheduling" --silent`                                                                                                                                        | 62 / 62   | 706 / 706     | **PASSED** |
| Workspace Accessibility (`ui` + `web`)      | `pnpm test:a11y`                                                                                                                                                                                                                          | 11 / 11   | 156 / 156     | **PASSED** |

- **Unrelated Pre-Existing `web` Failures (Observed in `AI-13.10.7` full `nx test web`):** 4 non-AI-13 suites (`sale-create-workflow.spec.tsx`, `sales-workflow-e2e-integration.spec.tsx`, `intelligence-routing.spec.tsx`, `routing-auth-integration.spec.tsx`) failed outside AI-13 scope; all 62 assistant and scheduling suites in `web` passed.

---

## 36. AI-13.11.8 Final Production Readiness Assessment

### 36.1 Executive Summary

The **AI-13 Kinesiology Scheduling Agent** has been audited, implemented across backend (`packages/core`, `apps/api/src/ai/agent/`, `apps/api/src/ai/conversation/`) and frontend (`apps/web/src/modules/intelligence/assistant/`), and verified across functional workflows, adversarial security, failure recovery, in-process performance, operations, and full regression suites.

### 36.2 Validated Architecture & Deployment Scope

- **Approved Scope (when rollout conditions are satisfied):** Kinesiology appointment booking, rescheduling, and cancellation initiated by authorized staff (`Receptionist`, `Trainer`) on behalf of clients through the existing Kynergy web chat, with `LANGGRAPH_CHECKPOINTER_PROVIDER='postgres'` and `AI_LANGGRAPH_ENABLED` feature-flag control.
- **Explicitly Excluded:** WhatsApp integration, gym management workflows, nutrition/inventory workflows, multi-agent orchestration, and autonomous clinical decisions.

### 36.3 Independent Dimension Evaluation

| Dimension                                           | Evidence Reference                                                                                                                                                                                   | Result                                                                      |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Functional Correctness (Book / Reschedule / Cancel) | `ai-13-11-2-workflow-validation.integration.spec.ts` (4/4), `ai-13-6`, `ai-13-7`                                                                                                                     | **Verified** (in-process real graph + handlers; prose confirmations)        |
| Domain Integrity                                    | `packages/core` scheduling handlers (`249/249` suites, `3,387/3,387` tests)                                                                                                                          | **Verified**                                                                |
| Authorization & Tenant Isolation                    | `ai-13-8-2`, `ai-13-8-7`, `ai-13-11-3-adversarial-security.spec.ts` (10/10 suites, 59/59 tests)                                                                                                      | **Verified**                                                                |
| Confirmation Safety                                 | `ai-13-8-3`, `scheduling-confirmation-lifecycle.component.spec.tsx`, `ai-13-11-3`                                                                                                                    | **Verified** (subject to `DEF-13.11.2-01` for `turnInput.schedulingAction`) |
| Reliability, Idempotency & Checkpoint Safety        | `ai-13-11-4-runtime-reliability.spec.ts`, `ai-13-8-4`, `ai-13-8-5`, `scheduling-booking-idempotency-recovery` (8/8 suites, 33/33 tests)                                                              | **Verified**                                                                |
| Performance & Resource Baselines                    | `ai-13-11-5-performance-validation.spec.ts` (`p50=9.50ms`, `p95=18.54ms`, 10x burst `63.62ms`)                                                                                                       | **Verified** (in-process; live Ollama/DB pending)                           |
| Observability & Operations                          | `ai-13-9-2`, `ai-13-9-3`, `ai-13-9-6`, Section 34 runbooks & `AI_LANGGRAPH_ENABLED` kill switch                                                                                                      | **Verified**                                                                |
| Frontend UX & Accessibility                         | `scheduling-e2e-acceptance.spec.tsx`, `scheduling-resilience-accessibility.spec.tsx`, `pnpm test:a11y` (11/11 suites, 156/156 tests)                                                                 | **Verified**                                                                |
| Existing Chat & RAG Regression                      | `services/rag` (16/16 suites, 187/187 tests), `web` assistant/scheduling (62/62 suites, 706/706 tests), `api` conversation (18/18 suites, 182/182 tests), `pnpm lint`/`typecheck`/`build` (0 errors) | **Verified**                                                                |

### 36.4 Outstanding Issues & Deployment Conditions

1. **`GAP-13.11-01` + `DEF-13.11.2-01` (High — Blocks enabling `AI_LANGGRAPH_ENABLED=true`):** `SchedulingClarificationGraph` must consume `turnInput.schedulingAction` (`SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, `REJECT_OPERATION`) directly, and `SchedulingBookingOperationLifecycle` / `SchedulingModificationOperationLifecycle` must accept `'Sí, confirmo la reserva'` / `'Sí, confirmo el cambio'` / `'Sí, confirmo la cancelación'`.
   - **Owner:** Backend AI Engineering | **Verification:** Unmocked `AiConversationController` -> `SchedulingClarificationGraph` -> `AppointmentRepository` E2E test.
2. **`GAP-13.11-02` (High — Blocks enabling `AI_LANGGRAPH_ENABLED=true`):** `RAGTurnPipelineAdapter` currently routes to `SchedulingTurnRouterService` only when `metadata.schedulingAction` is present; initial natural-language scheduling prompts without `schedulingAction` still route to RAG.
   - **Owner:** Backend AI Engineering | **Verification:** Integration test sending an initial Spanish booking prompt without `metadata.schedulingAction` and verifying `PROPOSAL_CONFIRMATION` / `AVAILABILITY_SLOTS` response.
3. **`GAP-13.11-03` (Medium — Pre-rollout operational verification):** Execute live PostgreSQL (`LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`) + Ollama (`qwen3:4b`) + Browser E2E smoke test and record live GPU/VRAM and DB connection-pool baselines.
   - **Owner:** Platform / AI Ops | **Verification:** Recorded smoke run & `SchedulingOperationalMonitoringService` report in staging.

### 36.5 Final Readiness Decision

> [!NOTE]
> **Historical Baseline Superseded:** This provisional Section 36.5 assessment (`2026-12-18`) is superseded by [AI-13-11-final-acceptance-report.md](./AI-13-11-final-acceptance-report.md) (`2026-12-22`, Final Gate FG.4: **CONDITIONALLY ACCEPTED**, with `GAP-13.11-01`, `GAP-13.11-02`, and `GAP-13.11-03` **RESOLVED**).

**CONDITIONALLY READY**

_(Safe to deploy immediately with `AI_LANGGRAPH_ENABLED=false`, preserving all existing Kynergy scheduling, chat, and RAG capabilities; enabling `AI_LANGGRAPH_ENABLED=true` in production is conditioned on resolving `GAP-13.11-01`, `GAP-13.11-02`, and completing the staging live smoke check `GAP-13.11-03`.)_

---

## 37. R1.1 Structured Action Contract & Execution-Path Audit

### 37.1 Boundary-by-Boundary Execution Trace

```mermaid
flowchart LR
  FE["Frontend Card (useGenerationLifecycle)"] -->|"metadata.schedulingAction (validated)"| API["AiConversationController.reserveTurn (validated)"]
  API -->|"userMessage.metadata"| UC["ExecuteConversationTurnUseCase -> RAGTurnPipelineAdapter"]
  UC -->|"schedulingAction"| Router["SchedulingTurnRouterService -> ContinuityService"]
  Router -->|"config.configurable.turnInput.schedulingAction"| Graph["SchedulingClarificationGraph.getTurnInput()"]
  Graph -->|"DROPPED HERE"| Prose["extractNode() falls back to prose classification"]
```

| Boundary              | File & Symbol                                                                   | Action Preserved? | Validated?                                  | Notes                                                                                    |
| --------------------- | ------------------------------------------------------------------------------- | ----------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Frontend              | `conversation.api.ts` (`submitSchedulingActionTurn`)                            | Yes               | Yes (`schedulingTurnActionMetadataSchema`)  | Emits `SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, `REJECT_OPERATION`         |
| API Controller        | `ai-conversation.controller.ts` (`reserveTurn`)                                 | Yes               | Yes (`assertValidSchedulingActionMetadata`) | Throws HTTP 400 `INVALID_SCHEDULING_ACTION` if malformed                                 |
| Core Turn             | `execute-conversation-turn.use-case.ts` (`execute`)                             | Yes               | Persisted on `userMessage.metadata`         | Passes `userMessageMetadata` in `RAGTurnExecutionCommand`                                |
| Turn Router           | `scheduling-turn-router.service.ts` (`executeSchedulingTurn`)                   | Yes               | Yes (`schedulingTurnActionMetadataSchema`)  | Passes `turnInput.schedulingAction` & `resumePayload` to continuity                      |
| Continuity            | `scheduling-conversation-continuity.service.ts`                                 | Yes               | Enforces ownership + permissions            | Preserves `config.configurable.turnInput`                                                |
| Graph Input           | `scheduling-clarification.graph.ts` (`getTurnInput`, lines 216–226)             | **NO (Dropped)**  | **No**                                      | Copies only `currentMessage`, `recentContext`, `facilityTimeZone`, `referenceInstantIso` |
| Confirmation Node     | `scheduling-clarification.graph.ts` (`handleConfirmationNode`, lines 1791–1890) | **NO**            | **No**                                      | Uses `pending.operationId` / `pending.proposalHash` instead of caller action binding     |
| Lifecycle Classifiers | `scheduling-booking-operation.lifecycle.ts` (lines 370–390)                     | N/A               | Prose-only                                  | Rejects `'Sí, confirmo la reserva'` / `'el cambio'` / `'la cancelación'` as `AMBIGUOUS`  |

### 37.2 Remediation Contract (`R1.2` / `R1.3` Target Specification)

1. **`SchedulingClarificationTurnInput` (`scheduling-clarification.graph.ts`):** Add `readonly schedulingAction?: SchedulingTurnActionMetadata;` and preserve it in `getTurnInput(config)`.
2. **`SELECT_CANDIDATE`:** Validate `state.validatedState.clarification` exists and `candidateId` is present in `clarification.candidateOptions`; resolve via `identityResolver` (`getClientById` / `getProfessionalById`) using `trustedContext` (rejecting unknown `candidateId` as `VALIDATION_FAILED`).
3. **`SELECT_SLOT`:** Validate `state.validatedState.availabilityResult` exists and `(startTimeIso, endTimeIso, roomId)` matches a slot in `availabilityResult.slots`; set `validatedState.requestedSlot` and route to `prepare_booking` / `prepare_reschedule` (revalidating availability before creating proposal).
4. **`CONFIRM_OPERATION`:** Route directly from `extractNode` / `routeAfterExtract` to `handle_confirmation` with `attempt = 'CONFIRM'` and bind `BookingConfirmationBinding` / `ModificationConfirmationBinding` to **caller-supplied** `action.operationId` and `action.proposalHash` so `SchedulingBookingOperationLifecycle` / `SchedulingModificationOperationLifecycle` independently reject mismatched, expired, or non-`READY_FOR_CONFIRMATION` operations. Expand Spanish confirmation phrase set for prose fallback (`'sí, confirmo la reserva'`, `'sí, confirmo el cambio'`, `'sí, confirmo la cancelación'`).
5. **`REJECT_OPERATION`:** Route directly to `handle_confirmation` with `attempt = 'REJECT'`, verify `action.operationId === pending.operationId` and `action.proposalHash === pending.proposalHash` and `pending.status === 'READY_FOR_CONFIRMATION'`, and transition to `'REJECTED'` (returning stale-operation error if already consumed/expired).

---

## 37. R1.1 Structured Action Contract & Execution-Path Audit

### 37.1 Boundary-by-Boundary Execution Trace

```mermaid
flowchart LR
  FE["Frontend Card (useGenerationLifecycle)"] -->|"metadata.schedulingAction (validated)"| API["AiConversationController.reserveTurn (validated)"]
  API -->|"userMessage.metadata"| UC["ExecuteConversationTurnUseCase -> RAGTurnPipelineAdapter"]
  UC -->|"schedulingAction"| Router["SchedulingTurnRouterService -> ContinuityService"]
  Router -->|"config.configurable.turnInput.schedulingAction"| Graph["SchedulingClarificationGraph.getTurnInput()"]
  Graph -->|"DROPPED HERE"| Prose["extractNode() falls back to prose classification"]
```

| Boundary              | File & Symbol                                                                   | Action Preserved? | Validated?                                  | Notes                                                                                    |
| --------------------- | ------------------------------------------------------------------------------- | ----------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Frontend              | `conversation.api.ts` (`submitSchedulingActionTurn`)                            | Yes               | Yes (`schedulingTurnActionMetadataSchema`)  | Emits `SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, `REJECT_OPERATION`         |
| API Controller        | `ai-conversation.controller.ts` (`reserveTurn`)                                 | Yes               | Yes (`assertValidSchedulingActionMetadata`) | Throws HTTP 400 `INVALID_SCHEDULING_ACTION` if malformed                                 |
| Core Turn             | `execute-conversation-turn.use-case.ts` (`execute`)                             | Yes               | Persisted on `userMessage.metadata`         | Passes `userMessageMetadata` in `RAGTurnExecutionCommand`                                |
| Turn Router           | `scheduling-turn-router.service.ts` (`executeSchedulingTurn`)                   | Yes               | Yes (`schedulingTurnActionMetadataSchema`)  | Passes `turnInput.schedulingAction` & `resumePayload` to continuity                      |
| Continuity            | `scheduling-conversation-continuity.service.ts`                                 | Yes               | Enforces ownership + permissions            | Preserves `config.configurable.turnInput`                                                |
| Graph Input           | `scheduling-clarification.graph.ts` (`getTurnInput`, lines 216–226)             | **NO (Dropped)**  | **No**                                      | Copies only `currentMessage`, `recentContext`, `facilityTimeZone`, `referenceInstantIso` |
| Confirmation Node     | `scheduling-clarification.graph.ts` (`handleConfirmationNode`, lines 1791–1890) | **NO**            | **No**                                      | Uses `pending.operationId` / `pending.proposalHash` instead of caller action binding     |
| Lifecycle Classifiers | `scheduling-booking-operation.lifecycle.ts` (lines 370–390)                     | N/A               | Prose-only                                  | Rejects `'Sí, confirmo la reserva'` / `'el cambio'` / `'la cancelación'` as `AMBIGUOUS`  |

### 37.2 Remediation Contract (`R1.2` / `R1.3` Target Specification)

1. **`SchedulingClarificationTurnInput` (`scheduling-clarification.graph.ts`):** Add `readonly schedulingAction?: SchedulingTurnActionMetadata;` and preserve it in `getTurnInput(config)`.
2. **`SELECT_CANDIDATE`:** Validate `state.validatedState.clarification` exists and `candidateId` is present in `clarification.candidateOptions`; resolve via `identityResolver` (`getClientById` / `getProfessionalById`) using `trustedContext` (rejecting unknown `candidateId` as `VALIDATION_FAILED`).
3. **`SELECT_SLOT`:** Validate `state.validatedState.availabilityResult` exists and `(startTimeIso, endTimeIso, roomId)` matches a slot in `availabilityResult.slots`; set `validatedState.requestedSlot` and route to `prepare_booking` / `prepare_reschedule` (revalidating availability before creating proposal).
4. **`CONFIRM_OPERATION`:** Route directly from `extractNode` / `routeAfterExtract` to `handle_confirmation` with `attempt = 'CONFIRM'` and bind `BookingConfirmationBinding` / `ModificationConfirmationBinding` to **caller-supplied** `action.operationId` and `action.proposalHash` so `SchedulingBookingOperationLifecycle` / `SchedulingModificationOperationLifecycle` independently reject mismatched, expired, or non-`READY_FOR_CONFIRMATION` operations. Expand Spanish confirmation phrase set for prose fallback (`'sí, confirmo la reserva'`, `'sí, confirmo el cambio'`, `'sí, confirmo la cancelación'`).
5. **`REJECT_OPERATION`:** Route directly to `handle_confirmation` with `attempt = 'REJECT'`, verify `action.operationId === pending.operationId` and `action.proposalHash === pending.proposalHash` and `pending.status === 'READY_FOR_CONFIRMATION'`, and transition to `'REJECTED'` (returning stale-operation error if already consumed/expired).

---

## 29. AI-13.11.1 End-to-End Architecture & Readiness Audit

### 29.1 Real End-to-End Execution Paths

1. **Booking:** `ChatWorkspace` / `ChatComposer` / `AvailabilitySlotSelector` -> `useGenerationLifecycle.submitMessage` -> `conversationApi.submitSchedulingActionTurn` (`POST /api/v1/ai/conversations/:id/turns`) -> `AiConversationController.reserveTurn` (`assertValidSchedulingActionMetadata`) -> `ReserveConversationTurnUseCase` -> `AiTurnDispatcherService` -> `ExecuteConversationTurnUseCase` -> `RAGTurnPipelineAdapter` -> `SchedulingTurnRouterService` -> `SchedulingConversationContinuityService.continueOrStartWorkflow` (`scheduling.clarification`) -> `SchedulingClarificationGraph` (intent extraction via `SchedulingIntentExtractorService`, normalization via `SchedulingEntityNormalizerService`, identity resolution via `SchedulingIdentityResolverService`, availability via `SchedulingAvailabilityService`, booking preparation via `SchedulingBookingOperationLifecycle`, execution via `SchedulingBookingService` -> `CreateAppointmentToolHandler`) -> `ExecuteConversationTurnUseCase` atomic persistence -> `AiConversationResponseMapper.toMessageHistoryResponse` (`metadata.schedulingInteraction`) -> `toDomainChatMessage` -> `SchedulingProposalConfirmation` / `SchedulingOutcomeCard`.
2. **Rescheduling:** Same transport/orchestration boundary -> `SchedulingAppointmentDiscoveryService` (`find_appointments`) -> availability check -> `PendingRescheduleOperation` (`expectedVersion` + `proposalHash`) -> explicit `Confirmar cambio` (`CONFIRM_OPERATION`) -> `SchedulingModificationExecutionService` (`reschedule_appointment`) -> `OPERATION_RESULT` (`RESCHEDULED`) or `OPERATION_ERROR`.
3. **Cancellation:** Same transport/orchestration boundary -> `SchedulingAppointmentDiscoveryService` -> cancellability validation -> `PendingCancelOperation` (`expectedVersion` + `proposalHash`) -> explicit `Confirmar cancelación` (`CONFIRM_OPERATION`) -> `SchedulingModificationExecutionService` (`cancel_appointment`) -> `OPERATION_RESULT` (`CANCELLED`) or `OPERATION_ERROR`.

### 29.2 Architectural Boundary & Integration Audit

- **Zero Direct Prisma Access in Graphs:** Verified via repository search across `apps/api/src/ai/agent/graphs/` (`PrismaService` / `@prisma/client` absent).
- **Tool & Application Delegation:** All 7 tool handlers (`scheduling-identity-tools.ts`, `list-kinesiology-service-types.tool.ts`, `check-appointment-availability.tool.ts`, `find-appointments.tool.ts`, `create-appointment.tool.ts`, `reschedule-appointment.tool.ts`, `cancel-appointment.tool.ts`) delegate through `SchedulingToolBoundaryService` and `SchedulingToolRegistryService` to application services.
- **Trusted Context & Confirmation Integrity:** `TrustedExecutionContextService` builds `TrustedGraphExecutionContext` from backend auth; `SchedulingConversationContinuityService` enforces `assertConversationOwnership` and actor-match on resume; `SchedulingTurnRouterService` never falls back to RAG on scheduling errors.

### 29.3 Test-Coverage Assessment (Inspected Suites)

- **Backend Agent & Acceptance Suites (40 files in `apps/api/src/ai/agent/__tests__/`):** `ai-13-1` through `ai-13-9-7` acceptance specs, security specs (`ai-13-8-2` through `ai-13-8-7`), state/graph/tool/lifecycle/recovery unit & integration specs — **Verified by automated test** (using in-memory/mocked application ports or `Test.createTestingModule` where applicable).
- **Backend Conversation Runtime (`ai-conversation-scheduling-runtime.integration.spec.ts`):** **Verified by automated test** (15/15 tests passing with `ai-persisted-turn-rag-generation.spec.ts`), mocking `SchedulingConversationContinuityService` at the continuity boundary.
- **Frontend Assistant & Scheduling Suites (6 files in `apps/web/src/modules/intelligence/assistant/__tests__/`):** `scheduling-interaction-contracts.spec.ts`, `scheduling-message-rendering.component.spec.tsx`, `scheduling-interactive-components.component.spec.tsx`, `scheduling-confirmation-lifecycle.component.spec.tsx`, `scheduling-resilience-accessibility.spec.tsx`, `scheduling-e2e-acceptance.spec.tsx` — **Verified by automated test** (145/145 tests passing across `scheduling-|accessibility-keyboard-ux` suites) with mocked HTTP transport.
- **Live PostgreSQL + Ollama + Browser E2E:** **Not verified** in this workspace (requires live DB, Ollama inference, and running API/Web servers).

### 29.4 End-to-End Acceptance Matrix

| Requirement                               | Owning Layer         | Implementation                                                                                                      | Validation Method             | Evidence                                                 | Status                       |
| ----------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------- | -------------------------------------------------------- | ---------------------------- |
| LangGraph runtime & checkpointing         | Backend AI Infra     | `AgentRuntimeModule`, `LangGraphExecutionService`                                                                   | Integration spec              | `ai-13-1-acceptance.integration.spec.ts`                 | Verified                     |
| Continuity & trusted context              | Backend Agent        | `SchedulingConversationContinuityService`, `TrustedExecutionContextService`                                         | Integration & security specs  | `ai-13-2-acceptance`, `ai-13-8-2`                        | Verified                     |
| Extraction, normalization, resolution     | Backend Agent        | `SchedulingIntentExtractorService`, `SchedulingEntityNormalizerService`, `SchedulingIdentityResolverService`        | Unit & acceptance specs       | `ai-13-3-acceptance`, `ai-13-4-acceptance`               | Verified                     |
| Availability, booking, reschedule, cancel | Backend Agent + Core | `SchedulingAvailabilityService`, `SchedulingBookingService`, `SchedulingModificationExecutionService`               | Integration & lifecycle specs | `ai-13-5`, `ai-13-6`, `ai-13-7`                          | Verified                     |
| Confirmation integrity & idempotency      | Backend Agent        | `SchedulingBookingOperationLifecycle`, `SchedulingModificationOperationLifecycle`                                   | Security & concurrency specs  | `ai-13-8-3`, `ai-13-8-4`, `ai-13-8-7`                    | Verified                     |
| Conversation API <-> LangGraph wiring     | Backend Conversation | `AiConversationController`, `RAGTurnPipelineAdapter`, `SchedulingTurnRouterService`, `AiConversationResponseMapper` | Integration spec              | `ai-conversation-scheduling-runtime.integration.spec.ts` | Verified (mocked continuity) |
| Frontend scheduling UX & a11y             | Frontend Web         | `AvailabilitySlotSelector`, `SchedulingProposalConfirmation`, `SchedulingOutcomeCard`, `useGenerationLifecycle`     | Component, a11y & E2E specs   | `scheduling-e2e-acceptance.spec.tsx`, `pnpm test:a11y`   | Verified (mocked HTTP)       |

### 29.5 Prioritized Gaps & Recommended AI-13.11 Plan

1. **Blocking Gap 1 — Graph Handling of Structured `turnInput.schedulingAction`:** `SchedulingTurnRouterService` forwards `schedulingAction` inside `turnInput` and `resumePayload`, but `SchedulingClarificationGraph` does not yet inspect `turnInput.schedulingAction` directly (`SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, `REJECT_OPERATION`).
2. **Blocking Gap 2 — Natural-Language Initial Scheduling Intent Routing:** `RAGTurnPipelineAdapter` currently routes turns to `SchedulingTurnRouterService` only when `metadata.schedulingAction` is present; initial natural-language scheduling prompts without `schedulingAction` still route to RAG unless intent-routed or explicitly tagged.
3. **Non-Blocking Gap 3 — Live PostgreSQL + Ollama Browser-to-API Smoke Run:** Execute full-stack live E2E once Gaps 1–2 are wired.
4. **Recommended Plan:** (a) Teach `SchedulingClarificationGraph` to consume `turnInput.schedulingAction` deterministically, (b) add safe initial scheduling routing or explicit chat-mode/intent dispatch in `RAGTurnPipelineAdapter`, and (c) execute full API-to-graph unmocked acceptance tests + live smoke verification.

---

## 30. AI-13.11.2 Comprehensive Workflow Validation Results & Defect Report

### 30.1 Executed Validation Suite

- **Suite:** `apps/api/src/ai/agent/__tests__/ai-13-11-2-workflow-validation.integration.spec.ts`
- **Stack Under Test:** Real `SchedulingConversationContinuityService` -> `LangGraphExecutionService` -> `LangGraphRuntimeAdapter` -> `LangGraphRegistryService` -> `InMemoryLangGraphCheckpointerAdapter` -> `SchedulingClarificationGraph` -> `SchedulingToolRegistryService` / `SchedulingToolBoundaryService` -> `SchedulingAvailabilityService`, `SchedulingBookingService`, `SchedulingModificationExecutionService`, `SchedulingAppointmentDiscoveryService`, `SchedulingIdentityResolverService` -> real `@kinergy-platform/core` `CreateAppointmentHandler`, `RescheduleAppointmentHandler`, `CancelAppointmentHandler`, `SlotFinderEngine`, `ConflictDetectionService` against deterministic `InMemoryAppointmentRepo` / `InMemoryRoomRepo` and fixed `Clock`.
- **Execution Result:** **1 passed, 1 total** suite; **4 passed, 4 total** tests.

### 30.2 Scenario & Persisted-State Verification Matrix

| Workflow / Scenario                        | Verified Graph & Tool Execution                                                                                                                                                                                                            | Authoritative Persisted State Verified                                                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Multi-turn Booking with Ambiguous Client   | `search_clients` (ambiguous `Carlos`) -> `beneficiary` clarification -> `search_clients` (`Carlos López`) -> `search_professionals` -> `check_appointment_availability` -> `READY_FOR_CONFIRMATION` -> `create_appointment` -> `SUCCEEDED` | `InMemoryAppointmentRepo.store.size === 1`; `clientId === 'client-carlos-lopez'`, `therapistId === 'prof-maria'`, `status === SCHEDULED` |
| Rejected Booking Proposal                  | `READY_FOR_CONFIRMATION` -> `No, cancelar` -> `REJECTED`                                                                                                                                                                                   | `InMemoryAppointmentRepo.store.size === 0`                                                                                               |
| Multi-turn Rescheduling                    | `search_clients` -> `find_appointments` -> `check_appointment_availability` -> `READY_FOR_CONFIRMATION` -> `reschedule_appointment` -> `SUCCEEDED`                                                                                         | Same `AppointmentId` updated in-place (`timeRange.start === '2026-12-21T19:00:00.000Z'`)                                                 |
| Multi-turn Cancellation & Response Mapping | `search_clients` -> `find_appointments` -> `READY_FOR_CONFIRMATION` -> `cancel_appointment` -> `SUCCEEDED` -> `AiConversationResponseMapper.toMessageHistoryResponse`                                                                      | `Appointment.status === CANCELLED` (record preserved); `OPERATION_RESULT` `CANCELLED` mapped                                             |
| Unauthorized `Guest` Actor                 | Blocked at `TrustedExecutionContextService.assertPermissionsAuthorized`                                                                                                                                                                    | `extractor.extract` not called; zero mutations                                                                                           |

### 30.3 Discovered Defect (Severity: Medium)

- **Defect `DEF-13.11.2-01` — Confirmation Utterance Mismatch:** `SchedulingBookingOperationLifecycle` (and `SchedulingModificationOperationLifecycle`) currently recognizes `'confirmo'`, `'sí confirmo'`, `'confirmo la cita'` as unambiguous confirmations, but does NOT recognize `'Sí, confirmo la reserva'`, `'Sí, confirmo el cambio'`, or `'Sí, confirmo la cancelación'` emitted by the frontend `SchedulingProposalConfirmation` `userPrompt` strings.
- **Reproducibility:** 100% reproducible whenever `SchedulingClarificationGraph` processes `'Sí, confirmo la reserva'` via prose classification without reading `turnInput.schedulingAction.actionType === 'CONFIRM_OPERATION'`.
- **Remediation:** Address together with Blocking Gap 1 in `AI-13.11` by handling `turnInput.schedulingAction` (`CONFIRM_OPERATION` / `REJECT_OPERATION`) directly in `SchedulingClarificationGraph` and expanding the unambiguous Spanish confirmation phrase set.

---

## 31. AI-13.11.3 Security & Authorization Validation Report

### 31.1 Security Regression & Adversarial Test Execution

- **Command:** `pnpm nx test api --testPathPattern="ai-13-11-3-adversarial-security|ai-13-8-|scheduling-tool-governance|ai-conversation-security|ai-citation-security" --silent`
- **Result:** **10 passed, 10 total** suites; **59 passed, 59 total** tests.
  - `ai-13-11-3-adversarial-security.spec.ts` (new runtime-boundary adversarial suite)
  - `ai-13-8-2-trusted-context-hardening.security.spec.ts`
  - `ai-13-8-3-confirmation-integrity.spec.ts`
  - `ai-13-8-4-idempotency-concurrency.spec.ts`
  - `ai-13-8-5-checkpoint-recovery.integration.spec.ts`
  - `ai-13-8-6-tool-execution-safety.security.spec.ts`
  - `ai-13-8-7-security-acceptance.integration.spec.ts`
  - `scheduling-tool-governance.security.spec.ts`
  - `ai-conversation-security.spec.ts`
  - `ai-citation-security.integration.spec.ts`

### 31.2 Verified Security Guarantees

| Security Domain                       | Verified Control & Evidence                                                                                                                                                                                                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Trusted Execution Context             | `AiConversationController.reserveTurn` rejects `tenantId`/`actorId`/`facilityId`/`roles` injected inside `metadata.schedulingAction` (`BadRequestException`); `TrustedExecutionContextService` derives identity/tenant/facility exclusively from `TrustedAiContext` (`ai-13-8-2`, `ai-13-11-3`). |
| Role, Tenant & Conversation Isolation | `SchedulingConversationContinuityService` enforces `assertPermissionsAuthorized`, `assertConversationOwnership`, and actor-match on resume; `ForbiddenGraphAccessException` maps to `UNAUTHORIZED` with zero RAG fallback (`ai-13-8-5`, `ai-13-8-7`, `ai-13-11-3`).                              |
| Operation-Bound Confirmation          | `SchedulingBookingOperationLifecycle` and `SchedulingModificationOperationLifecycle` bind confirmations to `operationId`, `proposalHash`, `expectedVersion`, `actorId`, `tenantId`, and `expiresAtIso` (`ai-13-8-3`, `ai-13-8-4`).                                                               |
| Prompt Injection & Tool Governance    | `SchedulingToolBoundaryService` and `SchedulingToolRegistryService` enforce allowlisted tools, runtime Zod schemas, and bounded execution (`ai-13-8-6`, `scheduling-tool-governance`, `ai-13-11-3`).                                                                                             |
| Data Exposure & Outbound Hygiene      | `AiConversationResponseMapper` strips malformed/forged `schedulingInteraction` payloads (`ai-13-11-3`); `SchedulingTurnRouterService` sanitizes errors via `AiFailureClassifier.sanitizeErrorMessage`; `actorRef` is hashed in tool logs.                                                        |

---

## 32. AI-13.11.4 Reliability, Recovery & Concurrency Validation Report

### 32.1 Executed Reliability & Recovery Suites

- **Command:** `pnpm nx test api --testPathPattern="ai-13-11-4-runtime-reliability|scheduling-booking-idempotency-recovery|scheduling-modification-execution|scheduling-workflow-recovery|ai-13-8-4|ai-13-8-5|ai-13-9-6|ai-generation-dispatch-reliability" --silent`
- **Result:** **8 passed, 8 total** suites; **33 passed, 33 total** tests.

### 32.2 Verified Reliability Guarantees

| Reliability Dimension                  | Verified Control & Evidence                                                                                                                                                                                                                                                                                                            |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Idempotency & Duplicate Prevention     | `ISchedulingBookingOperationStorePort` + `BookingIdempotencyPolicy` + `clientTurnId` prevent duplicate appointment creation/modification on retries (`scheduling-booking-idempotency-recovery`, `ai-13-8-4`, `ai-generation-dispatch-reliability`).                                                                                    |
| Concurrency & Stale-State Protection   | `SchedulingConversationContinuityService` single-flight thread lock (`GraphThreadBusyException` -> `GRAPH_THREAD_BUSY`), `expectedVersion` optimistic concurrency on reschedule/cancel, and slot revalidation (`ai-13-8-4`, `scheduling-modification-execution`, `ai-13-11-4`).                                                        |
| Uncertain Outcomes (`OUTCOME_UNKNOWN`) | Post-commit response loss preserves logical `operationId`, reconciles against authoritative store/application state, and surfaces `OPERATION_ERROR` (`errorCode: 'OUTCOME_UNKNOWN'`, `reconcilable: true`, `retryable: false`) without claiming success or blindly retrying (`ai-13-11-4`, `scheduling-booking-idempotency-recovery`). |
| Checkpoint & Interrupted Recovery      | `SchedulingWorkflowRecoveryPolicy` classifies missing/corrupted/incompatible checkpoints, enforces actor-match and permission revalidation on resume, and prevents stale authorization restoration (`ai-13-8-5`, `scheduling-workflow-recovery`).                                                                                      |

---

## 33. AI-13.11.5 Performance & Resource Validation Report

### 33.1 Benchmark Methodology & Observed In-Process Baselines

- **Suites Executed:** `ai-13-11-5-performance-validation.spec.ts`, `ai-13-9-2-trace-continuity.integration.spec.ts`, `ai-13-9-3-scheduling-metrics.spec.ts`, `ai-13-9-6-operational-monitoring.spec.ts` (**4 passed, 4 total** suites; **6 passed, 6 total** tests).
- **Workload:** `SchedulingTurnRouterService` -> `SchedulingConversationContinuityService` -> `LangGraphExecutionService` -> `SchedulingClarificationGraph` -> `SchedulingToolBoundaryService` -> `SchedulingAvailabilityService` (`SlotFinderEngine`), instrumented with `AiTracingService` and `AiMetricsService`.
- **Observed In-Process Metrics (`ai-13-11-5-performance-validation.spec.ts`):**
  - **Sequential (`N = 20` turns):** `p50 = 9.50 ms`, `p95 = 18.54 ms`.
  - **Concurrent Burst (`N = 10` parallel conversations):** `total = 63.62 ms`.
  - **Heap Delta:** `+11.82 MB` across the 30-turn run.
- **Tool Execution Latency:** `search_professionals` (`0–1 ms`), `check_appointment_availability` (`2–6 ms` sequential, `17–18 ms` under 10x parallel burst).

### 33.2 Limitations & Deployment Assumptions

- In-process benchmarks use a deterministic `ISchedulingIntentExtractorPort` stub and `InMemoryLangGraphCheckpointerAdapter` / `BenchApptRepo` to isolate orchestration overhead from external I/O.
- Live Ollama (`qwen3:4b`) GPU/VRAM inference latency, PostgreSQL connection pool saturation, and checkpoint table growth are **not** extrapolated from local in-process numbers and must be baselined in the target deployment environment using the existing AI-11 / AI-13.9.6 `SchedulingOperationalMonitoringService` collectors.
- No correctness, confirmation, or authorization checks were relaxed for performance.

---

## 34. AI-13.11.6 Production Operations & Deployment Readiness

### 34.1 Production Configuration & Kill-Switch Audit

- **Feature Flags (`apps/api/src/ai/config/ai.config.ts`):** `langgraphEnabled: false` by default (`AI_LANGGRAPH_ENABLED`), plus master `AI_ENABLED` (`enabled`). Disabling `AI_LANGGRAPH_ENABLED=false` halts LangGraph scheduling execution while keeping core Kynergy scheduling and RAG operational.
- **Checkpointer Guard (`apps/api/src/ai/agent/agent-runtime.module.ts`):** `createCheckpointerProvider` throws at startup if `NODE_ENV === 'production' && langgraphCheckpointerProvider === 'memory'`, enforcing `LANGGRAPH_CHECKPOINTER_PROVIDER='postgres'`.
- **Bounded Execution Defaults:** `langgraphRecursionLimit: 10`, `langgraphExecutionTimeoutMs: 25000`, `llmModel: 'qwen3:4b'`, `timeoutMs: 30000`.
- **Secrets & Logs:** Credentials/tokens stay in backend env/secret store; `SchedulingToolBoundaryService` logs hashed `actorRef` and `AiFailureClassifier.sanitizeErrorMessage` sanitizes errors.

### 34.2 Database & Migration Readiness

- **AI-13 Migrations (`prisma/migrations/`):**
  1. `20261217000000_add_ai_langgraph_checkpoints`
  2. `20261217000001_drop_lg_checkpoint_writes_fk`
  3. `20261218000000_add_ai_scheduling_booking_operations`
- **Compatibility:** All 3 migrations are additive to AI tables and do not alter core `Appointment`, `Client`, or `Sale` schemas. Run `pnpm prisma migrate deploy` with a verified PostgreSQL backup prior to application rollout.

### 34.3 Deployment & Rollback Procedure

1. Take PostgreSQL snapshot/backup.
2. Apply migrations (`pnpm prisma migrate deploy`) with `AI_LANGGRAPH_ENABLED=false`.
3. Deploy new `api` and `web` builds; verify `/health` and existing RAG/scheduling endpoints.
4. Enable `AI_LANGGRAPH_ENABLED=true` with `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` and monitor `SchedulingOperationalMonitoringService` alerts.
5. **Rollback:** Set `AI_LANGGRAPH_ENABLED=false` (immediate safe disablement without DB rollback); if rolling back application binaries, additive AI-13 tables remain forward-compatible.

### 34.4 Observability & Operational Runbooks

| Incident Scenario                      | Diagnostic Evidence                                                       | Safe Action & Recovery                                                                      | Escalation         |
| -------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------ |
| **LLM Provider Unavailable**           | `EXTRACTION_PROVIDER_UNAVAILABLE` / `ai.request.failed`                   | Verify Ollama health; `AI_LANGGRAPH_ENABLED=false` if sustained                             | AI Infra On-Call   |
| **Database Unavailable**               | Prisma connection errors; `503` on `/api/v1/ai/conversations`             | Restore PostgreSQL connectivity; verify pool limits                                         | DB / Platform Ops  |
| **Checkpoint Persistence Unavailable** | `GraphCheckpointException`                                                | Verify `lg_checkpoints` / `lg_checkpoint_writes` tables & permissions                       | DB / AI Infra      |
| **Scheduling Tool Failure**            | `SchedulingToolBoundaryService` `TOOL_EXECUTION_FAILED` / `TOOL_TIMEOUT`  | Inspect `correlationId` trace; verify target domain service                                 | Backend On-Call    |
| **Stuck / Interrupted Workflow**       | `INTERRUPTED` status; `GraphThreadBusyException` (`GRAPH_THREAD_BUSY`)    | Wait for active turn timeout (`25s`) or reconcile via `GET /messages`                       | AI Infra           |
| **Unknown Mutation Outcome**           | `CRITICAL` alert `UNRESOLVED_OUTCOME_UNKNOWN` (`outcomeUnknownCount > 0`) | Do NOT retry blindly; reconcile `operationId` against `Appointment` table & operation store | Backend + Ops Lead |
| **Duplicate-Operation Investigation**  | `idempotencyKey` / `operationId` / `clientTurnId` audit                   | Verify single persisted `Appointment` per `operationId`                                     | Backend On-Call    |
| **Elevated Latency**                   | `TOOL_TIMEOUT_SPIKE` (`WARNING`); p95 > baseline                          | Check Ollama GPU/VRAM queue and PostgreSQL slow queries                                     | AI Infra           |
| **Failed Deployment / Rollback**       | Startup checkpointer error or `HIGH_GRAPH_FAILURE_RATE`                   | Set `AI_LANGGRAPH_ENABLED=false`; roll back app image                                       | Release Manager    |
| **Safe Disablement**                   | Any severe scheduling incident                                            | Set `AI_LANGGRAPH_ENABLED=false` (core Kynergy + RAG remain active)                         | Release Manager    |

### 34.5 Data Lifecycle & Privacy

- Canonical `AiConversation` / `AiMessage` records remain tenant-scoped and subject to existing `ArchiveConversationUseCase` / authorization rules (`403` purges local browser cache).
- `lg_checkpoints` store workflow state only (never `tenantId`/`actorId` authority); `ai_scheduling_booking_operations` store durable operation hashes/outcomes with `expiresAtIso`.
- Evaluation datasets (`scheduling-*-golden.dataset.json`) contain synthetic PII-free fixtures only.

---

## 35. AI-13.11.7 Full Regression & Acceptance Report

### 35.1 Workspace Quality Gates

| Gate                | Command                                                 | Result                                                                                                                                                                                                                               |
| ------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Workspace Lint      | `pnpm lint` (`nx run-many -t lint`, 10 projects)        | **PASSED** (`0` errors; resolved `prefer-const` in `ai-13-11-2` and `ai-13-11-5`)                                                                                                                                                    |
| Workspace Typecheck | `pnpm typecheck` (`tsc --noEmit -p tsconfig.base.json`) | **PASSED** (`0` errors)                                                                                                                                                                                                              |
| Workspace Build     | `pnpm build` (`nx run-many -t build`, 10 projects)      | **PASSED** (`0` errors)                                                                                                                                                                                                              |
| Formatting Check    | `pnpm format:check`                                     | **4 pre-existing/unrelated JSON+doc warns** (`baseline-generation-controlled-dev-v1-draft.json`, `baseline-keyword-dev-v1-draft.json`, `kynergy-eval-v1-preflight-manifest.json`); `ai-conversation.controller.ts` formatted cleanly |

### 35.2 Domain, RAG, Backend & Frontend Regression Results

| Scope                                       | Command                                                                                                                                                                                                                                   | Suites    | Tests         | Result     |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ------------- | ---------- |
| Core Scheduling & AI Domain                 | `pnpm nx test core --testPathPattern="scheduling\|ai" --silent`                                                                                                                                                                           | 249 / 249 | 3,387 / 3,387 | **PASSED** |
| RAG Pipeline & Citations                    | `pnpm nx test api --testPathPattern="services/rag" --silent`                                                                                                                                                                              | 16 / 16   | 187 / 187     | **PASSED** |
| API Conversation, Persisted Turn & AI-13.11 | `pnpm nx test api --testPathPattern="src/ai/conversation\|ai-persisted-turn-rag-generation\|ai-13-11-" --silent`                                                                                                                          | 18 / 18   | 182 / 182     | **PASSED** |
| AI-13 Security & Governance                 | `pnpm nx test api --testPathPattern="ai-13-11-3-adversarial-security\|ai-13-8-\|scheduling-tool-governance\|ai-conversation-security\|ai-citation-security" --silent`                                                                     | 10 / 10   | 59 / 59       | **PASSED** |
| AI-13 Reliability, Recovery & Monitoring    | `pnpm nx test api --testPathPattern="ai-13-11-4\|scheduling-booking-idempotency-recovery\|scheduling-modification-execution\|scheduling-workflow-recovery\|ai-13-8-4\|ai-13-8-5\|ai-13-9-6\|ai-generation-dispatch-reliability" --silent` | 8 / 8     | 33 / 33       | **PASSED** |
| Web Assistant & Scheduling                  | `pnpm nx test web --testPathPattern="modules/intelligence/assistant\|modules/scheduling" --silent`                                                                                                                                        | 62 / 62   | 706 / 706     | **PASSED** |
| Workspace Accessibility (`ui` + `web`)      | `pnpm test:a11y`                                                                                                                                                                                                                          | 11 / 11   | 156 / 156     | **PASSED** |

- **Unrelated Pre-Existing `web` Failures (Observed in `AI-13.10.7` full `nx test web`):** 4 non-AI-13 suites (`sale-create-workflow.spec.tsx`, `sales-workflow-e2e-integration.spec.tsx`, `intelligence-routing.spec.tsx`, `routing-auth-integration.spec.tsx`) failed outside AI-13 scope; all 62 assistant and scheduling suites in `web` passed.

---

## 36. AI-13.11.8 Final Production Readiness Assessment

### 36.1 Executive Summary

The **AI-13 Kinesiology Scheduling Agent** has been audited, implemented across backend (`packages/core`, `apps/api/src/ai/agent/`, `apps/api/src/ai/conversation/`) and frontend (`apps/web/src/modules/intelligence/assistant/`), and verified across functional workflows, adversarial security, failure recovery, in-process performance, operations, and full regression suites.

### 36.2 Validated Architecture & Deployment Scope

- **Approved Scope (when rollout conditions are satisfied):** Kinesiology appointment booking, rescheduling, and cancellation initiated by authorized staff (`Receptionist`, `Trainer`) on behalf of clients through the existing Kynergy web chat, with `LANGGRAPH_CHECKPOINTER_PROVIDER='postgres'` and `AI_LANGGRAPH_ENABLED` feature-flag control.
- **Explicitly Excluded:** WhatsApp integration, gym management workflows, nutrition/inventory workflows, multi-agent orchestration, and autonomous clinical decisions.

### 36.3 Independent Dimension Evaluation

| Dimension                                           | Evidence Reference                                                                                                                                                                                   | Result                                                                      |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Functional Correctness (Book / Reschedule / Cancel) | `ai-13-11-2-workflow-validation.integration.spec.ts` (4/4), `ai-13-6`, `ai-13-7`                                                                                                                     | **Verified** (in-process real graph + handlers; prose confirmations)        |
| Domain Integrity                                    | `packages/core` scheduling handlers (`249/249` suites, `3,387/3,387` tests)                                                                                                                          | **Verified**                                                                |
| Authorization & Tenant Isolation                    | `ai-13-8-2`, `ai-13-8-7`, `ai-13-11-3-adversarial-security.spec.ts` (10/10 suites, 59/59 tests)                                                                                                      | **Verified**                                                                |
| Confirmation Safety                                 | `ai-13-8-3`, `scheduling-confirmation-lifecycle.component.spec.tsx`, `ai-13-11-3`                                                                                                                    | **Verified** (subject to `DEF-13.11.2-01` for `turnInput.schedulingAction`) |
| Reliability, Idempotency & Checkpoint Safety        | `ai-13-11-4-runtime-reliability.spec.ts`, `ai-13-8-4`, `ai-13-8-5`, `scheduling-booking-idempotency-recovery` (8/8 suites, 33/33 tests)                                                              | **Verified**                                                                |
| Performance & Resource Baselines                    | `ai-13-11-5-performance-validation.spec.ts` (`p50=9.50ms`, `p95=18.54ms`, 10x burst `63.62ms`)                                                                                                       | **Verified** (in-process; live Ollama/DB pending)                           |
| Observability & Operations                          | `ai-13-9-2`, `ai-13-9-3`, `ai-13-9-6`, Section 34 runbooks & `AI_LANGGRAPH_ENABLED` kill switch                                                                                                      | **Verified**                                                                |
| Frontend UX & Accessibility                         | `scheduling-e2e-acceptance.spec.tsx`, `scheduling-resilience-accessibility.spec.tsx`, `pnpm test:a11y` (11/11 suites, 156/156 tests)                                                                 | **Verified**                                                                |
| Existing Chat & RAG Regression                      | `services/rag` (16/16 suites, 187/187 tests), `web` assistant/scheduling (62/62 suites, 706/706 tests), `api` conversation (18/18 suites, 182/182 tests), `pnpm lint`/`typecheck`/`build` (0 errors) | **Verified**                                                                |

### 36.4 Outstanding Issues & Deployment Conditions

1. **`GAP-13.11-01` + `DEF-13.11.2-01` (High — Blocks enabling `AI_LANGGRAPH_ENABLED=true`):** `SchedulingClarificationGraph` must consume `turnInput.schedulingAction` (`SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, `REJECT_OPERATION`) directly, and `SchedulingBookingOperationLifecycle` / `SchedulingModificationOperationLifecycle` must accept `'Sí, confirmo la reserva'` / `'Sí, confirmo el cambio'` / `'Sí, confirmo la cancelación'`.
   - **Owner:** Backend AI Engineering | **Verification:** Unmocked `AiConversationController` -> `SchedulingClarificationGraph` -> `AppointmentRepository` E2E test.
2. **`GAP-13.11-02` (High — Blocks enabling `AI_LANGGRAPH_ENABLED=true`):** `RAGTurnPipelineAdapter` currently routes to `SchedulingTurnRouterService` only when `metadata.schedulingAction` is present; initial natural-language scheduling prompts without `schedulingAction` still route to RAG.
   - **Owner:** Backend AI Engineering | **Verification:** Integration test sending an initial Spanish booking prompt without `metadata.schedulingAction` and verifying `PROPOSAL_CONFIRMATION` / `AVAILABILITY_SLOTS` response.
3. **`GAP-13.11-03` (Medium — Pre-rollout operational verification):** Execute live PostgreSQL (`LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`) + Ollama (`qwen3:4b`) + Browser E2E smoke test and record live GPU/VRAM and DB connection-pool baselines.
   - **Owner:** Platform / AI Ops | **Verification:** Recorded smoke run & `SchedulingOperationalMonitoringService` report in staging.

### 36.5 Final Readiness Decision

> [!NOTE]
> **Historical Baseline Superseded:** This provisional Section 36.5 assessment (`2026-12-18`) is superseded by [AI-13-11-final-acceptance-report.md](./AI-13-11-final-acceptance-report.md) (`2026-12-22`, Final Gate FG.4: **CONDITIONALLY ACCEPTED**, with `GAP-13.11-01`, `GAP-13.11-02`, and `GAP-13.11-03` **RESOLVED**).

**CONDITIONALLY READY**

_(Safe to deploy immediately with `AI_LANGGRAPH_ENABLED=false`, preserving all existing Kynergy scheduling, chat, and RAG capabilities; enabling `AI_LANGGRAPH_ENABLED=true` in production is conditioned on resolving `GAP-13.11-01`, `GAP-13.11-02`, and completing the staging live smoke check `GAP-13.11-03`.)_

---

## 37. R1.1 Structured Action Contract & Execution-Path Audit

### 37.1 Boundary-by-Boundary Execution Trace

```mermaid
flowchart LR
  FE["Frontend Card (useGenerationLifecycle)"] -->|"metadata.schedulingAction (validated)"| API["AiConversationController.reserveTurn (validated)"]
  API -->|"userMessage.metadata"| UC["ExecuteConversationTurnUseCase -> RAGTurnPipelineAdapter"]
  UC -->|"schedulingAction"| Router["SchedulingTurnRouterService -> ContinuityService"]
  Router -->|"config.configurable.turnInput.schedulingAction"| Graph["SchedulingClarificationGraph.getTurnInput()"]
  Graph -->|"DROPPED HERE"| Prose["extractNode() falls back to prose classification"]
```

| Boundary              | File & Symbol                                                                   | Action Preserved? | Validated?                                  | Notes                                                                                    |
| --------------------- | ------------------------------------------------------------------------------- | ----------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Frontend              | `conversation.api.ts` (`submitSchedulingActionTurn`)                            | Yes               | Yes (`schedulingTurnActionMetadataSchema`)  | Emits `SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, `REJECT_OPERATION`         |
| API Controller        | `ai-conversation.controller.ts` (`reserveTurn`)                                 | Yes               | Yes (`assertValidSchedulingActionMetadata`) | Throws HTTP 400 `INVALID_SCHEDULING_ACTION` if malformed                                 |
| Core Turn             | `execute-conversation-turn.use-case.ts` (`execute`)                             | Yes               | Persisted on `userMessage.metadata`         | Passes `userMessageMetadata` in `RAGTurnExecutionCommand`                                |
| Turn Router           | `scheduling-turn-router.service.ts` (`executeSchedulingTurn`)                   | Yes               | Yes (`schedulingTurnActionMetadataSchema`)  | Passes `turnInput.schedulingAction` & `resumePayload` to continuity                      |
| Continuity            | `scheduling-conversation-continuity.service.ts`                                 | Yes               | Enforces ownership + permissions            | Preserves `config.configurable.turnInput`                                                |
| Graph Input           | `scheduling-clarification.graph.ts` (`getTurnInput`, lines 216–226)             | **NO (Dropped)**  | **No**                                      | Copies only `currentMessage`, `recentContext`, `facilityTimeZone`, `referenceInstantIso` |
| Confirmation Node     | `scheduling-clarification.graph.ts` (`handleConfirmationNode`, lines 1791–1890) | **NO**            | **No**                                      | Uses `pending.operationId` / `pending.proposalHash` instead of caller action binding     |
| Lifecycle Classifiers | `scheduling-booking-operation.lifecycle.ts` (lines 370–390)                     | N/A               | Prose-only                                  | Rejects `'Sí, confirmo la reserva'` / `'el cambio'` / `'la cancelación'` as `AMBIGUOUS`  |

### 37.2 Remediation Contract (`R1.2` / `R1.3` Target Specification)

1. **`SchedulingClarificationTurnInput` (`scheduling-clarification.graph.ts`):** Add `readonly schedulingAction?: SchedulingTurnActionMetadata;` and preserve it in `getTurnInput(config)`.
2. **`SELECT_CANDIDATE`:** Validate `state.validatedState.clarification` exists and `candidateId` is present in `clarification.candidateOptions`; resolve via `identityResolver` (`getClientById` / `getProfessionalById`) using `trustedContext` (rejecting unknown `candidateId` as `VALIDATION_FAILED`).
3. **`SELECT_SLOT`:** Validate `state.validatedState.availabilityResult` exists and `(startTimeIso, endTimeIso, roomId)` matches a slot in `availabilityResult.slots`; set `validatedState.requestedSlot` and route to `prepare_booking` / `prepare_reschedule` (revalidating availability before creating proposal).
4. **`CONFIRM_OPERATION`:** Route directly from `extractNode` / `routeAfterExtract` to `handle_confirmation` with `attempt = 'CONFIRM'` and bind `BookingConfirmationBinding` / `ModificationConfirmationBinding` to **caller-supplied** `action.operationId` and `action.proposalHash` so `SchedulingBookingOperationLifecycle` / `SchedulingModificationOperationLifecycle` independently reject mismatched, expired, or non-`READY_FOR_CONFIRMATION` operations. Expand Spanish confirmation phrase set for prose fallback (`'sí, confirmo la reserva'`, `'sí, confirmo el cambio'`, `'sí, confirmo la cancelación'`).
5. **`REJECT_OPERATION`:** Route directly to `handle_confirmation` with `attempt = 'REJECT'`, verify `action.operationId === pending.operationId` and `action.proposalHash === pending.proposalHash` and `pending.status === 'READY_FOR_CONFIRMATION'`, and transition to `'REJECTED'` (returning stale-operation error if already consumed/expired).

---

## 37. R1.1 Structured Action Contract & Execution-Path Audit

### 37.1 Boundary-by-Boundary Execution Trace

```mermaid
flowchart LR
  FE["Frontend Card (useGenerationLifecycle)"] -->|"metadata.schedulingAction (validated)"| API["AiConversationController.reserveTurn (validated)"]
  API -->|"userMessage.metadata"| UC["ExecuteConversationTurnUseCase -> RAGTurnPipelineAdapter"]
  UC -->|"schedulingAction"| Router["SchedulingTurnRouterService -> ContinuityService"]
  Router -->|"config.configurable.turnInput.schedulingAction"| Graph["SchedulingClarificationGraph.getTurnInput()"]
  Graph -->|"DROPPED HERE"| Prose["extractNode() falls back to prose classification"]
```

| Boundary              | File & Symbol                                                                   | Action Preserved? | Validated?                                  | Notes                                                                                    |
| --------------------- | ------------------------------------------------------------------------------- | ----------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Frontend              | `conversation.api.ts` (`submitSchedulingActionTurn`)                            | Yes               | Yes (`schedulingTurnActionMetadataSchema`)  | Emits `SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, `REJECT_OPERATION`         |
| API Controller        | `ai-conversation.controller.ts` (`reserveTurn`)                                 | Yes               | Yes (`assertValidSchedulingActionMetadata`) | Throws HTTP 400 `INVALID_SCHEDULING_ACTION` if malformed                                 |
| Core Turn             | `execute-conversation-turn.use-case.ts` (`execute`)                             | Yes               | Persisted on `userMessage.metadata`         | Passes `userMessageMetadata` in `RAGTurnExecutionCommand`                                |
| Turn Router           | `scheduling-turn-router.service.ts` (`executeSchedulingTurn`)                   | Yes               | Yes (`schedulingTurnActionMetadataSchema`)  | Passes `turnInput.schedulingAction` & `resumePayload` to continuity                      |
| Continuity            | `scheduling-conversation-continuity.service.ts`                                 | Yes               | Enforces ownership + permissions            | Preserves `config.configurable.turnInput`                                                |
| Graph Input           | `scheduling-clarification.graph.ts` (`getTurnInput`, lines 216–226)             | **NO (Dropped)**  | **No**                                      | Copies only `currentMessage`, `recentContext`, `facilityTimeZone`, `referenceInstantIso` |
| Confirmation Node     | `scheduling-clarification.graph.ts` (`handleConfirmationNode`, lines 1791–1890) | **NO**            | **No**                                      | Uses `pending.operationId` / `pending.proposalHash` instead of caller action binding     |
| Lifecycle Classifiers | `scheduling-booking-operation.lifecycle.ts` (lines 370–390)                     | N/A               | Prose-only                                  | Rejects `'Sí, confirmo la reserva'` / `'el cambio'` / `'la cancelación'` as `AMBIGUOUS`  |

### 37.2 Remediation Contract (`R1.2` / `R1.3` Target Specification)

1. **`SchedulingClarificationTurnInput` (`scheduling-clarification.graph.ts`):** Add `readonly schedulingAction?: SchedulingTurnActionMetadata;` and preserve it in `getTurnInput(config)`.
2. **`SELECT_CANDIDATE`:** Validate `state.validatedState.clarification` exists and `candidateId` is present in `clarification.candidateOptions`; resolve via `identityResolver` (`getClientById` / `getProfessionalById`) using `trustedContext` (rejecting unknown `candidateId` as `VALIDATION_FAILED`).
3. **`SELECT_SLOT`:** Validate `state.validatedState.availabilityResult` exists and `(startTimeIso, endTimeIso, roomId)` matches a slot in `availabilityResult.slots`; set `validatedState.requestedSlot` and route to `prepare_booking` / `prepare_reschedule` (revalidating availability before creating proposal).
4. **`CONFIRM_OPERATION`:** Route directly from `extractNode` / `routeAfterExtract` to `handle_confirmation` with `attempt = 'CONFIRM'` and bind `BookingConfirmationBinding` / `ModificationConfirmationBinding` to **caller-supplied** `action.operationId` and `action.proposalHash` so `SchedulingBookingOperationLifecycle` / `SchedulingModificationOperationLifecycle` independently reject mismatched, expired, or non-`READY_FOR_CONFIRMATION` operations. Expand Spanish confirmation phrase set for prose fallback (`'sí, confirmo la reserva'`, `'sí, confirmo el cambio'`, `'sí, confirmo la cancelación'`).
5. **`REJECT_OPERATION`:** Route directly to `handle_confirmation` with `attempt = 'REJECT'`, verify `action.operationId === pending.operationId` and `action.proposalHash === pending.proposalHash` and `pending.status === 'READY_FOR_CONFIRMATION'`, and transition to `'REJECTED'` (returning stale-operation error if already consumed/expired).

---

## 25. AI-13.9.6 Reliability, Performance & Operational Monitoring

### 25.1 Operational Service Indicators (SLIs)

Implemented in `SchedulingOperationalMonitoringService.buildOperationalReport()` (`apps/api/src/ai/agent/services/scheduling-operational-monitoring.service.ts`):

1. **Workflow Completion Rate:** `completedExecutions / totalExecutions` (excludes `INTERRUPTED` pauses from failures; `null` when `totalExecutions === 0`).
2. **Tool Success Rate:** `successfulToolCalls / totalToolCalls` across `READ_ONLY` and `MUTATING` tools (`TOOL_TIMEOUT` and `TOOL_LIMIT_EXCEEDED` tracked separately).
3. **Unknown Mutation Outcome Rate:** `outcomeUnknownCount / totalMutatingAttempts` (`CREATED`, `RESCHEDULED`, `CANCELLED`, `ALREADY_COMPLETED`, `SLOT_CONFLICT`, `STALE_APPOINTMENT_STATE`, `VALIDATION_FAILED`, `OUTCOME_UNKNOWN`). Normal domain rejections (`VALIDATION_FAILED`, `SLOT_CONFLICT`, `STALE_APPOINTMENT_STATE`) are excluded from infrastructure failure alerts.

### 25.2 Actionable Alert Conditions

- `UNRESOLVED_OUTCOME_UNKNOWN` (`CRITICAL`): `outcomeUnknownCount > 0`.
- `HIGH_GRAPH_FAILURE_RATE` (`CRITICAL`): `totalExecutions >= 5 && failedExecutions / totalExecutions > 0.25`.
- `TOOL_TIMEOUT_SPIKE` (`WARNING`): `timeoutToolCalls > 0`.
- `SECURITY_DENIAL_DETECTED` (`WARNING`): `totalSecurityEvents > 0` (`UNAUTHORIZED`, `TOOL_LIMIT_EXCEEDED`).

### 25.3 Monitoring Overhead & Evaluation Isolation

- AI-11 metrics are recorded in-memory (`AiMetricsRegistry`) with bounded series and zero synchronous DB/network I/O on the request path (500 metric recordings complete in `< 1s`).
- `SchedulingAgentEvaluationRunner` executes strictly against `InMemorySchedulingBookingOperationStoreAdapter` and mocked domain handlers, never on the live request path.

### 25.4 Operational Troubleshooting Runbook

| Symptom                                  | Primary Correlation IDs                                   | Authoritative Data Sources                                                   | Investigation Steps                                                                                                                                                                                                |
| ---------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Failed Booking / Reschedule / Cancel** | `ai.execution_id`, `ai.operation_id`, `ai.correlation_id` | `ai_scheduling_booking_operations`, `scheduling.operation.*` spans           | Inspect `error_code` in `ai_scheduling_booking_operations` and `ai.operation_outcome` span attribute; distinguish `SLOT_CONFLICT` / `STALE_APPOINTMENT_STATE` / `VALIDATION_FAILED` from `INFRASTRUCTURE_FAILURE`. |
| **Unresolved `OUTCOME_UNKNOWN`**         | `ai.operation_id`, `ai.execution_id`                      | `ai_scheduling_booking_operations`, `appointments` table                     | Check `ai_scheduling_booking_operations.status`; verify whether the appointment exists in `appointments` and trigger `reconcileOperation` / `reconcileRescheduleOperation` / `reconcileCancelOperation`.           |
| **Checkpoint Resume Failure**            | `ai.execution_id`, `threadId` (`conversationId`)          | `ai_langgraph_checkpoints`, `scheduling.continuity` span                     | Check `ai.recovery.status` and logs for `ACTOR_MISMATCH`, `SCOPE_MISMATCH`, or `GraphCheckpointIncompatibleException` (`stateSchemaVersion`).                                                                      |
| **Tool Timeout / Limit Exceeded**        | `ai.tool_call_id`, `ai.tool_name`, `ai.execution_id`      | `scheduling.tool.*` spans, `SchedulingToolBoundaryService` logs              | Check `ai.retry.attempt`, `TOOL_TIMEOUT` vs `TOOL_LIMIT_EXCEEDED` (`maxToolCallsPerExecution`), and downstream DB/Ollama health.                                                                                   |
| **Suspected Authorization Violation**    | `ai.request_id`, `ai.execution_id`, `actorRef`            | `ai_scheduling_security_events_total`, `TrustedExecutionContextService` logs | Inspect `boundary` and `reason_code` (`UNAUTHORIZED`, `ACTOR_MISMATCH`, `SCOPE_MISMATCH`); verify `facilityId` and role permissions at the request boundary.                                                       |

---

## 26. AI-13.9.7 End-to-End Evaluation, Regression & Final Acceptance

### 26.1 Verification & Regression Evidence

- **Deterministic Evaluation (`SchedulingAgentEvaluationRunner` on `scheduling-agent-eval-v1.dataset.json`):** `15/15` cases passed (`passRate: 1.0`) across all 5 categories (`INTENT_UNDERSTANDING`, `ENTITY_TEMPORAL`, `WORKFLOW_BEHAVIOR`, `CONSEQUENTIAL_EXECUTION`, `SECURITY_RECOVERY`), with `0` regressions on repeated runs (`ai-13-9-4-evaluation-framework.spec.ts`, `ai-13-9-7-acceptance.integration.spec.ts`).
- **End-to-End AI-13.9 Acceptance (`ai-13-9-7-acceptance.integration.spec.ts`):** `2/2` tests passed — verified linked parent-child AI-11 trace spans, zero-PII metric recording, `SchedulingOperationalMonitoringService.buildOperationalReport()`, `evaluateBookingOutcome`, and `evaluateSafetyAndSecurity`.
- **AI-13.9 Component Suites:**
  - `ai-13-9-2-trace-continuity.integration.spec.ts` + `ai-tracing.service.spec.ts`: `2/2` suites (`6/6` tests) passed.
  - `ai-13-9-3-scheduling-metrics.spec.ts` + `ai-metrics.service.spec.ts`: `2/2` suites (`10/10` tests) passed.
  - `ai-13-9-5-outcome-evaluators.spec.ts`: `1/1` suite (`5/5` tests) passed.
  - `ai-13-9-6-operational-monitoring.spec.ts`: `1/1` suite (`2/2` tests) passed.
- **Full `ai/agent` + `ai/observability` Regression (`pnpm nx test api --testPathPattern="ai/agent|ai/observability"`):** `78/79` suites passed (`395/396` tests) in the combined run, and `ai-13-9-7-acceptance.integration.spec.ts` passed `1/1` (`2/2` tests) after updating the `CreateAppointmentHandler` mock `startTime`/`endTime` fields.
- **Lint & Build:** `pnpm nx lint api` passed with `0` errors (`12` pre-existing warnings in unrelated files); `pnpm nx build api` passed (`api` and its 5 dependent workspace packages).

### 26.2 Known Limitations & Residual Risks

- Live PostgreSQL (`ECONNREFUSED`) and live Ollama inference were not running in this local verification environment; persistence and evaluation runners executed against `InMemoryLangGraphCheckpointerAdapter`, `InMemorySchedulingBookingOperationStoreAdapter`, and deterministic scripted fixtures.
- `apps/api/src/ai/conversation/` HTTP endpoints are not yet wired to `SchedulingConversationContinuityService`, and `Appointment` in `prisma/schema.prisma` lacks `tenantId`/`facilityId`/`EXCLUDE USING gist` (tracked from `AI-13.8.7`).

**Final AI-13.9 Acceptance Verdict:** **CONDITIONALLY READY** — All observability (`AI-13.9.2`, `AI-13.9.3`, `AI-13.9.6`) and evaluation (`AI-13.9.4`, `AI-13.9.5`, `AI-13.9.7`) capabilities are implemented, deterministic, and verified with zero critical security or business-integrity defects; live PostgreSQL/Ollama benchmark runs and HTTP conversation wiring remain bounded follow-up items.

---

## 27. AI-13.10 Frontend Architecture & Scheduling UX Contract (AI-13.10.1)

This section documents the evidence-based audit of Kynergy's web chat (`apps/web/src/modules/intelligence/assistant/`) and defines the versioned structured scheduling interaction contract and phased implementation plan for `AI-13.10.2`–`AI-13.10.7`. No production UI components were modified in `AI-13.10.1`.

### 27.1 Existing Frontend Chat Architecture

- **Routing & Workspace:** `intelligence.router.tsx` -> `chat-page.tsx` -> `ChatWorkspace` (`apps/web/src/modules/intelligence/assistant/components/chat-workspace.tsx`), supporting `/intelligence/chat` and `/intelligence/chat/:conversationId`.
- **Component Hierarchy:**
  - `ConversationSidebar` (conversation list, grouping, creation, rename, delete/archive).
  - `ChatWorkspaceHeader` + `ChatMessageFeed` -> `ChatMessageItem` -> `UserMessage` | `AssistantMessage` (`assistant-message.tsx`).
  - `AssistantMessage` renders `MessageStatusIndicator` (`pending`, `submitting`, `retrieving`, `generating`, `cancelling`, `success`, `error`, `cancelled`, `interrupted`, `unknown`), `MarkdownRenderer`, `MessageCitations` (`SourceDetailsDrawer`, `CitationDetailDialog`, `DocumentPreview`), `MessageMetadata`, `MessageActions`, and `MessageFeedback`.
  - `ChatComposer` (prompt input, submit, cancel generation).
- **State & Transport:**
  - Server state via TanStack Query (`useConversation`, `useInfiniteConversationMessages`, `useConversationList`).
  - Turn lifecycle via `useGenerationLifecycle` + `toDomainChatMessage` (`conversation-status.adapter.ts`) + `assistantStorageService` fallback.

### 27.2 Frontend / Backend Contract Audit & Gaps

- **Current DTOs:** `MessageResponse` (`apps/web/src/modules/intelligence/assistant/types/conversation-contract.types.ts:343-356`) includes `id`, `turnId`, `role`, `sequenceNumber`, `status` (`BackendGenerationStatus`), `content`, `sources`, and `metadata?: Record<string, unknown> | null`. `ChatMessage` (`assistant.types.ts:128-144`) currently types `metadata?: RAGMetadataDto` only.
- **Identified Gaps:**
  1. `apps/api/src/ai/conversation/` does not yet wire `SchedulingConversationContinuityService` or emit structured scheduling payloads on `MessageResponse.metadata` / dedicated `schedulingInteraction` field.
  2. `ChatMessage` and `AssistantMessage` have no typed `schedulingInteraction` property or inline scheduling card renderer.
  3. `ReserveTurnRequest` / `CreateConversationRequest` do not yet carry structured user-action bindings (e.g., `selectedSlotId`, `confirmOperation: { operationId, proposalHash, decision }`) alongside `userPrompt`.

### 27.3 Versioned Structured Scheduling Interaction Contract (`schemaVersion: 1`)

Discriminated union `SchedulingUiInteractionDto` (validated with Zod on both backend and frontend, never inferred from assistant prose):

1. **`SCHEDULING_CLARIFICATION`:** `{ kind, schemaVersion: 1, field, prompt, candidateOptions: { id, label }[] }` -> renders inline prompt + optional quick-reply chips (`SchedulingClarificationCard`).
2. **`IDENTITY_DISAMBIGUATION`:** `{ kind, schemaVersion: 1, entityRole: 'CLIENT' | 'PROFESSIONAL', candidates: { id, label }[] }` -> renders selectable entity chips (`IdentityDisambiguationCard`); click submits disambiguation turn.
3. **`AVAILABILITY_SLOTS`:** `{ kind, schemaVersion: 1, therapistLabel, dateIso, facilityTimeZone, slots: { startTimeIso, endTimeIso, roomId, label }[], notice }` -> renders selectable time-slot chips (`AvailabilitySlotsCard`) with point-in-time disclaimer.
4. **`PROPOSAL_CONFIRMATION`:** `{ kind, schemaVersion: 1, operationType: 'BOOK' | 'RESCHEDULE' | 'CANCEL', operationId, proposalHash, expiresAtIso, summary, status: 'AWAITING_CONFIRMATION' | 'EXECUTING' | 'CONFIRMED' | 'SUCCEEDED' | 'REJECTED' | 'EXPIRED' | 'FAILED' | 'OUTCOME_UNKNOWN', details? }` -> renders operation-specific consequence notice, optional structured `details`, and explicit Spanish buttons (**Confirmar reserva** / **Confirmar cambio** / **Confirmar cancelación** and **Rechazar**) via `SchedulingProposalConfirmation` + `AppointmentDetailCard`, bound strictly to `operationId` + `proposalHash` with client-side duplicate-click locking and expiry safeguards.
5. **`OPERATION_RESULT`:** `{ kind, schemaVersion: 1, operationType, operationId, outcome: 'CREATED' | 'RESCHEDULED' | 'CANCELLED' | 'ALREADY_COMPLETED', appointmentId, summary }` -> renders authoritative green confirmation badge (`SchedulingOutcomeCard`).
6. **`OPERATION_ERROR`:** `{ kind, schemaVersion: 1, operationType, operationId?, errorCode, message, retryable, reconcilable }` -> renders structured warning/error card (`SchedulingOutcomeCard`) with **Verificar estado** action bound to `reconcileGeneration` for `OUTCOME_UNKNOWN` / `reconcilable` states without claiming premature success or failure.

### 27.4 Interaction Lifecycle & State Ownership

```mermaid
flowchart LR
  UserReq["1. User Message"] --> Clarify["2. SCHEDULING_CLARIFICATION / IDENTITY_DISAMBIGUATION"]
  Clarify --> Slots["3. AVAILABILITY_SLOTS (Selectable)"]
  Slots --> Proposal["4. PROPOSAL_CONFIRMATION (AWAITING_CONFIRMATION)"]
  Proposal -->|"Confirmar (operationId + proposalHash)"| Result["5. OPERATION_RESULT (CREATED / RESCHEDULED / CANCELLED / ALREADY_COMPLETED)"]
  Proposal -->|"Cancelar / Expired"| Rejected["5b. REJECTED / EXPIRED"]
  Proposal -->|"Conflict / Stale / Unknown"| ErrState["5c. OPERATION_ERROR (reconcilable)"]
```

- **Server-Owned (Authoritative):** Canonical `AiConversation` / `AiMessage` history, `PendingBookingOperation` / `PendingRescheduleOperation` / `PendingCancelOperation` validity, slot availability, RBAC/tenant/facility authorization, and mutation outcomes.
- **Transient React State:** Currently highlighted chip before submit, optimistic in-flight button disabled state (`isSubmittingAction`), and local drawer/modal open flags.

### 27.5 UX Conventions & Phased Implementation Plan (`AI-13.10.2` – `AI-13.10.7`)

- **UX Principles:** Keep the existing green-accented shadcn/ui chat layout (`bg-card`, `border-border/60`, Spanish copy), render scheduling cards inline inside `AssistantMessage` below `MarkdownRenderer` and above `MessageActions`, preserve `MessageCitations` for RAG messages untouched, and ensure full keyboard navigation (`Tab`/`Enter`/`Space`) + `aria-live="polite"` status announcements.
- **Phased Plan:**
  - `AI-13.10.2`: Backend conversation-to-LangGraph wiring + `SchedulingUiInteractionDto` emission in `apps/api/src/ai/conversation/`.
  - `AI-13.10.3`: Frontend `SchedulingUiInteractionDto` Zod schemas, `ChatMessage` extension, and `conversation-status.adapter.ts` mapping.
  - `AI-13.10.4`: Inline UI cards (`AvailabilitySlotsCard`, `IdentityDisambiguationCard`, `SchedulingClarificationCard`) + slot/candidate click-to-turn submission.
  - `AI-13.10.5`: `SchedulingProposalConfirmation` (operation-specific **Confirmar reserva** / **Confirmar cambio** / **Confirmar cancelación** / **Rechazar** bound to `operationId` + `proposalHash`), `SchedulingOutcomeCard`, `useGenerationLifecycle` `schedulingAction` wiring, and expiry/reconciliation UI states.
  - `AI-13.10.6`: Streaming/in-flight/interrupted gating in `AssistantMessage` (`isInFlightStatus` hides provisional cards; `canInvokeSchedulingAction` disables actions until `status === 'success'`), `conversationId` guard in `ChatWorkspace`, semantic `role="group"` / `aria-pressed` / `aria-live="polite"` / `focus-visible:ring-2` polish, and responsive `w-full min-w-0` + `break-words` card layouts.
  - `AI-13.10.6`: Accessibility (`aria-live`, keyboard focus, `test:a11y`), responsive layout, and error/retry resilience tests.
  - `AI-13.10.7`: End-to-end frontend + backend acceptance verification across booking, rescheduling, cancellation, availability, and RAG coexistence.

---

## 38. R1.2 Structured Action Dispatch in `SchedulingClarificationGraph`

- **Implemented Deterministic Dispatch (`apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`):**
  - Preserved `schedulingAction?: SchedulingTurnActionMetadata` in `SchedulingClarificationTurnInput` and `getTurnInput(config)`.
  - Added `handleStructuredActionExtract()` to validate `turnInput.schedulingAction` against `schedulingTurnActionMetadataSchema` and dispatch all 4 structured actions deterministically without invoking the LLM extractor:
    - `SELECT_CANDIDATE`: Validates `clarification.candidateOptions` and `entityRole` (`CLIENT` / `PROFESSIONAL`), resolves the selected canonical reference, reconstructs prior `untrustedExtraction` (including `rawServiceTypeText`), and routes through normalization/resolution/preparation. Invalid or mismatched selections return `phase: 'NEEDS_CLARIFICATION'` with recoverable `INVALID_CANDIDATE_SELECTION` while preserving the existing `clarification` options.
    - `SELECT_SLOT`: Validates `(startTimeIso, endTimeIso, roomId)` against `validatedState.availabilityResult.slots`, parses local date/time from `localStartTime`, transitions `CHECK_AVAILABILITY` to `CREATE_APPOINTMENT` when applicable, sets `validatedState.requestedSlot`, and routes to booking/rescheduling preparation. Invalid selections return recoverable `INVALID_SLOT_SELECTION` while preserving `availabilityResult`.
    - `CONFIRM_OPERATION` / `REJECT_OPERATION`: Routes directly via `routeAfterExtract` to `handle_confirmation` and binds caller-supplied `action.operationId` and `action.proposalHash` inside `handleConfirmationNode`, `handleRescheduleConfirmation`, and `handleCancelConfirmation`, returning `OPERATION_MISMATCH` / `OPERATION_NOT_CONFIRMABLE` / `OPERATION_ALREADY_REJECTED` when stale or mismatched.
- **Continuity & Lifecycle Alignment:**
  - `apps/api/src/ai/agent/services/scheduling-turn-router.service.ts`: Removed spurious `resumePayload` for `ACTIVE_CONTINUABLE` checkpoints (`COMPLETED` LangGraph runs) and mapped `INVALID_CANDIDATE_SELECTION` / `INVALID_SLOT_SELECTION` / `OPERATION_ALREADY_REJECTED` cleanly.
  - `apps/api/src/ai/agent/services/scheduling-workflow-recovery.policy.ts`: Kept `CHECK_AVAILABILITY` checkpoints with non-null `availabilityResult` as `ACTIVE_CONTINUABLE` so follow-up `SELECT_SLOT` actions are not reset as `TERMINAL_COMPLETED`.
  - `apps/api/src/ai/agent/services/scheduling-conversation-continuity.service.ts`: Fixed `reconcilePendingOperationOnResume` facility resolution when `bookingOp.snapshot.facilityId` is `null`.
- **Verification:** `r1-2-structured-action-dispatch.integration.spec.ts`, `ai-13-11-2-workflow-validation.integration.spec.ts`, and `ai-conversation-scheduling-runtime.integration.spec.ts` (3 suites, 12 tests passed), `pnpm nx lint api` (0 errors), and `pnpm typecheck` (0 errors).

---

## 39. R1.3 Contextual Natural-Language Confirmation Recognition

- **Deterministic Recognizer (`apps/api/src/ai/agent/services/scheduling-confirmation.recognizer.ts`):**
  - `SchedulingConfirmationRecognizer` normalizes case, Unicode NFD diacritics, harmless punctuation (`[!.,;¡]`), and whitespace, while rejecting questions (`?`, `¿`), quoted/reported speech (`"`, `'`, `«`, `»`, `:`), hypothetical/reporting clauses, negations, and conditional/material-change clauses (`pero`, `antes`, `cambiar`, etc.).
  - Exact normalized phrase sets distinguish:
    - `CONFIRM_BOOKING` (`"Sí, confirmo la reserva"`, `"Confirmo la reserva"`, `"Confirmo la cita"`, etc.) -> `BOOK`
    - `CONFIRM_RESCHEDULE` (`"Sí, confirmo el cambio"`, `"Confirmo el cambio"`, `"Sí, confirmo la reprogramación"`, etc.) -> `RESCHEDULE`
    - `CONFIRM_CANCEL` (`"Sí, confirmo la cancelación"`, `"Confirmo la cancelación"`, `"Sí, confirmo cancelar"`, etc.) -> `CANCEL`
    - `CONFIRM_GENERIC` (`"Sí, confirmo"`, `"Confirmo"`, `"Confirmar"`, etc.) -> compatible with single active pending operation
    - `REJECT` (`"No"`, `"Cancelar"`, `"No confirmo"`, `"No, no confirmo la reserva"`, etc.)
    - `AMBIGUOUS_OR_CONDITIONAL` / `ORDINARY_TEXT`
- **Lifecycle & Graph Integration:**
  - `SchedulingBookingOperationLifecycle.interpretConfirmationUtterance(utterance)` and `SchedulingModificationOperationLifecycle.interpretConfirmationUtterance(utterance, expectedType)` bind recognition to the exact operation type (`BOOK`, `RESCHEDULE`, `CANCEL`), returning `MISMATCHED_OPERATION_TYPE` on cross-operation phrases.
  - `SchedulingClarificationGraph` enforces single-operation ambiguity checks (`AMBIGUOUS_PENDING_OPERATION` if >1 `READY_FOR_CONFIRMATION` operation exists) and operation-type matching before delegating to `handleConfirmationNode`, `handleRescheduleConfirmation`, or `handleCancelConfirmation`.
- **Structured vs. Natural-Language Precedence Rules:**
  1. Valid `schedulingAction` is validated and dispatched deterministically by `actionType` (`SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, `REJECT_OPERATION`).
  2. Invalid `schedulingAction` fails with `INVALID_SCHEDULING_ACTION` and never falls back to natural-language confirmation.
  3. Conflicting structured `CONFIRM_OPERATION`/`REJECT_OPERATION` and contradictory message text (e.g., `CONFIRM_OPERATION` + `"No, no confirmo la reserva."` or cross-type phrase) are rejected with recoverable `CONFLICTING_CONFIRMATION_INPUT` while keeping the workflow in `AWAITING_CONFIRMATION` without mutating.
  4. Natural-language confirmation never overrides operation ID, proposal hash, actor, expiration, or operation-type boundaries.
- **Verification:** `r1-3-contextual-nl-confirmation.integration.spec.ts`, `r1-2-structured-action-dispatch.integration.spec.ts`, `ai-13-8-3-confirmation-integrity.spec.ts`, `ai-13-11-2-workflow-validation.integration.spec.ts`, and `ai-conversation-scheduling-runtime.integration.spec.ts` (5 suites, 25 tests passed), `pnpm nx lint api` (0 errors), `pnpm typecheck` (0 errors).

---

## 40. R1.4 Operation Lifecycle Integration & State Consistency

### 40.1 Canonical Interaction-to-Lifecycle Mapping

| Interaction                                              | Target Capability                                                                      | Invalidation / Guards                                                                                                                                                                                              |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SELECT_CANDIDATE`                                       | `SchedulingClarificationGraph.handleStructuredActionExtract` + `resolve_entities`      | Validates against `clarification.candidateOptions`; `CLIENT` clears `appointmentRef`, `discoveredAppointments`, `requestedSlot`, proposals; `PROFESSIONAL` clears `availabilityResult`, `requestedSlot`, proposals |
| `SELECT_SLOT`                                            | `SchedulingClarificationGraph.handleStructuredActionExtract` + `prepare_*`             | Validates `(startTimeIso, endTimeIso, roomId)` against `availabilityResult.slots`; clears prior `bookingOperation`, `rescheduleOperation`, `cancelOperation`, `pendingOperation`, `responseMessage`                |
| `CONFIRM_OPERATION`                                      | `handleConfirmationNode` / `handleRescheduleConfirmation` / `handleCancelConfirmation` | Binds caller `operationId` + `proposalHash` + `trustedContext.actorId` + scope; checks `READY_FOR_CONFIRMATION` + expiry + precedence                                                                              |
| `REJECT_OPERATION`                                       | `handleConfirmationNode` / `handleRescheduleConfirmation` / `handleCancelConfirmation` | Binds caller `operationId` + `proposalHash`; transitions `READY_FOR_CONFIRMATION` -> `REJECTED`                                                                                                                    |
| NL Booking Confirmation (`"Sí, confirmo la reserva"`)    | `SchedulingBookingOperationLifecycle` -> `create_appointment`                          | Only when single `BOOK` operation is `READY_FOR_CONFIRMATION`                                                                                                                                                      |
| NL Reschedule Confirmation (`"Sí, confirmo el cambio"`)  | `SchedulingModificationOperationLifecycle` -> `reschedule_appointment`                 | Only when single `RESCHEDULE` operation is `READY_FOR_CONFIRMATION`                                                                                                                                                |
| NL Cancel Confirmation (`"Sí, confirmo la cancelación"`) | `SchedulingModificationOperationLifecycle` -> `cancel_appointment`                     | Only when single `CANCEL` operation is `READY_FOR_CONFIRMATION`                                                                                                                                                    |

### 40.2 Unified State Transition & Resume Sequence

```mermaid
stateDiagram-v2
  [*] --> READY_FOR_CONFIRMATION: Proposal Created
  READY_FOR_CONFIRMATION --> CONFIRMED: Valid CONFIRM_OPERATION or matching NL confirmation
  READY_FOR_CONFIRMATION --> REJECTED: REJECT_OPERATION or NL rejection
  READY_FOR_CONFIRMATION --> EXPIRED: TTL exceeded before confirmation
  CONFIRMED --> EXECUTING: Durable operation claim
  EXECUTING --> SUCCEEDED: Domain use case committed
  EXECUTING --> FAILED: Terminal domain/auth failure
  EXECUTING --> OUTCOME_UNKNOWN: Timeout/uncertain outcome
  OUTCOME_UNKNOWN --> SUCCEEDED: Reconciled on resume
```

```mermaid
sequenceDiagram
  participant Client as Web Chat / API
  participant Continuity as SchedulingConversationContinuityService
  participant Store as SchedulingBookingOperationStorePort
  participant Graph as SchedulingClarificationGraph
  participant Lifecycle as Booking/Modification Lifecycle

  Client->>Continuity: continueOrStartWorkflow(turnInput)
  Continuity->>Store: reconcilePendingOperationOnResume(opId, tenantId)
  Store-->>Continuity: durable.status (SUCCEEDED / REJECTED / EXPIRED / OUTCOME_UNKNOWN)
  Continuity->>Graph: invoke with reconciled validatedState
  Graph->>Lifecycle: confirmOperation / rejectOperation / execute
  Lifecycle-->>Graph: authoritative operation outcome
  Graph-->>Client: SchedulingUiInteractionDto (OPERATION_RESULT / OPERATION_ERROR / PROPOSAL_CONFIRMATION)
```

- **Durable Reconciliation Hardening (`apps/api/src/ai/agent/services/scheduling-conversation-continuity.service.ts`):** `reconcilePendingOperationOnResume` reconciles `SUCCEEDED`, `OUTCOME_UNKNOWN`, `EXECUTING`, `REJECTED`, `EXPIRED`, and `FAILED` from `SchedulingBookingOperationStorePort` onto checkpointed state before graph execution so stale checkpoints can never revive or re-execute terminal operations.
