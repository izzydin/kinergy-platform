# DEMO-04.2.2-R5.6.2-R6.1-T4.3.1 — Implementation Report: Semantic Validation Ordering Fix

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6.1` — Task 4.3.1
- **Explicit Decision:** **`IMPLEMENTED`**

---

## 1. Initial Source Audit

- Inspected `validateEntitySemantics()` in [scheduling-extraction.contract.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts#L503-L524).
- Confirmed `case 'ABSENT'` checked `rawValue !== null` before `normalizedValue !== null` and `ambiguityNote !== null`, allowing combined `ABSENT` contradictions to throw the retryable `SemanticExtractionValidationException` instead of non-retryable `SchedulingExtractionException`.
- Confirmed entity field variations:
  - `beneficiary`, `assignedProfessional`, `requestedDate`, `requestedTime`, `serviceType`: have `rawMention`, a `normalized*` property, and `ambiguityNote`.
  - `appointmentReference`: has `rawDescription` and `ambiguityNote` (no normalized property).
  - `reason`: has `rawMention` only (no normalized property, no `ambiguityNote`).

---

## 2. Exact Validation-Order Correction

In `validateEntitySemantics()` (`case 'ABSENT'`):

1. Check `if (normalizedValue !== undefined && normalizedValue !== null)` -> throw non-retryable `SchedulingExtractionException('EXTRACTION_SCHEMA_VALIDATION_FAILED', ...)`.
2. Check `if (ambiguityNote !== undefined && ambiguityNote !== null)` -> throw non-retryable `SchedulingExtractionException('EXTRACTION_SCHEMA_VALIDATION_FAILED', ...)`.
3. Only after both pass, check `if (rawValue !== null)` -> throw `SemanticExtractionValidationException(path, 'ABSENT_WITH_NON_NULL_RAW_VALUE', ...)`.
4. If all entity data fields are `null`, accept the `ABSENT` entity.

---

## 3. Entity-Specific Field Handling

- Entities with `normalized*` + `ambiguityNote`: all 3 properties are checked in order (`normalizedValue`, `ambiguityNote`, then `rawValue`).
- `appointmentReference`: `normalizedValue` is `undefined`, so `ambiguityNote` is checked before `rawDescription`.
- `reason`: both `normalizedValue` and `ambiguityNote` are `undefined`, so `rawMention` is the sole `ABSENT` contradiction check.

---

## 4. New Regression Tests & Assertions

- **`scheduling-extraction.contract.spec.ts`** (parameterized across all 7 entities):
  - `ABSENT` + non-null `rawValue` + all other fields `null` -> `SemanticExtractionValidationException` (`code: 'EXTRACTION_SCHEMA_VALIDATION_FAILED'`, `semanticCode: 'ABSENT_WITH_NON_NULL_RAW_VALUE'`).
  - `ABSENT` + `null` `rawValue` + non-null `normalizedValue` -> `SchedulingExtractionException` (`not.toBeInstanceOf(SemanticExtractionValidationException)`).
  - `ABSENT` + `null` `rawValue` + non-null `ambiguityNote` -> `SchedulingExtractionException` (`not.toBeInstanceOf(SemanticExtractionValidationException)`).
  - `ABSENT` + non-null `rawValue` + non-null `normalizedValue` -> `SchedulingExtractionException` (`not.toBeInstanceOf(SemanticExtractionValidationException)`).
  - `ABSENT` + non-null `rawValue` + non-null `ambiguityNote` -> `SchedulingExtractionException` (`not.toBeInstanceOf(SemanticExtractionValidationException)`).
  - `ABSENT` + non-null `rawValue` + non-null `normalizedValue` + non-null `ambiguityNote` -> `SchedulingExtractionException` (`not.toBeInstanceOf(SemanticExtractionValidationException)`).
- **`scheduling-intent-extractor.service.spec.ts`:**
  - `does not retry combined ABSENT contradictions (rawMention + normalizedName or ambiguityNote) (T4.3.1)`: verifies `beneficiary` (`rawMention + normalizedName`) and `appointmentReference` (`rawDescription + ambiguityNote`) each fail in **`1` provider call** (no retry).

---

## 5. Retry Invocation Counts & Safeguards Preserved

- Sole `ABSENT_WITH_NON_NULL_RAW_VALUE` contradiction: `2` attempts (1 corrective retry).
- Combined `ABSENT` contradictions: `1` attempt (non-retryable).
- Prohibited fields (`tenantId`): `1` attempt (non-retryable).
- `MAX_EXTRACTION_ATTEMPTS = 2`, shared `30,000 ms` `SchedulingTurnBudget`, monotonic remaining-budget propagation, cancellation precedence, completion-metadata guard, and PII-safe diagnostics remain unchanged.

---

## 6. Verification Results (Post-Final-Edit; Live Ollama Not Run)

- **Focused Jest Suites (`scheduling-extraction.contract.spec|scheduling-intent-extractor.service.spec`):**
  - Command: `pnpm nx test api --testPathPattern="scheduling-extraction.contract.spec|scheduling-intent-extractor.service.spec" --no-coverage`
  - **Result:** Exit `0` — `2 passed, 2 total` suites (`41 passed, 41 total` tests, `0` failed, `0` skipped).
- **Typecheck (`pnpm typecheck`):** Exited `0`.
- **Lint (`pnpm nx lint api`):** Exited `0` (`0` errors; `12` pre-existing warnings in unrelated files, `0` warnings in modified files).
- **Build (`pnpm nx build api`):** Exited `0` (`api` and 5 dependent projects).

---

## 7. Files Modified

| File                                                                                                                                                            | Purpose                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| [scheduling-extraction.contract.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts)                     | Reordered `ABSENT` checks in `validateEntitySemantics()` so `normalizedValue` and `ambiguityNote` are checked before `rawValue`. |
| [scheduling-extraction.contract.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-extraction.contract.spec.ts)           | Added combined `ABSENT` contradiction tests across all applicable entities.                                                      |
| [scheduling-intent-extractor.service.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-intent-extractor.service.spec.ts) | Added `1`-attempt non-retry tests for combined `ABSENT` contradictions on `beneficiary` and `appointmentReference`.              |

---

## 8. Runtime & Configuration Safety Confirmation

- No live Ollama test executed.
- API `PID 23208` and frontend `task-716` were not restarted or stopped.
- PostgreSQL, `.env`, and runtime feature flags were not modified.
- No appointment or booking mutations occurred.

---

## 9. Known Limitations

- Live `qwen3:4b` Spanish extraction (`scheduling-extraction.live.integration.spec.ts`) has not yet been re-executed since `T4.3` / `T4.3.1` (pending separate explicit authorization).

---

## 10. Final Decision

**`IMPLEMENTED`**
