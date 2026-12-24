# AI-OPTIONAL-PRO-01 — Optional Professional Assignment Architecture Audit & Implementation Plan

**Document ID:** `AI-OPTIONAL-PRO-01`
**Date:** 2026-12-23
**Status:** Read-Only Architecture Audit Complete
**Scope:** Appointment Domain, Persistence, Professional Resolution, Availability/Booking Invariants, API & Frontend Contracts, LangGraph Scheduling Workflow, Security, and Test Coverage

---

## 1. Executive Summary

### Audit Conclusion

**Decision: `READY WITH OPEN BUSINESS DECISIONS`**

Kynergy's current scheduling stack **does not support optional or deferred professional assignment (`therapistId = null`) at any layer**. A non-empty `therapistId` is strictly enforced across the PostgreSQL schema (`appointments.therapist_id TEXT NOT NULL`), Prisma models, `Appointment` domain aggregate, `CreateAppointmentHandler`, `ConflictDetectionService`, `AppointmentsController`, `AppointmentBookingWizard`, `CreateTreatmentSessionFromAppointmentHandler`, and the LangGraph `SchedulingClarificationGraph`.

However, the audit reveals a critical architectural distinction between **two separable capabilities**:

1. **Pool-Based / Role-Based / No-Preference Resolution (Concrete Professional Selected at Slot Time):**
   - **Verified existing behavior:** `SlotFinderEngine.findCompatibleCombinations` (`packages/core/src/scheduling/domain/services/slot-finder.engine.ts:80-134`) already accepts `therapistIds: string[]`, and `ProposalConfirmationDetails.professionalLabel` (`apps/web/src/modules/intelligence/assistant/types/scheduling-interaction.types.ts:62`) is already optional.
   - **Proposed behavior:** Distinguishing `ROLE_PREFERENCE` (e.g., "a therapist") and `NO_PREFERENCE` / `ANY_ELIGIBLE_PROFESSIONAL` from `SPECIFIC_PROFESSIONAL` in the LangGraph workflow allows querying all active eligible professionals in the tenant, finding available slots across the pool, and binding the chosen slot's concrete `therapistId` before booking confirmation. **This requires zero database schema changes and preserves all existing appointment, availability, and kinesiology invariants.**

2. **Persistent Unassigned Appointment Requests (`therapistId = null`):**
   - **Verified existing behavior:** Not supported. Moreover, `Client` (`prisma/schema.prisma`) lacks a `tenantId` column, `Facility` does not exist in `prisma/schema.prisma`, `AppointmentsController` does not enforce `tenantId`/`facilityId`, and `AppointmentStatus` has no `PENDING_ASSIGNMENT` state.
   - **Unverified business decisions:** Whether the business permits creating an unconfirmed/unassigned appointment when zero eligible professionals exist, whether a receptionist may confirm an unassigned request without assigning a professional, and what room/capacity rules apply.

---

## 2. Current Architecture and Execution Path

### 2.1 End-to-End Scheduling Request Flow (Current State)

```mermaid
flowchart TD
    U[User / Receptionist / Client] --> API[AiConversationController / AppointmentsController]
    API --> TR[SchedulingTurnRouterService]
    TR --> CC[SchedulingConversationContinuityService]
    CC --> CP[(PrismaLangGraphCheckpointerAdapter)]
    CC --> LG[LangGraphExecutionService -> SchedulingClarificationGraph]

    LG --> EXT[extractNode: SchedulingIntentExtractorService]
    EXT --> NORM[normalizeNode: SchedulingEntityNormalizerService]
    NORM -->|assignedProfessional ABSENT on CREATE_APPOINTMENT| CLARIFY[request_clarification: NEEDS_CLARIFICATION]
    NORM -->|READY_FOR_ACTION or CHECK_AVAILABILITY| RES[resolveEntitiesNode: SchedulingIdentityResolverService]

    RES -->|SearchUsersUseCase via email/displayName| LOOKUP[IdentityProfessionalLookupAdapter]
    LOOKUP -->|0 matches / role word / no preference| CLARIFY
    LOOKUP -->|>1 matches| DISAMBIG[NEEDS_CLARIFICATION + candidateOptions]
    LOOKUP -->|1 active match in tenant| AVAIL[checkAvailabilityNode / prepareBookingNode]

    AVAIL -->|professionalRef.id missing| CLARIFY
    AVAIL -->|professionalRef.id present| SAV[SchedulingAvailabilityService -> SlotFinderEngine]
    SAV -->|Slots available| PROP[Create PendingBookingOperation -> AWAITING_CONFIRMATION]
    PROP -->|User confirms| EXEC[executeBookingNode -> SchedulingBookingService]
    EXEC -->|withSlotLock + CreateAppointmentHandler| DB[(PostgreSQL: appointments.therapist_id NOT NULL)]
```

### 2.2 Evidence Classification Legend

Throughout this report:

- **Verified existing behavior** is backed by direct file paths and line numbers observed in the repository.
- **Inferred behavior** is deduced from observed code paths without live runtime execution.
- **Proposed behavior** describes recommended target-state changes for Phase 2+.
- **Unverified business decisions** require product/clinical sign-off before implementation.

---

## 3. Relevant Source Files and Exact Line References

