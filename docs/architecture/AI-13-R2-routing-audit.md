# AI-13 R2.1 — Routing Architecture and Intent Decision Audit (`GAP-13.11-02`)

**Status:** Audit & Design Only (No production behavior changes)  
**Target Finding:** `GAP-13.11-02` — Natural-language scheduling requests without `metadata.schedulingAction` bypass `SchedulingTurnRouterService` and fall through to the AI-08 RAG pipeline.

---

## 1. Root Cause of `GAP-13.11-02`

1. **`RAGTurnPipelineAdapter.executeTurn()` (`apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts`, lines 37–60):**
   - Checks only `command.userMessageMetadata?.['schedulingAction'] !== undefined`.
   - Any natural-language message without `metadata.schedulingAction`—whether an initial scheduling request (`"Quiero reservar una sesión para mañana."`), a follow-up clarification (`"Mañana a las diez."`), or a natural-language confirmation (`"Sí, confirmo la reserva"`)—bypasses `SchedulingTurnRouterService` and executes `this.ragOrchestrator.execute(...)` (AI-08 RAG).
2. **`SchedulingTurnRouterService.executeSchedulingTurn()` (`apps/api/src/ai/agent/services/scheduling-turn-router.service.ts`, lines 46–70):**
   - Validates `command.userMessageMetadata?.['schedulingAction']` with `schedulingTurnActionMetadataSchema.safeParse(...)` and immediately returns `errorCode: 'INVALID_SCHEDULING_ACTION'` when `schedulingAction` is `undefined`.
   - It does not yet accept natural-language scheduling turns (`schedulingAction === undefined`).

---

## 2. Current Chat Execution-Path Diagram

```mermaid
flowchart TD
  HTTP["POST /api/v1/ai/conversations/:id/turns<br/>AiConversationController.reserveTurn"] --> Reserve["ReserveConversationTurnUseCase<br/>(persists user AiMessage + metadata)"]
  Reserve --> ExecUC["ExecuteConversationTurnUseCase.execute()<br/>(loads canonical history, calls IRAGTurnPipelinePort)"]
  ExecUC --> Adapter["RAGTurnPipelineAdapter.executeTurn(command)"]
  Adapter -->|"metadata.schedulingAction !== undefined"| Router["SchedulingTurnRouterService.executeSchedulingTurn(command)"]
  Adapter -->|"metadata.schedulingAction === undefined<br/>(GAP-13.11-02: ALL NL turns fall here)"| RAG["IGenerateGroundedAnswerUseCase<br/>(AI-08 RAG Pipeline)"]
  Router --> Continuity["SchedulingConversationContinuityService.continueOrStartWorkflow"]
  Continuity --> Graph["SchedulingClarificationGraph<br/>(LangGraph + Checkpointer)"]
  Graph --> Router
  Router -->|"RAGTurnExecutionResult + metadata.schedulingInteraction"| ExecUC
  RAG -->|"RAGTurnExecutionResult + citations"| ExecUC
  ExecUC --> Persist["Canonical Assistant AiMessage Persistence & SSE/Polling Delivery"]
```

- **Canonical Persistence Ownership:** `ReserveConversationTurnUseCase` and `ExecuteConversationTurnUseCase` own `AiConversation`, `AiTurn`, and `AiMessage` persistence. `RAGTurnPipelineAdapter` and `SchedulingTurnRouterService` return `RAGTurnExecutionResult` without writing directly to conversation/message tables.
- **Feature Flag:** `aiConfig.langgraphEnabled` (`AI_LANGGRAPH_ENABLED`, default `false` in `apps/api/src/ai/config/ai.config.ts`) gates `LangGraphExecutionService.isEnabled()`.

---

## 3. Existing Intent Classification Capability Assessment

Inspected `apps/api/src/ai/agent/contracts/scheduling-intent.taxonomy.ts`, `apps/api/src/ai/agent/contracts/scheduling-extraction.contract.ts`, and `apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts`:

