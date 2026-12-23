# DEMO-04.2.1-R5.6.2-R1 — Architecture Audit: Duplicate Scheduling Extraction, Turn Budgets, and Workflow Recovery

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.1-R5.6.2-R1` (Read-Only Architecture Audit)
- **Explicit Decision:** **`READY FOR REMEDIATION`**

---

## 1. Explicit Decision

**`READY FOR REMEDIATION`**

The duplicate extraction path, unshared timeout/retry budgets, cumulative `~40s` latency (`> 35s` frontend polling window), and `phase='FAILED'` terminal checkpoint transition are fully established from source code and forensic PostgreSQL checkpoint inspection.

---

## 2. Executive Summary

During `R5.6.2` Scenario C (`conversationId=ac0e1953-4fb6-4632-98c5-8963e3464fd5`, `turnId=6c1f5539-6391-4602-9a28-809be1ea6cf2`), a natural-language scheduling follow-up (`Para Joan Peterson con Therapist Demo el 2026-12-29`) triggered **two independent LLM extraction calls**:

1. `SchedulingRoutingClassifierService.classifyTurn()` called `SchedulingIntentExtractorService.extract()`, failed schema validation on attempt 1, and timed out on attempt 2 (`EXTRACTION_TIMEOUT`, `20s`). Because `hasActiveWorkflow=true` (`activePhase='NEEDS_CLARIFICATION'`), the classifier fell back to `category='SCHEDULING'`, `source='ACTIVE_WORKFLOW'`, **leaving `extractionOutcome` `undefined`**.
2. `RAGTurnPipelineAdapter.executeTurn()` passed `preExtractedOutcome: undefined` to `SchedulingTurnRouterService.executeSchedulingTurn()`, so `SchedulingClarificationGraph.extractIntentNode()` called `this.extractor!.extract()` **a second time** on the exact same `currentMessage`, timing out again after another `20s` (`~40s` total).

Because no per-turn shared deadline exists across classifier + graph, total backend execution (`~40s`) exceeded the frontend's `35,000 ms` polling timeout (`Resultado pendiente de verificación`), while the graph caught `EXTRACTION_TIMEOUT` and persisted `phase='FAILED'` (`TERMINAL_FAILED`), preventing future resumption.

---

## 3. Verified Execution Path with Source References

1. **Turn Entry:** `AiTurnDispatcherService` (`apps/api/src/ai/services/generation/ai-turn-dispatcher.service.ts:124–173`) creates an `AbortController` (cancellation/shutdown only; no deadline) and invokes `RAGTurnPipelineAdapter.executeTurn()`.
2. **Active Workflow Inspection:** `RAGTurnPipelineAdapter.executeTurn()` (`apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts:87–90`) calls `SchedulingTurnRouterService.inspectActiveWorkflow()` -> `SchedulingConversationContinuityService.inspectActiveWorkflow()` (`scheduling-conversation-continuity.service.ts:131–202`), which reads the PostgreSQL checkpoint for `threadId = conversationId` and returns `{ hasActiveWorkflow, activePhase }`.
3. **Classifier Extraction:** `RAGTurnPipelineAdapter` (`L115–123`) calls `SchedulingRoutingClassifierService.classifyTurn()` (`scheduling-routing-classifier.service.ts:66–178`), which calls `this.extractor.extract()` (`L121–128`) unless `AWAITING_CONFIRMATION` matches a deterministic confirmation/rejection phrase (`L86–104`).
4. **Routing Decision & Discarded Outcome:**
   - On extraction success, `classifyTurn()` returns `extractionOutcome` (`mapExtractionToRouting`), which `RAGTurnPipelineAdapter` (`L165–167`) passes as `preExtractedOutcome`.
   - On extraction **failure** during an active follow-up phase (`L140–155`), `classifyTurn()` returns `category: 'SCHEDULING'`, `source: 'ACTIVE_WORKFLOW'`, **without `extractionOutcome`** (`undefined`).
5. **Graph Entry & Second Extraction:** `SchedulingTurnRouterService.executeSchedulingTurn()` (`scheduling-turn-router.service.ts:135–162`) forwards `turnInput.preExtractedOutcome` to `SchedulingConversationContinuityService.continueOrStartWorkflow()` -> `SchedulingClarificationGraph.extractIntentNode()` (`scheduling-clarification.graph.ts:605–612`). When `turnInput.preExtractedOutcome` is `undefined`, `extractIntentNode()` calls `this.extractor!.extract()` again.
6. **State Update & Persistence:** `extractIntentNode()` catches `EXTRACTION_TIMEOUT` (`L702–715`) and returns `{ phase: 'FAILED', error: { code: 'EXTRACTION_TIMEOUT', ... } }`. `PrismaLangGraphCheckpointerAdapter` persists the `phase='FAILED'` checkpoint, `SchedulingConversationContinuityService` returns `status=COMPLETED`, and `AiTurnDispatcherService` persists `ai_conversation_turns.status='COMPLETED'` with assistant content `"Scheduling extraction timed out waiting for the LLM provider."`.

---

## 4. Duplicate Extraction Root Cause

- **Extraction Ownership:** Both `SchedulingRoutingClassifierService` and `SchedulingClarificationGraph` inject and call `SchedulingIntentExtractorService.extract()` using the same `userPrompt`, identical `SCHEDULING_EXTRACTION_TOOL_DEFINITION` schema, and identical prompt template (`buildSchedulingExtractionMessages`).
- **Why Duplicate Occurs:**
  1. When `classifyTurn()` succeeds, `preExtractedOutcome` is reused and duplicate extraction is avoided.
  2. When `classifyTurn()` **fails** (`EXTRACTION_TIMEOUT` or `EXTRACTION_SCHEMA_VALIDATION_FAILED`) during an active follow-up phase (`NEEDS_CLARIFICATION` / `GATHERING_INFO`), it does not communicate that extraction already failed/timed out for this turn (`extractionFailure`), so `extractIntentNode()` blindly invokes `this.extractor!.extract()` a second time.
  3. Moreover, if `classifyTurn()` already timed out at `20s`, running a second `20s` extraction inside the graph guarantees exceeding the frontend `35s` polling timeout.

---

## 5. Timeout and Retry Boundary Table

| Layer              |                             Actual timeout | Retry policy                                                                                                  | Where enforced                                       | Evidence                                                                                      |
| ------------------ | -----------------------------------------: | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| LLM provider       |                                `20,000 ms` | None at adapter                                                                                               | `OllamaChatToolLlmAdapter.generateChatWithTools()`   | `ollama-chat-tool-llm.adapter.ts:118–126`, `ai.config.ts:138` (`generationTimeoutMs`)         |
| Extractor          |       Inherits provider (`20,000 ms`/call) | `MAX_EXTRACTION_ATTEMPTS = 2` on `MALFORMED_OUTPUT` / `SCHEMA_VALIDATION_FAILED` only (no retry on `TIMEOUT`) | `SchedulingIntentExtractorService.extract()`         | `scheduling-intent-extractor.service.ts:32, 91–132`                                           |
| Routing classifier |                  None (inherits extractor) | None                                                                                                          | `SchedulingRoutingClassifierService.classifyTurn()`  | `scheduling-routing-classifier.service.ts:121–175`                                            |
| Graph node         |                  None (inherits extractor) | None                                                                                                          | `SchedulingClarificationGraph.extractIntentNode()`   | `scheduling-clarification.graph.ts:605–612`                                                   |
| Graph execution    |                                `25,000 ms` | None                                                                                                          | `LangGraphExecutionService`                          | `langgraph-execution.service.ts:162, 290`, `ai.config.ts:148` (`langgraphExecutionTimeoutMs`) |
| API execution      | None (cancellation `AbortController` only) | None                                                                                                          | `AiTurnDispatcherService`                            | `ai-turn-dispatcher.service.ts:124–173`                                                       |
| Frontend polling   |            `35,000 ms` (`750 ms` interval) | Read-only `reconcileGeneration()` on `UNKNOWN`                                                                | `useGenerationLifecycle.pollBackendTurnCompletion()` | `use-generation-lifecycle.ts:262–263`                                                         |

---

## 6. Cumulative Deadline Analysis

- **No Shared Turn Deadline:** `AiTurnDispatcherService` passes `abortController.signal` (for cancellation/shutdown), **not** a deadline-linked signal. `LangGraphExecutionService`'s `25,000 ms` timer starts only when the graph starts—after `classifyTurn()` has already spent `20,000 ms` (or `~30–40s` if attempt 1 failed schema validation before attempt 2 timed out).
- **Observed Latency:** Classifier (`~20s`) + Graph (`~20s`) = **`~40s`**, exceeding the frontend's **`35,000 ms`** polling budget (`~31s` after `POST /turns` returned).
- **Worst-Case Theoretical Latency:** Up to `2 × (20s + 20s)` = `80s` if both classifier and graph hit a slow schema failure followed by timeout, or `20s + 25s = 45s` if `LangGraphExecutionService` aborts the graph.

---

## 7. Failed Conversation Forensic Findings (`ac0e1953-4fb6-4632-98c5-8963e3464fd5`)

- **Turn `6c1f5539-6391-4602-9a28-809be1ea6cf2` (`turn_index=3`):** `ai_conversation_turns.status = 'COMPLETED'`; canonical `ASSISTANT` message (`239afbdf-36a8-4faf-910c-913c1ce28271`): `"Scheduling extraction timed out waiting for the LLM provider."`.
- **Pre-RAG Checkpoint (`1f1fe4a7-1234-6d50-8003-d747520dac16`, `20:58:30.455Z`):** `phase="NEEDS_CLARIFICATION"`, `intent="CREATE_APPOINTMENT"`, `error=null`, `untrustedExtraction={ rawClientQuery: "Joan Peterson", rawDateText: "2026-12-29", rawProfessionalQuery: null, rawTimeText: null }`, `clarification.field="beneficiary"`. (Preserved untouched across Scenario B RAG.)
- **Post-Failure Checkpoint (`1f1fe4ad-1fe1-6240-8007-d30efa358144`, `21:01:12.939Z`):** `phase="FAILED"`, `intent="CREATE_APPOINTMENT"`, `error={ code: "EXTRACTION_TIMEOUT", message: "Scheduling extraction timed out waiting for the LLM provider.", recoverable: true }`, `untrustedExtraction` unchanged.
- **Resumability:** Per `SchedulingWorkflowRecoveryPolicy.assess()` (`scheduling-workflow-recovery.policy.ts:106–112`), `phase === 'FAILED'` is classified as **`TERMINAL_FAILED` (`RESET_TERMINAL`)** — the workflow cannot be resumed from `1f1fe4a7-1234-6d50-8003-d747520dac16` under current policy.

---

## 8. Workflow Recovery Semantics

- **Failed Extraction vs. Failed Graph vs. Failed Turn vs. Frontend `UNKNOWN`:**
  - `extractIntentNode()` catches `SchedulingExtractionException` and sets `phase='FAILED'` inside the graph state instead of preserving `NEEDS_CLARIFICATION` with a recoverable retry prompt.
  - Because the graph returned a state object without throwing, `SchedulingConversationContinuityService` and `AiTurnDispatcherService` mark the conversation turn `COMPLETED`.
  - Meanwhile, the frontend timed out at `35s` and entered `status='UNKNOWN'` (`Resultado pendiente de verificación`).
- **Mutation Safety:** Zero mutations can repeat on recovery because no `pendingOperation` / `bookingOperation` was created and `phase='FAILED'` resets on the next turn.

---

## 9. Type-Safety and Trust-Boundary Findings

- `SchedulingExtractionOutcome` (`preExtractedOutcome`) already exists and is validated by `validateSchedulingExtractionResult()` (Zod + trust-boundary exclusion of `actorId`, `tenantId`, `facilityId`, `roles`, `permissions`, canonical IDs).
- `mergeExtractionWithPriorState()` (`scheduling-clarification.graph.ts:3598–3640`) preserves prior `rawClientQuery` / `rawDateText` only when the latest extraction's corresponding field is `ABSENT`, allowing explicit user corrections to override prior values.
- Passing `extractionFailure` or `remainingBudgetMs` via internal `SchedulingTurnRouterService` options / `turnInput` stays strictly server-side and is never sourced from client metadata.

---

## 10. Existing Test Coverage and Gaps

- **Covered:**
  - `scheduling-intent-extractor.service.spec.ts`: schema validation retry & timeout classification.
  - `r2-2-nl-intent-routing.spec.ts` & `r2-4-multiturn-continuity-routing.integration.spec.ts`: classifier fallback & RAG interruption.
  - `scheduling-workflow-recovery.integration.spec.ts`: `TERMINAL_FAILED` reset behavior.
- **Coverage Gaps:**
  1. No test verifies that when `SchedulingRoutingClassifierService` hits `EXTRACTION_TIMEOUT` during an active workflow, `SchedulingClarificationGraph` does **not** invoke `extractor.extract()` a second time.
  2. No test verifies a shared per-turn `AbortSignal` / remaining-budget propagation across `RAGTurnPipelineAdapter` -> `SchedulingRoutingClassifierService` -> `SchedulingTurnRouterService` -> `LangGraphExecutionService`.
  3. No test verifies that a transient `EXTRACTION_TIMEOUT` in `NEEDS_CLARIFICATION` preserves the active `NEEDS_CLARIFICATION` checkpoint (asking the user to repeat/clarify) instead of destroying the workflow into `TERMINAL_FAILED`.

---

## 11. Architecture Options Comparison

| Option                                                                                             | Architectural Advantages                                                                             | Risks                                                                                                                       | DDD/Hexagonal & Compatibility                                                        |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| **A — Reuse validated extraction output (and propagate failure)**                                  | Eliminates duplicate `extract()` call on both success and failure                                    | Alone, does not bound total turn time if classifier took `30s`                                                              | Minimal change to `SchedulingRoutingClassificationResult` & `turnInput`              |
| **B — Single extraction ownership**                                                                | Cleanest conceptual separation; classifier only runs lightweight rules when `hasActiveWorkflow=true` | Risk of weakening informational-vs-scheduling classification if LLM intent is skipped without strong deterministic patterns | Requires careful classifier refactor; higher regression surface                      |
| **C — Resume from persisted workflow state (preserve `NEEDS_CLARIFICATION` on transient timeout)** | Prevents `EXTRACTION_TIMEOUT` from destroying multi-turn progress into `TERMINAL_FAILED`             | Must still guard against infinite retry loops and never preserve stale entities                                             | Local to `extractIntentNode()` error handling in `SchedulingClarificationGraph`      |
| **D — Shared execution deadline**                                                                  | Guarantees backend finishes well inside frontend `35s` polling window                                | Mid-flight abort must fail safely without corrupting checkpoints                                                            | `AbortSignal.timeout` / remaining-budget passed via `RAGTurnExecutionCommand.signal` |

---

## 12. Recommended Remediation Design

Combine **Option A + Option C (transient timeout preservation) + Option D (shared per-turn deadline)**:

1. **Shared Turn Budget (Option D):** Establish a `30,000 ms` per-turn scheduling/extraction budget in `RAGTurnPipelineAdapter` (or `AiTurnDispatcherService` linked to `command.signal`), leaving `5s` margin under the frontend's `35,000 ms` polling timeout. Compute `remainingBudgetMs` before invoking `SchedulingTurnRouterService` / `LangGraphExecutionService`.
2. **No Duplicate Extraction on Classifier Failure (Option A):** When `SchedulingRoutingClassifierService.classifyTurn()` fails (`EXTRACTION_TIMEOUT` / `EXTRACTION_SCHEMA_VALIDATION_FAILED`) and falls back to `ACTIVE_WORKFLOW`, attach `extractionFailure: { code, message }` to `SchedulingRoutingClassificationResult` and pass it into `turnInput` so `extractIntentNode()` does **not** invoke `this.extractor.extract()` a second time for the same turn.
3. **Preserve Active Clarification on Transient Extraction Timeout (Option C):** In `SchedulingClarificationGraph.extractIntentNode()`, when `state.phase === 'NEEDS_CLARIFICATION'` and extraction fails with `EXTRACTION_TIMEOUT` (or `preExtractedFailure` indicates timeout), return a safe clarification retry message in `NEEDS_CLARIFICATION` (preserving `validatedState` and `untrustedExtraction`) rather than transitioning the checkpoint to `TERMINAL_FAILED`.

---

## 13. Mermaid Sequence Diagram (Recommended Design)

```mermaid
sequenceDiagram
    autonumber
    participant UI as React ChatWorkspace
    participant API as AiTurnDispatcher / RAGTurnPipelineAdapter
    participant Cont as ContinuityService (PG Checkpointer)
    participant Cls as SchedulingRoutingClassifier
    participant Ext as SchedulingIntentExtractor (Ollama)
    participant Graph as SchedulingClarificationGraph

    UI->>API: POST /turns (active conv, turnDeadline = now + 30s)
    API->>Cont: inspectActiveWorkflow(conversationId)
    Cont-->>API: { hasActiveWorkflow: true, activePhase: "NEEDS_CLARIFICATION" }
    API->>Cls: classifyTurn(message, remainingBudget, signal)
    alt AWAITING_CONFIRMATION pure phrase
        Cls-->>API: SCHEDULING (deterministic, 0ms)
    else Needs extraction
        Cls->>Ext: extract(message, signal with remainingBudget)
        alt Extraction succeeds
            Ext-->>Cls: extractionOutcome
            Cls-->>API: SCHEDULING + preExtractedOutcome
        else Informational question
            Cls-->>API: NON_SCHEDULING -> RAGOrchestratorService
        else Extraction fails/times out in active workflow
            Ext-->>Cls: EXTRACTION_TIMEOUT
            Cls-->>API: SCHEDULING (ACTIVE_WORKFLOW) + extractionFailure
        end
    end
    API->>Cont: continueOrStartWorkflow(preExtractedOutcome | extractionFailure, remainingBudget)
    Cont->>Graph: invoke(state, turnInput)
    Note over Graph: Never calls Ext a second time!<br/>On extractionFailure in NEEDS_CLARIFICATION,<br/>preserves phase=NEEDS_CLARIFICATION with safe retry prompt.
    Graph-->>Cont: Updated SchedulingAgentState
    Cont-->>API: Persist PG checkpoint + return response (< 30s)
    API-->>UI: Turn COMPLETED (within 35s polling window)