| Layer                     | File Path                                                                                                      | Key Symbols & Line References                                                                                                                                                                                                                   |
| ------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Database / Migrations** | `prisma/migrations/20260729000000_init_base_tables/migration.sql`                                              | `appointments.therapist_id TEXT NOT NULL` (`L113-129`); `treatment_sessions.therapist_id TEXT NOT NULL` (`L143-163`)                                                                                                                            |
| **Database / Migrations** | `prisma/migrations/20261104000000_align_treatment_sessions_and_scheduling_schema/migration.sql`                | `recurrence_series.therapist_id TEXT` (`L36-46`)                                                                                                                                                                                                |
| **Database / Migrations** | `prisma/migrations/20261218000000_add_ai_scheduling_booking_operations/migration.sql`                          | `ai_scheduling_booking_operations` table (`L1-30`)                                                                                                                                                                                              |
| **Prisma Schema**         | `prisma/schema.prisma`                                                                                         | `User` (`L35-54`), `AppointmentStatus` (`L180-189`), `RecurrenceSeries` (`L209-238`), `Appointment` (`L256-284`), `Room` (`L299-317`), `TreatmentSession` (`L350`), `AiSchedulingBookingOperation` (`L1620-1642`)                               |
| **Core Domain**           | `packages/core/src/scheduling/domain/appointment/appointment.aggregate.ts`                                     | `CreateAppointmentProps` (`L24-27`), `Appointment.create` (`L77-79`), `confirm` (`L222-232`), `checkIn` (`L238-252`), `assignTherapist` (`L398-400`)                                                                                            |
| **Core Domain**           | `packages/core/src/scheduling/domain/value-objects/appointment-status.enum.ts`                                 | `AppointmentStatus` (`L4-13`)                                                                                                                                                                                                                   |
| **Core Domain**           | `packages/core/src/scheduling/domain/recurrence/recurrence-series.aggregate.ts`                                | `RecurrenceSeries` (`L15-31, L61-63`)                                                                                                                                                                                                           |
| **Core Domain Services**  | `packages/core/src/scheduling/domain/services/conflict-detection.service.ts`                                   | `ConflictDetectionService.detectConflicts` (`L68-205`)                                                                                                                                                                                          |
| **Core Domain Services**  | `packages/core/src/scheduling/domain/services/slot-finder.engine.ts`                                           | `SlotFinderEngine.findCompatibleCombinations` (`L80-134`)                                                                                                                                                                                       |
| **Core Domain Services**  | `packages/core/src/scheduling/domain/services/therapist-availability-evaluator.service.ts`                     | `TherapistAvailabilityEvaluator.evaluate` (`L25-97`)                                                                                                                                                                                            |
| **Core Domain Services**  | `packages/core/src/scheduling/domain/services/room-availability-evaluator.service.ts`                          | `RoomAvailabilityEvaluator.evaluate` (`L25-106`)                                                                                                                                                                                                |
| **Core Domain Services**  | `packages/core/src/scheduling/domain/services/business-calendar.service.ts`                                    | `BusinessCalendarService` (`L13-53`)                                                                                                                                                                                                            |
| **Core Application**      | `packages/core/src/scheduling/application/appointment/handlers/create-appointment.handler.ts`                  | `CreateAppointmentHandler` (`L94-114`)                                                                                                                                                                                                          |
| **Core Application**      | `packages/core/src/scheduling/application/appointment/handlers/get-reception-daily-schedule.handler.ts`        | `appointmentsByTherapist[dto.therapistId]` (`L44-49`)                                                                                                                                                                                           |
| **Core Persistence**      | `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-appointment.repository.ts` | `findConflictingAppointments`, `findAppointmentsForTherapist` (`L52-88`), optimistic lock `save` (`L165-179`)                                                                                                                                   |
| **Core Persistence**      | `packages/core/src/scheduling/infrastructure/persistence/prisma/mappers/prisma-appointment.mapper.ts`          | `therapistId` mapping (`L29, L49`)                                                                                                                                                                                                              |
| **Core Kinesiology**      | `packages/core/src/kinesiology/application/handlers/create-treatment-session-from-appointment.handler.ts`      | `appointmentRef.therapistId` -> `TreatmentSession.create` (`L76`)                                                                                                                                                                               |
| **API Scheduling**        | `apps/api/src/scheduling/scheduling.module.ts`                                                                 | `DefaultTherapistScheduleRepository` (`L56-83`), `BookingIdempotencyPolicy` (`L95`)                                                                                                                                                             |
| **API Scheduling**        | `apps/api/src/scheduling/controllers/appointments.controller.ts`                                               | `formatStaffDisplayName` (`L74-96`), `createAppointment` (`L202-269`), `rescheduleAppointment` (`L272-321`), `checkConflict` (`L511-559`), `findAvailableSlots` (`L562-637`), `enrichAppointmentDtos` (`L730-852`)                              |
| **API Scheduling**        | `apps/api/src/scheduling/dto/zod-schemas.ts`                                                                   | `CreateRecurrenceSeriesSchema` (`L11`), `EditSingleOccurrenceSchema` (`L32`), `EditFutureOccurrencesSchema` (`L44`)                                                                                                                             |
| **API AI Agent**          | `apps/api/src/ai/agent/contracts/scheduling-intent.taxonomy.ts`                                                | `CHECK_AVAILABILITY` (`L32`), `CREATE_APPOINTMENT` (`L40`)                                                                                                                                                                                      |
| **API AI Agent**          | `apps/api/src/ai/agent/adapters/identity-professional-lookup.adapter.ts`                                       | `PROFESSIONAL_ROLES` (`L10`), `formatDisplayNameFromEmail` (`L16-23`), `searchProfessionals` (`L36-91`), `getProfessionalById` (`L93-134`)                                                                                                      |
| **API AI Agent**          | `apps/api/src/ai/agent/adapters/client-module-lookup.adapter.ts`                                               | `Client` missing `tenantId` note (`L11-12, L57-68`)                                                                                                                                                                                             |
| **API AI Agent**          | `apps/api/src/ai/agent/services/scheduling-identity-resolver.service.ts`                                       | `invalidateIfNameChanged` (`L22-33`), `resolveProfessional` (`L73-106`), `classifyCandidates` (`L108-149`)                                                                                                                                      |
| **API AI Agent**          | `apps/api/src/ai/agent/services/scheduling-availability.service.ts`                                            | `checkAvailability` (`L76-80, L127-153`)                                                                                                                                                                                                        |
| **API AI Agent**          | `apps/api/src/ai/agent/services/scheduling-booking.service.ts`                                                 | `executeConfirmedBookingInner` (`L132-313`), `reconcileOperation` (`L320-409`)                                                                                                                                                                  |
| **API AI Agent**          | `apps/api/src/ai/agent/adapters/prisma-scheduling-booking-operation-store.adapter.ts`                          | `acquireForExecution` (`L38-123`), `withSlotLock` (`L189-208`)                                                                                                                                                                                  |
| **API AI Agent**          | `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`                                               | Graph wiring (`L127-205`), `extractNode` (`L433-647`), `normalizeNode` (`L774-828`), `resolveEntitiesNode` (`L956-1020`), `handleResolutionOutcome` (`L1022-1068`), `prepareBookingNode` (`L1124-1363`), `checkAvailabilityNode` (`L3067-3277`) |
| **API AI Agent**          | `apps/api/src/ai/agent/services/scheduling-turn-router.service.ts`                                             | `executeSchedulingTurn` (`L90-235`), `mapStateToUiInteraction` (`L255-558`)                                                                                                                                                                     |
| **API AI Security**       | `apps/api/src/ai/agent/security/trusted-execution-context.service.ts`                                          | `buildTrustedContext` (`L62-116`)                                                                                                                                                                                                               |
| **Frontend Scheduling**   | `apps/web/src/modules/scheduling/types/scheduling.types.ts`                                                    | `AppointmentModel` (`L46-66`), `CreateAppointmentInputDTO` (`L77-85`), `RescheduleAppointmentInputDTO` (`L87-93`)                                                                                                                               |
| **Frontend Scheduling**   | `apps/web/src/modules/scheduling/api/scheduling-api.ts`                                                        | `rescheduleAppointment` drops `newTherapistId` (`L94-110`)                                                                                                                                                                                      |
| **Frontend Scheduling**   | `apps/web/src/modules/scheduling/schemas/appointment-booking.schema.ts`                                        | `therapistId` required (`L15`)                                                                                                                                                                                                                  |
| **Frontend Scheduling**   | `apps/web/src/modules/scheduling/components/appointment-booking-wizard.tsx`                                    | Step 3 therapist validation (`L59, L241, L250, L725-756`)                                                                                                                                                                                       |
| **Frontend Scheduling**   | `apps/web/src/modules/scheduling/components/appointment-card.tsx`                                              | Conditional therapist render (`L146-151`)                                                                                                                                                                                                       |
| **Frontend Scheduling**   | `apps/web/src/modules/scheduling/components/appointment-detail-drawer.tsx`                                     | Conditional therapist render (`L350-355`)                                                                                                                                                                                                       |
| **Frontend Intelligence** | `apps/web/src/modules/intelligence/assistant/types/scheduling-interaction.types.ts`                            | `AvailabilitySlotsInteraction.therapistLabel` (`L37-45`), `ProposalConfirmationDetails.professionalLabel` (`L57-66`)                                                                                                                            |
| **Frontend Intelligence** | `apps/web/src/modules/intelligence/assistant/schemas/scheduling-interaction.schemas.ts`                        | `therapistLabel` required (`L48-68`), `professionalLabel` optional (`L71-81`)                                                                                                                                                                   |
| **Frontend Intelligence** | `apps/web/src/modules/intelligence/assistant/components/appointment-detail-card.tsx`                           | Conditional `professionalLabel` render (`L93-100`)                                                                                                                                                                                              |

