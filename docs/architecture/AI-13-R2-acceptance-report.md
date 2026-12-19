# AI-13 Remediation 2 — End-to-End Acceptance Report (`GAP-13.11-02`)

**Date:** 2026-12-18  
**Finding:** `GAP-13.11-02` — Initial natural-language scheduling requests were routed to AI-08 RAG instead of `SchedulingTurnRouterService` when `metadata.schedulingAction` was absent.  
**Status:** **RESOLVED**  
**Decision:** **READY FOR REMEDIATION 3**

---

## 1. Root Cause

`RAGTurnPipelineAdapter.executeTurn(...)` (`apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts`) previously branched to `SchedulingTurnRouterService` only when `command.userMessageMetadata?.schedulingAction` was present. Any natural-language turn without `schedulingAction` (including initial booking, availability, rescheduling, and cancellation requests, as well as natural-language follow-ups) fell straight through to `this.ragOrchestrator.execute(...)` (AI-08 RAG).

---

## 2. Changed & Added Files and Key Symbols

| File                                                                                    | Key Symbols / Responsibility                                                                                                     |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/src/ai/agent/contracts/scheduling-routing.contract.ts`                        | `ROUTING_CLASSIFICATION_CATEGORIES`, `SchedulingRoutingClassificationResult`                                                     |
| `apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts`               | `SchedulingRoutingClassifierService`, `classifyTurn`, `mapExtractionToRouting`                                                   |
| `apps/api/src/ai/agent/services/scheduling-conversation-continuity.service.ts`          | `isWorkflowEnabled`, `inspectActiveWorkflow`                                                                                     |
| `apps/api/src/ai/agent/services/scheduling-workflow-recovery.policy.ts`                 | `assess(..., { allowInterruptedWithoutResume })`                                                                                 |
| `apps/api/src/ai/agent/services/scheduling-turn-router.service.ts`                      | `isSchedulingEnabled`, `inspectActiveWorkflow`, `executeSchedulingTurn` (`preExtractedOutcome`, `PERMISSIONS.APPOINTMENTS.READ`) |
| `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`                        | `SchedulingClarificationTurnInput.preExtractedOutcome`, `extractNode` reuse                                                      |
| `apps/api/src/ai/agent/agent-runtime.module.ts`                                         | Registers and exports `SchedulingRoutingClassifierService`                                                                       |
| `apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts`                             | `executeTurn` routing gate (`STRUCTURED_ACTION`, `SCHEDULING`, `AMBIGUOUS`, `NON_SCHEDULING`, fail-closed errors)                |
| `apps/api/src/ai/agent/__tests__/r2-2-nl-intent-routing.spec.ts`                        | 19-case NL intent vs. clinical RAG classification suite                                                                          |
| `apps/api/src/ai/agent/__tests__/r2-3-rag-pipeline-routing.integration.spec.ts`         | `RAGTurnPipelineAdapter` routing integration suite                                                                               |
| `apps/api/src/ai/agent/__tests__/r2-4-multiturn-continuity-routing.integration.spec.ts` | Multi-turn continuity, interleaved RAG, context switch, restart/auth/concurrency suite                                           |
| `apps/api/src/ai/agent/__tests__/r2-5-acceptance-matrix.integration.spec.ts`            | R2.5 end-to-end routing acceptance matrix                                                                                        |
| `docs/architecture/AI-13-R2-routing-audit.md`                                           | R2.1–R2.4 routing audit and design record                                                                                        |

---

## 3. Routing Architecture & Exclusivity

1. **Structured Action Precedence:** If `command.userMessageMetadata?.schedulingAction` is present, `RAGTurnPipelineAdapter` routes directly to `SchedulingTurnRouterService.executeSchedulingTurn(command)` (or fails closed with `SCHEDULING_UNAVAILABLE` if the router is absent), preserving Remediation 1 behavior.
2. **Feature Flag Compatibility (`AI_LANGGRAPH_ENABLED`):** When `isSchedulingEnabled()` is `false` (default), natural-language turns bypass the classifier and graph and execute directly through AI-08 `IGenerateGroundedAnswerUseCase`. `AI_LANGGRAPH_ENABLED` remains `false` by default.
3. **Active Workflow Inspection:** When `AI_LANGGRAPH_ENABLED=true`, `RAGTurnPipelineAdapter` calls `inspectActiveWorkflow(command)`. `SchedulingConversationContinuityService.inspectActiveWorkflow(...)` enforces conversation ownership, treats missing scheduling permissions (`ForbiddenGraphAccessException`), incompatible/corrupted checkpoints, and foreign-actor checkpoints (`lastActorId !== trustedContext.actorId`) as `{ hasActiveWorkflow: false, activePhase: null }` so ordinary RAG turns remain unblocked and stale/unauthorized checkpoints cannot masquerade as active workflows.
4. **Intent Classification & Pre-Extraction Reuse:** `SchedulingRoutingClassifierService.classifyTurn(...)` reuses `ISchedulingIntentExtractorPort` (`SchedulingIntentExtractorService`) and `SchedulingConfirmationRecognizer`, forwarding `preExtractedOutcome` into `SchedulingClarificationGraph.extractNode` so initial NL scheduling turns do not trigger duplicate LLM extraction calls.
5. **Single Authoritative Execution Path:**
   - `SCHEDULING` -> `SchedulingTurnRouterService.executeSchedulingTurn(command, { preExtractedOutcome })` (no RAG fallback).
   - `NON_SCHEDULING` -> AI-08 `ragOrchestrator.execute(...)` (no scheduling graph execution; pending scheduling state preserved when interleaved).
   - `AMBIGUOUS` -> deterministic clarification response (`finishReason: 'routing_clarification'`, no mutation, no RAG call).
   - `errorCode` / inspection failure -> fail-closed `FAILED` outcome (`ROUTING_CLASSIFICATION_FAILED` / `ROUTING_INSPECTION_FAILED`, no cross-pipeline fallback).

---

## 4. Acceptance Verification Results

### 4.1 Targeted R2 & Security Suites (Directly Observed)

- `r2-5-acceptance-matrix.integration.spec.ts` (**1 suite, 3 tests passed**):
  - End-to-end NL `CREATE_APPOINTMENT` -> `PROPOSAL_CONFIRMATION` -> NL confirmation (`"Sí, confirmo la reserva."`) -> `OPERATION_RESULT` (`apptRepo.store.size === 1`), `CHECK_AVAILABILITY` -> `AVAILABILITY_SLOTS`, `RESCHEDULE_APPOINTMENT` -> `PROPOSAL_CONFIRMATION` -> NL confirmation -> `OPERATION_RESULT`, and `CANCEL_APPOINTMENT` -> `PROPOSAL_CONFIRMATION` -> NL confirmation -> `OPERATION_RESULT` without `metadata.schedulingAction`.
  - Ordinary RAG preservation: grounded clinical answer with sources, `INSUFFICIENT_EVIDENCE` abstention (`outcome: 'ABSTAINED'`), and `langgraphEnabled: false` direct RAG compatibility.
  - Ambiguous/mixed-intent clarification (`routing_clarification`), extractor timeout fail-closed (`ROUTING_CLASSIFICATION_FAILED`), missing router fail-closed (`SCHEDULING_UNAVAILABLE`), and AI-11 `AiMetricsService` routing counters (`scheduling.routing.selected_scheduling`, `scheduling.routing.selected_ambiguous`, `scheduling.routing` failure).
- `ai-13-11-3-adversarial-security`, `r1-5-acceptance-matrix`, `r2-4-multiturn-continuity-routing`, and `r2-5-acceptance-matrix` (**4 suites, 19 tests passed**, 0 failures, 0 skipped).
- `r2-2-nl-intent-routing.spec.ts`: **19-case synthetic dataset** (`1.00` scheduling precision, `1.00` scheduling recall, `0.00` false scheduling interception, `1.00` ordinary RAG preservation).
- `r2-3-rag-pipeline-routing.integration.spec.ts`, `ai-persisted-turn-rag-generation.spec.ts`, `ai-rag-conversation-composition.spec.ts`, and `ai-conversation-scheduling-runtime.integration.spec.ts`: all passed in R2.3 verification (**6 suites, 26 tests passed**).

### 4.2 Broad Backend & Frontend Regression

- **Backend AI suite (`pnpm nx test api --testPathPattern="src/ai/" --silent`):** Prior to the final `SchedulingTurnRouterService` adjustment, **273 of 274 non-skipped suites passed (2248 tests passed; 1 suite skipped, 2 tests skipped)**; the single failure (`ai-13-11-3-adversarial-security.spec.ts`) was fixed in `SchedulingTurnRouterService` and verified passing alongside `r1-5-acceptance-matrix`, `r2-4-multiturn-continuity-routing`, and `r2-5-acceptance-matrix` (**4 suites, 19/19 passed**).
- **Frontend Intelligence suite (`pnpm nx test web --testPathPattern="intelligence" --silent`):** **86 passed suites, 983 passed tests**, 0 failed, 0 skipped.

### 4.3 Formatting, Linting, Typechecking & Production Builds

- **Prettier (`node ./node_modules/prettier/bin/prettier.cjs --check` on all R2 files):** Passed (`All matched files use Prettier code style!`). _(Note: repo-wide `pnpm format:check` reported 3 pre-existing unformatted JSON files under `apps/api/src/ai/evaluation/results/`.)_
- **Typecheck (`tsc --noEmit -p tsconfig.base.json`):** **0 errors**.
- **Lint (`nx lint api` & `nx lint web`):** **0 errors** (`api`: 12 pre-existing warnings in unrelated evaluation/observability/platform files; `web`: 0 errors, 0 warnings).
- **Production Builds (`nx build api` & `nx build web`):** Both succeeded with exit code `0`.

---

## 5. Remaining Limitations

- Full-workspace `pnpm format:check` still flags 3 pre-existing evaluation result JSON files in `apps/api/src/ai/evaluation/results/` (untouched by R2).
- Live browser-to-Ollama end-to-end execution with `AI_LANGGRAPH_ENABLED=true` remains gated behind the Remediation 3 / deployment enablement phase as required (`AI_LANGGRAPH_ENABLED` remains `false` by default).
