# DEMO-04.2.2-R5.6.2-R6.1-T4.5.0 — Extraction Pipeline Readiness Audit

- **Date:** 2026-12-23
- **Milestone:** `DEMO-04.2.2-R5.6.2-R6.1` — Task 4.5.0
- **Audit Mode:** Strictly read-only (no source, test, prompt, DB, config, or runtime changes)
- **Executive Decision:** **`READY WITH LIMITATIONS`**

---

## 1. Executive Decision

**`READY WITH LIMITATIONS`**

The scheduling extraction pipeline (`OllamaChatToolLLMAdapter` -> `SchedulingIntentExtractorService` -> `scheduling-extraction.contract.ts`) is internally consistent, fail-closed on prohibited fields and invalid completion states, bounded by the shared `30,000 ms` `SchedulingTurnBudget`, and deterministically derives `metadata.status` from `SCHEDULING_INTENT_DEFINITIONS`. Live `qwen3:4b` extraction passed all 9 criteria in `T4.4.6` (`10,035 ms`, `attempts=1`, `status=INCOMPLETE`).

**Limitations before full demo readiness:**

1. Only `CREATE_APPOINTMENT` (`Quiero agendar una cita para Joan Peterson el 2026-12-29`) has been live-verified with `qwen3:4b` after T4.4.5; multi-turn `R5.6.2-R4` browser regression (Scenario A -> Scenario B RAG interruption -> Scenario C resumption) has not yet been re-executed against the rebuilt API.
2. Local API (`3000`) and Vite frontend (`4200`) are currently stopped (from the earlier server restart); Ollama (`PID 26476`) is running on `127.0.0.1:11434`.

---

## 2. Actual Extraction Execution-Path Diagram

```text
OllamaChatToolLLMAdapter.generateChatWithTools()
  ├─ Clamps timeout: Math.min(20_000, remainingMs); forwards AbortSignal
  ├─ POST /api/chat (format=JSON Schema, stream=false, think=false)
  └─ normalizeResponse(): maps done_reason ('length' -> 'length', non-stop/done:false -> 'unknown', else 'stop'/'tool_calls') + doneReason
       │
       ▼
SchedulingIntentExtractorService.extract()
  ├─ Pre-attempt: check request.signal.aborted & remainingMs <= 0 (30_000 ms shared budget)
  ├─ assertAcceptableCompletionState(): rejects 'length' (EXTRACTION_MALFORMED_OUTPUT), 'unknown' (EXTRACTION_PROVIDER_FAILED), 'cancelled' (EXTRACTION_CANCELLED)
  ├─ parseStructuredCandidate(): extracts record_scheduling_extraction toolCall or strips markdown fences + JSON.parse
  └─ validateCandidate() -> validateSchedulingExtractionResult():
       1. assertNoProhibitedFields(raw)         -> ProhibitedExtractionFieldException (NO retry)
       2. normalizeSchedulingExtractionCandidate(raw) (status-gated "" -> null)
       3. assertNoProhibitedFields(normalized)  -> ProhibitedExtractionFieldException (NO retry)
       4. schedulingExtractionResultSchema.parse() -> ZodError (retryable, max 2 attempts)
       5. validateSchedulingExtractionSemantics()  -> ABSENT_WITH_NON_NULL_RAW_VALUE (retryable) | other semantic (NO retry)
       6. deriveSchedulingExtractionMetadataStatus() -> authoritative COMPLETE/INCOMPLETE/AMBIGUOUS/UNSUPPORTED
       │
       ▼
SchedulingRoutingClassifierService / SchedulingTurnRouterService / SchedulingClarificationGraph
```

---

## 3. Relevant Source Files & Method References