---

## 4. Appointment Domain and Persistence Findings (`AI-OPTIONAL-PRO-01`)

### 4.1 Dependency Map: Every Layer Assuming Mandatory Professional

| Layer                   | Mandatory Field / Assumption                                                                                                                                                                              | Verified Evidence                                                                                                                                                                        | Impact of `professionalId = null`                                                                                                                      |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **PostgreSQL**          | `appointments.therapist_id TEXT NOT NULL`                                                                                                                                                                 | `prisma/migrations/20260729000000_init_base_tables/migration.sql:113-129`                                                                                                                | DB rejects `NULL` inserts.                                                                                                                             |
| **Prisma Schema**       | `Appointment.therapistId String` & `RecurrenceSeries.therapistId String`                                                                                                                                  | `prisma/schema.prisma:209-238, 256-284`                                                                                                                                                  | Prisma Client types and queries require `string`.                                                                                                      |
| **Domain Aggregate**    | `Appointment.create` throws `'Therapist ID cannot be empty.'`; `assignTherapist` throws if empty                                                                                                          | `appointment.aggregate.ts:24-27, 42-46, 77-79, 398-400`                                                                                                                                  | Cannot instantiate or reconstitute `Appointment` without `therapistId`.                                                                                |
| **Core Application**    | `CreateAppointmentCommandInput.therapistId: string`, `AppointmentDTO.therapistId: string`, `GetReceptionDailyScheduleHandler`                                                                             | `create-appointment.command.ts:7`, `appointment.dto.ts:23`, `get-reception-daily-schedule.handler.ts:44-49`                                                                              | `appointmentsByTherapist[dto.therapistId]` fails or groups under `'null'`/`'undefined'`.                                                               |
| **Core Persistence**    | `PrismaAppointmentMapper`, `PrismaAppointmentRepository`                                                                                                                                                  | `prisma-appointment.mapper.ts:29, 49`, `prisma-appointment.repository.ts:52-88`                                                                                                          | Conflict & therapist-schedule queries assume `string`.                                                                                                 |
| **Kinesiology & Sales** | `CreateTreatmentSessionFromAppointmentHandler` passes `appointmentRef.therapistId` to `TreatmentSession.create` (`NOT NULL`)                                                                              | `create-treatment-session-from-appointment.handler.ts:76`, `prisma/schema.prisma:350`, `therapist-treatment-checkout.service.ts:266, 491`, `kinesiology-source-validator.adapter.ts:145` | Checking in / starting a treatment session for an unassigned appointment would fail unless assignment is enforced prior to `CHECKED_IN`/`IN_PROGRESS`. |
| **Scheduling API**      | `AppointmentsController.createAppointment` & `checkConflict` throw `BadRequestException` if `!therapistId`; `findAvailableSlots` falls back to `['therapist-1']`                                          | `appointments.controller.ts:215, 224-227, 518, 528-531, 620`                                                                                                                             | HTTP endpoints reject unassigned creation & conflict checks.                                                                                           |
| **AI Agent**            | Contracts (`z.string().trim().min(1)`), `SchedulingAvailabilityService`, `SchedulingBookingService`, `PrismaSchedulingBookingOperationStoreAdapter.withSlotLock`, `SchedulingAppointmentDiscoveryService` | `scheduling-availability.contract.ts:53-55`, `scheduling-booking.service.ts:211-244`, `prisma-scheduling-booking-operation-store.adapter.ts:191-199`                                     | Cannot check availability, hash proposal, acquire slot lock, or book without `therapistId`.                                                            |
| **Frontend**            | `AppointmentModel.therapistId: string`, `AppointmentBookingWizard`, `AvailabilitySlotsInteraction.therapistLabel`                                                                                         | `scheduling.types.ts:52, 79`, `appointment-booking.schema.ts:15`, `scheduling-interaction.schemas.ts:52`                                                                                 | Booking wizard blocks progression; `AppointmentCard` & `AppointmentDetailDrawer` silently omit therapist row.                                          |

