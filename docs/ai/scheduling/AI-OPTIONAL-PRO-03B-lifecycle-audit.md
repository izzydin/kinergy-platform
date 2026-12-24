# AI-OPTIONAL-PRO-03B — Appointment Lifecycle & Deferred Professional Assignment Audit

**Document ID:** `AI-OPTIONAL-PRO-03B`
**Date:** 2026-12-23
**Status:** Read-Only Architecture Audit Complete

---

## 1. Executive Summary and Readiness Decision

### Readiness Decision: `READY WITH OPEN BUSINESS DECISIONS`

Kynergy's current architecture can support **deferred professional assignment** (creating and confirming appointments with room + time + client reservation only, and assigning the responsible professional at session start) via **Approach A: Nullable `Appointment.therapistId` + Mandatory `Appointment.tenantId` + Explicit Assignment Gate at Session Start**.

However, two **critical architectural prerequisites** must be satisfied before any implementation:

1. **Tenant Isolation Prerequisite (Hard Security Requirement):** Neither `Appointment`, `Client`, nor `Room` carries a `tenantId` column in `prisma/schema.prisma`. Today, `User.tenantId` via `Appointment.therapistId` is the **only** tenant anchor on an appointment. Making `appointments.therapist_id` nullable without adding `appointments.tenant_id` (backfilled from `users.tenant_id`) and enforcing it in all queries and mutations would create a cross-tenant data exposure vulnerability.
2. **Session-Start & Treatment-Session Gate:** `TreatmentSession.therapistId` is `TEXT NOT NULL`, and `CreateTreatmentSessionFromAppointmentHandler` reads `appointmentRef.therapistId` directly. The domain and application layers must enforce that an unassigned appointment **cannot** enter `CHECKED_IN` / `IN_PROGRESS` or create a `TreatmentSession` until a responsible, eligible professional is assigned and persisted.

---

## 2. Confirmed Business Rules (Inputs to This Audit)

- **Appointment Creation Permissions:** `Owner`, `Receptionist`, `Trainer`, and `Therapist` can create appointments; creation permission is separate from session execution responsibility.
- **Session Execution:**
  - `Therapist`s perform kinesiology, medical checks, and evaluations.
  - The actual person handling a session is assigned when the session starts.
  - An appointment does not require a professional at initial creation; a suitable time and room are sufficient to reserve the appointment (subject to client and resource constraints).
  - `Owner` administers eligibility rules.
  - Facility-specific eligibility and individual competence differences are not currently required.
- **Open Execution Question (Not Inferred):** Execution permissions and `TreatmentSession` applicability for `GROUP_CLASS` / gym sessions and `RENTAL` (e.g., whether `Trainer`s execute `GROUP_CLASS` without a `TreatmentSession`) remain an open business question.

---

## 3. Complete Lifecycle Dependency Map

```mermaid
flowchart TD
    C[1. Create Appointment: Client + Service + Time + Room] -->|Currently requires therapistId| P[(2. Persist: appointments.therapist_id NOT NULL)]
    P --> R[3. Retrieve / List / Dashboard / Daily Schedule]
    P --> RS[4. Reschedule / 5. Cancel]
    P --> CI[6. Check-In: CheckInAppointmentHandler -> CHECKED_IN]
    CI --> ST[7. Start Session: Appointment.start -> IN_PROGRESS]
    P --> TS[8. CreateTreatmentSessionFromAppointmentHandler]
    TS --> COMP[9. Complete Session & Checkout]
```

