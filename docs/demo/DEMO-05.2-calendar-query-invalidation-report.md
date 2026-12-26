# DEMO-05.2 — Calendar Query Invalidation Report

**Date:** 2026-12-26  
**Scope:** Invalidate frontend scheduling TanStack Query caches after successful conversational appointment mutations (`OPERATION_RESULT`), and provide a safe `Ver en calendario` navigation affordance on `SchedulingOutcomeCard` for `CREATED` outcomes.

---

## 1. Files Modified

| File                                                                                                         | Change Summary                                                                                                                                                                                                                                 |
| :----------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`                              | Added `hasMutatingSchedulingOutcome` and `invalidateSchedulingCachesIfMutated` (with per-message deduplication via `invalidatedSchedulingMessageIdsRef`) across all `pollBackendTurnCompletion` completion branches and `reconcileGeneration`. |
| `apps/web/src/modules/intelligence/assistant/components/scheduling-outcome-card.tsx`                         | Added `CalendarNavigationButton` (`Ver en calendario` → `/scheduling`) rendered only when `useInRouterContext()` is `true` and `interaction.kind === 'OPERATION_RESULT' && interaction.outcome === 'CREATED'`.                                 |
| `apps/web/src/modules/intelligence/assistant/__tests__/scheduling-e2e-acceptance.spec.tsx`                   | Added 7 hook tests covering `CREATED`, `RESCHEDULED`, `CANCELLED` invalidation, duplicate reconciliation deduplication, non-invalidation on non-mutating interactions, and preservation of conversation/assistant query invalidations.         |
| `apps/web/src/modules/intelligence/assistant/__tests__/scheduling-confirmation-lifecycle.component.spec.tsx` | Added component tests verifying `Ver en calendario` renders and navigates to `/scheduling` for `CREATED` and does not render for `OPERATION_ERROR` or `RESCHEDULED`.                                                                           |

---

## 2. Existing Query-Key Hierarchy

From `apps/web/src/modules/scheduling/api/scheduling-query-keys.ts`:

```text
schedulingQueryKeys.all = ['scheduling']
├── appointments()        -> ['scheduling', 'appointments']
│   ├── appointmentsList(params)   -> ['scheduling', 'appointments', 'list', params]
│   └── appointmentDetail(id)      -> ['scheduling', 'appointments', 'detail', id]
├── calendar()            -> ['scheduling', 'calendar']
│   └── agenda(params)             -> ['scheduling', 'calendar', 'agenda', params]
├── availability()        -> ['scheduling', 'availability']
│   ├── slots(params)              -> ['scheduling', 'availability', 'slots', params]
│   └── conflictCheck(params)      -> ['scheduling', 'availability', 'conflict-check', params]
└── rooms() / serviceTypes() / recurringSeries()
```

Invalidating `schedulingQueryKeys.all` (`['scheduling']`) covers all appointment lists (`useAppointmentsList`), appointment details (`useAppointmentDetail`), calendar projections (`useCalendarAgenda`), and availability queries (`useAvailableSlots`, `useLiveConflictCheck`).

---

## 3. Exact Invalidation Behavior

- **Trigger Condition:** In `useGenerationLifecycle`, whenever a completed backend assistant message (`status === 'SUCCESS'` / `turn.status === 'COMPLETED'`) is reconciled in `pollBackendTurnCompletion` or `reconcileGeneration`, `invalidateSchedulingCachesIfMutated(message)` inspects `message.metadata?.schedulingInteraction`.
- **Execution:** If `kind === 'OPERATION_RESULT'` and `outcome` is in `{'CREATED', 'RESCHEDULED', 'CANCELLED'}`, and `message.id` has not already been invalidated in `invalidatedSchedulingMessageIdsRef`, it invokes:
  ```ts
  await queryClient.invalidateQueries({ queryKey: schedulingQueryKeys.all });
  ```
- **Deduplication & Safety:**
  - `invalidatedSchedulingMessageIdsRef` (`Set<string>`) prevents repeated invalidations if `reconcileGeneration` or polling inspects the same `message.id` more than once.
  - Existing `conversationCachePolicies.invalidateEntireConversation` and `invalidateConversationLists` calls remain untouched.
  - Assistant hooks only import `schedulingQueryKeys` (no coupling to calendar UI components).

---

## 4. Operation Outcomes Covered

| Interaction / Outcome                             | Invalidates `schedulingQueryKeys.all`? |
| :------------------------------------------------ | :------------------------------------- |
| `OPERATION_RESULT` (`CREATED`)                    | **Yes** (once per `message.id`)        |
| `OPERATION_RESULT` (`RESCHEDULED`)                | **Yes** (once per `message.id`)        |
| `OPERATION_RESULT` (`CANCELLED`)                  | **Yes** (once per `message.id`)        |
| `AVAILABILITY_SLOTS`                              | **No**                                 |
| `PROPOSAL_CONFIRMATION` (`AWAITING_CONFIRMATION`) | **No**                                 |
| `PROPOSAL_CONFIRMATION` (`REJECTED`)              | **No**                                 |
| `OPERATION_ERROR` / `FAILED` turn                 | **No**                                 |

---

## 5. Tests Added and Execution Results

- **Command:** `pnpm nx test web --testPathPattern="scheduling-e2e-acceptance|scheduling-confirmation-lifecycle|generation-lifecycle|modules/scheduling"`
  - **Result:** **17/17 test suites passed, 250/250 tests passed** (0 failures).
  - **Hook tests (`scheduling-e2e-acceptance.spec.tsx`):** Verified `CREATED`, `RESCHEDULED`, `CANCELLED` invalidations, `conversationQueryKeys` preservation, duplicate `reconcileGeneration` deduplication, and zero invalidations for `AVAILABILITY_SLOTS`, `PROPOSAL_CONFIRMATION` (`AWAITING_CONFIRMATION` and `REJECTED`), and `OPERATION_ERROR`.
  - **Component tests (`scheduling-confirmation-lifecycle.component.spec.tsx`):** Verified `Ver en calendario` renders for `CREATED`, navigates to `/scheduling`, and is absent for `OPERATION_ERROR` and `RESCHEDULED`.
- **Typecheck:** `pnpm exec tsc -p apps/web/tsconfig.app.json --noEmit` — **Passed** (exit code 0).

---

## 6. Navigation Affordance Decision

Implemented `Ver en calendario` inside `SchedulingOutcomeCard` (`apps/web/src/modules/intelligence/assistant/components/scheduling-outcome-card.tsx`):

- Shown **only** for `interaction.kind === 'OPERATION_RESULT' && interaction.outcome === 'CREATED'`.
- Navigates to the existing `/scheduling` route (`SchedulingSubRouter` in `apps/web/src/modules/scheduling/routes/scheduling.router.tsx`) via `useNavigate()`.
- Guarded by `useInRouterContext()` so standalone unit tests without a `<MemoryRouter>` continue to render safely, and cache invalidation remains independent of clicking the button.

---

## 7. Remaining Limitations

- **NL Slot Selection (`DEMO-05.3`):** Natural-language slot selection after `CHECK_AVAILABILITY` still requires `DEMO-05.3` (or clicking `AvailabilitySlotSelector`).
- **Live Browser E2E (`DEMO-05.4`):** Cache invalidation and navigation have been verified in Jest + React Testing Library with mocked APIs; live browser-to-API verification against PostgreSQL + Ollama remains for `DEMO-05.4`.
