# DEMO-04.2.2-R5.6.2-R6.1-T4.1 — Implementation Report: Extractor Completion-Reason Rejection & Regression Tests

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6.1` — Task 4.1
- **Explicit Decision:** **`IMPLEMENTED`**

---

## A. Implementation Summary

- **Files Modified:**
  1. [scheduling-intent-extractor.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts) — Added `assertAcceptableCompletionState(result)` and invoked it in `extract()` immediately after `invokeProvider()` and before `parseStructuredCandidate()` / `validateCandidate()`.
  2. [scheduling-intent-extractor.service.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-intent-extractor.service.spec.ts) — Added deterministic regression tests using valid JSON payloads for `length`, `unknown`, `cancelled`, and missing optional metadata.
- **Completion-State Enforcement (`assertAcceptableCompletionState()`):**
  - `'stop'` or `'tool_calls'` (or `undefined` when optional metadata is omitted): allowed to proceed to JSON parsing and validation.
  - `'length'`: rejected immediately with `SchedulingExtractionException('EXTRACTION_MALFORMED_OUTPUT', 'LLM response was truncated before completion.')`; eligible for at most 1 bounded retry within the existing `MAX_EXTRACTION_ATTEMPTS = 2` and remaining shared budget, and **never** accepted as a successful extraction.
  - `'unknown'` (or any unexpected non-standard value): rejected immediately with `SchedulingExtractionException('EXTRACTION_PROVIDER_FAILED', 'LLM provider returned an unknown completion state.')` (non-retryable, 1 attempt, fails closed).
  - `'cancelled'`: rejected immediately with `SchedulingExtractionException('EXTRACTION_CANCELLED', 'Scheduling extraction was cancelled before completion.')` (non-retryable, 1 attempt).

---

## B. Regression Test Evidence

All new tests in `scheduling-intent-extractor.service.spec.ts` use **valid scheduling extraction JSON** that would otherwise pass Zod and semantic validation:

| Scenario                                                        | Verified Behavior                                                                                             | Result |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------ |
| Valid JSON + `finishReason: 'stop'`                             | Successful extraction (`attempts: 1` or `2` after retry)                                                      | Passed |
| Valid JSON + `finishReason: 'tool_calls'`                       | Successful extraction preserved                                                                               | Passed |
| Valid JSON + `finishReason: 'length'` (persistent)              | Never accepted; fails with `EXTRACTION_MALFORMED_OUTPUT` after `2` attempts max; PII-free diagnostics         | Passed |
| Valid JSON + `finishReason: 'length'` then `'stop'`             | Attempt 1 rejected; Attempt 2 `'stop'` succeeds (`attempts: 2`)                                               | Passed |
| Valid JSON + `finishReason: 'unknown'` (`doneReason: 'unload'`) | Never accepted; fails with `EXTRACTION_PROVIDER_FAILED` in `1` attempt (no retry); `doneReason` logged safely | Passed |
| Valid JSON + `finishReason: 'cancelled'`                        | Never accepted; fails with `EXTRACTION_CANCELLED` in `1` attempt (no retry)                                   | Passed |
| Valid JSON + missing optional `doneReason`                      | Compatible; succeeds in `1` attempt                                                                           | Passed |

---

## C. Deadline Preservation

- `deadlineMonotonicMs` is still computed once per `extract()` call from `request.timeoutMs` (remaining `30,000 ms` `SchedulingTurnBudget`).
- Truncation retries use the existing `attempt = 1..2` loop, recompute `remainingMs` before Attempt 2, reject if `remainingMs <= 0` or `request.signal?.aborted`, and pass `remainingMs` to `OllamaChatToolLLMAdapter` (which clamps to `Math.min(20_000, remainingMs)`).
- `'unknown'` and `'cancelled'` never retry; caller cancellation takes precedence before every attempt.

---

## D. Compatibility

- Normal `'stop'` and `'tool_calls'` completions remain fully functional (`scheduling-intent-extractor.service.spec.ts`).
- `OllamaChatToolLLMAdapter` was not modified; all existing adapter mappings (`done_reason: 'stop'`, `'length'`, `'unload'`/`done: false` -> `'unknown'`, missing optional metadata) were re-verified by executing `ollama-chat-tool-llm.adapter.spec.ts`.

---

## E. Verification Evidence (All Executed After Final Edit)

- **Focused Jest Suites (`scheduling-intent-extractor.service.spec|ollama-chat-tool-llm.adapter.spec|scheduling-extraction.contract.spec`):**
  - Command: `pnpm nx test api --testPathPattern="scheduling-intent-extractor.service.spec|ollama-chat-tool-llm.adapter.spec|scheduling-extraction.contract.spec" --no-coverage`
  - **Result:** Exit `0` — `3 passed, 3 total` suites (`45 passed, 1 skipped` tests, `0` failed; the 1 skipped test is the opt-in `RUN_OLLAMA_LIVE_TESTS` test in `ollama-chat-tool-llm.adapter.spec.ts`).
- **Typecheck (`pnpm typecheck`):** Exited `0`.
- **Lint (`pnpm nx lint api`):** Exited `0` (`0` errors; `12` pre-existing warnings in unrelated files, `0` warnings in modified files).
- **Build (`pnpm nx build api`):** Exited `0` (`api` and 5 dependent tasks).
- **Not Executed:** `scheduling-extraction.live.integration.spec.ts` (`AI_SCHEDULING_EXTRACTION_LIVE_TEST` remained unset/disabled).

---

## F. Runtime Impact

- No live Ollama test executed.
- No API (`PID 23208`) or frontend (`task-716`) restart performed.
- No database, `.env`, or runtime configuration changes.
- No appointment or booking mutations performed.

---

## G. Final Decision

**`IMPLEMENTED`**

- **Next Authorized Action:** Independent verification of Task 4.1 (and, once accepted, explicit authorization for opt-in live Spanish test execution `AI_SCHEDULING_EXTRACTION_LIVE_TEST=true`, API restart with the new build, and `R5.6.2-R4` browser regression).
