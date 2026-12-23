# DEMO-04.2.2-R5.6.2-R6.1 — Task 4 Implementation Report: Adapter Completion Metadata & Opt-in Spanish Live Extraction Test

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6.1` — Task 4
- **Explicit Decision:** **`IMPLEMENTED`**

---

## 1. Initial Audit Findings & Exact Source Paths

- **`ChatToolResponseMetadata`** ([chat-tool-llm-provider.port.ts:36-42](file:///c:/Projects/kinergy-platform/packages/core/src/ai/ports/outbound/chat-tool-llm-provider.port.ts#L36-L42)):
  - Already exposed `modelIdentifier`, `promptTokens`, `completionTokens`, `finishReason` (`'stop' | 'tool_calls' | 'length' | 'cancelled'`), and `totalDurationMs`, but lacked `doneReason` and `'unknown'` in `finishReason`.
- **`OllamaChatToolLLMAdapter.normalizeResponse()`** ([ollama-chat-tool-llm.adapter.ts:251-315](file:///c:/Projects/kinergy-platform/apps/api/src/ai/adapters/llm/ollama-chat-tool-llm.adapter.ts#L251-L315)):
  - Previously evaluated `toolCalls.length > 0 ? 'tool_calls' : ...` **before** `raw.done_reason === 'length'`, which could mask length truncation when `preferJsonSchemaFormat: true` synthesized a `toolCall`.
  - Also silently mapped unknown `done_reason` values (or `raw.done === false`) to `'stop'`, and did not expose `doneReason`.
- **`SchedulingIntentExtractorService`** ([scheduling-intent-extractor.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts)):
  - Already logged `finishReason`, `promptTokens`, and `completionTokens` in `logAttemptFailure()` from Task 3; only `doneReason` propagation remained.

---

## 2. Ollama Completion Metadata Structure & Mapping

- **Raw Ollama `/api/chat` fields:** `model`, `done`, `done_reason`, `prompt_eval_count`, `eval_count`, `total_duration`.
- **Available vs. Newly Implemented:**
  - _Already available:_ `modelIdentifier`, `promptTokens`, `completionTokens`, `totalDurationMs`, `finishReason`.
  - _Newly implemented:_ `doneReason?: string` and `'unknown'` variant on `ChatToolResponseMetadata['finishReason']`.
- **Completion-Reason Mapping (`normalizeResponse()`):**
  1. `raw.done_reason === 'length'` -> `finishReason: 'length'`, `doneReason: 'length'` (even if `toolCalls.length > 0` in `preferJsonSchemaFormat` mode).
  2. `raw.done_reason` is present and not `'stop'`/`'length'`, OR `raw.done === false` -> `finishReason: 'unknown'` (never silently mapped to `'stop'`), preserving `doneReason`.
  3. `raw.done_reason === 'stop'` or omitted with `raw.done !== false` -> `'tool_calls'` if `toolCalls.length > 0`, else `'stop'`.
  4. Missing optional metadata (`done_reason`, `prompt_eval_count`, `eval_count`, `total_duration`) -> defaults safely (`0` tokens, no `doneReason`/`totalDurationMs` keys) without failing valid responses.

---

## 3. Files Changed

| File                                                                                                                                                                  | Justification                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| [chat-tool-llm-provider.port.ts](file:///c:/Projects/kinergy-platform/packages/core/src/ai/ports/outbound/chat-tool-llm-provider.port.ts)                             | Added `'unknown'` to `finishReason` and `readonly doneReason?: string` to `ChatToolResponseMetadata`.                                     |
| [ollama-chat-tool-llm.adapter.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/adapters/llm/ollama-chat-tool-llm.adapter.ts)                                  | Fixed `finishReason` precedence (`length` before `tool_calls`), mapped unknown/`done: false` to `'unknown'`, and propagated `doneReason`. |
| [scheduling-intent-extractor.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts)                  | Propagated `doneReason` into `logAttemptFailure()` PII-free structured diagnostics.                                                       |
| [ollama-chat-tool-llm.adapter.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/adapters/llm/__tests__/ollama-chat-tool-llm.adapter.spec.ts)              | Added unit tests for length truncation, missing metadata, unknown `done_reason`, and timeout clamping.                                    |
| [scheduling-intent-extractor.service.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-intent-extractor.service.spec.ts)       | Verified `doneReason` appears in extractor failure diagnostics without PII leakage.                                                       |
| [scheduling-extraction.live.integration.spec.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/__tests__/scheduling-extraction.live.integration.spec.ts) | Added opt-in Spanish live extraction integration test gated by `AI_SCHEDULING_EXTRACTION_LIVE_TEST=true`.                                 |

---

## 4. Shared Deadline Trace & Verification

1. `RAGTurnPipelineAdapter.executeTurn()` creates `createSchedulingTurnBudget(30_000, command.signal)` (`deadlineMonotonicMs`).
2. `SchedulingRoutingClassifierService.classifyTurn()` computes `remainingMs = getRemainingSchedulingBudgetMs(budget)` and passes `timeoutMs: remainingMs, signal: budget.deadlineSignal` to `SchedulingIntentExtractorService.extract()`.
3. `SchedulingIntentExtractorService.extract()` computes `deadlineMonotonicMs` once, checks `signal.aborted` and `remainingMs <= 0` before every attempt, and passes `remainingMs` to `OllamaChatToolLLMAdapter.generateChatWithTools()`.
4. `OllamaChatToolLLMAdapter.generateChatWithTools()` clamps `timeoutMs = Math.min(configuredTimeoutMs, Math.max(1, options.timeoutMs))` (`20_000 ms` default cap) and attaches `options.signal` to `controller`. No new deadline is created.
5. **Verified by unit tests** in `ollama-chat-tool-llm.adapter.spec.ts` (`timeoutMs: 1200 -> 1200`, `timeoutMs: 30_000 -> 5000`) and `scheduling-intent-extractor.service.spec.ts`.

---

## 5. Opt-in Live Spanish Test Activation & Isolation

- **Activation Flag:** `AI_SCHEDULING_EXTRACTION_LIVE_TEST === 'true'` (`describe` vs `describe.skip`). Disabled by default; `.env` is untouched.
- **Isolation Proof:** `scheduling-extraction.live.integration.spec.ts` imports **only** `OllamaChatToolLLMAdapter`, `DEFAULT_AI_CONFIG`, and extraction contract/service symbols (`SchedulingIntentExtractorService`, `validateSchedulingExtractionResult`, `PROHIBITED_EXTRACTION_FIELDS`). It has zero imports or dependencies on `SchedulingClarificationGraph`, `SchedulingTurnRouterService`, Prisma, appointment repositories, or booking services, so no business mutation path is reachable.
- **Live Execution Status:** **Skipped** during ordinary test runs (`AI_SCHEDULING_EXTRACTION_LIVE_TEST` was not set), as required.

---

## 6. Test Coverage & Exact Verification Results

- **Focused Jest Suites (`ollama-chat-tool-llm.adapter.spec|scheduling-extraction.contract.spec|scheduling-intent-extractor.service.spec|scheduling-extraction.live.integration.spec`):**
  - Command: `pnpm nx test api --testPathPattern="ollama-chat-tool-llm.adapter.spec|scheduling-extraction.contract.spec|scheduling-intent-extractor.service.spec|scheduling-extraction.live.integration.spec" --no-coverage`
  - **Result:** Exit `0` — `3 passed, 1 skipped` suites (`41 passed, 2 skipped` tests, `0` failed).
  - The 2 skipped tests are the opt-in live tests (`ollama-chat-tool-llm.adapter.spec.ts` and `scheduling-extraction.live.integration.spec.ts`).
- **Typecheck (`pnpm typecheck`):** Exited `0`.
- **Lint (`pnpm nx lint api`):** Exited `0` (`0` errors; `12` pre-existing warnings in unrelated files, `0` warnings in modified files).
- **Build (`pnpm nx build api`):** Exited `0` (`api` and 5 dependent projects built cleanly).

---

## 7. Remaining Limitations & Forbidden Scope Confirmation

- **Limitations:** The opt-in Spanish live integration test was verified to skip by default and was not executed against live Ollama in this task (pending separate explicit authorization).
- **Forbidden Scope Untouched:** No changes to Task 1 contract/normalization/semantic validation, Task 2 prompt/schema, Task 3 retry/corrective prompt, router/graph/continuity/checkpointing, frontend, `.env`, DB, or running services (`PID 23208`, `task-716`).

---

## 8. Final Decision

**`IMPLEMENTED`**
