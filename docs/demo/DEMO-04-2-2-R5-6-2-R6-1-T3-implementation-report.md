# DEMO-04.2.2-R5.6.2-R6.1 — Task 3 Implementation Report: Extractor Retry, Bypass & Diagnostics

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6.1` — Task 3
- **Explicit Decision:** **`IMPLEMENTED`**

---

## 1. Initial Audit Findings & Actual File Paths

- **`SchedulingIntentExtractorService`** ([scheduling-intent-extractor.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts)):
  - Previously, `validateCandidate()` caught **all** errors from `validateSchedulingExtractionResult()`—including `ProhibitedExtractionFieldException` and `ZodError`—and wrapped them into a plain `SchedulingExtractionException('EXTRACTION_SCHEMA_VALIDATION_FAILED', ...)`, destroying both the typed `ProhibitedExtractionFieldException` class and `ZodError.issues`, while interpolating `error.message`.
  - The retry loop checked `classified.code === 'EXTRACTION_SCHEMA_VALIDATION_FAILED'`, which caused prohibited-field violations to retry (2 attempts) and sent a static tool-call prompt referencing `record_scheduling_extraction`.
- **Supporting files audited (not modified):**
  - `SchedulingExtractionException`, `ProhibitedExtractionFieldException` ([scheduling-extraction.exceptions.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/errors/scheduling-extraction.exceptions.ts))
  - `normalizeSchedulingExtractionCandidate()`, `validateSchedulingExtractionSemantics()`, `validateSchedulingExtractionResult()` ([scheduling-extraction.contract.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts))
  - `SchedulingTurnBudget` ([scheduling-turn-budget.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-turn-budget.ts))
  - `ChatToolResponseMetadata` (`finishReason`, `promptTokens`, `completionTokens`, `modelIdentifier`, `totalDurationMs`) ([chat-tool-llm-provider.port.ts](file:///c:/Projects/kinergy-platform/packages/core/src/ai/ports/outbound/chat-tool-llm-provider.port.ts))
  - `OllamaChatToolLLMAdapter` ([ollama-chat-tool-llm.adapter.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/adapters/llm/ollama-chat-tool-llm.adapter.ts))

---

## 2. Files Changed

| File                                                                                                                                                            | Purpose                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [scheduling-intent-extractor.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts)            | Preserved `ProhibitedExtractionFieldException`, separated `ZodError` retry eligibility from semantic/prohibited/timeout/cancellation failures, added JSON-mode corrective feedback capped at 5 sanitized issues, and added PII-free structured diagnostics. |
| [scheduling-intent-extractor.service.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-intent-extractor.service.spec.ts) | Updated prohibited-field test to verify 1-attempt bypass and added unit tests covering sections A–K.                                                                                                                                                        |

---

## 3. Prohibited-Field Preservation & Explicit Retry Eligibility

- **`validateCandidate()`:**
  - Rethrows `ProhibitedExtractionFieldException` directly without wrapping.
  - Rethrows `SchedulingExtractionException` (e.g., semantic validation failure from `validateSchedulingExtractionSemantics()`) directly without wrapping.
  - Catches `ZodError`, extracts up to `5` sanitized `{ path, code }` entries (stripping any non-`[a-zA-Z0-9_]` characters from path segments and omitting `received`/messages), and throws `ZodSchemaValidationInternalError`.
- **`classifyError()`:**
  - Preserves `ProhibitedExtractionFieldException` and `SchedulingExtractionException`, and converts `ZodSchemaValidationInternalError` to `SchedulingExtractionException('EXTRACTION_SCHEMA_VALIDATION_FAILED', 'Extraction output failed schema validation.')`.
- **Retry Eligibility (`MAX_EXTRACTION_ATTEMPTS = 2`):**
  - Retries **only** when `attempt < 2` AND `!(classified instanceof ProhibitedExtractionFieldException)` AND (`classified.code === 'EXTRACTION_MALFORMED_OUTPUT'` OR `error instanceof ZodSchemaValidationInternalError`).
  - Never retries `ProhibitedExtractionFieldException`, semantic validation failures, `EXTRACTION_TIMEOUT`, `EXTRACTION_CANCELLED`, `EXTRACTION_PROVIDER_UNAVAILABLE`, `EXTRACTION_INVALID_INPUT`, or `EXTRACTION_PROVIDER_FAILED`.

---

## 4. Corrective Prompt & Privacy Safeguards

- `buildCorrectiveRetryMessage()` instructs the model to return **only** one valid JSON object matching `schemaVersion 1`, use `null` for absent/unresolved nullable fields, `YYYY-MM-DD` for dates, `HH:mm` for 24h times, no Markdown/fences/prose, and no prohibited IDs.
- Appends at most `5` `path:code` entries (`Validation issues: ...`).
- Never interpolates raw model output, user messages, client/professional names, `ZodError` `received` values, or unfiltered exception messages.

---

## 5. Shared Execution Deadline & Diagnostics

- **Shared Deadline:** `deadlineMonotonicMs` is computed once per `extract()` call from `request.timeoutMs` (clamped by `SchedulingTurnBudget` upstream). Before every attempt, `request.signal?.aborted` and `remainingMs <= 0` are checked, and `remainingMs` is passed to `invokeProvider()`. Attempt 2 receives only the remaining budget and never resets to 30s or 20s.
- **Diagnostics Added (`logAttemptFailure()`):** `provider`, `model`, `errorCode`, `prohibitedField`/`prohibitedPath` (when applicable, without values), `attempt`, `maxAttempts`, `attemptDurationMs`, `totalDurationMs`, `remainingBudgetMs`, `finishReason`, `promptTokens`, `completionTokens`, `validationIssues` (up to 5 `{ path, code }`), `correlationId`, `executionId`.
- **Intentionally Excluded:** Raw model output, user prompts, conversation history, client/professional names, `received` values, and `doneReason` (deferred to Task 4).

---

## 6. Test Coverage Mapped to Sections A–K

| Section                               | Test in `scheduling-intent-extractor.service.spec.ts`                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **A. Prohibited-field bypass**        | `immediately rejects prompt-injected prohibited fields in 1 attempt without retrying (A)`                                                  |
| **B. Malformed JSON retry**           | `retries once when model returns malformed JSON or invalid schema, and succeeds on retry`                                                  |
| **C. Schema-validation retry**        | `retries persistent Zod schema failures once ... (C, I)` & `retries Zod schema failure once with safe feedback capped at 5 issues ... (C)` |
| **D. No retry for timeout**           | `does not retry on provider timeout, caller cancellation, or unavailability (D, E, F)`                                                     |
| **E. No retry for cancellation**      | `does not retry on provider timeout, caller cancellation, or unavailability (D, E, F)`                                                     |
| **F. No retry for unavailability**    | `does not retry on provider timeout, caller cancellation, or unavailability (D, E, F)`                                                     |
| **G. Budget exhaustion before retry** | `enforces shared budget exhaustion before retry and propagates clamped remainingMs to attempt 2 (G, H)`                                    |
| **H. Remaining budget propagation**   | `enforces shared budget exhaustion before retry and propagates clamped remainingMs to attempt 2 (G, H)`                                    |
| **I. Maximum attempts**               | `retries persistent Zod schema failures once (max 2 attempts) ... (C, I)`                                                                  |
| **J. Diagnostic privacy**             | `logs safe structured diagnostics without leaking user messages, names, or raw model output (J)`                                           |
| **K. Failure cannot become success**  | `does not retry semantic validation contradictions (K)` + all failure tests above                                                          |

---

## 7. Verification Commands & Results

- **Focused Jest Suites:**
  `pnpm nx test api --testPathPattern="scheduling-extraction.contract.spec|scheduling-intent-extractor.service.spec" --no-coverage`
  - **Result:** Exit `0` — `2 passed, 2 total` suites (`33 passed, 33 total` tests, `0` failed, `0` skipped).
- **Typecheck:**
  `pnpm typecheck` (`tsc --noEmit -p tsconfig.base.json`)
  - **Result:** Exit `0`.
- **Lint:**
  `pnpm nx lint api`
  - **Result:** Exit `0` (`0` errors; `12` pre-existing warnings in unrelated files, `0` warnings in modified files).
- **Build:**
  `pnpm nx build api`
  - **Result:** Exit `0` (`api` and 5 dependent tasks built cleanly).

---

## 8. Limitations & Scope Confirmation

- **Limitations:** Unit tests use mocked `IChatToolLLMProviderPort` and mocked `performance.now()` for budget tests; `doneReason` adapter metadata and live Ollama Spanish integration testing belong to Task 4.
- **Forbidden Scope Untouched:** No changes to Task 1 contract/exceptions, Task 2 prompt/schema, `OllamaChatToolLLMAdapter`, router/graph/continuity/checkpointing, frontend, `.env`, DB, or running processes (`PID 23208`, `task-716`).

---

## 9. Final Decision

**`IMPLEMENTED`**