- **Supported Intents (`SCHEDULING_INTENTS`):**
  - `CHECK_AVAILABILITY` (`isMutating: false`)
  - `CREATE_APPOINTMENT` (`isMutating: true`)
  - `RESCHEDULE_APPOINTMENT` (`isMutating: true`)
  - `CANCEL_APPOINTMENT` (`isMutating: true`)
  - `UNKNOWN` (`isMutating: false` — out of scope / unclear)
- **Uncertainty Representation (`ExtractedIntentClassification`):**
  - `{ intent: SchedulingIntent, isClear: boolean, ambiguityReason: string | null }` (no numeric confidence float; uses `isClear` + `ambiguityReason` + `metadata.status` in `['COMPLETE', 'INCOMPLETE', 'AMBIGUOUS', 'UNSUPPORTED', 'FAILED']`).
- **Provider Reuse:**
  - `SchedulingIntentExtractorService` (`ISchedulingIntentExtractorPort`) already uses `IChatToolLLMProviderPort` (Ollama/Qwen3) with strict Zod + trust-boundary validation and bounded retry (`MAX_EXTRACTION_ATTEMPTS = 2`).
- **Avoid Duplicate LLM Calls:**
  - Currently `SchedulingClarificationGraph.extractNode` invokes `this.extractor.extract(...)` inside the graph.
  - When `RAGTurnPipelineAdapter` invokes `SchedulingIntentExtractorService` (or a thin routing classifier reusing it) for an initial NL turn, the resulting `SchedulingExtractionOutcome` **must be forwarded into `SchedulingClarificationGraph` via `turnInput`** so `extractNode` reuses the already-computed extraction instead of calling the LLM a second time on the same turn.

---

## 4. Active Scheduling Workflow Detection Assessment

Inspected `apps/api/src/ai/agent/services/scheduling-conversation-continuity.service.ts` and `scheduling-workflow-recovery.policy.ts`:

- **Thread Mapping:** `resolveThreadId(conversationId)` maps canonical `conversationId` 1:1 to LangGraph `threadId`.
- **Active State Inspection:** `executionPort.getState({ graphId: SCHEDULING_CLARIFICATION_GRAPH_ID, threadId })` + `SchedulingWorkflowRecoveryPolicy.classifyCheckpoint()` determines the exact checkpoint state:
  - `NO_CHECKPOINT` -> no active scheduling workflow.
  - `ACTIVE_CONTINUABLE` / `INTERRUPTED_RESUMABLE` -> **active scheduling workflow** (`phase` in `GATHERING_INFO`, `NEEDS_CLARIFICATION`, `READY_FOR_ACTION`, `AWAITING_CONFIRMATION`, or `CHECK_AVAILABILITY` with `availabilityResult !== null`).
  - `TERMINAL_COMPLETED` / `TERMINAL_FAILED` / `INCOMPLETE_CRASHED` -> **no active continuable workflow** (treated as inactive for routing; next scheduling request starts fresh).
- **Rule:** Never infer an active scheduling workflow from `conversationId` or historical messages alone; always verify live checkpoint status (`ACTIVE_CONTINUABLE` or `INTERRUPTED_RESUMABLE`) under tenant-scoped authorization.

---

## 5. Routing Decision Policy & Precedence

### 5.1 Precedence Order (Strict)