### 4.2 Existing Appointment Statuses and Transitions

**Verified existing behavior** (`appointment-status.enum.ts:4-13`, `appointment.aggregate.ts:222-436`, `prisma/schema.prisma:180-189`):

- Statuses: `SCHEDULED` (initial), `CONFIRMED`, `CHECKED_IN`, `IN_PROGRESS`, `COMPLETED` (terminal), `CANCELLED` (terminal), `NO_SHOW` (terminal), `RESCHEDULED`.
- `confirm()`: `SCHEDULED | RESCHEDULED -> CONFIRMED`.
- `checkIn()`: `SCHEDULED | CONFIRMED | RESCHEDULED -> CHECKED_IN`.
- `assignTherapist(newTherapistId)`: allowed in any non-terminal state (`assertNonTerminalState`).
- **Implication:** There is no `PENDING_ASSIGNMENT` or `PENDING_CONFIRMATION` status. Also, no `Facility` model or `Appointment.tenantId` column exists in `prisma/schema.prisma`.

---

## 5. Professional Resolution Findings (`AI-OPTIONAL-PRO-02`)

### 5.1 Current Resolution & Eligibility Mechanics

**Verified existing behavior:**

- `IdentityProfessionalLookupAdapter` (`apps/api/src/ai/agent/adapters/identity-professional-lookup.adapter.ts:10, 36-134`) queries `SearchUsersUseCase` with `status: UserStatus.ACTIVE` for each role in `PROFESSIONAL_ROLES = ['Therapist', 'Trainer', 'THERAPIST', 'TRAINER']`.
- It enforces `user.tenantId === params.trustedContext.tenantId` (`L67, L115`).
- Because `SearchUsersUseCase` (`apps/api/src/platform/identity/use-cases/admin/search-users.use-case.ts:24-34`) does not return `fullName`/`firstName`/`lastName`, the adapter derives `displayName` from `user.email` via `formatDisplayNameFromEmail(user.email)` (`L16-23, L70`) and matches `normalizedDisplay.includes(normalizedQuery) || emailLocal.includes(normalizedQuery)` (`L70-75`).
- **Service & Facility Eligibility:** **Not implemented.** `ProfessionalLookupSummary` (`scheduling-identity-lookup.port.ts:12-16`) has no `roles`, `serviceTypes`, or `facilityIds`. `DefaultTherapistScheduleRepository` (`scheduling.module.ts:56-83`) synthesizes a 24/7 schedule for any `therapistId`.
- **Facility/Service-Level Capacity Model:** **Does not exist** independent of professional availability.

### 5.2 Professional-Resolution Decision Table

| Concept / Scenario                                       | Current Behavior (Verified)                                                                                   | Gap                                                               | Recommended Behavior (Proposed)                                                                                          |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| **Professional identity** (e.g., "Gio")                  | Matches email/derived display name across `Therapist`/`Trainer` roles; `UNIQUE_MATCH` binds `professionalRef` | Relies on email-derived name; no full-name field                  | Preserve exact identity resolution; consider exposing user profile name if available                                     |
| **Professional role** (e.g., "Therapist", "Trainer")     | Treated as a name query (`NO_MATCH`) or `ABSENT` (`MISSING_REQUIRED_FIELD`)                                   | Role word is confused with a person's name or rejected            | Classify as `ROLE_PREFERENCE` (`Therapist` or `Trainer`); query active tenant users with that role                       |
| **Service** (e.g., "kinesiology")                        | Mapped to `AppointmentTypeEnum` (`KINESIOLOGY`, etc.) for booking, not for professional filtering             | No therapist-to-service eligibility table exists                  | Document limitation; filter by role/service if eligibility metadata is added, otherwise use all active professionals     |
| **Professional preference** ("no preference" / "anyone") | Treated as `NO_MATCH` or `ABSENT`, forcing `NEEDS_CLARIFICATION`                                              | Cannot express `NO_PREFERENCE` / `ANY_ELIGIBLE_PROFESSIONAL`      | Classify as `NO_PREFERENCE`; query all active professionals in `PROFESSIONAL_ROLES` for the tenant                       |
| **Multiple matching professionals**                      | For named query: `MULTIPLE_MATCHES` -> disambiguation (`candidateOptions`, max 5)                             | For role/no-preference: no pool-availability aggregation          | Named query: keep disambiguation. Role/no-preference: pass `therapistIds` pool to `SlotFinderEngine`                     |
| **No eligible professionals exist**                      | Returns `NO_MATCH` (`"No active professional matched..."`)                                                    | Cannot distinguish zero professionals in tenant from typo in name | Return explicit `NO_ELIGIBLE_PROFESSIONALS` outcome; surface honest message (or `UNASSIGNED_REQUEST` if Tier 2 approved) |

---

## 6. Availability and Booking Invariant Findings (`AI-OPTIONAL-PRO-03`)

### 6.1 Verified Invariants

1. **4D Conflict Detection** (`conflict-detection.service.ts:68-205`):
   - `BusinessCalendarService.isClinicOpen(requestedRange)`
   - `TherapistAvailabilityEvaluator`: working hours, vacations, overrides, breaks, and non-terminal appointment overlaps + turnaround buffer.
   - `RoomAvailabilityEvaluator`: `RoomStatus.AVAILABLE`, maintenance, `capacity >= requiredCapacity`, `features`, and **exclusive 1-appointment-per-room** overlap check.
   - `ClientAvailabilityEvaluator`: non-terminal client appointment overlaps.
2. **Concurrency Safety:**
   - No PostgreSQL `EXCLUDE` constraint on `appointments`.
   - Standard REST uses read-then-write + optimistic locking (`version` check in `PrismaAppointmentRepository.save:165-179`).
   - AI booking uses `PrismaSchedulingBookingOperationStoreAdapter.withSlotLock` (`L189-208`) with sorted `pg_advisory_xact_lock` on `therapist:<id>:<date>` and `room:<id>:<date>`.
3. **Durable Idempotency & Ambiguous Outcomes:**
   - `ai_scheduling_booking_operations` (`acquireForExecution`, `L38-123`) enforces `idempotency_key` uniqueness, `proposal_hash` verification (`PAYLOAD_MISMATCH`), and `OUTCOME_UNKNOWN` reconciliation (`reconcileOperation`, `L320-409`).
   - **Critical gap:** `CreateAppointmentHandler` uses in-memory `BookingIdempotencyPolicy` (`booking-idempotency.policy.ts:4-21`) when invoked outside the AI durable store.

