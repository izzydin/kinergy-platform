# DEMO-04.2.2-R5.6.2-R6.1-T4.3 — Implementation Report: Prompt Status Rules & Allowlisted Semantic Retry

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6.1` — Task 4.3
- **Explicit Decision:** **`IMPLEMENTED`**

---

## 1. Initial Repository Audit

- Inspected `scheduling-extraction.prompt.ts`, `scheduling-extraction.contract.ts`, `scheduling-extraction.exceptions.ts`, `scheduling-intent-extractor.service.ts`, and `index.ts`.
- Confirmed `buildSchedulingExtractionMessages()` previously omitted `PRESENT` and `UNRECOGNIZED` entity-status rules and did not state that `ABSENT` requires all entity fields to be `null`.
- Confirmed `validateEntitySemantics()` threw `SchedulingExtractionException('EXTRACTION_SCHEMA_VALIDATION_FAILED', ...)` for all semantic contradictions, making `ABSENT` + non-null raw value non-retryable in `SchedulingIntentExtractorService`.

---

## 2. Files Modified & Rationale

| File                                                                                                                                                            | Rationale                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [scheduling-extraction.prompt.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts)                           | Added explicit `PRESENT`, `ABSENT`, `AMBIGUOUS`, and `UNRECOGNIZED` entity-status rules covering all 7 entities.                                                                                                  |
| [scheduling-extraction.exceptions.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/errors/scheduling-extraction.exceptions.ts)                    | Added `SemanticExtractionErrorCode = 'ABSENT_WITH_NON_NULL_RAW_VALUE'` and `SemanticExtractionValidationException` extending `SchedulingExtractionException`.                                                     |
| [scheduling-extraction.contract.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts)                     | Updated `validateEntitySemantics()` `ABSENT` raw-value check to throw `SemanticExtractionValidationException(path, 'ABSENT_WITH_NON_NULL_RAW_VALUE', ...)` while keeping all other semantic checks non-retryable. |
| [scheduling-intent-extractor.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts)            | Added `RETRYABLE_SEMANTIC_ERROR_CODES` allowlist, bounded 1-retry corrective hint for `ABSENT_WITH_NON_NULL_RAW_VALUE`, and `retryReason` / `semanticPath` / `semanticCode` diagnostics.                          |
| [index.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/index.ts)                                                                                 | Exported `SemanticExtractionValidationException` and `SemanticExtractionErrorCode`.                                                                                                                               |
| [scheduling-extraction.contract.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-extraction.contract.spec.ts)           | Added prompt status-rule assertions and `SemanticExtractionValidationException` vs. non-allowlisted semantic error tests across all 7 entities.                                                                   |
| [scheduling-intent-extractor.service.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-intent-extractor.service.spec.ts) | Added semantic retry, persistent failure, exhausted budget, caller cancellation, remaining-budget propagation, and diagnostic privacy tests.                                                                      |

---

## 3. Prompt Changes

In `buildSchedulingExtractionMessages()` (`scheduling-extraction.prompt.ts`), added concise `Entity Status Rules` applying to all 7 entities (`beneficiary`, `assignedProfessional`, `requestedDate`, `requestedTime`, `appointmentReference`, `serviceType`, `reason`):

- **`PRESENT`:** Mentioned by user -> put original mention in `rawMention`/`rawDescription`; leave `normalized*` as `null` if unresolved and never invent a normalized value.
- **`ABSENT`:** Not mentioned -> set `rawMention`/`rawDescription` and all other entity fields to `null`; never combine `ABSENT` with a non-null raw mention.
- **`AMBIGUOUS`:** Mentioned but ambiguous -> preserve `rawMention`/`rawDescription`, set `ambiguityNote`, and record `ambiguousFields`.
- **`UNRECOGNIZED`:** Mentioned but cannot map to a supported normalized value -> preserve `rawMention`/`rawDescription` and keep `normalized*` as `null`.

---

## 4. Exception Design & Retry Allowlist

- **`SemanticExtractionValidationException`** extends `SchedulingExtractionException`, preserves `code: 'EXTRACTION_SCHEMA_VALIDATION_FAILED'`, and exposes `path` and `semanticCode` without candidate values.
- **Explicit Allowlist:** `RETRYABLE_SEMANTIC_ERROR_CODES = new Set(['ABSENT_WITH_NON_NULL_RAW_VALUE'])`.
- **Non-Retryable:** `ProhibitedExtractionFieldException`, all other semantic contradictions (`ABSENT` with `ambiguityNote`/normalized value, `PRESENT`/`AMBIGUOUS`/`UNRECOGNIZED` with `null` raw value, `UNRECOGNIZED` with non-null normalized value), `EXTRACTION_TIMEOUT`, `EXTRACTION_CANCELLED`, `EXTRACTION_PROVIDER_UNAVAILABLE`, `EXTRACTION_INVALID_INPUT`, `EXTRACTION_PROVIDER_FAILED`, `'unknown'`/`'cancelled'` completion reasons.

---

## 5. Retry Flow & Deadline Preservation

- `MAX_EXTRACTION_ATTEMPTS = 2` and the shared `30,000 ms` `SchedulingTurnBudget` remain unchanged.
- Before Attempt 2, `request.signal?.aborted` and `remainingMs <= 0` are re-checked; Attempt 2 receives only `remainingMs` (clamped by `OllamaChatToolLLMAdapter` to `Math.min(20_000, remainingMs)`).
- `buildSemanticCorrectiveRetryMessage()` includes only `${safePath}:${error.semanticCode}` and generic `PRESENT`/`ABSENT` instructions—zero candidate values, names, or user messages.

---

## 6. Diagnostics & Privacy Safeguards

- `logAttemptFailure()` emits `retryReason` (`'malformed_output' | 'schema_validation' | 'semantic_contradiction'`), `semanticPath`, and `semanticCode` alongside `errorCode`, `attempt`, `attemptDurationMs`, `remainingBudgetMs`, `finishReason`, `doneReason`, `promptTokens`, and `completionTokens`.
- Verified via unit tests that no raw entity mention, name, candidate JSON, or user message appears in logs or corrective prompts.

---

## 7. Test Cases & Exact Results (Mocked Unit Tests; Live Ollama Not Run)

- **Focused Jest Suites (`scheduling-extraction.contract.spec|scheduling-intent-extractor.service.spec|ollama-chat-tool-llm.adapter.spec`):**
  - Command: `pnpm nx test api --testPathPattern="scheduling-extraction.contract.spec|scheduling-intent-extractor.service.spec|ollama-chat-tool-llm.adapter.spec" --no-coverage`
  - **Result:** Exit `0` — `3 passed, 3 total` suites (`48 passed, 1 skipped` tests, `0` failed; the 1 skipped test is the opt-in `RUN_OLLAMA_LIVE_TESTS` test in `ollama-chat-tool-llm.adapter.spec.ts`).
- **Typecheck (`pnpm typecheck`):** Exited `0`.
- **Lint (`pnpm nx lint api`):** Exited `0` (`0` errors; `12` pre-existing warnings in unrelated files, `0` warnings in modified files).
- **Build (`pnpm nx build api`):** Exited `0` (`api` and 5 dependent projects).

---

## 8. Runtime Services & Configuration Confirmation

- API `PID 23208` and frontend `task-716` were **not** restarted or stopped.
- PostgreSQL, `.env`, and runtime feature flags were **not** modified.
- Live Spanish integration test (`scheduling-extraction.live.integration.spec.ts`) was **not** executed.

---

## 9. Known Limitations

- Live `qwen3:4b` behavior with the updated prompt and allowlisted semantic retry has not yet been re-tested in this task (requires separate authorization to run `AI_SCHEDULING_EXTRACTION_LIVE_TEST=true`).

---

## 10. Final Decision

**`IMPLEMENTED`**
