# AI-OPTIONAL-PRO-03A — Professional Service Eligibility Audit

**Document ID:** `AI-OPTIONAL-PRO-03A`
**Date:** 2026-12-23
**Status:** Read-Only Architecture Audit Complete (Prerequisite for `AI-OPTIONAL-PRO-03B`)

---

## 1. Executive Summary and Readiness Decision

### Readiness Decision: `READY WITH OPEN BUSINESS DECISIONS`

Kynergy's current domain and persistence model **cannot establish service-specific or facility-specific professional eligibility**. Today, the system only tracks:

1. Whether a user account is `ACTIVE` in a `tenantId` (`User.status`, `User.tenantId`).
2. Whether the user holds an IAM `Role` in `['Therapist', 'Trainer', 'THERAPIST', 'TRAINER']`.

There is **no service catalog entity**, **no `Facility` entity**, **no professional profile/qualification model**, and **no service-to-professional or facility-to-professional eligibility mapping** in PostgreSQL, Prisma, `packages/core`, or `apps/api`.

Consequently, `THERAPIST` or `TRAINER` role membership alone **must not be assumed** to grant eligibility for every `AppointmentTypeEnum` (`ASSESSMENT`, `FOLLOW_UP`, `TREATMENT`, `EVALUATION`, `RENTAL`, `GROUP_CLASS`) without explicit business confirmation or a dedicated eligibility model.

---

## 2. Repository Evidence (File Paths & Relevant Symbols)

| Area                       | File Path                                                                                        | Verified Symbols & Behavior                                                                                                                                                                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Service Types**          | `packages/core/src/scheduling/domain/value-objects/appointment-type.vo.ts:3-11`                  | `AppointmentTypeEnum`: `ASSESSMENT`, `FOLLOW_UP`, `TREATMENT`, `EVALUATION`, `RENTAL`, `GROUP_CLASS`.                                                                                                                                                           |
| **AI Service Tool**        | `apps/api/src/ai/agent/tools/list-kinesiology-service-types.tool.ts:27-36`                       | `ListKinesiologyServiceTypesToolHandler.execute` returns `Object.values(AppointmentTypeEnum)` statically; no DB/catalog lookup.                                                                                                                                 |
| **User & Role Schema**     | `prisma/schema.prisma:18-88`                                                                     | `User` (`status: UserStatus`, `roleId`, `tenantId`) -> `Role` (`name`, `type: RoleType`). No `TherapistProfile`, `Facility`, or `Service` tables exist.                                                                                                         |
| **System Roles**           | `apps/api/src/platform/identity/authorization/permissions.ts:169-225`                            | `SYSTEM_ROLE_PERMISSIONS`: `Owner`, `Receptionist`, `Kitchen Staff`, `Trainer`, `Therapist`.                                                                                                                                                                    |
| **Professional Lookup**    | `apps/api/src/ai/agent/adapters/identity-professional-lookup.adapter.ts:10, 36-134`              | `IdentityProfessionalLookupAdapter` queries `SearchUsersUseCase` for `PROFESSIONAL_ROLES = ['Therapist', 'Trainer', 'THERAPIST', 'TRAINER']`, `UserStatus.ACTIVE`, and `user.tenantId === trustedContext.tenantId`. No `serviceType` or `facilityId` filtering. |
| **Therapist Schedule**     | `packages/core/src/scheduling/domain/therapist-schedule/therapist-schedule.aggregate.ts:15-55`   | `TherapistSchedule` models `workingHours`, `breaks`, `vacations`, `overrides`, `timezone` only — no qualifications, roles, or service types.                                                                                                                    |
| **Default Schedule Repo**  | `apps/api/src/scheduling/scheduling.module.ts:56-83`                                             | `DefaultTherapistScheduleRepository` synthesizes a 24/7 UTC `TherapistSchedule` for any `therapistId` string not in its in-memory `Map`.                                                                                                                        |
| **Availability Evaluator** | `packages/core/src/scheduling/domain/services/therapist-availability-evaluator.service.ts:25-97` | `TherapistAvailabilityEvaluator.evaluate` checks schedule + overlapping non-terminal appointments; does not validate `AppointmentType`.                                                                                                                         |
| **AI Availability**        | `apps/api/src/ai/agent/services/scheduling-availability.service.ts:127-153`                      | `SchedulingAvailabilityService` passes `therapistId` and `appointmentType` to `SlotFinderEngine`; `appointmentType` drives duration (`AppointmentDurationPolicy`), not professional eligibility.                                                                |
| **AI Booking Validation**  | `apps/api/src/ai/agent/services/scheduling-booking.service.ts:210-220`                           | `SchedulingBookingService` revalidates `professionalLookup.getProfessionalById` (active + tenant + `PROFESSIONAL_ROLES`), not service/facility eligibility.                                                                                                     |
| **HTTP Booking**           | `apps/api/src/scheduling/controllers/appointments.controller.ts:202-269`                         | `AppointmentsController.createAppointment` accepts `therapistId` and `type` without checking `User` existence, role, or service eligibility.                                                                                                                    |
| **Frontend Wizard**        | `apps/web/src/modules/scheduling/components/appointment-booking-wizard.tsx:695-765`              | Step 2 selects `serviceType`; Step 3 accepts free-text `therapistId` without filtering by service or facility.                                                                                                                                                  |

