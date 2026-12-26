# DEMO-05.3 — Natural-Language Slot Selection After Availability Report

**Date:** 2026-12-26  
**Scope:** Enable natural-language Spanish appointment-slot selection after `CHECK_AVAILABILITY` without requiring a UI button click (`AvailabilitySlotSelector`), while preserving explicit confirmation, idempotency, and Clean Architecture boundaries.

---

## 1. Root Cause Identified

1. **Routing & Extraction Reset:** When `CHECK_AVAILABILITY` completed, `SchedulingWorkflowRecoveryPolicy` (`apps/api/src/ai/agent/services/scheduling-workflow-recovery.policy.ts`) already preserved the checkpoint as `ACTIVE_CONTINUABLE` (`phase: 'COMPLETED'`, `validatedState.availabilityResult` populated). However, when the user replied in natural language (e.g., _"Me sirve el segundo horario."_), `SchedulingClarificationGraph.extractNode` (`apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`) ran LLM extraction, cleared `validatedState.availabilityResult = null`, and `mergeExtractionWithPriorState` retained `effectiveIntent = 'CHECK_AVAILABILITY'` whenever `latestIntent === 'UNKNOWN'`, causing the graph to re-run `check_availability` instead of advancing to `prepare_booking`.
2. **No NL-to-Slot Resolver:** Unlike structured UI clicks (`SELECT_SLOT` handled by `handleStructuredActionExtract`), no deterministic resolver matched Spanish ordinals, times, weekdays, or periods of day against `validatedState.availabilityResult.slots`.

---

## 2. Files Inspected and Modified

### Inspected (Read-Only)

- `apps/api/src/ai/agent/services/scheduling-conversation-continuity.service.ts`
- `apps/api/src/ai/agent/services/scheduling-workflow-recovery.policy.ts`
- `apps/api/src/ai/agent/contracts/scheduling-availability.contract.ts`
- `apps/api/src/ai/agent/state/scheduling-agent-state.types.ts`
- `apps/api/src/ai/agent/services/scheduling-turn-router.service.ts`
- `apps/api/src/ai/agent/__tests__/r1-2-structured-action-dispatch.integration.spec.ts`

### Created & Modified