- [ollama-chat-tool-llm.adapter.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/adapters/llm/ollama-chat-tool-llm.adapter.ts): `generateChatWithTools()`, `normalizeResponse()`
- [chat-tool-llm-provider.port.ts](file:///c:/Projects/kinergy-platform/packages/core/src/ai/ports/outbound/chat-tool-llm-provider.port.ts): `ChatToolResponseMetadata` (`finishReason`, `doneReason`)
- [scheduling-intent-extractor.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts): `extract()`, `assertAcceptableCompletionState()`, `parseStructuredCandidate()`, `validateCandidate()`, `classifyError()`, `logAttemptFailure()`
- [scheduling-extraction.contract.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts): `normalizeSchedulingExtractionCandidate()`, `validateSchedulingExtractionSemantics()`, `deriveSchedulingExtractionMetadataStatus()`, `validateSchedulingExtractionResult()`, `createEmptySchedulingExtractionResult()`
- [scheduling-extraction.exceptions.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/errors/scheduling-extraction.exceptions.ts): `SchedulingExtractionException`, `ProhibitedExtractionFieldException`, `SemanticExtractionValidationException`
- [scheduling-intent.taxonomy.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/contracts/scheduling-intent.taxonomy.ts): `SCHEDULING_INTENT_DEFINITIONS`
- [scheduling-extraction.prompt.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/prompts/scheduling-extraction.prompt.ts): `SCHEDULING_EXTRACTION_TOOL_DEFINITION`, `buildSchedulingExtractionMessages()`
- [scheduling-routing-classifier.service.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts): `classifyTurn()`, `mapExtractionToRouting()`
- [scheduling-clarification.graph.ts](file:///c:/Projects/kinergy-platform/apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts): `extractIntentNode()` (`lines 555-635`)

---

## 4. Contract & Taxonomy Consistency Findings

- **Single Source of Truth:** `deriveSchedulingExtractionMetadataStatus()` and `buildSchedulingExtractionMessages()` both read `SCHEDULING_INTENT_DEFINITIONS` directly—no duplicated signal lists.
- **Schema Parity:** Automated 9-dimension recursive parity test in `scheduling-extraction.contract.spec.ts` verifies `SCHEDULING_EXTRACTION_TOOL_DEFINITION.parameters` against `schedulingExtractionResultSchema`.
- **Empty Factory Alignment:** `createEmptySchedulingExtractionResult('UNKNOWN')` returns `UNSUPPORTED`; supported intents return `INCOMPLETE`.
- **Advisory Sub-Fields:** `metadata.missingFields`, `metadata.ambiguousFields`, `metadata.unrecognizedValues`, and `metadata.sourceEvidence` remain model-populated, but no downstream production consumer relies on them for clarification.

---

## 5. Consumer Integration Findings

- **`SchedulingRoutingClassifierService.mapExtractionToRouting()`** (`lines 233, 334, 389`): Checks `if (!isClear && extraction.metadata.status === 'AMBIGUOUS')`. Because `deriveSchedulingExtractionMetadataStatus()` deterministically returns `'AMBIGUOUS'` whenever `!isClear` (for supported intents), routing classification and `metadata.status` are now aligned.
- **`SchedulingClarificationGraph`** (`lines 555-635, 835, 923-926`): Consumes `preExtractedOutcome` (or invokes `extractor.extract()`), ignores `metadata.status`, and computes `NEEDS_CLARIFICATION` / `READY_FOR_ACTION` deterministically from `SchedulingEntityNormalizerService` and resolved entity IDs.
- **`RAGTurnPipelineAdapter` & `SchedulingTurnRouterService`:** Propagate `preExtractedOutcome`, `preExtractedFailure`, and `SchedulingTurnBudget` without inspecting model-provided `metadata.status`.

---

## 6. Failure, Retry & Deadline Findings

- **Bounded Retry (`MAX_EXTRACTION_ATTEMPTS = 2`):** Retries **only** `EXTRACTION_MALFORMED_OUTPUT` (JSON parse, empty content, `finishReason: 'length'`), `ZodSchemaValidationInternalError`, and sole `SemanticExtractionValidationException('ABSENT_WITH_NON_NULL_RAW_VALUE')`.
- **Fail-Closed Non-Retryable (`1` attempt):** `ProhibitedExtractionFieldException`, combined `ABSENT` or other semantic contradictions, `finishReason: 'unknown'` / `'cancelled'`, `EXTRACTION_TIMEOUT`, `EXTRACTION_CANCELLED`, `EXTRACTION_PROVIDER_UNAVAILABLE`, `EXTRACTION_INVALID_INPUT`.
- **Shared Budget:** `RAGTurnPipelineAdapter` creates one `30,000 ms` `SchedulingTurnBudget`; `SchedulingIntentExtractorService` re-checks `signal.aborted` and `remainingMs <= 0` before Attempt 2 and forwards `remainingMs` + `deadlineSignal` to `OllamaChatToolLLMAdapter` (clamped to `Math.min(20_000, remainingMs)`).

---

## 7. Security & Observability Findings

- `assertNoProhibitedFields()` inspects raw and normalized candidates without stripping prohibited IDs.
- `logAttemptFailure()` and corrective retry prompts emit only `errorCode`, `retryReason`, `semanticPath`/`semanticCode`, `prohibitedField`/`prohibitedPath` (no values), capped sanitized Zod `path:code` pairs (max 5), `attemptDurationMs`, `remainingBudgetMs`, `finishReason`, `doneReason`, and token counts. Zero user prompts, names, or raw JSON are logged.

---

## 8. Test Coverage & Evidence Classification

| Evidence Category                           | Coverage                                                                                                                                                                                            |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Deterministic Unit Tests**                | `scheduling-extraction.contract.spec.ts`, `scheduling-intent-extractor.service.spec.ts`, `ollama-chat-tool-llm.adapter.spec.ts`, `r2-2-nl-intent-routing.spec.ts` (all passing in T4.1–T4.4.5).     |
| **Integration Tests (Mocked / In-Process)** | `r2-3-rag-pipeline-routing.integration.spec.ts`, `scheduling-extraction-failure-recovery.spec.ts`, `scheduling-turn-budget.spec.ts` (from prior R5.6.2-R2/R3 milestones; not re-run in this audit). |
| **Live Model Execution Evidence**           | `T4.4.6`: `scheduling-extraction.live.integration.spec.ts` passed (`1/1`, `10,035 ms`, `attempts=1`, `qwen3:4b`) for `CREATE_APPOINTMENT`.                                                          |
| **Runtime Consumer-Integration Evidence**   | **Pending:** Full `R5.6.2-R4` browser regression (Scenario A -> Scenario B RAG interruption -> Scenario C continuation) has not yet been re-run against the rebuilt API.                            |

---

## 9. Concrete Gaps (Prioritized)

1. **Medium — Unverified End-to-End Browser Regression (`R5.6.2-R4`):** Live `R5.6.2-R4` browser flow against the updated API build has not yet been executed.
2. **Low — Stopped Local Demo Servers:** API (`3000`) and Vite frontend (`4200`) are stopped following the earlier server restart and must be started before `R5.6.2-R4`.
3. **Low — Model-Populated Advisory Fields:** `metadata.missingFields` / `ambiguousFields` remain model-populated (unused by downstream clarification).

---

## 10. Recommended Next Task

- **Task:** **Controlled Local API/Web Startup + Re-Run `DEMO-04.2.2-R5.6.2-R4` Integrated Browser Regression** (under explicit user authorization).
- **Scope:** Start `node dist/apps/api/src/main.js` (with process-scoped demo env vars, `AI_LANGGRAPH_ENABLED=true`, `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`) and `pnpm nx serve web`, then execute Scenarios A, B, and C in a fresh non-mutating conversation.
- **Acceptance Criteria:**
  1. Scenario A establishes an active `NEEDS_CLARIFICATION` checkpoint in `ai_langgraph_checkpoints`.
  2. Scenario B routes the unrelated RAG question (`hasActiveWorkflow=true`) with grounded citations and zero checkpoint mutation.
  3. Scenario C resumes the active workflow within the `30,000 ms` shared budget without `EXTRACTION_TIMEOUT` or `OUTCOME_UNKNOWN`.
  4. `appointments=28`, `ai_scheduling_booking_operations=0`, and protected `appt_1794326167014_b54pvhh` remain unchanged.