---

## 3. Current Domain and Persistence Model

### 3.1 Explicit Conceptual Distinctions

| Concept                        | Current Representation in Kynergy                                                                                     | Gap                                                                                                                      |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| **User role**                  | `Role.name` via `User.roleId` (`prisma/schema.prisma:35-88`). Authorizes API permissions (`SYSTEM_ROLE_PERMISSIONS`). | IAM permission role, not a clinical credentialing or service-eligibility model.                                          |
| **Professional identity**      | `User.id` + email-derived `displayName` (`IdentityProfessionalLookupAdapter:16-23`).                                  | No dedicated `Professional` / `Therapist` entity or display-name column.                                                 |
| **Professional qualification** | **Not modeled.**                                                                                                      | No certifications, specialties, or clinical scopes exist.                                                                |
| **Service eligibility**        | **Not modeled.**                                                                                                      | No mapping between `User`/`Role` and `AppointmentTypeEnum` (e.g., `TREATMENT` vs. `GROUP_CLASS` vs. `RENTAL`).           |
| **Availability**               | `TherapistSchedule` + `TherapistAvailabilityEvaluator` + `RoomAvailabilityEvaluator` + `ClientAvailabilityEvaluator`. | Checks time/conflict only; `DefaultTherapistScheduleRepository` makes any arbitrary `therapistId` appear 24/7 available. |

---

## 4. Scenario-by-Scenario Capability Assessment

| #   | Scenario                                                 | Current Support (Verified)                                                                                           | Missing Capability / Gap                                                                                      |
| --- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 1   | **User requests a specific professional**                | Supported in AI (`resolveProfessional` -> `ACTIVE` + `tenantId` + `PROFESSIONAL_ROLES`) & HTTP (unvalidated string). | No verification that the named professional is qualified for the requested `AppointmentTypeEnum` or facility. |
| 2   | **User requests a role** (e.g., "Therapist")             | `AI-OPTIONAL-PRO-02` classifies `ROLE_PREFERENCE` (`THERAPIST` / `TRAINER`) and holds in state.                      | No `listActiveProfessionals` pool query and no confirmation that role = service eligibility.                  |
| 3   | **User has no preference**                               | `AI-OPTIONAL-PRO-02` classifies `NO_PREFERENCE` and holds in state.                                                  | No pool-based lookup or multi-professional availability search.                                               |
| 4   | **Multiple professionals eligible for service**          | `SlotFinderEngine.findCompatibleCombinations` accepts `therapistIds: string[]`.                                      | No eligibility filter to construct `therapistIds` for a given `serviceType`/`facilityId`.                     |
| 5   | **No professionals eligible for service**                | Returns generic `NO_MATCH` or blocked clarification.                                                                 | Cannot distinguish "zero eligible professionals for service" from "typo in name".                             |
| 6   | **Eligible professionals exist, none have slots**        | Supported for a single named professional (`NO_SLOTS`).                                                              | Not supported across a pool of professionals.                                                                 |
| 7   | **Professional is active but not qualified for service** | **Not detected.** Any `Therapist` or `Trainer` passes `getProfessionalById` for any `AppointmentTypeEnum`.           | No service-eligibility check; a `Trainer` could pass lookup for `TREATMENT` or vice versa.                    |
| 8   | **Professional eligible at one facility, not another**   | **Not supported.** `Facility` does not exist in `prisma/schema.prisma`; `User` has `tenantId` only.                  | No `Facility` entity or professional-to-facility assignment table.                                            |