1. **Valid Structured Scheduling Action (`metadata.schedulingAction` valid):** Route directly to `SchedulingTurnRouterService` (R1).
2. **Invalid Structured Scheduling Action (`metadata.schedulingAction` present but fails `schedulingTurnActionMetadataSchema`):** Fail closed with `INVALID_SCHEDULING_ACTION`; **never** fall back to NL scheduling or RAG.
3. **Feature Flag Disabled (`!langgraphEnabled` / scheduling router unavailable):** Route all NL turns to AI-08 RAG (preserving existing behavior).
4. **Active Scheduling Workflow (`ACTIVE_CONTINUABLE` / `INTERRUPTED_RESUMABLE`):**
   - If the turn is a confirmation/rejection utterance (R1.3 `SchedulingConfirmationRecognizer`) or a scheduling follow-up/correction (`intent !== 'UNKNOWN'` or provides scheduling entities/clarification answers in `AWAITING_CONFIRMATION`/`NEEDS_CLARIFICATION`) -> **Continue active workflow** via `SchedulingTurnRouterService`.
   - If the turn is clearly an **unrelated clinical/informational question** (e.g., `"¿Qué ejercicios ayudan con el dolor de espalda?"` / `"También quiero saber qué ejercicios puedo hacer."` -> `intent === 'UNKNOWN'` with clinical/informational query and no scheduling entities) -> **Route to AI-08 RAG without resetting or mutating the paused scheduling checkpoint** (so the user can still return to the pending appointment afterward).
5. **New Natural-Language Scheduling Request (No active workflow):**
   - Extract via `ISchedulingIntentExtractorPort` (`SchedulingIntentExtractorService`).
   - If `intent` in `['CREATE_APPOINTMENT', 'CHECK_AVAILABILITY', 'RESCHEDULE_APPOINTMENT', 'CANCEL_APPOINTMENT']` and `isClear` (or clear scheduling request) -> **Route to `SchedulingTurnRouterService`** (forwarding `preExtractedOutcome` so `extractNode` does not re-invoke the LLM).
6. **Ordinary Clinical / Informational Question (`intent === 'UNKNOWN'` without active workflow):**
   - **Route to AI-08 RAG** (`this.ragOrchestrator.execute(...)`).
7. **Ambiguous Message:**
   - If `isClear === false` with `intent === 'UNKNOWN'` and no active workflow -> preserve safe RAG / abstention or clarification without guessing a mutating intent.
   - If inside an active `NEEDS_CLARIFICATION` / `AWAITING_CONFIRMATION` workflow -> route to `SchedulingTurnRouterService` so the graph asks for clarification safely.

### 5.2 Routing Decision Table (Representative Examples)

| User Message                                         | Without Active Workflow                                                                 | With Active Scheduling Workflow (`NEEDS_CLARIFICATION` / `AWAITING_CONFIRMATION`)        |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `"Quiero reservar una sesión para mañana."`          | **Scheduling (`CREATE_APPOINTMENT`)**                                                   | **Scheduling** (continues/updates active booking or switches intent)                     |
| `"Necesito cambiar mi cita."`                        | **Scheduling (`RESCHEDULE_APPOINTMENT`)**                                               | **Scheduling** (continues/updates workflow)                                              |
| `"Quiero cancelar mi sesión."`                       | **Scheduling (`CANCEL_APPOINTMENT`)**                                                   | **Scheduling** (continues/updates workflow)                                              |
| `"¿Hay horarios disponibles?"`                       | **Scheduling (`CHECK_AVAILABILITY`)**                                                   | **Scheduling** (checks availability / updates workflow)                                  |
| `"¿Qué ejercicios ayudan con el dolor de espalda?"`  | **AI-08 RAG** (`intent: UNKNOWN`)                                                       | **AI-08 RAG** (unrelated clinical question; active checkpoint preserved)                 |
| `"¿Qué es una contractura muscular?"`                | **AI-08 RAG** (`intent: UNKNOWN`)                                                       | **AI-08 RAG** (unrelated informational question; active checkpoint preserved)            |
| `"Mañana a las diez."`                               | **Scheduling** if extractor classifies temporal scheduling intent, else **RAG/Clarify** | **Scheduling** (slot/time answer for active clarification)                               |
| `"Sí, ese horario está bien."`                       | **AI-08 RAG** (no active operation/workflow)                                            | **Scheduling** (contextual confirmation/clarification in active workflow)                |
| `"También quiero saber qué ejercicios puedo hacer."` | **AI-08 RAG** (`intent: UNKNOWN`)                                                       | **AI-08 RAG** (unrelated clinical question; active scheduling checkpoint remains intact) |

