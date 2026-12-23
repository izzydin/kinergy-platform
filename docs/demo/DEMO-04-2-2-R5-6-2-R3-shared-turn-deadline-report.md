# DEMO-04.2.2-R5.6.2-R3 — Shared Per-Turn Execution Deadline Report

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.2-R5.6.2-R3` (Shared Per-Turn Execution Deadline — Option D)
- **Explicit Completion Decision:** **`PASS`**

---

## 1. Executive Summary

Implemented a single shared **30,000 ms** per-turn scheduling execution deadline (`SchedulingTurnBudget` using monotonic `performance.now()`) at the `RAGTurnPipelineAdapter` scheduling entry boundary and propagated it across `SchedulingRoutingClassifierService`, `SchedulingIntentExtractorService`, `OllamaChatToolLLMAdapter`, `SchedulingTurnRouterService`, `SchedulingConversationContinuityService`, `LangGraphExecutionService`, and `SchedulingClarificationGraph`.

Ordinary RAG turns (`RAGOrchestratorService`) are unaffected, caller cancellation remains strictly distinguishable from deadline expiration, and active `NEEDS_CLARIFICATION` workflows are preserved safely when the budget expires.

---

## 2. Initial Architecture Audit Findings

1. `AiTurnDispatcherService` creates a cancellation/shutdown `AbortController` (`command.signal`) and does not enforce a turn-level deadline; `RAGTurnPipelineAdapter` shares this dispatcher for both ordinary RAG and scheduling.
2. `OllamaChatToolLLMAdapter.generateChatWithTools()` previously used a fixed `generationTimeoutMs` (`20,000 ms`) and treated any pre-aborted or in-flight `options.signal.aborted` as `GenerationCancelledException` (`EXTRACTION_CANCELLED`).
3. `SchedulingIntentExtractorService.extract()` retried up to `MAX_EXTRACTION_ATTEMPTS = 2` without checking a shared deadline.
4. `LangGraphExecutionService.execute()` enforced `langgraphExecutionTimeoutMs` (`25,000 ms`) independently after routing completed, and `SchedulingClarificationGraph.extractIntentNode()` did not forward `signal` or `timeoutMs` into `extractor.extract()`.

---

## 3. Files Modified & Created

| File                                                                      | Change                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/src/ai/agent/contracts/scheduling-turn-budget.ts`               | Created `DEFAULT_SCHEDULING_TURN_BUDGET_MS` (`30_000`), `SchedulingTurnBudget`, `createSchedulingTurnBudget()`, `getRemainingSchedulingBudgetMs()`, `isSchedulingCallerCancelled()`                                                     |
| `packages/core/src/ai/ports/outbound/chat-tool-llm-provider.port.ts`      | Added optional `timeoutMs?: number` to `ChatToolGenerationOptions`                                                                                                                                                                      |
| `apps/api/src/ai/adapters/llm/ollama-chat-tool-llm.adapter.ts`            | Clamped `timeoutMs` to `Math.min(configuredTimeoutMs, options.timeoutMs)` and added `throwForExternalAbort()` to distinguish deadline expiration (`ProviderTimeoutException`) from caller cancellation (`GenerationCancelledException`) |
| `apps/api/src/ai/agent/ports/scheduling-extraction.port.ts`               | Added optional `timeoutMs?: number` to `SchedulingExtractionRequest`                                                                                                                                                                    |
| `apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts`   | Enforced monotonic `deadlineMonotonicMs` across retry attempts and forwarded remaining `timeoutMs` to `invokeProvider()`                                                                                                                |
| `apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts` | Added `turnBudget?: SchedulingTurnBudget` to `ClassifyRoutingTurnInput`, passing remaining budget `timeoutMs` and `budget.deadlineSignal`                                                                                               |
| `apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts`               | Created one `createSchedulingTurnBudget(30_000, command.signal)` per scheduling turn (`STRUCTURED_ACTION` and `isCanaryEligible` routing) with `dispose()` in `finally`; ordinary RAG path untouched                                    |
| `apps/api/src/ai/agent/services/scheduling-turn-router.service.ts`        | Propagated `turnBudget` (`timeoutMs`, `signal`, `deadlineMonotonicMs`, `executionSignal`) into `continueOrStartWorkflow()` and `turnInput`                                                                                              |
| `apps/api/src/ai/agent/services/langgraph-execution.service.ts`           | Clamped graph `timeoutMs` to `Math.min(this.config.langgraphExecutionTimeoutMs, request.timeoutMs)` and classified `/exceeded timeout                                                                                                   | deadline/i`abort reasons as`GraphTimeoutException` |
| `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`          | Enforced `turnInput.deadlineMonotonicMs` and `turnInput.executionSignal` on in-graph `extractor.extract()` calls                                                                                                                        |
| `apps/api/src/ai/agent/__tests__/scheduling-turn-budget.spec.ts`          | Created deterministic unit & integration tests (fake timers + controlled promises)                                                                                                                                                      |