---

## 5. Eligibility Strategy Comparison

| Dimension                  | Strategy A: Role-Based Only                                                                       | Strategy B: Explicit Service-Professional Mapping                                           | Strategy C: Hybrid (Role Filter + Explicit Override/Mapping)                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **Mechanism**              | Map `AppointmentTypeEnum` -> allowed `Role.name`s (`THERAPIST`, `TRAINER`) in config/policy.      | New DB join table (`professional_service_eligibilities(userId, serviceType, facilityId?)`). | IAM `Role` establishes baseline capability; optional explicit mapping refines/restricts per professional & facility. |
| **Architectural Impact**   | Minimal (application policy + `IProfessionalEligibilityPort`).                                    | Medium (new domain entity/VO, Prisma model, admin CRUD API/UI).                             | Low-to-Medium (port + policy in Phase 1; DB table additive when admin UI is ready).                                  |
| **Data & Migration**       | Zero schema/migration changes.                                                                    | Requires Prisma migration, backfill for existing staff, and admin seeding.                  | Zero migration initially if seeded via policy/config; additive migration later for per-user overrides.               |
| **Operational Complexity** | Very low; requires no per-user maintenance.                                                       | High; every new user or service requires manual admin mapping or bookings fail.             | Moderate; safe defaults from role with explicit per-user exceptions when needed.                                     |
| **Risks**                  | Cannot handle a `Therapist` who only does `EVALUATION` (not `GROUP_CLASS`), nor facility scoping. | Empty-table risk: unconfigured professionals are silently excluded until seeded.            | Slight rule-precedence complexity (resolved cleanly by a single `IProfessionalEligibilityPort`).                     |

**Recommendation:** **Strategy C (Hybrid Eligibility)** implemented behind a dedicated `IProfessionalEligibilityPort`:

- Separates eligibility (`IProfessionalEligibilityPort`) from identity lookup (`IProfessionalLookupPort`) and time-slot availability (`SlotFinderEngine`).
- Allows `AI-OPTIONAL-PRO-03B` to proceed with role-based baseline rules **only if** the business confirms role-to-service rules (BD-1), while cleanly supporting explicit per-professional/per-facility records in a future milestone without rewriting LangGraph or `SchedulingAvailabilityService`.

---

## 6. Business Decision Register

| ID       | Decision Question                                                                                                                                                                                                          | Status                                       | Impact on `AI-OPTIONAL-PRO-03B`                                                                                            |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| **BD-1** | Do IAM roles (`Therapist`, `Trainer`) alone establish baseline eligibility for specific `AppointmentTypeEnum` values (e.g., `Therapist` -> `ASSESSMENT`/`EVALUATION`/`TREATMENT`/`FOLLOW_UP`; `Trainer` -> `GROUP_CLASS`)? | **Unresolved — Requires Owner Confirmation** | Determines whether `AI-OPTIONAL-PRO-03B` can use role-based eligibility or is blocked pending explicit mapping tables.     |
| **BD-2** | Must eligibility be configured per individual professional + service (e.g., some therapists cannot perform `EVALUATION`)?                                                                                                  | **Unresolved — Requires Owner Confirmation** | If yes, requires Strategy B/C persistence table before pool resolution.                                                    |
| **BD-3** | Does professional eligibility vary by facility?                                                                                                                                                                            | **Unresolved — Requires Owner Confirmation** | `Facility` does not exist in `prisma/schema.prisma`; if required, a `Facility` / user-facility assignment model is needed. |
| **BD-4** | Which roles are authorized to configure or change service eligibility?                                                                                                                                                     | **Unresolved — Requires Owner Confirmation** | Needed for RBAC guards (`settings.write` / `users.write`) if admin CRUD is built.                                          |
| **BD-5** | What should happen when **zero** professionals are eligible for the requested service?                                                                                                                                     | **Unresolved — Requires Owner Confirmation** | Honest `NO_ELIGIBLE_PROFESSIONALS` message vs. Tier 2 `UNASSIGNED_REQUEST`.                                                |
| **BD-6** | When multiple eligible professionals have available slots, should the assistant present explicit `(slot, professional)` options for user selection?                                                                        | **Recommended (Needs Confirmation)**         | Aligns with `AI-OPTIONAL-PRO-01` Tier 1 design (no silent auto-assignment).                                                |

