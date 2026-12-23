# DEMO-04.2.1-R5.3.0 — Active Workflow Continuation & Interruption Routing: Architecture Audit

**Date:** 2026-12-22
**Task:** `DEMO-04.2.1-R5.3.0 — Active Workflow Continuation & Interruption Routing: Architecture Audit`
**Mode:** Read-only architecture audit and remediation design (zero code, test, configuration, or database changes)
**Explicit Decision:** **`READY FOR IMPLEMENTATION`**

---

## 1. Explicit Decision

**`READY FOR IMPLEMENTATION`** — The root cause of the active-workflow informational-interruption defect is conclusively isolated to `SchedulingRoutingClassifierService` (`mapExtractionToRouting()` and its `catch` fallback), and LangGraph checkpoint preservation during RAG turns is already guaranteed by `RAGTurnPipelineAdapter` and `RAGOrchestratorService` isolation.

---

## 2. Scope and Methodology

Inspected actual repository source and tests (`[Direct source inspection]`):

- `apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts`
- `apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts`
- `apps/api/src/ai/agent/services/scheduling-turn-router.service.ts`
- `apps/api/src/ai/agent/services/scheduling-conversation-continuity.service.ts`
- `apps/api/src/ai/agent/__tests__/r2-4-multiturn-continuity-routing.integration.spec.ts`
- `apps/api/src/ai/agent/__tests__/r2-2-nl-intent-routing.spec.ts`
- `docs/demo/DEMO-04-2-1-R4-1-browser-integrated-regression-report.md` (`[Runtime verification]`)

---

## 3. Repository Components and Responsibilities

- **`RAGTurnPipelineAdapter.executeTurn()` (`rag-turn-pipeline.adapter.ts:44-240`):** Single turn-routing orchestrator. Dispatches `STRUCTURED_ACTION` first (`L51-71`), then calls `schedulingTurnRouter.inspectActiveWorkflow()` (`L78`), then `schedulingRoutingClassifier.classifyTurn()` (`L108`), and routes `SCHEDULING` → `schedulingTurnRouter.executeSchedulingTurn()`, `AMBIGUOUS` → clarification text, or `NON_SCHEDULING` → `ragOrchestrator.execute()`.
- **`SchedulingConversationContinuityService.inspectActiveWorkflow()` (`scheduling-conversation-continuity.service.ts:125-205`):** Read-only inspection of LangGraph checkpoint via `executionPort.getState()`, `recoveryPolicy.assess()`, conversation ownership, RBAC, and `lastActorId === trustedContext.actorId`. Returns `{ hasActiveWorkflow, activePhase }`.
- **`SchedulingRoutingClassifierService.classifyTurn()` / `mapExtractionToRouting()` (`scheduling-routing-classifier.service.ts:68-375`):** Classifies NL turns into `SCHEDULING`, `NON_SCHEDULING`, `AMBIGUOUS`, or `UNKNOWN`.

---

## 4. Complete Natural-Language Execution Trace

```text
User Turn → ExecuteConversationTurnUseCase → RAGTurnPipelineAdapter.executeTurn()
  ├─ [1] userMessageMetadata.schedulingAction present? → SchedulingTurnRouterService.executeSchedulingTurn() (STRUCTURED_ACTION)
  ├─ [2] SchedulingTurnRouterService.inspectActiveWorkflow()
  │       └─ SchedulingConversationContinuityService.inspectActiveWorkflow() [read-only checkpoint lookup]
  │          → { hasActiveWorkflow, activePhase }
  ├─ [3] SchedulingRoutingClassifierService.classifyTurn({ currentMessage, hasActiveWorkflow, activePhase, ... })
  │       ├─ errorCode? → return FAILED (ROUTING_CLASSIFICATION_FAILED)
  │       ├─ SCHEDULING → SchedulingTurnRouterService.executeSchedulingTurn() → LangGraph + PostgresCheckpointer (writes checkpoint)
  │       ├─ AMBIGUOUS  → return clarification prompt (no checkpoint write, no mutation)
  │       └─ NON_SCHEDULING → RAGOrchestratorService.execute() (AI-08 RAG, zero checkpoint reads/writes)
```