| Lifecycle Stage                   | Current Implementation & `therapistId` Dependency                                                                                                                                                                                                                                               |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Creation**                   | `CreateAppointmentCommandInput.therapistId: string` (`create-appointment.command.ts:7`); `Appointment.create` throws if empty (`appointment.aggregate.ts:77-79`); `AppointmentsController.createAppointment` throws `400` if missing (`appointments.controller.ts:224-227`).                    |
| **2. Availability & Conflicts**   | `ConflictDetectionService.detectConflicts` (`conflict-detection.service.ts:68-205`) evaluates Clinic, Therapist, Room, and Client. `SlotFinderEngine.findAvailableSlots` (`slot-finder.engine.ts:28-76`) requires `query.therapistId`.                                                          |
| **3. Persistence**                | `appointments.therapist_id TEXT NOT NULL` (`prisma/schema.prisma:259`, `20260729000000_init_base_tables/migration.sql:115`); `PrismaAppointmentMapper` (`prisma-appointment.mapper.ts:29, 49`) maps non-null `string`.                                                                          |
| **4. Retrieval & Listing**        | `AppointmentDTO.therapistId: string` (`appointment.dto.ts:23`); `AppointmentsController.enrichAppointmentDtos` (`appointments.controller.ts:827-829`); `GetReceptionDailyScheduleHandler` indexes `appointmentsByTherapist[dto.therapistId]` (`get-reception-daily-schedule.handler.ts:44-49`). |
| **5. Rescheduling**               | `RescheduleAppointmentHandler` passes `appointment.therapistId` to `ConflictDetectionService` (`reschedule-appointment.handler.ts:85`); `AppointmentsController.rescheduleAppointment` ignores `newTherapistId` (`appointments.controller.ts:281-283`).                                         |
| **6. Cancellation**               | `CancelAppointmentHandler` does not require `therapistId` for cancellation itself, though conflict/discovery DTOs expect `therapistId: string`.                                                                                                                                                 |
| **7. Check-In**                   | `CheckInAppointmentHandler` calls `appointment.checkIn(clock)` (`SCHEDULED \| CONFIRMED \| RESCHEDULED -> CHECKED_IN`, `appointment.aggregate.ts:238-252`) with no check on `therapistId` (currently guaranteed non-null).                                                                      |
| **8. Session Start**              | `Appointment.start()` (`CHECKED_IN -> IN_PROGRESS`, `appointment.aggregate.ts:255-261`).                                                                                                                                                                                                        |
| **9. Treatment-Session Creation** | `CreateTreatmentSessionFromAppointmentHandler` (`create-treatment-session-from-appointment.handler.ts:76`) passes `appointmentRef.therapistId` into `TreatmentSession.create` (`treatment_sessions.therapist_id TEXT NOT NULL`).                                                                |
| **10. Completion & Checkout**     | `TherapistTreatmentCheckoutService` (`therapist-treatment-checkout.service.ts:266, 491`) and `KinesiologySourceValidatorAdapter` (`kinesiology-source-validator.adapter.ts:145`) read `session.therapistId`.                                                                                    |
| **11. Reporting & Dashboards**    | `operational-dashboard-queries.ts`, `GetTherapistCalendarHandler`, `GetDailyAgendaHandler`, `AppointmentCard`, `AppointmentDetailDrawer`, `client-timeline-list.tsx` all type `therapistId: string`.                                                                                            |

---

## 4. All Mandatory Professional-Reference Dependencies

- **Database & Prisma:** `Appointment.therapistId` (`prisma/schema.prisma:259`), `RecurrenceSeries.therapistId` (`L212`), `TreatmentSession.therapistId` (`L350`).
- **Core Scheduling (`packages/core/src/scheduling/`):** `Appointment`, `RecurrenceSeries`, `CreateAppointmentCommand`, `AssignTherapistCommand`, `AppointmentDTO`, `AppointmentCreatedEvent`, `TherapistAssignedEvent`, `AppointmentRepository`, `AvailabilityService`, `ConflictDetectionService`, `SlotFinderEngine`, `SlotSearchQuery`, `GetReceptionDailyScheduleHandler`, `GetTherapistCalendarHandler`, `PrismaAppointmentMapper`, `PrismaAppointmentRepository`.
- **Core Kinesiology & Sales (`packages/core/src/kinesiology/`, `apps/api/src/`):** `CreateTreatmentSessionFromAppointmentHandler`, `TherapistTreatmentCheckoutService`, `KinesiologySourceValidatorAdapter`.
- **API Scheduling & AI (`apps/api/src/`):** `AppointmentsController`, `RecurringAppointmentsController`, `CreateRecurrenceSeriesDto`, `DefaultTherapistScheduleRepository`, `SchedulingAvailabilityService`, `SchedulingBookingService`, `PrismaSchedulingBookingOperationStoreAdapter.withSlotLock`, `SchedulingBookingOperationLifecycle`, `SchedulingAppointmentDiscoveryService`, `SchedulingClarificationGraph`.
- **Frontend (`apps/web/src/modules/`):** `AppointmentModel`, `CreateAppointmentInputDTO`, `AppointmentBookingWizard`, `AppointmentCard`, `AppointmentDetailDrawer`, `AssignTherapistModal`, `StartTreatmentFromAppointment`, `operational-dashboard-queries.ts`, `AvailabilitySlotsInteraction`.