---

## 6. Integration Contract (`RAGTurnPipelineAdapter` <-> `SchedulingTurnRouterService`)

- **Routing Input (`RAGTurnExecutionCommand`):** Reuse existing `RAGTurnExecutionCommand` (no duplicate command DTO). `SchedulingTurnRouterService` accepts optional `schedulingAction?: SchedulingTurnActionMetadata` OR `naturalLanguageTurn: true` with optional `preExtractedOutcome?: SchedulingExtractionOutcome`.
- **Trusted Context:** Built exclusively server-side in `SchedulingTurnRouterService` / `SchedulingConversationContinuityService` from `command.tenantId` and `command.actorContext` (`userId`, `roles`, `permissions`). Never sourced from LLM output.
- **Response Contract (`RAGTurnExecutionResult`):** Both structured and NL scheduling turns return `RAGTurnExecutionResult` (`outcome`, `content`, `isGrounded: false`, `sources: []`, `metadata: { model: 'langgraph-scheduling', ..., schedulingInteraction? }`).
- **Error Propagation:** Provider timeouts, cancellations, and extraction failures during routing classify cleanly into `RAGTurnExecutionResult` (`FAILED` / `CANCELLED`) or fall back safely to RAG only when configured/appropriate (never falling back on invalid structured actions).
- **Persistence & Streaming Ownership:** `ExecuteConversationTurnUseCase` remains sole owner of canonical `AiMessage` persistence and streaming lifecycle.
- **Feature-Flag Behavior:** When `aiConfig.langgraphEnabled` is `false` (default), NL turns remain on the existing AI-08 RAG path.

---

## 7. Implementation Plan (`R2.2` – `R2.5`)

1. **R2.2 — Intent Routing & Pre-Extraction:**
   - Extend `SchedulingTurnRouterService` (`apps/api/src/ai/agent/services/scheduling-turn-router.service.ts`) to support natural-language scheduling turns (`executeNaturalLanguageTurn` or unified `executeSchedulingTurn` accepting optional `schedulingAction` + `preExtractedOutcome`).
   - Add lightweight active-workflow inspection helper on `SchedulingConversationContinuityService` (`inspectActiveWorkflowState`) using `executionPort.getState()` + `SchedulingWorkflowRecoveryPolicy` without executing a turn.
   - Reuse `preExtractedOutcome` inside `SchedulingClarificationGraph.extractNode()` (`apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`) to avoid duplicate LLM calls.
2. **R2.3 — `RAGTurnPipelineAdapter` Routing Integration:**
   - Wire `@Optional() @Inject(SCHEDULING_EXTRACTION_PORT)` and `aiConfig.langgraphEnabled` into `RAGTurnPipelineAdapter` (`apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts`) implementing the Section 5 precedence policy.
3. **R2.4 — Unrelated Question & Multi-Turn Continuity Hardening:**
   - Verify active scheduling checkpoint preservation when an unrelated RAG question is answered mid-conversation, and clean continuation when the next scheduling turn arrives.
4. **R2.5 — End-to-End Regression, Security & Acceptance:**
   - Validate all 9 representative examples (with and without active workflow), RAG preservation, feature-flag off behavior, and `GAP-13.11-02` resolution.

---

## 8. R2.2 Implementation & Synthetic Routing Evaluation Results