---

## 5. Active Workflow Inspection and Routing Analysis

`[Direct source inspection]`:

- `inspectActiveWorkflow()` (`L194-203`) marks `hasActiveWorkflow = true` for `ACTIVE_CONTINUABLE` or `INTERRUPTED_RESUMABLE` checkpoints and exposes `activePhase` (`NEEDS_CLARIFICATION`, `AWAITING_CONFIRMATION`, `AWAITING_CANDIDATE_SELECTION`, `AWAITING_SLOT_SELECTION`, `INTERRUPTED`, `COMPLETED`).
- In `SchedulingRoutingClassifierService`:
  - **Line 84-103 (`classifyTurn`):** Only checks `confirmationRecognizer.recognize()` when `activePhase === 'AWAITING_CONFIRMATION'`.
  - **Line 140-156 (`catch` block):** Routes to `ACTIVE_WORKFLOW` when `ACTIVE_FOLLOWUP_PHASES.has(activePhase)` and `!CLINICAL_INFO_QUESTION_PATTERN.test(normalizedInput)` — **omits `INFORMATIONAL_POLICY_OR_PREP_PATTERN`**.
  - **Line 192-238 (`mapExtractionToRouting`):** When `hasActiveWorkflow === true`:
    1. `if (intent !== 'UNKNOWN')` (`L194`) unconditionally returns `SCHEDULING`.
    2. `if (hasClinicalInfoSignal && !hasSchedulingSignal)` (`L207`) returns `NON_SCHEDULING` **only if `hasSchedulingSignal === false`**.
    3. Otherwise `ACTIVE_FOLLOWUP_PHASES.has(activePhase)` (`L220-238`) returns `SCHEDULING` (`source: 'ACTIVE_WORKFLOW'`).

---

## 6. Root Cause of the Informational-Interruption Defect

`[Direct source inspection]` + `[Runtime verification]` (`R4.1` Conversation 2, Turn `e978c3cd-37bb-4bf7-bdfc-b43e3dc34e32`):

1. When `hasActiveWorkflow === true` (`NEEDS_CLARIFICATION`), `"¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?"` matched `INFORMATIONAL_POLICY_OR_PREP_PATTERN` (`"diferencia entre"`), so `hasClinicalInfoSignal === true`.
2. However, `qwen3:4b` extracted an incidental entity (e.g., `serviceType: "kinesiología"`), making `hasSchedulingSignal === true`, so `L207` (`hasClinicalInfoSignal && !hasSchedulingSignal`) evaluated to `false` and `L228` routed it to `source: 'ACTIVE_WORKFLOW'`.
3. Additionally, in `mapExtractionToRouting()` (`L194`), `hasActiveWorkflow` does not apply `isDeterministicInformationalFallback(normalized)` before trusting `intent !== 'UNKNOWN'`, and in `catch` (`L145`) it checks only `CLINICAL_INFO_QUESTION_PATTERN` instead of `isDeterministicInformationalFallback(normalizedInput)`.

---

## 7. Routing Decision Matrix