---

## 5. Resource Reservation and Conflict Analysis

### Verified Behavior

- **Room & Client Conflicts Are Independent of Therapist:**
  - `RoomAvailabilityEvaluator.evaluate` (`room-availability-evaluator.service.ts:25-106`) checks `RoomStatus.AVAILABLE`, maintenance windows, `capacity`, `features`, and **exclusive 1-appointment-per-room** non-terminal overlaps with `TurnaroundBuffer`.
  - `ClientAvailabilityEvaluator.evaluate` checks non-terminal client overlaps.
  - `BusinessCalendarService.isClinicOpen` checks clinic hours/holidays.
- **Therapist Conflict & Lock Dependencies:**
  - `ConflictDetectionService.detectConflicts` (`conflict-detection.service.ts:68-205`) unconditionally runs `TherapistAvailabilityEvaluator`.
  - `PrismaSchedulingBookingOperationStoreAdapter.withSlotLock` (`prisma-scheduling-booking-operation-store.adapter.ts:189-208`) hashes `therapist:${params.therapistId}:${date}` and `room:${params.roomId}:${date}` into `pg_advisory_xact_lock`.

### Required Rules Under Deferred Assignment

1. **At Appointment Creation / Confirmation (Unassigned):**
   - `BusinessCalendarService`, `RoomAvailabilityEvaluator`, and `ClientAvailabilityEvaluator` **must remain mandatory**.
   - `TherapistAvailabilityEvaluator` is skipped when `therapistId === null`.
   - `withSlotLock` locks `room:${roomId}:${date}` (and `client:${clientId}:${date}` or `unassigned` key instead of `therapist:...`).
   - Room reservation remains durable in `appointments` (`room_id` non-null, `status = SCHEDULED | CONFIRMED`), so rescheduling and cancellation preserve room consistency.
2. **At Session Start / Professional Assignment:**
   - Assigning `therapistId` **must** run `TherapistAvailabilityEvaluator` + `ConflictDetectionService` (preventing double-booking the therapist) and eligibility validation before persisting.

---

## 6. Tenant Isolation Analysis (Hard Security Requirement)

**Verified Existing Gap:**

- `Appointment` (`prisma/schema.prisma:256-284`), `Client` (`L123-146`), and `Room` (`L299-317`) **all lack a `tenantId` column**.
- `AppointmentsController`, `RecurringAppointmentsController`, and `RoomsController` do **not** extract or filter by `tenantId` from `AuthenticatedUserContext`.
- Only `IdentityProfessionalLookupAdapter` (`apps/api/src/ai/agent/adapters/identity-professional-lookup.adapter.ts:67, 115`) enforces `user.tenantId === trustedContext.tenantId`.

**Conclusion:**

- **Existing room and client relationships do NOT provide tenant anchoring.**
- **Mandatory Persistence Change:** Before `appointments.therapist_id` can become nullable, `appointments.tenant_id TEXT NOT NULL` (with index `[tenant_id, start_time, end_time]`) **must** be added, backfilled for existing rows via `users.tenant_id`, and enforced on every appointment query, reschedule, cancel, and session-start assignment mutation.

---

## 7. Treatment-Session Integrity Analysis

- **Current Coupling:** `CreateTreatmentSessionFromAppointmentHandler` (`create-treatment-session-from-appointment.handler.ts:44-84`) is invoked explicitly via `POST /kinesiology/sessions` (`TreatmentSessionsController.createSession`, `@Permissions('kinesiology.sessions.treat')`), not automatically by `CheckInAppointmentHandler`. It reads `appointmentRef.therapistId` from `ISchedulingAppointmentLookupPort` and passes it to `TreatmentSession.create` (`TreatmentSession.therapistId` is `TEXT NOT NULL`).
- **Required Safeguards:**
  1. Do **not** make `TreatmentSession.therapistId` nullable.
  2. Guard `Appointment.checkIn()` / `Appointment.start()` (and `ISchedulingAppointmentLookupPort.isEligibleForSession`) so an appointment with `therapistId === null` **cannot** start a session or create a `TreatmentSession`.
  3. Introduce an atomic application use case (e.g., `AssignProfessionalAndStartSessionHandler` or sequential `AssignTherapistHandler` + `CreateTreatmentSessionFromAppointmentHandler` within a unit-of-work/transaction) with idempotent duplicate-session checks (`findByAppointmentId`) and optimistic locking (`Appointment.version`).

