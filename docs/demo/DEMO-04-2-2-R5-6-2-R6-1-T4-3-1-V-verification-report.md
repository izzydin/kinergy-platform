# DEMO-04.2.2-R5.6.2-R6.1-T4.3.1-V — Independent Verification Report

- **Date:** 2026-12-22
- **Target Reviewed:** [DEMO-04-2-2-R5-6-2-R6-1-T4-3-1-implementation-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T4-3-1-implementation-report.md)
- **Audit Mode:** Strictly read-only (no source, test, config, DB, or runtime changes; no live Ollama execution)

---

## 1. Executive Decision

**`ACCEPTED`**

`validateEntitySemantics()` now inspects `normalizedValue` and `ambiguityNote` **before** `rawValue` in `case 'ABSENT'`, ensuring `SemanticExtractionValidationException` (`ABSENT_WITH_NON_NULL_RAW_VALUE`) is thrown **only** when a non-null raw mention is the sole `ABSENT` contradiction. All six `ABSENT` cases, entity variations (`beneficiary`, `appointmentReference`, `reason`, etc.), retry invocation counts, shared deadline, cancellation, prohibited-field bypass, completion-reason guards, and diagnostic privacy safeguards are verified.

---

## 2. Source Files & Methods Inspected

- [scheduling-extraction.contract.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts): `validateEntitySemantics()`, `validateSchedulingExtractionSemantics()`, `validateSchedulingExtractionResult()`, `normalizeSchedulingExtractionCandidate()`, `assertNoProhibitedFields()`.
- [scheduling-extraction.contract.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-extraction.contract.spec.ts): Parameterized 7-entity `validateSchedulingExtractionSemantics` suite.
- [scheduling-intent-extractor.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts): `extract()`, `assertAcceptableCompletionState()`, `validateCandidate()`, `classifyError()`, `buildSemanticCorrectiveRetryMessage()`, `logAttemptFailure()`.
- [scheduling-intent-extractor.service.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-intent-extractor.service.spec.ts): Retry, bypass, budget, cancellation, completion-state, and privacy suites.

---

## 3. Exact Validation-Order Findings