| Category / Input                                                                                                           | Workflow Phase                                                                                  | Expected Route                                                                                                                    | Checkpoint Effect       |
| -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| **A. Informational interruption** (`"¿Cuál es la diferencia entre..."`, `"¿Con cuánta anticipación debo cancelar..."`)     | `NEEDS_CLARIFICATION`, `AWAITING_SLOT_SELECTION`, `AWAITING_CANDIDATE_SELECTION`, `INTERRUPTED` | `NON_SCHEDULING` → `RAGOrchestratorService`                                                                                       | **Preserved untouched** |
| **A2. Policy-like text during confirmation**                                                                               | `AWAITING_CONFIRMATION`                                                                         | `SCHEDULING` (`ACTIVE_WORKFLOW`, existing R1.1 safety boundary) unless clear clinical question (`CLINICAL_INFO_QUESTION_PATTERN`) | **Preserved / guarded** |
| **B. Genuine scheduling continuation** (`"Es para María José González"`, `"Prefiero el lunes"`, `"El martes a las 10:00"`) | `NEEDS_CLARIFICATION` / `AWAITING_SLOT_SELECTION`                                               | `SCHEDULING` (`INTENT_EXTRACTOR` or `ACTIVE_WORKFLOW`)                                                                            | **Resumed & updated**   |
| **C. Explicit confirmation / rejection** (`CONFIRM_OPERATION`, `REJECT_OPERATION`, `"Sí, confirmo..."`)                    | `AWAITING_CONFIRMATION`                                                                         | `SCHEDULING` (`STRUCTURED_ACTION` or `ACTIVE_WORKFLOW`)                                                                           | **Bound to operation**  |
| **D. New scheduling intent** (`"Quiero agendar una evaluación de kinesiología."`)                                          | None or active                                                                                  | `SCHEDULING` (`INTENT_EXTRACTOR`)                                                                                                 | **Started / updated**   |
| **E. Ambiguous intent** (`"¿Puedo cambiar mi cita?"`)                                                                      | None                                                                                            | `AMBIGUOUS` (`needsClarification: true`, fail-closed)                                                                             | **No mutation**         |

---

## 8. Checkpoint Continuity and Persistence Analysis

`[Direct source inspection]`:

- **Conversation messages** (`ai_conversation_messages`), **turns** (`ai_conversation_turns`), **LangGraph checkpoints** (`ai_langgraph_checkpoints`, keyed by `threadId = conversationId`), and **booking operations** (`ai_scheduling_booking_operations`) are strictly separated.
- `RAGOrchestratorService.execute()` (`rag-turn-pipeline.adapter.ts:207-240`) receives only `query`, `authContext`, and `canonicalHistory` (omitting `conversationId` and never touching `PostgresLangGraphCheckpointerAdapter`).
- Therefore, routing an informational turn to RAG **guarantees by code** that the existing LangGraph checkpoint, `validatedState`, and pending operation metadata remain untouched for the next scheduling turn.

---

## 9. Structured Action and Security Analysis

`[Direct source inspection]`:

- `STRUCTURED_ACTION` (`L51-71`) executes before `inspectActiveWorkflow()` and `classifyTurn()`, preserving `CONFIRM_OPERATION`, `REJECT_OPERATION`, `SELECT_CANDIDATE`, and `SELECT_SLOT` precedence.
- `TrustedExecutionContextService` enforces tenant isolation, actor ownership, and RBAC on every checkpoint read/write; checkpoints never grant authorization.
- `R5.1` (`!hasActiveWorkflow` policy precedence) and `R5.2` (`isPlausibleNameMention` + `resolveEntitiesNode`) remain completely intact.

---

## 10. RAG Integration Analysis

`[Direct source inspection]`:

- Informational interruptions use the exact same `RAGOrchestratorService.execute()` path as ordinary RAG turns (`searchMode`, `topK`, citations, `PrivacyGuard`, abstention), requiring zero changes to RAG retrieval or generation.

---

## 11. Test Coverage Matrix and Missing Cases