| File                                                                                        | Change Summary                                                                                                                                                                                                                                                                                                                                                                                 |
| :------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/src/ai/agent/services/scheduling-slot-selection.resolver.ts` _(created)_          | Pure deterministic `SchedulingSlotSelectionResolver` resolving Spanish ordinals, times, weekdays/dates, and periods of day against active, non-expired `AvailabilityCheckResult.slots` in `America/La_Paz`.                                                                                                                                                                                    |
| `apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts`                   | Added deterministic active-workflow fast-path for slot-selection utterances during `COMPLETED` / `NEEDS_CLARIFICATION` phases, while preserving informational RAG routing and new availability requests.                                                                                                                                                                                       |
| `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`                            | Integrated `SchedulingSlotSelectionResolver` in `extractNode`; unique matches reuse `handleStructuredActionExtract` (`SELECT_SLOT` path) to promote `CHECK_AVAILABILITY` → `CREATE_APPOINTMENT` → `prepare_booking` (`PROPOSAL_CONFIRMATION`); ambiguous/invalid/expired selections route to `request_clarification` while preserving active `availabilityResult` (or clearing on expiration). |
| `apps/api/src/ai/agent/__tests__/scheduling-slot-selection.resolver.spec.ts` _(created)_    | Unit tests for ordinals, word-times, weekday+time, unique vs ambiguous periods, out-of-range ordinals, non-matching times, expired slots, empty/null availability, and new availability requests.                                                                                                                                                                                              |
| `apps/api/src/ai/agent/__tests__/scheduling-nl-slot-selection.workflow.spec.ts` _(created)_ | Multi-turn LangGraph workflow tests (mocked extractor & services) verifying availability → invalid slot rejection → NL ordinal selection → `PROPOSAL_CONFIRMATION` → explicit confirmation → `OPERATION_RESULT` (`CREATED`), plus click-based `SELECT_SLOT` regression.                                                                                                                        |

---

## 3. Architectural Explanation & Context Retention

- **Checkpoint Context Retention:** `SchedulingWorkflowRecoveryPolicy` retains `validatedState.availabilityResult` across turns when `phase === 'COMPLETED'` and `intent === 'CHECK_AVAILABILITY'`, and when `phase === 'NEEDS_CLARIFICATION'` (after ambiguous/invalid slot selection).
- **Single Canonical Selection Path:** When `SchedulingSlotSelectionResolver.resolve` returns `{ kind: 'MATCHED', slot }`, `SchedulingClarificationGraph.extractNode` delegates directly to `handleStructuredActionExtract` with a synthetic `SELECT_SLOT` `SchedulingTurnActionMetadata`. This reuses the exact same validation, `CREATE_APPOINTMENT` promotion, `normalize` → `resolve_entities` → `prepare_booking` pipeline, and authoritative `check_appointment_availability` revalidation as a UI button click.
- **Booking Safety Preserved:** Selecting a slot in natural language transitions only to `PROPOSAL_CONFIRMATION` (`AWAITING_CONFIRMATION`); `create_appointment` is never invoked until explicit confirmation (`CONFIRM_OPERATION` or `"Sí, confirmo..."`). No Prisma access was added to graph nodes.

---

## 4. Supported Selection Patterns & Ambiguity Behavior

| Category                    | Examples                                                                  | Behavior                                                                                                                                         |
| :-------------------------- | :------------------------------------------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------- |
| **Ordinals**                | `"Quiero el primero."`, `"Me sirve el segundo horario."`, `"el último"`   | Resolves exact index in `availabilityResult.slots`; out-of-range returns `NO_MATCH` (`OUT_OF_RANGE`) clarification.                              |
| **Times & Weekday+Time**    | `"Prefiero el de las diez."`, `"El martes a las 10:00."`, `"a las 14:30"` | Evaluates local time/weekday in `America/La_Paz` (`slot.timeZone`); unique match proceeds to `prepare_booking`.                                  |
| **Period / Descriptive**    | `"Quiero el horario de la tarde."`, `"el más temprano"`                   | Unique match proceeds to `prepare_booking`; multiple matches return `AMBIGUOUS` clarification listing matching times.                            |
| **Invalid / Expired**       | Unoffered time (`"17:00"`), expired slots (`startTimeIso <= now`)         | `NO_MATCHING_SLOT` preserves `availabilityResult` for re-selection; `EXPIRED_SLOTS` clears stale slots and prompts for a new availability query. |
| **New Availability / Info** | `"¿Qué horarios hay para el viernes?"`, `"¿Qué debo llevar?"`             | Ignored by slot resolver (`NOT_A_SLOT_SELECTION`); routed normally to `CHECK_AVAILABILITY` or RAG.                                               |

---

## 5. Tests Executed and Exact Results

- **Command:** `pnpm nx test api --testPathPattern="scheduling-slot-selection.resolver.spec|scheduling-nl-slot-selection.workflow.spec|r2-2-nl-intent-routing|r1-2-structured-action-dispatch|r1-3-contextual-nl-confirmation"`
  - **Result:** **5/5 test suites passed, 51/51 tests passed** (0 failed).
- **Typecheck:** `pnpm exec tsc -p apps/api/tsconfig.app.json --noEmit` — **Passed** (exit code 0).

> [!NOTE]
> **Infrastructure Scope Statement:** All tests executed in `DEMO-05.3` used **unit tests and mocked LangGraph/service harnesses** (`InMemoryLangGraphCheckpointerAdapter`, `InMemorySchedulingBookingOperationStoreAdapter`, mocked `ISchedulingIntentExtractorPort` and `CreateAppointmentHandler`). End-to-end appointment creation with **real PostgreSQL and live Ollama (`qwen3:4b`)** was **not** executed in `DEMO-05.3` and remains scoped to `DEMO-05.4`.

---

## 6. Remaining Limitations

- **Multi-turn NL Slot Selection Live Verification:** Live LLM (`qwen3:4b`) + real PostgreSQL + browser calendar verification of the complete `DEMO-05` flow remains for `DEMO-05.4`.
- **LLM Paraphrases Outside Deterministic Patterns:** Unrecognized idiomatic phrasings that do not match `SchedulingSlotSelectionResolver` fall through to the standard LLM extractor (`extractNode`).