```

---

## 14. Granular Implementation Scope

1. **Task 1 (Option A + C):** Propagate `extractionFailure` from `SchedulingRoutingClassifierService` -> `RAGTurnPipelineAdapter` -> `SchedulingTurnRouterService` -> `SchedulingClarificationGraph.extractIntentNode()`, preventing a second `extract()` call and preserving `NEEDS_CLARIFICATION` on transient `EXTRACTION_TIMEOUT`.
2. **Task 2 (Option D):** Add a shared per-turn `30,000 ms` deadline (`AbortSignal` / `remainingBudgetMs`) across classifier and `LangGraphExecutionService`.
3. **Task 3 (Tests):** Add unit/integration tests for all 3 coverage gaps in Section 10.

---

## 15. Acceptance Criteria for Remediation

- Zero duplicate `SchedulingIntentExtractorService.extract()` calls on a single turn (verified in unit/integration tests and live logs).
- `classifyTurn()` `EXTRACTION_TIMEOUT` during `NEEDS_CLARIFICATION` does not trigger a second 20s LLM call and does not transition the checkpoint to `TERMINAL_FAILED`.
- Combined turn execution finishes within the `30,000 ms` backend budget (`< 35,000 ms` frontend polling window).
- Informational RAG interruptions, `AWAITING_CONFIRMATION` guardrails, tenant isolation, and zero-mutation guarantees remain intact.

---

## 16. Risks and Unresolved Questions

- **Hardware throughput (`qwen3:4b` on RTX 3060 Ti):** Even with single-extraction ownership, a cold or pressured `qwen3:4b` call can approach `20s`. Keeping `remainingBudgetMs` at `30s` ensures predictable containment rather than silent 40s overruns.
- **Historical `ac0e1953-4fb6-4632-98c5-8963e3464fd5` conversation:** Left untouched in `phase='FAILED'` per audit constraints.