In `validateEntitySemantics()` ([scheduling-extraction.contract.ts:503-524](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts#L503-L524)):

1. `if (normalizedValue !== undefined && normalizedValue !== null)` -> throws non-retryable `SchedulingExtractionException('EXTRACTION_SCHEMA_VALIDATION_FAILED', ...)`.
2. `if (ambiguityNote !== undefined && ambiguityNote !== null)` -> throws non-retryable `SchedulingExtractionException('EXTRACTION_SCHEMA_VALIDATION_FAILED', ...)`.
3. `if (rawValue !== null)` -> throws `SemanticExtractionValidationException(path, 'ABSENT_WITH_NON_NULL_RAW_VALUE', ...)`.
4. **Why `undefined` cannot slip through:** `normalizedValue` is `undefined` only for `appointmentReference` and `reason` (neither has a normalized property in Zod), and `ambiguityNote` is `undefined` only for `reason` (no `ambiguityNote` in Zod). For all entities that define those properties, Zod `.strict()` enforces required non-`undefined` keys prior to `validateEntitySemantics()`.

---

## 4. Six-Case `ABSENT` Contract Verification Matrix

| Case  | Condition                                          | Expected                                            | Actual Source & Test Verification                                                                                                                              |
| ----- | -------------------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1** | Non-null raw value; other fields `null`            | Retryable (`SemanticExtractionValidationException`) | **Verified** across all 7 entities (`beneficiary`, `assignedProfessional`, `requestedDate`, `requestedTime`, `appointmentReference`, `serviceType`, `reason`). |
| **2** | `null` raw value; `normalizedValue` non-null       | Non-retryable (`SchedulingExtractionException`)     | **Verified** across all 5 normalized entities (`not.toBeInstanceOf(SemanticExtractionValidationException)`).                                                   |
| **3** | `null` raw value; `ambiguityNote` non-null         | Non-retryable (`SchedulingExtractionException`)     | **Verified** across all 6 `ambiguityNote` entities including `appointmentReference`.                                                                           |
| **4** | Non-null raw + `normalizedValue`                   | Non-retryable (`SchedulingExtractionException`)     | **Verified** across all 5 normalized entities.                                                                                                                 |
| **5** | Non-null raw + `ambiguityNote`                     | Non-retryable (`SchedulingExtractionException`)     | **Verified** across all 6 `ambiguityNote` entities including `appointmentReference`.                                                                           |
| **6** | Non-null raw + `normalizedValue` + `ambiguityNote` | Non-retryable (`SchedulingExtractionException`)     | **Verified** across all 5 entities with both fields.                                                                                                           |

---

## 5. Retry Invocation-Count Verification Matrix

| Scenario                                                 | Test Name & Assertion (`scheduling-intent-extractor.service.spec.ts`)                                                                                                                  | Verified Calls                        |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Sole `ABSENT_WITH_NON_NULL_RAW_VALUE` -> valid `PRESENT` | `retries once on ABSENT_WITH_NON_NULL_RAW_VALUE with PII-safe hint and succeeds when attempt 2 returns PRESENT` (`toHaveBeenCalledTimes(2)`, `attempts: 2`)                            | `2`                                   |
| Persistent `ABSENT_WITH_NON_NULL_RAW_VALUE`              | `fails closed after max 2 attempts on persistent ABSENT_WITH_NON_NULL_RAW_VALUE` (`toHaveBeenCalledTimes(2)`, `EXTRACTION_SCHEMA_VALIDATION_FAILED`)                                   | `2`                                   |
| Combined `ABSENT` contradictions                         | `does not retry combined ABSENT contradictions (rawMention + normalizedName or ambiguityNote) (T4.3.1)` (`toHaveBeenCalledTimes(1)` for both `beneficiary` and `appointmentReference`) | `1`                                   |
| Prohibited field (`tenantId`)                            | `immediately rejects prompt-injected prohibited fields in 1 attempt without retrying (A)` (`toHaveBeenCalledTimes(1)`, `ProhibitedExtractionFieldException`)                           | `1`                                   |
| Generic semantic contradiction (`PRESENT` + `null` raw)  | `does not retry semantic validation contradictions (K)` (`toHaveBeenCalledTimes(1)`)                                                                                                   | `1`                                   |
| Allowlist restriction                                    | `RETRYABLE_SEMANTIC_ERROR_CODES = new Set(['ABSENT_WITH_NON_NULL_RAW_VALUE'])` (source-verified)                                                                                       | Only `ABSENT_WITH_NON_NULL_RAW_VALUE` |

---

## 6. Safeguard Verification Matrix

| Safeguard                                                    | Status       | Evidence                                                                                        |
| ------------------------------------------------------------ | ------------ | ----------------------------------------------------------------------------------------------- |
| `MAX_EXTRACTION_ATTEMPTS = 2`                                | **Verified** | `scheduling-intent-extractor.service.ts:34`, tested in persistent retry specs                   |
| No new 30s deadline; `SchedulingTurnBudget` authoritative    | **Verified** | `deadlineMonotonicMs` computed once from `request.timeoutMs`; `remainingMs` passed to Attempt 2 |
| Remaining-budget check & clamping before Attempt 2           | **Verified** | `remainingMs <= 0` throws `EXTRACTION_TIMEOUT`; `budgetMock` asserts `1000` -> `600`            |
| Cancellation precedence before Attempt 2                     | **Verified** | `cancelBetweenMock` aborts between attempts -> `1` call, `EXTRACTION_CANCELLED`                 |
| Completion metadata guard (`length`, `unknown`, `cancelled`) | **Verified** | `assertAcceptableCompletionState()` active before parsing; tested in Task 4.1 suite             |
| Prohibited-field inspection before normalization             | **Verified** | `validateSchedulingExtractionResult()` runs `assertNoProhibitedFields(candidate)` first         |
| PII-safe diagnostics                                         | **Verified** | Unit tests assert zero prompt/name/raw-value leakage in `Logger.warn` and corrective prompts    |

---

## 7. Independently Executed Commands & Results

- **Focused Jest Suites (`scheduling-extraction.contract.spec|scheduling-intent-extractor.service.spec`):**
  `pnpm nx test api --testPathPattern="scheduling-extraction.contract.spec|scheduling-intent-extractor.service.spec" --no-coverage`
  - **Result:** Exit `0` — `Test Suites: 2 passed, 2 total`; `Tests: 41 passed, 41 total` (`0` failed, `0` skipped).
- **Previously Reported in T4.3.1 (Not Re-Run in This Read-Only Audit):** `pnpm typecheck` (`0`), `pnpm nx lint api` (`0` errors, `12` unrelated warnings), `pnpm nx build api` (`0`).

---

## 8. Gaps, Risks & Unverified Behavior

- **Unverified Runtime Behavior:** Live `qwen3:4b` execution (`scheduling-extraction.live.integration.spec.ts`) and `R5.6.2-R4` browser regression have not yet been executed against the updated T4.3/T4.3.1 code (awaiting explicit authorization).

---

## 9. Next Authorized Action

**T4.3.1 is `ACCEPTED`.** Ready to authorize re-running the isolated opt-in live Spanish extraction test (`AI_SCHEDULING_EXTRACTION_LIVE_TEST=true` on `scheduling-extraction.live.integration.spec.ts`).
