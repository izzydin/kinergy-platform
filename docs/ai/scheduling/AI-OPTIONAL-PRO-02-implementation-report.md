# AI-OPTIONAL-PRO-02 — Implementation Report: Professional Preference Classification & State Contract

**Document ID:** `AI-OPTIONAL-PRO-02`
**Date:** 2026-12-23
**Status:** Implemented & Verified (Deterministic Unit & Workflow Tests, Typecheck, Lint)

---

## 1. Files Modified

### Contracts, Prompts & State

- `apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts`
- `apps/api/src/ai/agent/contracts/scheduling-normalization.contract.ts`
- `apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts`
- `apps/api/src/ai/agent/state/scheduling-agent-state.types.ts`
- `apps/api/src/ai/agent/index.ts`

### Services & LangGraph Workflow

- `apps/api/src/ai/agent/services/scheduling-entity-normalizer.service.ts`
- `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`

### Tests

- `apps/api/src/ai/agent/__tests__/scheduling-extraction.contract.spec.ts`
- `apps/api/src/ai/agent/__tests__/scheduling-agent.state.spec.ts`
- `apps/api/src/ai/agent/__tests__/scheduling-entity-normalizer.service.spec.ts`
- `apps/api/src/ai/agent/__tests__/scheduling-clarification.graph.spec.ts`

---

## 2. New Preference Contract

Added `PROFESSIONAL_PREFERENCE_MODES` and `PROFESSIONAL_PREFERENCE_ROLES` in `scheduling-extraction.contract.ts`:

- **Modes (`ProfessionalPreferenceMode`):**
  - `'SPECIFIC_PROFESSIONAL'` — User requested a specific person (e.g., `"Gio"`).
  - `'ROLE_PREFERENCE'` — User expressed a role preference (`'THERAPIST'` or `'TRAINER'`, e.g., `"a therapist"`).
  - `'NO_PREFERENCE'` — User explicitly stated no preference (e.g., `"anyone available"`).
  - `'UNSPECIFIED'` — User provided no professional information.
- **Roles (`ProfessionalPreferenceRole`):** `'THERAPIST' | 'TRAINER'`.
- **Optionality for Backward Compatibility:** `entities.professionalPreference` (`ExtractedProfessionalPreferenceField`) is optional on `ExtractedSchedulingEntities` and validated strictly when present (`ROLE_PREFERENCE` requires non-null `requestedRole`; other modes require `requestedRole: null`; `UNSPECIFIED` requires `rawMention: null`; `SPECIFIC_PROFESSIONAL` requires non-`ABSENT` `assignedProfessional`).
- **Prompt Alignment:** `SCHEDULING_EXTRACTION_TOOL_DEFINITION` and `buildSchedulingExtractionMessages` in `scheduling-extraction.prompt.ts` include `professionalPreference` with 9-dimension JSON Schema / Zod parity.

---

## 3. Extraction and Normalization Behavior

In `SchedulingEntityNormalizerService` (`scheduling-entity-normalizer.service.ts`):

- Produces `normalization.professionalPreference: NormalizedProfessionalPreference` (`{ mode, requestedRole, rawMention, specificProfessionalName }`).
- Deterministically detects standalone role phrases (`detectRoleFromMention`: therapist/kinesiologist vs. trainer/coach in English and Spanish) and explicit no-preference phrases (`isNoPreferenceMention`), even if a legacy or fallback extractor placed them in `assignedProfessional.rawMention`.
- When `mode` is `ROLE_PREFERENCE` or `NO_PREFERENCE`:
  - Clears `professionalName` to `ABSENT` so a role word or `"anyone available"` is **never** sent to name-matching (`resolveProfessional`).
  - Exempts `assignedProfessional` from `MISSING_REQUIRED_FIELD` in `checkRequiredSignalsForIntent` so the preference is preserved rather than conflated with `UNSPECIFIED`.
- When `assignedProfessional` is `ABSENT` and no preference is stated, `mode` remains `UNSPECIFIED` and existing `MISSING_REQUIRED_FIELD` clarification behavior is preserved.

---

## 4. Graph State Changes

In `scheduling-agent-state.types.ts` and `scheduling-clarification.graph.ts`:

