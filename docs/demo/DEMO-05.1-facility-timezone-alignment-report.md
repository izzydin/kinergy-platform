# DEMO-05.1 — Facility Timezone Alignment Report

**Date:** 2026-12-26  
**Scope:** Align facility timezone across conversational scheduling, availability presentation, and all calendar views to **`America/La_Paz`** (Cochabamba, UTC-4 year-round), while preserving canonical UTC persistence.

---

## 1. Files Modified

| File                                                                                                 | Change Summary                                                                                                                                                                       |
| :--------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web/src/modules/scheduling/utils/calendar-date.utils.ts`                                       | Updated `FACILITY_TIMEZONE` from `'America/New_York'` to `'America/La_Paz'`; exported shared `getFacilityDateString(isoString)` helper.                                              |
| `apps/web/src/modules/scheduling/components/week-view-grid.tsx`                                      | Removed duplicated local `America/New_York` `Intl.DateTimeFormat` helper and replaced with shared `getFacilityDateString`.                                                           |
| `apps/web/src/modules/scheduling/components/month-view-grid.tsx`                                     | Removed duplicated local `America/New_York` `Intl.DateTimeFormat` helper and replaced with shared `getFacilityDateString`.                                                           |
| `apps/web/src/modules/scheduling/components/rooms/schedule-maintenance-modal.tsx`                    | Updated inline comment from `America/New_York` to `America/La_Paz`.                                                                                                                  |
| `apps/web/src/modules/scheduling/utils/__tests__/calendar-date.utils.spec.ts`                        | Updated timezone constant & UTC-4 assertions for `America/La_Paz`; added December Cochabamba `10:00` roundtrip, midnight boundary, and `AvailabilitySlotSelector` consistency tests. |
| `apps/web/src/modules/scheduling/components/__tests__/calendar-components.spec.tsx`                  | Updated `AppointmentDetailDrawer` timezone expectation and added `WeekViewGrid`, `DayViewGrid`, and `MonthViewGrid` December `10:00 AM` (`14:00Z`) consistency test.                 |
| `apps/web/src/modules/scheduling/components/__tests__/scheduling-cross-feature-reliability.spec.tsx` | Updated `FACILITY_TIMEZONE` and year-round UTC-4 wall-clock assertions for `America/La_Paz`.                                                                                         |
| `apps/web/src/modules/scheduling/components/__tests__/recurrence-management.spec.tsx`                | Updated expected `CreateRecurrenceSeriesCommand` `timezone` payload assertions to `'America/La_Paz'`.                                                                                |
| `apps/web/src/modules/scheduling/routes/__tests__/calendar-page.spec.tsx`                            | Updated `CalendarPage` timezone badge assertion to `/America\/La_Paz/i`.                                                                                                             |

---

## 2. Timezone References Discovered

### Participating in Conversational Scheduling & Calendar Presentation

- `apps/api/src/ai/agent/services/scheduling-turn-router.service.ts:33`: Already set to `DEFAULT_FACILITY_TIMEZONE = 'America/La_Paz'`.
- `apps/web/src/modules/intelligence/assistant/components/availability-slot-selector.tsx`: Uses backend-provided `interaction.facilityTimeZone` (`America/La_Paz`) via `formatFacilityTime(iso, timeZone, fallbackLabel)`.
- `apps/web/src/modules/scheduling/utils/calendar-date.utils.ts:10`: Previously hardcoded `FACILITY_TIMEZONE = 'America/New_York'` (now `'America/La_Paz'`).
- `apps/web/src/modules/scheduling/components/week-view-grid.tsx` & `month-view-grid.tsx`: Previously duplicated `timeZone: 'America/New_York'` locally (now both use `getFacilityDateString` from `calendar-date.utils.ts`).
- `apps/web/src/modules/scheduling/components/day-view-grid.tsx`: Uses `formatFacilityDate` and `calculateSlotPosition` from `calendar-date.utils.ts` (automatically aligned via `FACILITY_TIMEZONE`).

### Unrelated / Out-of-Scope Timezone References (Preserved Untouched)

- `apps/web/src/modules/settings/components/regional-preferences-section.tsx` & `apps/web/src/shared/i18n/locales/{en,es}.ts` (settings UI copy, not scheduling/calendar logic).
- `apps/api/src/scheduling/scheduling.module.ts:88` (`DefaultTherapistScheduleRepository` uses `'UTC'` with 0–1440 working hours across all days).
- `packages/core/src/gym/**` & `packages/core/src/scheduling/**` domain tests (explicitly testing multi-timezone / DST engine behavior).

---

## 3. Implementation Decisions

1. **Single Authoritative Web Constant (`FACILITY_TIMEZONE = 'America/La_Paz'`):** All calendar date formatting, local-to-UTC conversion, day/week/month range bounds, and grid slot positioning derive from `FACILITY_TIMEZONE` in `calendar-date.utils.ts`.
2. **Eliminated Grid Duplication:** Extracted `getFacilityDateString(isoString)` into `calendar-date.utils.ts` so `WeekViewGrid` and `MonthViewGrid` share the exact same `America/La_Paz` day-bucketing logic.
3. **Canonical UTC Persistence Preserved:** Backend `Appointment` entities and `PrismaAppointmentRepository` continue storing and querying UTC `Date` timestamps (`startTime`, `endTime`).

---

## 4. UTC / Local Conversion Examples (`America/La_Paz`, UTC-4 Year-Round)

| Scenario                         | Facility Local (`America/La_Paz`) | Canonical UTC Stored / Queried | Displayed in Calendar & Availability                 |
| :------------------------------- | :-------------------------------- | :----------------------------- | :--------------------------------------------------- |
| **December Morning Booking**     | `2026-12-26 10:00`                | `2026-12-26T14:00:00.000Z`     | `10:00 AM` (`10:00` in slot selector)                |
| **Day Range Start**              | `2026-12-26 00:00:00.000`         | `2026-12-26T04:00:00.000Z`     | `12:00 AM`, `Dec 26, 2026`                           |
| **Day Range End**                | `2026-12-26 23:59:59.999`         | `2026-12-27T03:59:59.999Z`     | `11:59 PM`, `Dec 26, 2026`                           |
| **Late-Night Midnight Boundary** | `2026-12-26 23:30`                | `2026-12-27T03:30:00.000Z`     | Bucketed to `2026-12-26` via `getFacilityDateString` |

---

## 5. Tests Added and Execution Results

- **Web Scheduling Suite (`pnpm nx test web --testPathPattern="modules/scheduling"`):**
  - **Result:** **13/13 suites passed, 198/198 tests passed** (0 failures).
  - **New/Updated Coverage:**
    - `calendar-date.utils.spec.ts`: `America/La_Paz` constant, December Cochabamba `10:00` local → `2026-12-26T14:00:00.000Z` → `10:00 AM` roundtrip, consistency with `AvailabilitySlotSelector`'s `formatFacilityTime`, midnight boundary (`2026-12-27T03:30:00.000Z` → `2026-12-26`), 24h year-round day lengths (no DST drift).
    - `calendar-components.spec.tsx`: `WeekViewGrid`, `DayViewGrid`, and `MonthViewGrid` all render `2026-12-26T14:00:00.000Z` at `10:00 AM` on `2026-12-26`.
- **API Scheduling Availability Suite (`pnpm nx test api --testPathPattern="scheduling-availability.service.spec|scheduling-turn-router"`):**
  - **Result:** **1/1 suite passed, 9/9 tests passed**.

---

## 6. Remaining Timezone-Related Limitations

- **Hardcoded Single-Facility Demo Constant:** `DEFAULT_FACILITY_TIMEZONE` (`apps/api/src/ai/agent/services/scheduling-turn-router.service.ts`) and `FACILITY_TIMEZONE` (`apps/web/src/modules/scheduling/utils/calendar-date.utils.ts`) are aligned to `'America/La_Paz'` for the Cochabamba demonstration rather than dynamically loaded from a per-facility tenant setting.
- **Settings UI Copy:** `apps/web/src/modules/settings/components/regional-preferences-section.tsx` and i18n locale strings still display `America/New_York` as static settings-page text (outside scheduling/calendar scope).
- **Next Milestones:** Calendar cache invalidation (`DEMO-05.2`), NL slot-selection promotion (`DEMO-05.3`), and live HTTP/browser verification (`DEMO-05.4`) remain separate pending authorization.