---

## 8. AI Scheduling Impact

Under the confirmed business rules (time + room sufficient at booking, professional optional at creation):

- **Extraction & Preference Modes (`AI-OPTIONAL-PRO-02`):**
  - `SPECIFIC_PROFESSIONAL`: Remains an optional preference (validates named professional if provided, or skips if deferred).
  - `ROLE_PREFERENCE` / `NO_PREFERENCE` / `UNSPECIFIED`: No longer need to block `CHECK_AVAILABILITY` or `CREATE_APPOINTMENT` once room-only availability (`SlotFinderEngine` without `therapistId`) and nullable-therapist booking are implemented.
- **Availability & Confirmation:**
  - `SchedulingAvailabilityService` can evaluate `(clientId, room, serviceType, requestedDate)` using `RoomAvailabilityEvaluator` + `ClientAvailabilityEvaluator` + `BusinessCalendarService` without inventing a therapist.
  - `PendingBookingOperation` (`ai_scheduling_booking_operations`) must allow `therapistId: string | null` in `snapshotJson` and `computeProposalHash`, and `SchedulingBookingService` must never select a professional from untrusted LLM text or checkpoint state.

---

## 9. Security and Authorization Implications

- **Creation (`PERMISSIONS.APPOINTMENTS.CREATE`):** `Owner`, `Receptionist`, `Trainer`, `Therapist` (`permissions.ts:169-225`).
- **Assignment at Session Start (`PERMISSIONS.APPOINTMENTS.UPDATE`):** Should be restricted to authorized staff (`Owner`, `Receptionist`, `Therapist`, or `Trainer` per service rules) within the **same `tenantId`**, validating that the target `therapistId` is an `ACTIVE` user in that `tenantId` and satisfies `IProfessionalEligibilityPort` for `appointment.type`.
- **Treatment Session Start (`kinesiology.sessions.treat`):** Separate from `appointments.create`; creating an appointment never grants permission to treat.
- **Eligibility Administration:** `Owner` has `ALL_PERMISSION_CODES` (`permissions.ts:170`), which already covers `settings.write` and `users.write`.

---

## 10. Architecture Alternatives and Recommendation

| Criterion                       | Approach A: Nullable `Appointment.therapistId` + Session-Start Gate                       | Approach B: Separate Execution Assignment Entity            | Approach C: Separate Unassigned Request Model                |
| ------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------ |
| **Domain Consistency**          | High — `Appointment` already owns room/time reservation & `assignTherapist()`             | Medium — splits `Appointment` and `SessionAssignment` state | Low — duplicates availability, calendar, and lifecycle logic |
| **Migration Complexity**        | Low — `therapist_id DROP NOT NULL` + `tenant_id` backfill                                 | High — new table + backfill + joins on every query          | High — new table + dual calendar projections                 |
| **Tenant Isolation**            | Clean via `appointments.tenant_id`                                                        | Requires `tenant_id` on both tables                         | Requires `tenant_id` on both tables                          |
| **Transaction Safety**          | High — single `Appointment` aggregate + optimistic `version` lock                         | Medium — cross-aggregate sync needed                        | Low — conversion race conditions                             |
| **Compatibility**               | High — existing `Appointment`s keep `therapistId` non-null                                | Medium — requires migrating existing appointments           | Low — two parallel booking pipelines                         |
| **Treatment-Session Integrity** | Preserved — `TreatmentSession.therapistId` remains `NOT NULL`                             | Preserved                                                   | Preserved                                                    |
| **Frontend & AI Impact**        | Minimal — `therapistId?: string \| null` + `"Unassigned"` badge + session-start assign UI | Medium — new DTOs and UI views                              | High — dual booking/list flows                               |

