# DEMO-04.2.2-R5.6.2-R6.1 — Task 1 Implementation Report: Exceptions & Semantic Validator

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6.1` — Task 1
- **Explicit Decision:** **`IMPLEMENTED`**

---

## 1. Executive Summary

Implemented **Task 1 — Exceptions & Semantic Validator** from the approved `R5.6.2-R6.1` design:

1. Added `ProhibitedExtractionFieldException` extending `SchedulingExtractionException` with external error code `'EXTRACTION_SCHEMA_VALIDATION_FAILED'` and typed `field` and `path` properties.
2. Added `normalizeSchedulingExtractionCandidate(candidate)` implementing the conservative, `status`-gated, field-specific normalization matrix without mutating input or repairing malformed structures.
3. Added `validateSchedulingExtractionSemantics(result)` enforcing deterministic semantic consistency across all 7 entities after Zod validation.
4. Integrated the full pipeline in `validateSchedulingExtractionResult()`:
   `Raw candidate -> assertNoProhibitedFields -> normalizeSchedulingExtractionCandidate -> assertNoProhibitedFields -> schedulingExtractionResultSchema.parse -> validateSchedulingExtractionSemantics -> SchedulingExtractionResult`.

---

## 2. Pre-Implementation Findings

- `SchedulingExtractionException` (`apps/api/src/ai/agent/errors/scheduling-extraction.exceptions.ts`) extends `AiDomainException` with `SchedulingExtractionErrorCode` (including `'EXTRACTION_SCHEMA_VALIDATION_FAILED'`).
- `assertNoProhibitedFields()` (`apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts`) previously threw a generic `Error`, preventing callers from distinguishing prohibited-field security violations from ordinary Zod validation errors without string matching.
- The contract test file resides at `apps/api/src/ai/agent/__tests__/scheduling-extraction.contract.spec.ts` (rather than `contracts/`), and imports from `../index` (`apps/api/src/ai/agent/index.ts`), so the new exports were added to the existing barrel file.
- An existing test in `scheduling-extraction.contract.spec.ts` tested `rawMention: ''` on `createEmptySchedulingExtractionResult('CHECK_AVAILABILITY').entities.beneficiary` (where `status` is `'ABSENT'`). Under Task 1.2, `rawMention: ''` when `status === 'ABSENT'` intentionally normalizes to `null`; that legacy test was updated to assert rejection when `status === 'PRESENT'` and `rawMention: ''`.

---

## 3. Implementation Details

### 3.1 `ProhibitedExtractionFieldException`

- Extends `SchedulingExtractionException` (`code: 'EXTRACTION_SCHEMA_VALIDATION_FAILED'`), exposes `public readonly field: string` and `public readonly path: string`, sets `this.name = 'ProhibitedExtractionFieldException'`, and preserves `Object.setPrototypeOf(this, new.target.prototype)`.
- Message identifies only `field` and `path`, never candidate values.

### 3.2 `normalizeSchedulingExtractionCandidate(candidate)`

- Immutable, non-recursive, allowlist-only transformation:
  - `intentClassification.ambiguityReason`: blank strings -> `null`.
  - `beneficiary` / `assignedProfessional`: `rawMention`, `normalizedName` -> `null` **only when `status === 'ABSENT'`**; `ambiguityNote` -> `null` whenever blank.
  - `requestedDate` / `requestedTime` / `serviceType`: `rawMention` -> `null` **only when `status === 'ABSENT'`**; `normalizedIsoDate` / `normalizedTime24h` / `normalizedType` -> `null` when `status` is `'ABSENT' | 'AMBIGUOUS' | 'UNRECOGNIZED'`; `ambiguityNote` -> `null` whenever blank.
  - `appointmentReference`: `rawDescription` -> `null` **only when `status === 'ABSENT'`**; `ambiguityNote` -> `null` whenever blank.
  - `reason`: `rawMention` -> `null` **only when `status === 'ABSENT'`**.
- Leaves `intent`, `status`, `missingFields`, `ambiguousFields`, `unrecognizedValues`, `sourceEvidence`, unknown fields, invalid non-empty date/time strings, and malformed nested objects untouched.

### 3.3 `validateSchedulingExtractionSemantics(result)`

- Runs immediately after `schedulingExtractionResultSchema.parse()` and checks all 7 entities (`beneficiary`, `assignedProfessional`, `requestedDate`, `requestedTime`, `appointmentReference`, `serviceType`, `reason`):
  - `ABSENT`: `raw* === null`, `normalized* === null` (when applicable), `ambiguityNote === null` (when applicable).
  - `PRESENT`: `raw* !== null` (`normalized*` may be `null` if unresolved).
  - `AMBIGUOUS`: `raw* !== null` (`normalized*` and `ambiguityNote` may be `null` or non-null).
  - `UNRECOGNIZED`: `raw* !== null` and `normalized* === null` (when applicable).
- Throws `SchedulingExtractionException('EXTRACTION_SCHEMA_VALIDATION_FAILED', ...)` identifying only the entity path and violated condition.

---

## 4. Files Changed

| File                                                                                                                                                  | Purpose                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [scheduling-extraction.exceptions.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/errors/scheduling-extraction.exceptions.ts)          | Added `ProhibitedExtractionFieldException` and prototype preservation.                                                                                                                                                          |
| [scheduling-extraction.contract.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts)           | Added `normalizeSchedulingExtractionCandidate()`, `validateSchedulingExtractionSemantics()`, `ProhibitedExtractionFieldException` in `assertNoProhibitedFields()`, and updated `validateSchedulingExtractionResult()` pipeline. |
| [index.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/index.ts)                                                                       | Exported `ProhibitedExtractionFieldException`, `normalizeSchedulingExtractionCandidate`, and `validateSchedulingExtractionSemantics`.                                                                                           |
| [scheduling-extraction.contract.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-extraction.contract.spec.ts) | Added tests for `ProhibitedExtractionFieldException`, raw prohibited-field inspection, field-specific normalization matrix, parameterized semantic validation across all 7 entities, and pipeline ordering.                     |

---

## 5. Test Evidence

- **Focused Jest Suites:**
  `pnpm nx test api --testPathPattern="scheduling-extraction.contract.spec|scheduling-intent-extractor.service.spec" --no-coverage`
  - **Result:** `2 passed, 2 total` suites (`26 passed, 26 total` tests, `0` failed, `0` skipped).
- **TypeScript Typecheck:**
  `pnpm typecheck` (`tsc --noEmit -p tsconfig.base.json`)
  - **Result:** Exited `0` (no errors).
- **ESLint (`api`):**
  `pnpm nx lint api`
  - **Result:** Exited `0` (`0` errors; `12` pre-existing warnings in unrelated files, `0` warnings in modified files).

---

## 6. Security and Architecture Verification

- Raw prohibited-field detection (`assertNoProhibitedFields(candidate)`) runs **before** normalization.
- Normalized candidate is inspected again (`assertNoProhibitedFields(normalizedCandidate)`) before Zod parsing.
- Prohibited fields (`actorId`, `tenantId`, `facilityId`, `roles`, `permissions`, `clientId`, `professionalId`, `therapistId`, `appointmentId`) are never stripped or ignored.
- Normalization is allowlist-only and non-recursive.
- Candidate values are never exposed in exception messages.
- Zod remains the authoritative structural validator; semantic validation rejects contradictions after Zod parsing.
- No database, runtime, API process, frontend process, or production configuration changes occurred.

---

## 7. Diff and Scope Verification

- **Files changed for Task 1:** `4` files (`scheduling-extraction.exceptions.ts`, `scheduling-extraction.contract.ts`, `index.ts`, `scheduling-extraction.contract.spec.ts`).
- **Forbidden files intentionally untouched:** `scheduling-extraction.prompt.ts`, `scheduling-intent-extractor.service.ts`, `ollama-chat-tool-llm.adapter.ts`, `ai.config.ts`, `.env`, graph/router/continuity/DB/frontend files.
- **Note:** Pre-existing working-tree changes from earlier milestones remain untouched.

---

## 8. Outstanding Issues

- Tasks 2–5 of `R5.6.2-R6.1` (prompt schema parity, extractor retry-bypass + diagnostics, adapter `doneReason` + opt-in Spanish live test, and subsequent authorized `R5.6.2-R4` browser regression) remain pending separate authorization.

---

## 9. Final Decision

**`IMPLEMENTED`**