### 6.2 State Distinction (Must Never Be Conflated)

| State                                          | Meaning in Current System                                                                                 | Must Remain True Under Optional Assignment                                                                                  |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **1. Requested date & time**                   | User's unverified temporal preference (`preferredDateIso`, `preferredTime24h`)                            | Never implies availability or reservation.                                                                                  |
| **2. Verified available slot**                 | Output of `SlotFinderEngine` / `ConflictDetectionService` for concrete `(therapistId, roomId, timeRange)` | Cannot be fabricated without a real `SlotFinderEngine` check.                                                               |
| **3. Reserved slot**                           | Transient `pg_advisory_xact_lock` inside `executeConfirmedBookingInner`                                   | Held only during transaction execution; no long-lived soft-hold table exists.                                               |
| **4. Confirmed appointment**                   | `Appointment` persisted in DB (`SCHEDULED` or `CONFIRMED` with valid `therapistId`, `roomId`, `clientId`) | Must never be claimed unless `CreateAppointmentHandler` persisted it and returned an ID.                                    |
| **5. Appointment request awaiting assignment** | **Does not exist today**                                                                                  | If introduced (Tier 2), must be explicitly distinguishable from `CONFIRMED` and must not reserve a professional's calendar. |

### 6.3 Rules That Must Remain Unchanged

- Never confirm an appointment without a persisted `Appointment` record.
- Never claim slot availability without running `ConflictDetectionService` / `SlotFinderEngine`.
- Never bypass `RoomAvailabilityEvaluator` or `ClientAvailabilityEvaluator` overlap checks.
- Never weaken `ai_scheduling_booking_operations` `proposalHash` verification or `OUTCOME_UNKNOWN` reconciliation.
- Never invoke `CreateTreatmentSessionFromAppointmentHandler` without a non-null `therapistId`.

---

## 7. API and Frontend Contract Findings (`AI-OPTIONAL-PRO-04`)

### 7.1 API Contracts (`apps/api/src/scheduling/`)

- `AppointmentsController.createAppointment` (`L202-269`) and `checkConflict` (`L511-559`) manually validate `req.body` and reject missing `therapistId` with `400 BadRequestException`.
- `AppointmentsController.rescheduleAppointment` (`L272-321`) only reads `newStartTime`, `newEndTime`, `newRoomId` — **it ignores `newTherapistId`**, meaning single-appointment therapist assignment/reassignment is not exposed on this endpoint.
- `AppointmentsController.findAvailableSlots` (`L562-637`) defaults `therapistIds` to hardcoded `['therapist-1']` when `therapistId` is omitted.
- `CreateRecurrenceSeriesRequestDto` (`L46-52`) and `CreateRecurrenceSeriesSchema` (`zod-schemas.ts:11`) require `therapistId`.
- `packages/types` and `packages/validation` contain no scheduling contracts.

### 7.2 Frontend Contracts (`apps/web/src/modules/scheduling/` & `intelligence/`)

- `AppointmentModel.therapistId` (`scheduling.types.ts:52`) and `CreateAppointmentInputDTO.therapistId` (`L79`) are required `string`.
- `schedulingApi.rescheduleAppointment` (`scheduling-api.ts:94-110`) drops `newTherapistId` before sending `PATCH`.
- `AppointmentBookingWizard` (`appointment-booking-wizard.tsx:59, 241, 250, 725-756`) requires manual `therapistId` entry at Step 3.
- `AppointmentCard` (`appointment-card.tsx:146-151`) and `AppointmentDetailDrawer` (`appointment-detail-drawer.tsx:350-355`) guard on `{appointment.therapistId && ...}`, **silently hiding** the therapist row rather than displaying `"Unassigned"` / `"Sin asignar"`.
- In `apps/web/src/modules/intelligence/assistant/`:
  - `AvailabilitySlotsInteraction.therapistLabel` (`scheduling-interaction.types.ts:39`, `scheduling-interaction.schemas.ts:52`) is strictly required non-empty, and `AvailabilitySlotSelector` (`L75`) renders a single header `{interaction.therapistLabel} · {interaction.dateIso}` rather than per-slot professional labels.
  - `ProposalConfirmationDetails.professionalLabel` (`scheduling-interaction.types.ts:62`, `scheduling-interaction.schemas.ts:75`) is **already optional**, and `AppointmentDetailCard` (`L93-100`) conditionally renders it.

---

## 8. LangGraph Workflow Findings (`AI-OPTIONAL-PRO-05`)

### 8.1 Current Behavior Across the 6 Audit Scenarios

1. **Valid professional name:** Extracted -> `normalize` (`VALID`) -> `resolveEntitiesNode` (`UNIQUE_MATCH`) -> `check_availability` / `prepare_booking`.
2. **Professional role rather than name (e.g., "a therapist"):** If extracted as `rawProfessionalQuery`, `IdentityProfessionalLookupAdapter.searchProfessionals` searches email/displayName (not `roles`), returning `NO_MATCH` -> `NEEDS_CLARIFICATION`. If `ABSENT`, `CREATE_APPOINTMENT` fails `normalize` (`MISSING_REQUIRED_FIELD`), and `CHECK_AVAILABILITY` blocks in `checkAvailabilityNode` (`L3088-3101`) with `NEEDS_CLARIFICATION`.
3. **No preference (e.g., "any available professional"):** Same as (2) — treated as missing mandatory field (`NEEDS_CLARIFICATION` for `assignedProfessional`).
4. **Specified professional does not exist:** `NO_MATCH` -> `NEEDS_CLARIFICATION` (`field: 'assignedProfessional'`, `candidateOptions: []`).
5. **No eligible professionals exist:** Indistinguishable from (4) — returns `NO_MATCH` -> `NEEDS_CLARIFICATION` asking to verify the name.
6. **Professional exists but is unavailable:** `CHECK_AVAILABILITY` returns `COMPLETED` with `NO_SLOTS` (`slots: []`); `CREATE_APPOINTMENT` searches alternative slots for that same professional and returns `NEEDS_CLARIFICATION` (`field: 'requestedTime'`).