---

## 7. Recommended Minimal Architecture

```mermaid
flowchart LR
    GRAPH[SchedulingClarificationGraph] --> POOL[Resolve Eligible Pool]
    POOL --> ELIG[IProfessionalEligibilityPort]
    ELIG --> ID[IProfessionalLookupPort: ACTIVE + tenantId + role]
    ELIG --> POL[Eligibility Policy / Future DB Adapter]
    POOL -->|eligibleTherapistIds| AVAIL[SchedulingAvailabilityService]
    AVAIL --> SFE[SlotFinderEngine.findCompatibleCombinations]
    SFE -->|Verified Slots with therapistId| UI[User Selects Slot]
    UI --> BOOK[SchedulingBookingService: Re-verify Eligibility + Availability + withSlotLock]
```

### Layer Responsibilities

- **Port (`IProfessionalEligibilityPort` in `apps/api/src/ai/agent/ports/`):**
  - `findEligibleProfessionals({ tenantId, facilityId?, serviceType, requestedRole? }): Promise<readonly ProfessionalLookupSummary[]>`
  - `isProfessionalEligible({ tenantId, facilityId?, professionalId, serviceType }): Promise<boolean>`
- **Application Separation:** Eligibility answers _"who is authorized/qualified for this service?"_; `SlotFinderEngine` answers _"when is an eligible `(therapistId, roomId)` free?"_.
- **Pre-Booking Revalidation:** `SchedulingBookingService.executeConfirmedBookingInner` must call `isProfessionalEligible` alongside `getProfessionalById` before `withSlotLock` and `CreateAppointmentHandler`.

---

## 8. Proposed Implementation Milestones and Dependencies

1. **Gate: Resolve Business Decisions `BD-1`–`BD-6`.**
2. **Milestone `AI-OPTIONAL-PRO-03B` (Pool Resolution & Eligibility Port):**
   - Introduce `IProfessionalEligibilityPort` + `listActiveProfessionals` in `IdentityProfessionalLookupAdapter` (strict `tenantId`, `UserStatus.ACTIVE`, role filter).
   - Wire `SchedulingIdentityResolverService` and `SchedulingClarificationGraph` to resolve eligible pools for `ROLE_PREFERENCE` and `NO_PREFERENCE` (and return `NO_ELIGIBLE_PROFESSIONALS` when empty).
3. **Milestone `AI-OPTIONAL-PRO-04` (Multi-Professional Availability & Slot Selection):**
   - Extend `SchedulingAvailabilityService` to pass `therapistIds` to `SlotFinderEngine.findCompatibleCombinations` and include `therapistId` + `therapistLabel` per slot.
   - Update `AvailabilitySlotSelector` UI to render per-slot professional labels and bind `therapistId` on `SELECT_SLOT`.
4. **Milestone `AI-OPTIONAL-PRO-05` (Optional Explicit Mapping Persistence — if `BD-2`/`BD-3` require):**
   - Add Prisma `ProfessionalServiceEligibility` (and `Facility` if `BD-3` is yes) behind the same `IProfessionalEligibilityPort`.

---

## 9. Risks, Limitations, and Unresolved Questions

- **Implicit 24/7 Schedule Default:** `DefaultTherapistScheduleRepository` (`apps/api/src/scheduling/scheduling.module.ts:62-83`) makes any `therapistId` appear 24/7 available unless overridden in memory; pool availability results will reflect this until real therapist schedules are persisted.
- **Email-Derived Display Names:** `IdentityProfessionalLookupAdapter` derives `displayName` from `user.email`; if multiple professionals are shown in slot cards, real display names may be desirable.
- **Unvalidated HTTP `createAppointment`:** `AppointmentsController.createAppointment` does not currently validate `therapistId` against `User` or `AppointmentTypeEnum` eligibility; if eligibility rules are enforced in AI booking, the HTTP controller should eventually share the same validation.
- **Read-Only Constraint:** No source code, schemas, migrations, or configurations were modified in this audit.
