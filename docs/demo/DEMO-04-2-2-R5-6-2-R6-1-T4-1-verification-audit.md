# DEMO-04.2.2-R5.6.2-R6.1-T4.1 — Independent Verification Audit Report

- **Date:** 2026-12-22
- **Target Reviewed:** [DEMO-04-2-2-R5-6-2-R6-1-T4-1-implementation-report.md](file:///c:/Projects/kinergy-platform/docs/demo/DEMO-04-2-2-R5-6-2-R6-1-T4-1-implementation-report.md)
- **Audit Mode:** Strictly read-only (no source, test, config, DB, or runtime changes; live Ollama test not executed)

---

## 1. Executive Decision

**`ACCEPTED`**

`SchedulingIntentExtractorService.extract()` now enforces `assertAcceptableCompletionState(rawResult)` immediately after `invokeProvider()` and before `parseStructuredCandidate()`, `validateCandidate()`, or any successful return. Valid JSON payloads accompanied by `finishReason: 'length'`, `'unknown'`, or `'cancelled'` can no longer be accepted as successful extractions, while `'stop'`, `'tool_calls'`, and omitted optional metadata remain supported.

---

## 2. Findings

| ID           | Severity            | Location                                                                                                                                                                                                                                                                                                           | Evidence                                                                                                                                                                                                                                                        | Impact                                                                                                                                                                                                                                                       | Required Action               |
| ------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------- |
| **F-T41-01** | **Informational**   | [scheduling-intent-extractor.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts#L137-L141), [L294-L315](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts#L294-L315)                  | `assertAcceptableCompletionState(rawResult)` executes synchronously right after `invokeProvider()` inside the single `try` block. No alternate return path exists.                                                                                              | Closes `F-T4-01` from the prior T4 audit.                                                                                                                                                                                                                    | None.                         |
| **F-T41-02** | **Informational**   | [scheduling-intent-extractor.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts#L111-L131)                                                                                                                                                     | `request.signal?.aborted` and `remainingMs <= 0` are checked at the top of every attempt, and `OllamaChatToolLLMAdapter` attaches `options.signal` to `fetch()`.                                                                                                | Prevents retry after cancellation or budget exhaustion. Note: if a response resolves in the microsecond before abort fires, `request.signal?.aborted` is not re-checked post-`invokeProvider()`, though `OllamaChatToolLLMAdapter` handles in-flight aborts. | None required.                |
| **F-T41-03** | **Low (Test Note)** | [scheduling-intent-extractor.service.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-intent-extractor.service.spec.ts#L480-L530), [L590-L725](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-intent-extractor.service.spec.ts#L590-L725) | Shared budget exhaustion before retry is tested using `EXTRACTION_MALFORMED_OUTPUT` (`'{bad json'`), which exercises the exact same retry-eligibility and `remainingMs <= 0` gate as `finishReason: 'length'`; there is no separate `length`-then-timeout test. | Low risk because both map to `EXTRACTION_MALFORMED_OUTPUT` and share the identical loop guard.                                                                                                                                                               | Optional; no blocking defect. |

---

## 3. Completion-State Enforcement Matrix

| `finishReason`           | Expected Behavior                        | Actual Behavior (Source-Verified)                                                                                                                      | Verified                                                                                               |
| ------------------------ | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `'stop'`                 | Continue extraction                      | `assertAcceptableCompletionState()` returns; proceeds to `parseStructuredCandidate()` -> `validateCandidate()`                                         | **Yes** (source + unit test)                                                                           |
| `'tool_calls'`           | Preserve supported behavior              | `assertAcceptableCompletionState()` returns; `parseStructuredCandidate()` extracts `record_scheduling_extraction` `arguments` -> `validateCandidate()` | **Yes** (source + unit test)                                                                           |
| `'length'`               | Never accept partial output              | Throws `SchedulingExtractionException('EXTRACTION_MALFORMED_OUTPUT', ...)` before parsing; max 1 bounded retry if budget remains                       | **Yes** (source + unit test with valid JSON)                                                           |
| `'unknown'`              | Fail closed                              | Throws `SchedulingExtractionException('EXTRACTION_PROVIDER_FAILED', ...)` before parsing; non-retryable (`1` attempt)                                  | **Yes** (source + unit test with valid JSON)                                                           |
| `'cancelled'`            | Fail without retry                       | Throws `SchedulingExtractionException('EXTRACTION_CANCELLED', ...)` before parsing; non-retryable (`1` attempt)                                        | **Yes** (source + unit test with valid JSON)                                                           |
| `undefined`              | Preserve optional metadata compatibility | `if (finishReason === undefined \|\| ...)` returns; proceeds normally                                                                                  | **Yes** (source; unit test covers omitted `doneReason`, `undefined` `finishReason` is source-verified) |
| Unexpected runtime value | Fail closed                              | Falls through to `SchedulingExtractionException('EXTRACTION_PROVIDER_FAILED', ...)` (non-retryable)                                                    | **Yes** (source-verified)                                                                              |

---

## 4. Retry and Cancellation Matrix

| Scenario                                              | Actual Behavior (Source-Verified)                                                                                                  | Max Attempts                                                            |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Attempt 1 `'length'`, Attempt 2 `'stop'`              | Attempt 1 throws `EXTRACTION_MALFORMED_OUTPUT` -> retries with JSON-mode corrective prompt and `remainingMs` -> Attempt 2 succeeds | `2` (test-verified)                                                     |
| Attempt 1 `'length'`, Attempt 2 `'length'`            | Fails with `EXTRACTION_MALFORMED_OUTPUT`; never returns partial extraction                                                         | `2` (test-verified)                                                     |
| Attempt 1 `'length'`, budget expires before Attempt 2 | Top of Attempt 2 sees `remainingMs <= 0` -> throws `EXTRACTION_TIMEOUT` without calling provider                                   | `1` (source-verified; `EXTRACTION_MALFORMED_OUTPUT` path test-verified) |
| Caller cancellation between attempts                  | Top of Attempt 2 sees `request.signal.aborted` (non-deadline reason) -> throws `EXTRACTION_CANCELLED` without calling provider     | `1` (source-verified)                                                   |
| Attempt 1 `'unknown'`                                 | Throws `EXTRACTION_PROVIDER_FAILED`; non-retryable                                                                                 | `1` (test-verified)                                                     |
| Attempt 1 `'cancelled'`                               | Throws `EXTRACTION_CANCELLED`; non-retryable                                                                                       | `1` (test-verified)                                                     |
| Prohibited field (`tenantId`, etc.)                   | `ProhibitedExtractionFieldException` preserved; non-retryable                                                                      | `1` (test-verified)                                                     |
| Semantic validation contradiction                     | `SchedulingExtractionException('EXTRACTION_SCHEMA_VALIDATION_FAILED')` preserved; non-retryable                                    | `1` (test-verified)                                                     |

---

## 5. Tool-Call Compatibility Assessment

- `ChatToolGenerationResult` exposes `toolCalls: readonly ChatToolCall[]` (`id`, `name`, `arguments`).
- When `preferJsonSchemaFormat: true`, `OllamaChatToolLLMAdapter.normalizeResponse()` parses `content` and synthesizes a `ChatToolCall` named `record_scheduling_extraction` (`ollama-chat-tool-llm.adapter.ts:275-288`), **unless** `done_reason === 'length'` (which maps `finishReason` to `'length'` before `'tool_calls'`).
- `SchedulingIntentExtractorService.parseStructuredCandidate()` matches `call.name === 'record_scheduling_extraction'` and validates `matchingToolCall.arguments` through `validateCandidate()` (prohibited fields + normalization + Zod + semantic validation). Empty `toolCalls` with empty/invalid `content` throws `EXTRACTION_MALFORMED_OUTPUT`.
- `scheduling-intent-extractor.service.spec.ts` exercises actual `toolCalls` payloads with `finishReason: 'tool_calls'` through `extract()`.

---

## 6. Deadline Preservation Assessment

- Root `30,000 ms` `SchedulingTurnBudget` is created once in `RAGTurnPipelineAdapter.executeTurn()` using `performance.now()`.
- `SchedulingRoutingClassifierService` passes `remainingMs` (snapshot) + `budget.deadlineSignal` to `SchedulingIntentExtractorService.extract()`.
- Extractor computes a local monotonic `deadlineMonotonicMs` from `request.timeoutMs`, passes `remainingMs` to Attempt 2, and forwards `budget.deadlineSignal` to `OllamaChatToolLLMAdapter`, which clamps each HTTP call to `Math.min(20_000, remainingMs)`. No new 30-second budget is created.

---

## 7. PII-Safe Diagnostics Assessment

- `logAttemptFailure()` logs only `event`, `provider`, `model`, `errorCode`, `prohibitedField`/`prohibitedPath` (no value), `attempt`, `maxAttempts`, `attemptDurationMs`, `totalDurationMs`, `remainingBudgetMs`, `finishReason`, `doneReason`, `promptTokens`, `completionTokens`, sanitized `validationIssues` (`path` + `code` only), `correlationId`, and `executionId`.
- Raw model output, user prompts, client/professional names, and `ZodError` `received` values are never logged (verified in `scheduling-intent-extractor.service.spec.ts` privacy assertions for `length`, `unknown`, and schema failures).

---

## 8. Regression Test Coverage Matrix

| Scenario                                           | Exercised on `extract()`? | Valid JSON Used?          | Verified Result                                                                             |
| -------------------------------------------------- | ------------------------- | ------------------------- | ------------------------------------------------------------------------------------------- |
| `finishReason: 'stop'`                             | Yes                       | Yes                       | Passed (`1` or `2` attempts)                                                                |
| `finishReason: 'tool_calls'`                       | Yes                       | Yes (`toolCalls` payload) | Passed                                                                                      |
| `finishReason: 'length'` (persistent & retry)      | Yes                       | Yes                       | Passed (`EXTRACTION_MALFORMED_OUTPUT` on persistent; `attempts: 2` on `'length' -> 'stop'`) |
| `finishReason: 'unknown'` (`doneReason: 'unload'`) | Yes                       | Yes                       | Passed (`EXTRACTION_PROVIDER_FAILED`, `1` attempt, `doneReason` logged)                     |
| `finishReason: 'cancelled'`                        | Yes                       | Yes                       | Passed (`EXTRACTION_CANCELLED`, `1` attempt)                                                |
| Missing optional `doneReason`                      | Yes                       | Yes                       | Passed (`1` attempt)                                                                        |
| Diagnostic privacy (`length` & schema)             | Yes                       | Yes                       | Passed (no user prompt, names, or raw JSON logged)                                          |

---

## 9. Independently Executed Verification Commands

- **Focused Non-Live Jest Suites (Independently Executed):**
  `pnpm nx test api --testPathPattern="scheduling-intent-extractor.service.spec|ollama-chat-tool-llm.adapter.spec|scheduling-extraction.contract.spec" --no-coverage`
  - **Result:** Exit `0` — `Test Suites: 3 passed, 3 total`; `Tests: 1 skipped, 45 passed, 46 total` (opt-in live test in `ollama-chat-tool-llm.adapter.spec.ts` remained skipped).
- **Previously Reported in T4.1 (Not Re-Run in This Audit):**
  - `pnpm typecheck` (exit `0`), `pnpm nx lint api` (exit `0`, `12` unrelated warnings), `pnpm nx build api` (exit `0`).
- **Unverified Runtime Behavior:** Live Ollama execution (`AI_SCHEDULING_EXTRACTION_LIVE_TEST=true`) and `R5.6.2-R4` browser regression have not yet been executed against the updated build.

---

## 10. Explicit Authorization Decision

**Task 4.1 is `ACCEPTED`**, and **R5.6.2-R6.1 Tasks 1–4.1 are complete**.

**Exact Next Action to Authorize:**
Authorize running the isolated opt-in live Spanish extraction test (`AI_SCHEDULING_EXTRACTION_LIVE_TEST=true` against `scheduling-extraction.live.integration.spec.ts`) to verify `qwen3:4b` end-to-end extraction behavior before authorizing an API process restart (`PID 23208` -> new build) and `R5.6.2-R4` browser regression.
