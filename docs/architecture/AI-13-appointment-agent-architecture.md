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