**Key Finding:** Yes, the current graph treats a missing professional as an incomplete mandatory field in **both** `CREATE_APPOINTMENT` (`scheduling-intent.taxonomy.ts:40`, `prepareBookingNode:1185-1201`) and `CHECK_AVAILABILITY` (`checkAvailabilityNode:3088-3101`).

### 8.2 Proposed Backward-Compatible Workflow (Tier 1 + Optional Tier 2)

```mermaid
flowchart TD
    EXT[extractNode: Extract Intent + Professional Preference Mode] --> NORM[normalizeNode]
    NORM -->|Mode = SPECIFIC_PROFESSIONAL| RES_SPEC[resolveEntitiesNode: Match by name/ID]
    NORM -->|Mode = ROLE_PREFERENCE or NO_PREFERENCE| RES_POOL[resolveEntitiesNode: List active eligible professionals by role/tenant]

    RES_SPEC -->|UNIQUE_MATCH| AVAIL_SINGLE[check_availability / prepare_booking: Single therapistId]
    RES_SPEC -->|NO_MATCH| CLARIFY_NAME[NEEDS_CLARIFICATION: Ask/correct name or offer any eligible]
    RES_SPEC -->|MULTIPLE_MATCHES| DISAMBIG[NEEDS_CLARIFICATION: Disambiguate candidates]

    RES_POOL -->|Pool >= 1 professionals| AVAIL_POOL[check_availability / prepare_booking: Pool SlotFinderEngine across therapistIds]
    RES_POOL -->|Pool == 0 professionals| NO_PRO{Tier 2 Unassigned Requests Enabled?}
    NO_PRO -->|No - Tier 1| HONEST_ERR[NEEDS_CLARIFICATION / COMPLETED: No eligible professionals available]
    NO_PRO -->|Yes - Tier 2| UNASSIGNED[Prepare UNASSIGNED_REQUEST PendingBookingOperation]

    AVAIL_POOL -->|User selects slot -> carries slot.therapistId| PROP[AWAITING_CONFIRMATION: Concrete therapistId bound]
    AVAIL_POOL -->|0 slots across pool| NO_SLOTS[Offer alternative dates or Tier 2 UNASSIGNED_REQUEST if approved]
    PROP -->|User confirms| EXEC[executeBookingNode: Standard CreateAppointmentHandler + withSlotLock]
```

**Conceptual Professional Preference Modes (for Phase 2 state/extraction design):**

- `SPECIFIC_PROFESSIONAL`: User named a specific person (preserves 100% of current path).
- `ROLE_PREFERENCE`: User asked for a role (e.g., `Therapist`, `Trainer`); never treated as a person's name.
- `ANY_ELIGIBLE_PROFESSIONAL` / `NO_PREFERENCE`: User explicitly stated no preference or any available professional.
- `UNASSIGNED_REQUEST`: Only applicable if Tier 2 is authorized when `Pool == 0` or no slots exist.

---

## 9. Security Impact Assessment (`AI-OPTIONAL-PRO-06`)

**Verified Security Controls:**

- **AI Endpoints (`AiConversationController`, `TrustedExecutionContextService`, `SchedulingToolBoundaryService`):** Strictly enforce `AuthenticationGuard`, `AuthorizationGuard`, `@RequirePermissions`, frozen `TrustedGraphExecutionContext` (`actorId`, `tenantId`, `facilityId`), and `PROHIBITED_TOOL_ARG_FIELDS` stripping.
- **Professional Lookup (`IdentityProfessionalLookupAdapter`):** Enforces `user.tenantId === trustedContext.tenantId` and `UserStatus.ACTIVE`.
- **Booking Execution (`SchedulingBookingService`):** Revalidates `clientLookup` and `professionalLookup`, enforces `proposalHash` and durable `idempotencyKey`.

**Security Gaps & Risks Identified:**

