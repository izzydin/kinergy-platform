# DEMO-04.2.2-R5.6.2-R6.1-T4 — Live Spanish Extraction Execution Report

- **Date:** 2026-12-22
- **Target:** `apps/api/src/ai/agent/__tests__/scheduling-extraction.live.integration.spec.ts`
- **Explicit Decision:** **`FAIL`**

---

## A. Preflight Results

- **Test File Inspected:** [scheduling-extraction.live.integration.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-extraction.live.integration.spec.ts)
  - Gated by `AI_SCHEDULING_EXTRACTION_LIVE_TEST === 'true'`.
  - Uses `OllamaChatToolLLMAdapter` and `SchedulingIntentExtractorService`.
  - Zero imports of LangGraph, Prisma, appointment repositories, or booking mutation services.
- **Ollama & Model Availability:**
  - `GET http://127.0.0.1:11434/api/tags` -> `OLLAMA_REACHABLE=True`, `QWEN3_4B_AVAILABLE=True`.
- **Running Services:** `API_PID_23208_RUNNING=True` (untouched).

---

## B. Exact Execution Command & Environment Flag Scope

```powershell
$env:AI_SCHEDULING_EXTRACTION_LIVE_TEST = "true"
pnpm nx test api --testPathPattern="scheduling-extraction.live.integration.spec.ts" --no-coverage --watchAll=false
```

- `AI_SCHEDULING_EXTRACTION_LIVE_TEST=true` was set **only** in the single test-execution shell session.
- `RUN_OLLAMA_LIVE_TESTS` was **not** set (unrelated live adapter tests were not executed).
- `.env` and persistent configuration were not modified.

---

## C. Actual Provider & Model

- **Provider:** `ollama` (`http://127.0.0.1:11434/api/chat` via `OllamaChatToolLLMAdapter`)
- **Model:** `qwen3:4b`

---

## D. Raw Test Execution Summary

- **Exit Code:** `1`
- **Test Suites:** `1 failed, 1 total`
- **Tests:** `1 failed, 1 total` (`0` skipped)
- **Duration:** `21.793 s` total Jest run (`12,456 ms` test case; `12,426 ms` extractor attempt)
- **Exact Failure Message & Stack Trace:**
  ```text
  SchedulingExtractionException: Semantic validation failed at entities.beneficiary: status ABSENT requires raw value to be null.

    503 |     case 'ABSENT':
    504 |       if (rawValue !== null) {
  > 505 |         throw new SchedulingExtractionException(
        |               ^
    506 |           'EXTRACTION_SCHEMA_VALIDATION_FAILED',
    507 |           `Semantic validation failed at ${path}: status ABSENT requires raw value to be null.`,
    508 |         );

    at validateEntitySemantics (src/ai/agent/contracts/scheduling-extraction.contract.ts:505:15)
    at validateSchedulingExtractionSemantics (src/ai/agent/contracts/scheduling-extraction.contract.ts:562:3)
    at validateSchedulingExtractionResult (src/ai/agent/contracts/scheduling-extraction.contract.ts:641:3)
    at SchedulingIntentExtractorService.validateCandidate (src/ai/agent/services/scheduling-intent-extractor.service.ts:330:48)
    at src/ai/agent/services/scheduling-intent-extractor.service.ts:142:37
    at SchedulingIntentExtractorService.extract (src/ai/agent/services/scheduling-intent-extractor.service.ts:103:14)
    at Object.<anonymous> (src/ai/agent/__tests__/scheduling-extraction.live.integration.spec.ts:36:21)
  ```

---

## E. Extraction Contract Results

- **Request:** `Quiero agendar una cita para Joan Peterson el 2026-12-29` (`referenceDateIso: '2026-12-22'`, `timeoutMs: 30_000`)
- **Result:** Rejected by `validateSchedulingExtractionSemantics()` at `entities.beneficiary`:
  - Ollama returned syntactically valid JSON that passed `assertNoProhibitedFields()` and `schedulingExtractionResultSchema.parse()`.
  - However, `entities.beneficiary` had `status: 'ABSENT'` alongside a non-null `rawMention` (semantic contradiction), so `validateSchedulingExtractionResult()` threw `EXTRACTION_SCHEMA_VALIDATION_FAILED`.
  - Because semantic validation failures are non-retryable in `SchedulingIntentExtractorService`, extraction terminated in `1` attempt without retrying (despite `17,575 ms` of remaining shared budget).

---

## F. Completion Metadata Evidence

Observed directly from `SchedulingIntentExtractorService` structured warning log:

```json
{
  "event": "scheduling.extraction.attempt_failed",
  "provider": "ollama",
  "model": "qwen3:4b",
  "errorCode": "EXTRACTION_SCHEMA_VALIDATION_FAILED",
  "attempt": 1,
  "maxAttempts": 2,
  "attemptDurationMs": 12426,
  "totalDurationMs": 12426,
  "remainingBudgetMs": 17575,
  "finishReason": "tool_calls",
  "doneReason": "stop",
  "promptTokens": 508,
  "completionTokens": 627,
  "correlationId": "none",
  "executionId": "none"
}
```

- `finishReason`: `"tool_calls"` (synthesized by `OllamaChatToolLLMAdapter` in `preferJsonSchemaFormat: true` mode)
- `doneReason`: `"stop"` (normal completion; not truncated, not unknown, not cancelled)
- `promptTokens`: `508`
- `completionTokens`: `627`
- `attemptDurationMs`: `12,426 ms`
- `remainingBudgetMs`: `17,575 ms`

---

## G. Failure Analysis

- **Failure Origin:** **Semantic validation (`validateSchedulingExtractionSemantics()`)** rejecting an inconsistent `qwen3:4b` entity status (`entities.beneficiary.status === 'ABSENT'` with a non-null raw value).
- **Not a connectivity, timeout, or truncation failure:** Ollama was reachable, completed normally (`doneReason: "stop"`) in `12.4s`, and produced schema-valid JSON.
- **Diagnostic & Architecture Value:** The new Task 1–4.1 pipeline worked exactly as designed to **detect and fail closed** on the contradiction and surface the exact failing field (`entities.beneficiary`) and completion metadata (`doneReason: "stop"`, `12,426 ms`) in a single run.
- **Why it failed:** Either `qwen3:4b` needs clearer `PRESENT` vs `ABSENT` status rules in `buildSchedulingExtractionMessages()` and/or `SchedulingIntentExtractorService` should allow a bounded corrective retry on `validateSchedulingExtractionSemantics()` contradictions when budget remains (`17.5s` was still available).

---

## H. Runtime Safety Confirmation

- API `PID 23208` was **not** restarted or stopped.
- Frontend `task-716` was **not** restarted or stopped.
- PostgreSQL was **not** modified; no migrations were executed.
- Zero appointment or booking records were changed.
- Zero LangGraph workflows were executed.
- Zero source files, tests, or `.env` configuration were modified.

---

## I. Final Decision

**`FAIL`**

**Next Authorized Action Needed:** Await review and explicit authorization to remediate the `qwen3:4b` `entities.beneficiary` `ABSENT`-with-raw-value contradiction (e.g., clarifying `PRESENT` vs `ABSENT` status semantics in `scheduling-extraction.prompt.ts` and/or permitting bounded retry on semantic validation contradictions when shared budget remains) before re-running the live Spanish extraction test.
