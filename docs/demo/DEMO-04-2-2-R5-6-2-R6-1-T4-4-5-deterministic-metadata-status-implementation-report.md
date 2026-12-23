# DEMO-04.2.2-R5.6.2-R6.1-T4.4.5 — Deterministic Metadata Status Implementation Report

- **Date:** 2026-12-23
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6.1` — Task 4.4.5
- **Explicit Decision:** **`IMPLEMENTED`**

---

## 1. Initial Source Audit

- Inspected `scheduling-extraction.contract.ts`, `scheduling-intent.taxonomy.ts`, `scheduling-extraction.contract.spec.ts`, `scheduling-intent-extractor.service.spec.ts`, and `scheduling-extraction.live.integration.spec.ts`.
- Confirmed `validateSchedulingExtractionResult()` previously returned the LLM-provided `metadata.status` verbatim after Zod and semantic validation, and `createEmptySchedulingExtractionResult('UNKNOWN')` defaulted `metadata.status` to `'INCOMPLETE'`.

---

## 2. Exact Implementation Changes

- **`deriveSchedulingExtractionMetadataStatus(result)`** ([scheduling-extraction.contract.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts)):
  - Pure function resolving `SCHEDULING_INTENT_DEFINITIONS[intent]` (`requiredSignals` + `optionalSignals`) directly from taxonomy without hardcoding signal lists.
- **`validateSchedulingExtractionResult(candidate)`**:
  - Preserves exact pipeline order:
    1. `assertNoProhibitedFields(candidate)`
    2. `normalizeSchedulingExtractionCandidate(candidate)`
    3. `assertNoProhibitedFields(normalizedCandidate)`
    4. `schedulingExtractionResultSchema.parse(normalizedCandidate)`
    5. `validateSchedulingExtractionSemantics(result)`
    6. `deriveSchedulingExtractionMetadataStatus(result)`
    7. Returns validated result with only `metadata.status` replaced by the derived value.
- **`createEmptySchedulingExtractionResult(intent)`**:
  - Sets `metadata.status` to `'UNSUPPORTED'` when `intent === 'UNKNOWN'`, and `'INCOMPLETE'` for supported intents.
- **Exported** `deriveSchedulingExtractionMetadataStatus` in [index.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/index.ts).

---

## 3. Derivation Precedence & Taxonomy Usage

1. `intent === 'UNKNOWN'` -> `'UNSUPPORTED'`.
2. Supported intent with `isClear === false` -> `'AMBIGUOUS'`.
3. Any relevant entity (`requiredSignals` or `optionalSignals` in `SCHEDULING_INTENT_DEFINITIONS[intent]`) has `status === 'AMBIGUOUS'` -> `'AMBIGUOUS'`.
4. Any `requiredSignal` has `status !== 'PRESENT'` (`'ABSENT'` or `'UNRECOGNIZED'`) -> `'INCOMPLETE'`.
5. Otherwise -> `'COMPLETE'` (optional `ABSENT`/`UNRECOGNIZED` entities do not make an otherwise complete extraction incomplete).

---

## 4. Test Coverage & Regression Results (Mocked Unit Tests; Live Test Not Run)

- **Added in `scheduling-extraction.contract.spec.ts`:**
  - Deterministic status across all 5 intents (`CHECK_AVAILABILITY`, `CREATE_APPOINTMENT`, `RESCHEDULE_APPOINTMENT`, `CANCEL_APPOINTMENT`, `UNKNOWN`) and `createEmptySchedulingExtractionResult()`.
  - All 9 completeness/precedence cases (including optional `ABSENT`/`UNRECOGNIZED` -> `COMPLETE`, optional `AMBIGUOUS` -> `AMBIGUOUS`, `isClear === false` -> `AMBIGUOUS`).
  - Contradictory model-status overrides (`COMPLETE -> INCOMPLETE`, `INCOMPLETE -> COMPLETE`, `COMPLETE -> AMBIGUOUS`, `AMBIGUOUS -> UNSUPPORTED`) preserving all other metadata properties.
  - Validation safety (`ProhibitedExtractionFieldException`, strict schema rejection, semantic contradiction rejection before derivation).
- **Regression Suites (`scheduling-extraction.contract.spec|scheduling-intent-extractor.service.spec|r2-2-nl-intent-routing.spec`):**
  - Command: `pnpm nx test api --testPathPattern="scheduling-extraction.contract.spec|scheduling-intent-extractor.service.spec|r2-2-nl-intent-routing.spec" --no-coverage`
  - **Result:** Exit `0` — `3 passed, 3 total` suites (`80 passed, 80 total` tests, `0` failed, `0` skipped).
- **Typecheck (`pnpm typecheck`):** Exited `0`.
- **Lint (`pnpm nx lint api`):** Exited `0` (`0` errors; `12` pre-existing warnings in unrelated files, `0` warnings in modified files).
- **Build (`pnpm nx build api`):** Exited `0` (`api` and 5 dependent projects).

---

## 5. Files Modified

| File                                                                                                                                                  | Purpose                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [scheduling-extraction.contract.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts)           | Added `deriveSchedulingExtractionMetadataStatus()`, integrated into `validateSchedulingExtractionResult()`, and aligned `createEmptySchedulingExtractionResult()`. |
| [index.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/index.ts)                                                                       | Exported `deriveSchedulingExtractionMetadataStatus`.                                                                                                               |
| [scheduling-extraction.contract.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-extraction.contract.spec.ts) | Added unit tests for all 5 intents, 9 completeness cases, model-status overrides, factory behavior, and validation safety.                                         |

---

## 6. Untouched Scope & Remaining Limitations

- **Untouched:** `scheduling-intent.taxonomy.ts`, `scheduling-extraction.prompt.ts`, retry allowlist/logic, completion metadata handling, shared 30s deadline/cancellation, `scheduling-routing-classifier.service.ts`, `.env`, DB, API/frontend processes.
- **Limitations:** `T4.4.3` live Spanish extraction test was not executed in this task (requires separate explicit authorization).

---

## 7. Final Decision

**`IMPLEMENTED`**