1. **Cross-Tenant Exposure Risk for Unassigned Appointments:** `Client` (`prisma/schema.prisma`) has no `tenantId` column (`ClientModuleLookupAdapter:11-12`), and `Appointment` has no `tenantId` column. Currently, `IdentityProfessionalLookupAdapter` is the only tenant anchor on an appointment's `therapistId` -> `User.tenantId`. **If `therapistId` becomes `null` (Tier 2), an unassigned `Appointment` has no tenant anchor** unless `tenantId` (and `facilityId` if applicable) is added to `Appointment` and enforced on all queries and assignment mutations.
2. **Scheduling HTTP Controllers Lack Tenant/Facility Scoping:** `AppointmentsController`, `RecurringAppointmentsController`, and `RoomsController` apply `@UseGuards(AuthenticationGuard, AuthorizationGuard)` and `@Roles`/`@Permissions`, but **do not extract or filter by `tenantId` or `facilityId`**.
3. **Mandatory Safeguards for Any Implementation:**
   - Never allow LLM output to supply `tenantId`, `actorId`, `facilityId`, or bypass `TrustedExecutionContextService`.
   - In Tier 1, every candidate in a role/no-preference pool **must** be filtered by `user.tenantId === trustedContext.tenantId` and `UserStatus.ACTIVE`.
   - In Tier 2, `Appointment.tenantId` **must** be persisted from `trustedContext.tenantId` (and authenticated user's `tenantId` in HTTP controllers) and checked on every read, assignment, and lifecycle mutation.

---

## 10. Existing Test Coverage and Gaps (`AI-OPTIONAL-PRO-07`)

### 10.1 Inventory Summary

- `packages/core/src/scheduling/`: 57 test files (aggregate invariants, `ConflictDetectionService`, `SlotFinderEngine`, `CreateAppointmentHandler`, `PrismaAppointmentRepository`).
- `apps/api/src/scheduling/`: 10 test files (`appointments.controller.spec.ts`, `scheduling-business-workflows.e2e.spec.ts`, rooms & recurrence).
- `apps/api/src/ai/agent/__tests__/`: 66 test files (extraction contracts, `scheduling-identity-resolution.spec.ts`, `scheduling-availability.service.spec.ts`, `scheduling-clarification.graph.spec.ts`, `scheduling-booking-idempotency-recovery.integration.spec.ts`, `prisma-langgraph-checkpointer.integration.spec.ts`, `r1-*`..`r3-*` suites).
- `apps/web/src/modules/scheduling/` & `intelligence/`: 13 scheduling test files + 6 assistant scheduling interaction test files.

### 10.2 Key Test Gaps

1. **No tests** distinguishing `ROLE_PREFERENCE` / `NO_PREFERENCE` from `SPECIFIC_PROFESSIONAL` or `ABSENT` in extraction/normalization.
2. **No tests** for `IdentityProfessionalLookupAdapter` listing all active professionals by role/tenant without a name query.
3. **No tests** for `SchedulingAvailabilityService` / `CheckAppointmentAvailabilityToolHandler` / `SlotFinderEngine` aggregating slots across multiple `therapistIds` with deterministic ranking and `SELECT_SLOT` carrying the chosen `therapistId`.
4. **No tests** for `AppointmentBookingWizard`, `AppointmentCard`, `AppointmentDetailDrawer`, or `AvailabilitySlotSelector` displaying per-slot professionals or `"Unassigned"` states.
5. **No tests** (if Tier 2 is pursued) for `therapistId = null` persistence, tenant isolation on unassigned appointments, `assignTherapist` from unassigned state, or blocking `checkIn`/`TreatmentSession` creation when `therapistId` is null.

---

## 11. Current Behavior Versus Desired Behavior Matrix

| Scenario                                                   | Current Behavior (Verified)                                           | Desired Behavior                                                                                                       | Tier                                          |
| ---------------------------------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| **User specifies existing eligible professional**          | Resolves `UNIQUE_MATCH`, checks availability, creates proposal, books | **Preserve unchanged**                                                                                                 | Baseline                                      |
| **User specifies a professional role** (e.g., "Therapist") | `NO_MATCH` or `MISSING_REQUIRED_FIELD` -> `NEEDS_CLARIFICATION`       | Resolve eligible professionals by role; search pool availability; bind chosen slot's `therapistId`                     | Tier 1                                        |
| **User has no preference** ("anybody")                     | `NO_MATCH` or `MISSING_REQUIRED_FIELD` -> `NEEDS_CLARIFICATION`       | Search all active eligible professionals in tenant; aggregate available slots                                          | Tier 1                                        |
| **Named professional does not exist**                      | `NO_MATCH` -> `NEEDS_CLARIFICATION`                                   | Keep asking for clarification / alternatives; never silently assign someone else                                       | Baseline / Tier 1                             |
| **Named professional is unavailable**                      | Returns `NO_SLOTS` or alternative times for same professional         | Preserve current alternative-slot behavior (optionally offer other eligible professionals if user agrees)              | Baseline / Tier 1                             |
| **No eligible professionals exist**                        | `NO_MATCH` -> `NEEDS_CLARIFICATION` ("verify name")                   | Do not claim confirmation/availability; report unavailability clearly, or offer `UNASSIGNED_REQUEST` if domain permits | Tier 1 (report) / Tier 2 (unassigned request) |

---

## 12. Proposed Target Architecture

### Two-Tier Architecture Strategy

- **Tier 1 (Recommended Immediate Phase — Pool-Based Resolution, Zero DB Migration):**
  - Keep `Appointment.therapistId` non-null and `AppointmentStatus` unchanged.
  - Extend `SchedulingIntentExtractorService` / `SchedulingEntityNormalizerService` to classify `professionalPreferenceMode` (`SPECIFIC_PROFESSIONAL`, `ROLE_PREFERENCE`, `NO_PREFERENCE`).
  - Extend `IProfessionalLookupPort` / `IdentityProfessionalLookupAdapter` with `listActiveProfessionals({ tenantId, roles? })`.
  - Extend `SchedulingAvailabilityService` to accept `therapistIds: string[]`, invoke `SlotFinderEngine.findCompatibleCombinations`, and return slots annotated with `{ therapistId, therapistLabel }`.
  - When the user selects a slot (`SELECT_SLOT`) or when `prepareBookingNode` picks the top-ranked available slot (with explicit user confirmation), `PendingBookingOperation` binds the concrete `therapistId` and executes `CreateAppointmentHandler` identically to today.

- **Tier 2 (Deferred Pending Business Sign-Off — Persistent Unassigned Requests):**
  - Only implement if product/clinical stakeholders require saving an appointment request when **zero** professionals are available/eligible.
  - Requires `Appointment.therapistId String?`, `Appointment.tenantId String`, explicit `PENDING_ASSIGNMENT` (or documented `SCHEDULED` + `therapistId = null`) semantics, receptionist assignment endpoint + UI, and `checkIn()`/`TreatmentSession` guards.

---

## 13. Required Changes Grouped by Architectural Layer

### Tier 1 Changes (No DB / Domain Breaking Changes)

- **AI Extraction & State (`apps/api/src/ai/agent/`):**
  - Add `professionalPreferenceMode` and `requestedProfessionalRole` to extraction contract (`scheduling-extraction.contract.ts`), `SchedulingAgentState`, and `SchedulingEntityNormalizerService`.
  - Update `checkRequiredSignalsForIntent` (`CREATE_APPOINTMENT`) and `checkAvailabilityNode` so `ROLE_PREFERENCE` and `NO_PREFERENCE` proceed to `resolveEntitiesNode` instead of `NEEDS_CLARIFICATION`.
- **Professional Lookup & Availability (`apps/api/src/ai/agent/`):**
  - Add `listActiveProfessionals` to `IProfessionalLookupPort` and `IdentityProfessionalLookupAdapter` (strictly scoped by `trustedContext.tenantId`, `UserStatus.ACTIVE`, and optional `roles`).
  - Extend `SchedulingAvailabilityService` & `checkAppointmentAvailabilityInputSchema` to support `therapistIds?: string[]` (bounded, deterministic sort) and include `therapistId` + `therapistLabel` per returned slot.
- **Turn Router & Frontend Intelligence UI (`apps/api/src/ai/agent/services/scheduling-turn-router.service.ts`, `apps/web/src/modules/intelligence/assistant/`):**
  - Allow `AvailabilitySlotsInteraction` to represent multi-professional pools (optional `therapistLabel` header or `"Any available professional"` + per-slot `therapistId`/`therapistLabel` badge) and pass `therapistId` in `SELECT_SLOT` payload.

### Tier 2 Changes (Only If Unassigned Requests Are Approved)

- **Database & Core Domain (`prisma/schema.prisma`, `packages/core/src/scheduling/`):**
  - Make `Appointment.therapistId` nullable, add `Appointment.tenantId`, update `Appointment.create` / `ReconstituteAppointmentProps`, `ConflictDetectionService` (skip therapist evaluator when `therapistId === null`, enforce room/client), and guard `confirm()`/`checkIn()` per business decision.
- **Kinesiology (`packages/core/src/kinesiology/`):**
  - Guard `CreateTreatmentSessionFromAppointmentHandler` against `therapistId === null`.
- **API & Frontend (`apps/api/src/scheduling/`, `apps/web/src/modules/scheduling/`):**
  - Add/update receptionist assignment endpoint (e.g., `PATCH /appointments/:id/assign-therapist` or support `newTherapistId` in `rescheduleAppointment` + `schedulingApi.ts`).
  - Render `"Unassigned"` badge in `AppointmentCard` and `AppointmentDetailDrawer` instead of hiding the row.

---

## 14. Database and Migration Impact

- **Tier 1:** **None.** Zero schema, migration, or `pg_advisory_xact_lock` changes.
- **Tier 2 (if approved):**
  - Alter `appointments.therapist_id` to `DROP NOT NULL`.
  - Add `appointments.tenant_id TEXT NOT NULL` (backfilled from `users.tenant_id` via `appointments.therapist_id` for existing rows) + index `[tenant_id, start_time, end_time]`.
  - Optionally add `PENDING_ASSIGNMENT` to `AppointmentStatus` enum.

---

## 15. Backward Compatibility and Regression Risks

1. **Named-Professional Path Regression:** Must remain 100% identical when `professionalPreferenceMode === 'SPECIFIC_PROFESSIONAL'`.
2. **Checkpoint Compatibility:** Adding optional fields to `SchedulingAgentState` must preserve deserialization of existing `ai_langgraph_checkpoints` (`SchedulingWorkflowRecoveryPolicy`).
3. **Slot-Selection Race Condition (Tier 1):** Between presenting multi-professional slots and user confirmation, another booking may claim that `(therapistId, roomId, timeRange)`. Existing `SchedulingBookingService` `withSlotLock` + `ConflictDetectionService` already catches this safely.
4. **Kinesiology & Daily Schedule Null Dereferences (Tier 2):** `GetReceptionDailyScheduleHandler` (`appointmentsByTherapist[dto.therapistId]`) and `CreateTreatmentSessionFromAppointmentHandler` will fail if `therapistId = null` is introduced without updating all consumers.

---

## 16. Proposed Implementation Milestones (Ordered by Dependency)

- **Milestone 1 (Tier 1 — Extraction & Resolution):** Add `professionalPreferenceMode` (`SPECIFIC_PROFESSIONAL`, `ROLE_PREFERENCE`, `NO_PREFERENCE`), `listActiveProfessionals` in `IdentityProfessionalLookupAdapter`, and unit tests.
- **Milestone 2 (Tier 1 — Pool Availability & Graph Wiring):** Extend `SchedulingAvailabilityService` / `CheckAppointmentAvailabilityToolHandler` for `therapistIds: string[]`, update `SchedulingClarificationGraph` (`checkAvailabilityNode`, `prepareBookingNode`, `SELECT_SLOT`), and handle `NO_ELIGIBLE_PROFESSIONALS`.
- **Milestone 3 (Tier 1 — Frontend Intelligence Slot Rendering):** Update `AvailabilitySlotsInteraction` schema and `AvailabilitySlotSelector` to display per-slot professional labels and pass `therapistId` on `SELECT_SLOT`.
- **Milestone 4 (Tier 2 — Gated on Business Decisions BD-2..BD-5):** Schema migration (`therapistId` nullable + `tenantId`), domain status/invariants, `withSlotLock` unassigned key, receptionist assignment API/UI, and `"Unassigned"` display states.

---

## 17. Acceptance Criteria for Proposed Milestones

- **M1:** Role utterances ("a therapist") and no-preference utterances ("anyone") never trigger `searchProfessionals` name matching; `listActiveProfessionals` strictly enforces `tenantId` and `UserStatus.ACTIVE`.
- **M2:** Pool availability returns only real `SlotFinderEngine`-verified slots; selecting a slot binds a concrete `therapistId` into `PendingBookingOperation`; existing `SPECIFIC_PROFESSIONAL` tests pass unmodified.
- **M3:** `AvailabilitySlotSelector` renders multi-professional slots cleanly and passes accessibility checks (`pnpm test:a11y`).
- **M4 (if authorized):** Unassigned requests cannot be checked in or converted to `TreatmentSession` until `assignTherapist` succeeds; cross-tenant access to unassigned appointments is blocked.

---

## 18. Explicit Out-of-Scope Items

- Building a full clinician credentialing, shift-management, or service-eligibility matrix (beyond existing `User.roles` and `DefaultTherapistScheduleRepository`) unless separately scoped.
- Creating a new `Facility` entity or facility-level capacity model.
- Modifying `RecurrenceSeries` to support unassigned recurring series.
- Enabling `AI_LANGGRAPH_ENABLED=true` in production.

---

## 19. Final Recommendation

**Decision: `READY WITH OPEN BUSINESS DECISIONS`**

### Smallest Safe Implementation Sequence

1. **Authorize and execute Tier 1 (Milestones 1–3) immediately** — it delivers role-based and no-preference scheduling safely on top of existing database and domain invariants with zero migration risk.
2. **Resolve Open Business Decisions (BD-1 through BD-5) before authorizing Tier 2 (Milestone 4):**
   - **BD-1:** When multiple eligible professionals have open slots for a `NO_PREFERENCE`/`ROLE_PREFERENCE` booking request, should the assistant present slot+professional options for the user to pick, or auto-select the highest-ranked available professional in the proposal?
   - **BD-2:** When **zero** eligible professionals exist or have slots, should the system create a persistent unassigned request (`therapistId = null`) or decline booking and direct the user to reception?
   - **BD-3:** If persistent unassigned requests are approved, may a receptionist `confirm()` an unassigned appointment, or must `assignTherapist()` occur before `CONFIRMED` (and `CHECKED_IN`)?
   - **BD-4:** Should an unassigned request reserve a `Room` (`roomId` required) or exist without a room reservation?
   - **BD-5:** Is `User.roles` (`Therapist`, `Trainer`) sufficient for role/service eligibility, or is explicit service-to-professional mapping required first?