| Scenario                                                                                                                       | Existing Coverage                                                         | Gap Identified                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Informational without active workflow                                                                                       | `r2-2-nl-intent-routing.spec.ts` (`[Executed test]`)                      | Covered                                                                                                                                                                                                       |
| 2–3. Informational with active workflow + incidental `serviceType` entity                                                      | `r2-4-multiturn-continuity-routing` (`L531` mocks `ABSENT` entities only) | **Missing:** `hasSchedulingSignal = true` (`serviceType` extracted) or `CANCEL_APPOINTMENT` misclassification during `NEEDS_CLARIFICATION`, plus extraction timeout on `INFORMATIONAL_POLICY_OR_PREP_PATTERN` |
| 4–8. Continuation, `CONFIRM`, `REJECT`, `SELECT_CANDIDATE`, `SELECT_SLOT`                                                      | `r2-4`, `r1-2` (`[Executed test]`)                                        | Covered                                                                                                                                                                                                       |
| 9. Ambiguous mutation (`"¿Puedo cambiar mi cita?"`)                                                                            | `r2-2`, `r2-4` (`[Executed test]`)                                        | Covered                                                                                                                                                                                                       |
| 10–13. RAG turn → scheduling continuation, repeated interruptions, checkpoint preservation, RAG failure during active workflow | `r2-4` (`L531`) covers single interruption                                | **Missing:** explicit repeated interruptions + RAG failure preserving checkpoint                                                                                                                              |
| 14. Tenant/actor isolation across checkpoints                                                                                  | `r2-4` (`L726`) (`[Executed test]`)                                       | Covered                                                                                                                                                                                                       |

---

## 12. Proposed Minimal Remediation Architecture

Confine the fix exclusively to `SchedulingRoutingClassifierService` (`scheduling-routing-classifier.service.ts`):

1. Add a helper `shouldRouteInformationalDuringActiveWorkflow(normalized, activePhase)`:
   - Returns `true` when `activePhase !== 'AWAITING_CONFIRMATION'` AND `this.isDeterministicInformationalFallback(normalized)` is `true`.
   - (When `activePhase === 'AWAITING_CONFIRMATION'`, preserve existing `R1.1` protection so only `CLINICAL_INFO_QUESTION_PATTERN` without scheduling keywords bypasses, keeping `r2-2` `L465-486` green.)
2. Call `shouldRouteInformationalDuringActiveWorkflow()` **both**:
   - Inside `mapExtractionToRouting()` (`if (input.hasActiveWorkflow)`) **before** `if (intent !== 'UNKNOWN')` and `hasSchedulingSignal` checks, so incidental `serviceType` or misclassified `CANCEL_APPOINTMENT` cannot hijack `"¿Cuál es la diferencia..."` during `NEEDS_CLARIFICATION`.
   - Inside the `catch` fallback (`L140-156`) so extraction timeouts on `INFORMATIONAL_POLICY_OR_PREP_PATTERN` during `NEEDS_CLARIFICATION` also route cleanly to `NON_SCHEDULING`.

---

## 13. Proposed Granular `R5.3` Implementation Milestones

- **`R5.3.1` — Active-Workflow Interruption Routing Implementation & Tests:** Update `SchedulingRoutingClassifierService` (`shouldRouteInformationalDuringActiveWorkflow`), add regression tests in `r2-4-multiturn-continuity-routing.integration.spec.ts` & `r2-2-nl-intent-routing.spec.ts` (incidental `serviceType`, extraction timeout during `NEEDS_CLARIFICATION`, `AWAITING_CONFIRMATION` preservation, repeated RAG interruptions + scheduling resume, RAG failure preserving checkpoint).
- **`R5.3.2` — Independent Verification:** Verify `R5.3.1` diffs, test suites, `tsc`, and `lint api`.

---

## 14. Risks, Assumptions, and Unresolved Questions

- **Risk:** If a user answers a `reason` clarification with a clinical question rather than a symptom phrase, `shouldRouteInformationalDuringActiveWorkflow` routes to RAG while preserving the checkpoint; subsequent turns can still provide the reason.
- **Unresolved until `R5.6`:** End-to-end live browser verification with `qwen3:4b` after `R5.3.1` and `R5.4`.

---

## 15. Explicit Recommendation for `R5.3.1`

**`READY FOR IMPLEMENTATION`** — Proceed to `R5.3.1` with the minimal `SchedulingRoutingClassifierService` change defined in Section 12.