- **Contract (`apps/api/src/ai/agent/contracts/scheduling-routing.contract.ts`):** Defined `ROUTING_CLASSIFICATION_CATEGORIES` (`SCHEDULING`, `NON_SCHEDULING`, `AMBIGUOUS`, `UNKNOWN`) and `SchedulingRoutingClassificationResult` preserving `intent`, `source`, `isClear`, `needsClarification`, `ambiguityReason`, `hasMixedClinicalSignal`, `extractionOutcome`, and `errorCode`/`errorMessage`.
- **Classifier Service (`apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts`):**
  - Reuses `ISchedulingIntentExtractorPort` (`SchedulingIntentExtractorService`) and `SchedulingConfirmationRecognizer`.
  - Routes active `AWAITING_CONFIRMATION` confirmation/rejection utterances deterministically (`source: 'ACTIVE_WORKFLOW'`) without an extra LLM call.
  - Protects ordinary clinical/informational RAG questions (`NON_SCHEDULING`) both outside and inside active workflows when no scheduling entities are present.
  - Marks compound mixed-intent messages (`"Quiero reservar una cita y también saber qué ejercicios puedo hacer."`) and unclear fragments (`"Mañana a las diez."` without an active workflow, `"Necesito ayuda con mi cita."`) as `AMBIGUOUS` (`needsClarification: true`) so no mutating workflow is started on ambiguity.
  - Separates `EXTRACTION_TIMEOUT` / provider failures (`category: 'UNKNOWN'`, `source: 'EXTRACTOR_FALLBACK'`, `errorCode`) from genuine `UNKNOWN` / `NON_SCHEDULING` classifications.
- **Graph Pre-Extraction Reuse (`apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`):** Added `preExtractedOutcome?: SchedulingExtractionOutcome` to `SchedulingClarificationTurnInput` and `extractNode` so R2.3 can forward the already-computed extraction without a second LLM call.
- **Synthetic Evaluation Results (`apps/api/src/ai/agent/__tests__/r2-2-nl-intent-routing.spec.ts`):**
  - 19-case synthetic dataset across initial booking, availability, rescheduling, cancellation, clinical RAG, platform info, ambiguous, mixed-intent, colloquial Spanish, incomplete, prompt injection, and active-workflow turns:
    - **Scheduling Precision:** `1.00` (100%)
    - **Scheduling Recall:** `1.00` (100%)
    - **False Scheduling Interception Rate:** `0.00` (0%)
    - **Ordinary RAG Preservation Rate:** `1.00` (100%)
  - `r2-2-nl-intent-routing.spec.ts`, `scheduling-intent-extractor.service.spec.ts`, and `r1-5-acceptance-matrix.integration.spec.ts`: **3 suites, 13 tests passed**; `pnpm nx lint api` (**0 errors**); `pnpm typecheck` (**0 errors**).

## 9. R2.3 Implementation & Integration Results

- **Active Workflow Inspection (`apps/api/src/ai/agent/services/scheduling-conversation-continuity.service.ts` & `apps/api/src/ai/agent/services/scheduling-workflow-recovery.policy.ts`):**
  - Added `inspectActiveWorkflow(...)` to `SchedulingConversationContinuityService`, backed by `SchedulingWorkflowRecoveryPolicy.assess(..., { allowInterruptedWithoutResume: true })` so `RAGTurnPipelineAdapter` can check `hasActiveWorkflow` and `activePhase` without fabricating checkpoints or triggering resume errors on interrupted workflows.
- **Router Extension (`apps/api/src/ai/agent/services/scheduling-turn-router.service.ts` & `apps/api/src/ai/agent/agent-runtime.module.ts`):**
  - Exposed `isSchedulingEnabled()`, `inspectActiveWorkflow(command)`, and optional `preExtractedOutcome` forwarding in `executeSchedulingTurn(...)`.
  - Registered and exported `SchedulingRoutingClassifierService` from `AgentRuntimeModule`.
- **Pipeline Routing (`apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts`):**
  - Structured actions (`command.userMessageMetadata.schedulingAction`) route directly to `SchedulingTurnRouterService.executeSchedulingTurn(command)` and fail closed if scheduling is unavailable or the action is invalid.
  - When `AI_LANGGRAPH_ENABLED=true`, natural-language turns inspect active workflow state, classify via `SchedulingRoutingClassifierService`, and exclusively route `SCHEDULING` turns to `SchedulingTurnRouterService` (reusing `preExtractedOutcome` without duplicate LLM extraction), `NON_SCHEDULING` turns to AI-08 RAG, `AMBIGUOUS` turns to deterministic clarification, and `UNKNOWN`/extractor errors to fail-closed error outcomes without silent cross-pipeline fallback.