- Added optional `professionalPreference?: UntrustedProfessionalPreference | null` to `UntrustedSchedulingExtraction` and `professionalPreference?: ValidatedProfessionalPreference | null` to `ValidatedSchedulingWorkingState`.
- Added `resolveEffectiveProfessionalPreference(state)` to derive the effective preference from `validatedState`, `untrustedExtraction`, or legacy `professionalRef`/`rawProfessionalQuery` fields.
- In `SchedulingClarificationGraph`:
  - `normalizeNode` persists `professionalPreference` in `validatedState` (and clears stale `professionalRef` when switching to `ROLE_PREFERENCE` or `NO_PREFERENCE`).
  - `resolveEntitiesNode` skips `identityResolver.resolveProfessional` for `ROLE_PREFERENCE` and `NO_PREFERENCE` (while still resolving `clientRef` if present) and returns `NEEDS_CLARIFICATION` with a controlled prompt (`buildPreferenceClarification`) explaining that automatic role/pool selection is not yet enabled.
  - `routeAfterNormalize`, `requestClarificationNode`, `checkAvailabilityNode`, and `prepareBookingNode` enforce the same guard even when `identityResolver` is not wired.
  - `mergeExtractionWithPriorState` and `reconstructExtractionFromState` preserve `professionalPreference` across clarification turns unless overridden by a new specific professional name.

---

## 5. Checkpoint Compatibility Evidence

- Both `untrustedSchedulingExtractionSchema` and `validatedSchedulingWorkingStateSchema` declare `professionalPreference` as `.nullable().optional()`.
- `validateSchedulingAgentState` deserializes legacy checkpoints without `professionalPreference` without error (`scheduling-agent.state.spec.ts`).
- `resolveEffectiveProfessionalPreference` safely defaults legacy checkpoints without `professionalPreference` to `SPECIFIC_PROFESSIONAL` (if `professionalRef` or `rawProfessionalQuery` is present) or `UNSPECIFIED`.
- `PROHIBITED_STATE_AUTH_FIELDS` and `PROHIBITED_EXTRACTION_FIELDS` remain strictly enforced.

---

## 6. Tests and Verification Results

| Check                                                    | Command                                                                                                                                                       | Result                                                                               |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Extraction, Normalizer, Resolution & Recovery Suites     | `pnpm nx test api --testPathPattern="scheduling-(agent\.state\|extraction\|entity-normalizer\|identity-resolution\|clarification\.graph\|workflow-recovery)"` | **5 passed** (1 live Ollama suite skipped by default), **72 tests passed, 0 failed** |
| State, Clarification Graph & Booking Confirmation Suites | `pnpm nx test api --testPathPattern="scheduling-agent.state.spec\|scheduling-clarification.graph.spec\|scheduling-booking-confirmation.workflow.spec"`        | **3 passed, 15 tests passed, 0 failed**                                              |
| Workspace Typecheck                                      | `pnpm typecheck` (`tsc --noEmit -p tsconfig.base.json`)                                                                                                       | **Passed (0 errors)**                                                                |
| API Lint                                                 | `pnpm nx lint api`                                                                                                                                            | **Passed (0 errors, 12 pre-existing warnings in unrelated files)**                   |

_Note: Live Ollama extraction tests (`scheduling-extraction.live.integration.spec.ts`) were skipped by default (`AI_SCHEDULING_EXTRACTION_LIVE_TEST` not set); no live model verification was claimed._

---

## 7. Backward Compatibility Analysis

- **`SPECIFIC_PROFESSIONAL` path:** Unchanged. `resolveProfessional`, `UNIQUE_MATCH`/`MULTIPLE_MATCHES`/`NO_MATCH`, availability checks, `PendingBookingOperation`, `proposalHash`, and `CreateAppointmentHandler` execute identically.
- **`UNSPECIFIED` path:** Unchanged. Missing `assignedProfessional` still triggers `MISSING_REQUIRED_FIELD` clarification and is never silently converted to `NO_PREFERENCE`.
- **`AI_LANGGRAPH_ENABLED=false`:** Default unchanged.

---

## 8. Known Limitations

- `ROLE_PREFERENCE` and `NO_PREFERENCE` are classified and preserved in state, and return a controlled clarification asking for a specific professional name; they do **not** yet trigger pool-based professional lookup or multi-professional availability search (by design for this milestone).

---

## 9. Recommended Next Milestone

**AI-OPTIONAL-PRO-03 — Pool-Based Professional Resolution & Multi-Professional Availability Aggregation (Tier 1):**

- Add `listActiveProfessionals({ tenantId, roles? })` to `IProfessionalLookupPort` / `IdentityProfessionalLookupAdapter`.
- Extend `SchedulingAvailabilityService` and `CheckAppointmentAvailabilityToolHandler` to query `SlotFinderEngine.findCompatibleCombinations` across eligible `therapistIds`.
- Bind the chosen slot's concrete `therapistId` on `SELECT_SLOT` before `PendingBookingOperation` creation.