---

## 4. Deadline Ownership and Propagation

```
RAGTurnPipelineAdapter (creates 30,000 ms SchedulingTurnBudget once, linked to command.signal)
  ├── SchedulingRoutingClassifierService (remainingMs + deadlineSignal)
  │     └── SchedulingIntentExtractorService (remainingMs across attempts)
  │           └── OllamaChatToolLLMAdapter (min(20,000 ms, remainingMs) + deadline vs caller abort)
  └── SchedulingTurnRouterService → SchedulingConversationContinuityService
        └── LangGraphExecutionService (min(25,000 ms, remainingMs))
              └── SchedulingClarificationGraph.extractIntentNode (remainingMs + executionSignal)
```

---

## 5. Cancellation, Checkpoint, and Mutation Safety

- **Caller Cancellation vs. Deadline Expiration:** `isSchedulingCallerCancelled()` and `OllamaChatToolLLMAdapter.throwForExternalAbort()` inspect `signal.reason` so caller cancellation throws `GenerationCancelledException` / `GraphCancelledException`, while deadline expiration throws `ProviderTimeoutException` / `EXTRACTION_TIMEOUT` / `GraphTimeoutException`.
- **Expired Budget on `NEEDS_CLARIFICATION`:** When the classifier consumes the full budget and falls back via `preExtractedFailure` (`EXTRACTION_TIMEOUT`), `SchedulingTurnRouterService` allows the deterministic `extractIntentNode()` → `requestClarificationNode()` path (`0` LLM calls, `<5 ms`) to persist `NEEDS_CLARIFICATION` safely without triggering a second extraction or any business mutation.

---

## 6. Validation Results

Executed after the final edit:

1. **Targeted API Jest Suites (13 suites):**
   - Command: `pnpm nx test api --testFile="scheduling-turn-budget|scheduling-extraction-failure-recovery|scheduling-intent-extractor|r2-2-nl-intent-routing|r2-3-rag-pipeline-routing|r2-4-multiturn-continuity-routing|r2-5-acceptance-matrix|r1-2-structured-action-dispatch|r1-3-contextual-nl-confirmation|r1-4-lifecycle-state-consistency|scheduling-availability-conversation|scheduling-booking-confirmation|scheduling-reschedule-confirmation" --no-coverage`
   - Result: `API_TEST_EXIT=0` — **13 passed, 13 total** suites; **102 passed, 102 total** tests (`0` failed, `0` skipped).
2. **TypeScript Check:** `pnpm tsc --noEmit -p tsconfig.base.json` → `TSC_EXIT=0`
3. **API Lint:** `pnpm nx lint api` → `LINT_API_EXIT=0` (`0` errors, `12` pre-existing warnings in unrelated files)
4. **API Build:** `pnpm nx build api` → `BUILD_API_EXIT=0`

_(Pre-existing DI-limited suites `scheduling-clarification.graph.spec.ts` and `scheduling-conversation-continuity.spec.ts` and pre-existing `scheduling-cancel-confirmation.workflow.spec.ts` documented in `R5.5` were not part of this run.)_

---

## 7. Scope & Safety Confirmation

- Frontend polling (`35,000 ms`), frontend UI, `.env`, `ai.config.ts` (`langgraphEnabled: false`), PostgreSQL schema/records, historical failed conversation `ac0e1953-4fb6-4632-98c5-8963e3464fd5`, and running services were not modified.
- Integrated browser regression was **not** started; awaiting independent review.