**Recommendation:** **Approach A** — make `Appointment.therapistId` nullable, add mandatory `Appointment.tenantId`, enforce `therapistId !== null` + eligibility before `CHECKED_IN`/`IN_PROGRESS` and `TreatmentSession` creation, and keep `AppointmentStatus` unchanged (`SCHEDULED` / `CONFIRMED` with `therapistId = null` clearly represents an unassigned confirmed reservation without redundant status proliferation).

---

## 11. Migration and Rollout Strategy

1. **Additive Schema Migration:**
   - Add `appointments.tenant_id TEXT` (nullable initially), backfill from `users.tenant_id` via `appointments.therapist_id` (and default tenant for any orphaned dev rows), then `SET NOT NULL` + `@@index([tenantId, startTime, endTime])`.
   - `ALTER TABLE appointments ALTER COLUMN therapist_id DROP NOT NULL`.
2. **Domain & API Rollout (Backward-Compatible):**
   - Update `Appointment`, `ConflictDetectionService`, `SlotFinderEngine`, and `AppointmentsController` to accept `therapistId: null` while preserving `therapistId: string` callers.
   - Enforce `tenantId` scoping in `AppointmentsController` and `PrismaAppointmentRepository`.
3. **AI Rollout (Gated behind `AI_LANGGRAPH_ENABLED=false` default):**
   - Update `SchedulingAvailabilityService`, `SchedulingBookingService`, and `SchedulingClarificationGraph` only after Core + API + Tenant Isolation are verified.

---

## 12. Required Tests and Acceptance Criteria

- **Core Domain & Persistence:** Creating `Appointment` with `therapistId = null` succeeds and reserves room + client; `checkIn()` / `start()` with `therapistId = null` fails; `assignTherapist()` validates `ConflictDetectionService` and enables `checkIn()` / `CreateTreatmentSessionFromAppointmentHandler`.
- **Tenant Isolation:** Cross-tenant queries, reschedules, cancellations, and therapist assignments on unassigned appointments are rejected.
- **Concurrency & Idempotency:** Parallel bookings for the same room/time without `therapistId` are serialized via `withSlotLock(room:...)`; duplicate `CreateTreatmentSessionFromAppointmentCommand` calls are rejected cleanly.
- **Frontend & AI:** `AppointmentCard` / `AppointmentDetailDrawer` display `"Unassigned"` when `therapistId` is null; `GetReceptionDailyScheduleHandler` groups unassigned appointments under an explicit unassigned bucket; LangGraph books room+time without inventing a `therapistId`.

---

## 13. Remaining Business Decisions

1. **Group Classes & Gym Rentals (`GROUP_CLASS`, `RENTAL`):** Can a `Trainer` start/execute `GROUP_CLASS` without creating a clinical `TreatmentSession`, and does `RENTAL` ever require a professional?
2. **Check-In vs. Session-Start Timing:** Should receptionists be allowed to `checkIn()` a client (`CHECKED_IN`) before a therapist is assigned, or must `therapistId` be assigned prior to `CHECKED_IN` (or only prior to `IN_PROGRESS` / `TreatmentSession` creation)?
3. **Optional Preference at Booking:** If a user _does_ name a preferred professional at booking time, should the system still bind that `therapistId` (if eligible & available) or always defer assignment until session start?

---

## 14. Proposed Granular Implementation Milestones

1. **Milestone 1 — Tenant Anchoring & Migration (`appointments.tenant_id` + `therapist_id` nullable):** Prisma migration + backfill + `PrismaAppointmentRepository` & `AppointmentsController` tenant scoping.
2. **Milestone 2 — Core Domain & Conflict Detection:** Nullable `therapistId` on `Appointment`, `ConflictDetectionService`, `SlotFinderEngine`, `GetReceptionDailyScheduleHandler`, and `checkIn`/`start`/`CreateTreatmentSessionFromAppointmentHandler` assignment gates.
3. **Milestone 3 — Session-Start Assignment & Frontend UI:** Dedicated `PATCH /appointments/:id/assign-therapist` (or `AssignAndStartSession`) endpoint with eligibility + conflict checks, `"Unassigned"` UI badges, and receptionist/therapist assignment modal.
4. **Milestone 4 — AI Scheduling Integration:** Room-only `SchedulingAvailabilityService`, nullable `therapistId` in `PendingBookingOperation` / `withSlotLock`, and LangGraph deferred-assignment flow.
