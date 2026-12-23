# DEMO-04.2.2-R5.6.2-R6.1-T4.3-V — Independent Retry-Safety Verification Report

- **Date:** 2026-12-22
- **Target Reviewed:** [DEMO-04-2-2-R5-6-2-R6-1-T4-3-implementation-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T4-3-implementation-report.md)
- **Audit Mode:** Strictly read-only (no source, test, config, DB, or runtime changes; no live Ollama execution)

---

## 1. Executive Decision

**`BLOCKED`**

`validateEntitySemantics()` checks `if (rawValue !== null)` **before** checking `normalizedValue !== null` and `ambiguityNote !== null` in `case 'ABSENT'`. Consequently, combined `ABSENT` contradictions (non-null `rawValue` alongside non-null `normalizedValue` and/or non-null `ambiguityNote`) throw the retryable `SemanticExtractionValidationException` instead of non-retryable `SchedulingExtractionException`.

---

## 2. Findings

### Finding F-T43V-01 — Semantic Validation Ordering Allows Retry on Combined `ABSENT` Contradictions

- **Severity:** **Medium**
- **Blocks Acceptance:** **Yes**
- **Source Location:** [scheduling-extraction.contract.ts:503-524](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts#L503-L524) (`validateEntitySemantics()`)
- **Actual Behavior:** In `case 'ABSENT'`, `if (rawValue !== null)` executes first (`lines 504-510`) and throws `SemanticExtractionValidationException(path, 'ABSENT_WITH_NON_NULL_RAW_VALUE', ...)`, before `if (normalizedValue !== undefined && normalizedValue !== null)` (`lines 511-516`) and `if (ambiguityNote !== undefined && ambiguityNote !== null)` (`lines 517-522`).
- **Expected Behavior:**
  1. `ABSENT` + non-null `rawValue` + all other entity fields `null` -> `SemanticExtractionValidationException` (eligible for retry).
  2. `ABSENT` + non-null `rawValue` + non-null `normalizedValue` -> non-retryable `SchedulingExtractionException`.
  3. `ABSENT` + non-null `rawValue` + non-null `ambiguityNote` -> non-retryable `SchedulingExtractionException`.
  4. `ABSENT` + non-null `rawValue` + multiple additional contradictions -> non-retryable `SchedulingExtractionException`.
  5. `ABSENT` + `null` `rawValue` + non-null `normalizedValue` -> non-retryable `SchedulingExtractionException`.
  6. `ABSENT` + `null` `rawValue` + non-null `ambiguityNote` -> non-retryable `SchedulingExtractionException`.
- **Evidence:** Direct source inspection of `validateEntitySemantics()` (`lines 503-524`); additionally, `scheduling-extraction.contract.spec.ts` does not test combined `ABSENT` contradictions (Cases 2, 3, and 4).
- **Recommended Minimal Fix (Do Not Implement Here):** Reorder `case 'ABSENT'` in `validateEntitySemantics()` so `normalizedValue` and `ambiguityNote` checks run **before** `if (rawValue !== null)`, and add unit tests covering Cases 2–4 in `scheduling-extraction.contract.spec.ts` and `scheduling-intent-extractor.service.spec.ts`.

---

## 3. Semantic Validation Ordering Matrix (All 6 `ABSENT` Cases)

| Case  | Condition                                                           | Expected                                            | Actual Behavior (Source-Verified)                                         |
| ----- | ------------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------- |
| **1** | `ABSENT` + non-null `rawValue` + other fields `null`                | Retryable (`SemanticExtractionValidationException`) | Throws `SemanticExtractionValidationException` (Matches)                  |
| **2** | `ABSENT` + non-null `rawValue` + non-null `normalizedValue`         | Non-retryable (`SchedulingExtractionException`)     | Throws `SemanticExtractionValidationException` (**Mismatch — F-T43V-01**) |
| **3** | `ABSENT` + non-null `rawValue` + non-null `ambiguityNote`           | Non-retryable (`SchedulingExtractionException`)     | Throws `SemanticExtractionValidationException` (**Mismatch — F-T43V-01**) |
| **4** | `ABSENT` + non-null `rawValue` + multiple additional contradictions | Non-retryable (`SchedulingExtractionException`)     | Throws `SemanticExtractionValidationException` (**Mismatch — F-T43V-01**) |
| **5** | `ABSENT` + `null` `rawValue` + non-null `normalizedValue`           | Non-retryable (`SchedulingExtractionException`)     | Throws `SchedulingExtractionException` (Matches)                          |
| **6** | `ABSENT` + `null` `rawValue` + non-null `ambiguityNote`             | Non-retryable (`SchedulingExtractionException`)     | Throws `SchedulingExtractionException` (Matches)                          |

---

## 4. Exception Classification & Retry Safety

- **Allowlist:** Only `SemanticExtractionValidationException` with `semanticCode === 'ABSENT_WITH_NON_NULL_RAW_VALUE'` (`RETRYABLE_SEMANTIC_ERROR_CODES`) is retryable among semantic errors.
- **External Code:** Preserved as `'EXTRACTION_SCHEMA_VALIDATION_FAILED'`.
- **Prohibited Fields:** `ProhibitedExtractionFieldException` is rethrown directly in `validateCandidate()`, preserved in `classifyError()`, and explicitly excluded via `!(classified instanceof ProhibitedExtractionFieldException)` (`1` attempt, never retried).
- **No Generic Wrapping:** `ZodError` maps to `ZodSchemaValidationInternalError` (with sanitized `path` + `code` only); unexpected errors map to non-retryable `EXTRACTION_PROVIDER_FAILED`.

---

## 5. Corrective Retry, Budget & Cancellation Verification

- **Second-Attempt Prompt:** `buildSemanticCorrectiveRetryMessage()` includes `[...baseMessages, { role: 'user', content }]` containing only `${safePath}:${error.semanticCode}` and generic `PRESENT`/`ABSENT` guidance—zero candidate JSON, raw mentions, names, or user messages.
- **Full Pipeline Re-Run:** Attempt 2 runs `invokeProvider` -> `assertAcceptableCompletionState` -> `parseStructuredCandidate` -> `validateCandidate` (`assertNoProhibitedFields` -> `normalizeSchedulingExtractionCandidate` -> `assertNoProhibitedFields` -> `Zod` -> `validateSchedulingExtractionSemantics`). Persistent contradictions fail closed after `2` attempts.
- **Budget & Cancellation:** No new 30-second budget is created; `request.signal?.aborted` and `remainingMs <= 0` are checked before Attempt 2; `remainingMs` is passed to `invokeProvider()` and clamped in `OllamaChatToolLLMAdapter` to `Math.min(20_000, remainingMs)`.

---

## 6. Test Coverage Inspection

- **Covered in `scheduling-extraction.contract.spec.ts` & `scheduling-intent-extractor.service.spec.ts` (verified from `task-2123`: `3` passed suites, `48` passed tests, `1` opt-in live test skipped):**
  - Eligible `ABSENT_WITH_NON_NULL_RAW_VALUE` followed by `PRESENT` (`attempts: 2`).
  - Persistent `ABSENT_WITH_NON_NULL_RAW_VALUE` (`2` attempts, fail closed).
  - Non-allowlisted semantic failures (`PRESENT` with `null` raw value, `ABSENT` with `ambiguityNote` when `rawValue` is `null`).
  - Prohibited-field bypass (`1` attempt), exhausted budget (`1` attempt), caller cancellation between attempts (`1` attempt), remaining-budget propagation, corrective hint privacy, malformed/schema retry, and completion-reason rejection (`length`, `unknown`, `cancelled`).
- **Missing Test Coverage:** Combined `ABSENT` contradictions (Cases 2, 3, and 4 above).

---

## 7. Next Action

**Blocked on `F-T43V-01`.** Authorize a 2-line ordering fix in `validateEntitySemantics()` (`scheduling-extraction.contract.ts`) + combined-`ABSENT` unit tests before re-running the live Spanish extraction test.