- **Verification:**
  - `r2-3-rag-pipeline-routing.integration.spec.ts`, `r2-2-nl-intent-routing.spec.ts`, `ai-persisted-turn-rag-generation.spec.ts`, `ai-rag-conversation-composition.spec.ts`, `ai-conversation-scheduling-runtime.integration.spec.ts`, and `r1-5-acceptance-matrix.integration.spec.ts`: **6 suites, 26 tests passed**.
  - `pnpm nx lint api`: **0 errors** (12 pre-existing warnings).
  - `pnpm typecheck`: **0 errors**.

## 10. R2.4 Multi-Turn Continuity, Context Switching & Routing Safety Results

- **Active Workflow Inspection & Authorization Hardening:**
  - `SchedulingTurnRouterService` (`apps/api/src/ai/agent/services/scheduling-turn-router.service.ts`) now enforces `[PERMISSIONS.APPOINTMENTS.READ]` (instead of echoing `command.actorContext.permissions`, which would be vacuously satisfied when empty) for both `inspectActiveWorkflow(...)` and `executeSchedulingTurn(...)`, and emits a schema-compliant `OPERATION_ERROR` (`UNAUTHORIZED`) `schedulingInteraction` when unauthorized.
  - `SchedulingConversationContinuityService.inspectActiveWorkflow(...)` (`apps/api/src/ai/agent/services/scheduling-conversation-continuity.service.ts`) enforces conversation ownership, treats missing scheduling permissions (`ForbiddenGraphAccessException`), incompatible/corrupted checkpoints, and foreign-actor checkpoints (`lastActorId !== trustedContext.actorId`) as `{ hasActiveWorkflow: false, activePhase: null }` so ordinary RAG turns are never blocked and stale/unauthorized checkpoints are never treated as active.
- **Multi-Turn Follow-Ups, Interleaved RAG & Context Switching:**
  - `SchedulingRoutingClassifierService` (`apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts`) routes active follow-ups across `NEEDS_CLARIFICATION`, `AWAITING_CONFIRMATION`, `AWAITING_CANDIDATE_SELECTION`, `AWAITING_SLOT_SELECTION`, `INTERRUPTED`, and `COMPLETED` (active availability) phases to `SchedulingTurnRouterService`, while routing pure clinical/informational questions (including session duration/cost/preparation queries without scheduling entities) to AI-08 RAG without mutating or discarding pending scheduling state.
  - Explicit context switches (e.g., booking to cancellation) are handled within the single active scheduling workflow per conversation without merging two parallel workflows.
- **Verification (`apps/api/src/ai/agent/__tests__/r2-4-multiturn-continuity-routing.integration.spec.ts`):**
  - Verified 9 integration scenarios: multi-turn NL booking + follow-ups + NL confirmation, interleaved clinical/informational RAG + return to scheduling, candidate disambiguation (`SELECT_CANDIDATE`), post-proposal correction, explicit intent context switch, ambiguous standalone messages, process restart recovery + foreign actor + revoked permissions, corrupted/incompatible checkpoint isolation, and concurrent scheduling turn rejection (`GRAPH_THREAD_BUSY`).
  - `r2-4-multiturn-continuity-routing.integration.spec.ts`, `r2-3-rag-pipeline-routing.integration.spec.ts`, `r2-2-nl-intent-routing.spec.ts`, `ai-conversation-scheduling-runtime.integration.spec.ts`, and `r1-5-acceptance-matrix.integration.spec.ts`: **5 suites, 23 tests passed** (0 failures, 0 skipped).
  - `pnpm nx lint api`: **0 errors** (12 pre-existing warnings).
  - `pnpm typecheck`: **0 errors**.
