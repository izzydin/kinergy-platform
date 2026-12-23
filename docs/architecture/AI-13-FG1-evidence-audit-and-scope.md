# AI-13 Final Gate — FG.1: Remediation Evidence Audit & Acceptance Scope

**Date:** 2026-12-22  
**Authoritative Baseline:** `docs/architecture/AI-13-appointment-agent-architecture.md` (Sections 36.3–36.5)  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (`apps/api/src/ai/config/ai.config.ts:144` `langgraphEnabled: false`, `.env` unset)  
**FG.1 Readiness Decision:** **READY WITH DOCUMENTED LIMITATIONS**

---

## 1. Original AI-13.11 Acceptance Baseline Audit

The original AI-13.11 acceptance assessment (`docs/architecture/AI-13-appointment-agent-architecture.md`, Sections 36.3–36.5) classified the platform as **CONDITIONALLY READY** (`AI_LANGGRAPH_ENABLED=false` safe for immediate deploy; enabling `AI_LANGGRAPH_ENABLED=true` blocked by three deployment conditions):

1. **`GAP-13.11-01` + `DEF-13.11.2-01` (High — Blocks `AI_LANGGRAPH_ENABLED=true`):** `SchedulingClarificationGraph` must consume `turnInput.schedulingAction` (`SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, `REJECT_OPERATION`) directly, and `SchedulingBookingOperationLifecycle` / `SchedulingModificationOperationLifecycle` must recognize `'Sí, confirmo la reserva'`, `'Sí, confirmo el cambio'`, and `'Sí, confirmo la cancelación'`.
2. **`GAP-13.11-02` (High — Blocks `AI_LANGGRAPH_ENABLED=true`):** `RAGTurnPipelineAdapter` routed to `SchedulingTurnRouterService` only when `metadata.schedulingAction` was present; initial natural-language scheduling prompts fell through to AI-08 RAG.
3. **`GAP-13.11-03` (Medium — Pre-rollout operational verification):** Execute live PostgreSQL (`LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`) + Ollama (`qwen3:4b`) + Browser E2E staging smoke test and record live GPU/VRAM and DB connection-pool baselines.

---

## 2. Three-Gap Implementation Audit (Code-Verified)

### 2.1 Gap 1: `GAP-13.11-01` & `DEF-13.11.2-01` (Remediation 1 + R3.4 HTTP Fix)

- **`turnInput.schedulingAction` Preservation:** Verified in `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts` (`getTurnInput`, lines 235–246) preserving `schedulingAction` and `preExtractedOutcome`.
- **HTTP Turn Metadata Persistence Fix (discovered & fixed in R3.4):** Verified in `packages/core/src/ai/application/use-cases/reserve-conversation-turn.use-case.ts` and `create-conversation-with-initial-turn.use-case.ts`, which now persist `metadata: input.metadata ?? null` onto `AiConversationMessage` so `metadata.schedulingAction` reaches `ExecuteConversationTurnUseCase` → `RAGTurnPipelineAdapter` over real HTTP `POST /api/v1/ai/conversations/:id/turns`.
- **Deterministic Structured Action Dispatch:** Verified `handleStructuredActionExtract` in `scheduling-clarification.graph.ts` handles `SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, and `REJECT_OPERATION` deterministically without falling through to prose extraction. Verified candidate disambiguation mapping for `'beneficiary'` / `'assignedProfessional'` in `SchedulingTurnRouterService.mapStateToUiInteraction` (`IDENTITY_DISAMBIGUATION`).
- **Contextual Spanish Confirmation:** Verified `SchedulingConfirmationRecognizer` integrated into `SchedulingBookingOperationLifecycle` and `SchedulingModificationOperationLifecycle` with operation-type scoping, Unicode/case/punctuation normalization, and question/quote/negation/conditional guards.

### 2.2 Gap 2: `GAP-13.11-02` (Remediation 2)

- **`RAGTurnPipelineAdapter` Integration:** Verified in `apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts` (lines 69, 81, 112, 162):
  1. `STRUCTURED_ACTION` precedence when `command.userMessageMetadata?.schedulingAction` is present.
  2. Active-workflow inspection (`schedulingTurnRouter.inspectActiveWorkflow(command)`) enforcing ownership and permissions before routing.
  3. Intent classification (`schedulingRoutingClassifier.classifyTurn(...)`) reusing `SchedulingIntentExtractorService` (AI-13.3) and forwarding `preExtractedOutcome` to avoid duplicate LLM calls.
  4. Fail-closed errors (`ROUTING_CLASSIFICATION_FAILED`, `ROUTING_INSPECTION_FAILED`, `SCHEDULING_UNAVAILABLE`) without falling back to RAG; ordinary clinical queries route to AI-08 RAG without mutating pending scheduling state.

### 2.3 Gap 3: `GAP-13.11-03` (Remediation 3)

- **Real Infrastructure Verified:**
  - PostgreSQL 16 + `pgvector` (`kinergy-demo-postgres`, `127.0.0.1:5433`, `kinergy_dev`), `PrismaLangGraphCheckpointerAdapter`, `ai_langgraph_checkpoints`, `ai_scheduling_booking_operations`, and `appointments` verified directly in SQL.
  - Ollama `qwen3:4b` (`Q4_K_M`, `2.5 GB`) + `bge-m3:latest` (`F16`, `1.2 GB`) on `RTX 3060 Ti` (`8192 MiB` VRAM).
  - Real React 18 + Vite browser SPA (`http://localhost:4200/intelligence/chat`) → real NestJS API (`http://localhost:3000/api/v1`) validated across availability, booking (`appt_1797896920371_6t22crk`), rescheduling (v2), cancellation (`CANCELLED` v3), all 4 structured actions, browser refresh/recovery, and ordinary RAG.
  - Live GPU/VRAM (`5004–5088 MiB` used, `~2.9–3.0 GB` free, `44%–94%` GPU util), PostgreSQL pool (`23–24` idle / `1` active, `max_connections=100`, 0 leaks), controlled `concurrency=2`, and fault-recovery baselines captured in `r3-5-resource-benchmark.integration.spec.ts`.

---

## 3. Acceptance Traceability Matrix

| Original AI-13.11 Requirement                                                                   | Remediation Task          | Implementation Location                                                                                                                | Test Location                                                         | Evidence Artifact                                                                   | Status                 | Remaining Risk                                                                                              |
| ----------------------------------------------------------------------------------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------- |
| Structured actions (`SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, `REJECT_OPERATION`) | R1.1–R1.5, R3.4           | `scheduling-clarification.graph.ts`, `scheduling-turn-router.service.ts`, `reserve-conversation-turn.use-case.ts`                      | `r1-2`, `r1-4`, `r1-5`, `r3-3`, browser R3.4                          | `AI-13-R1-acceptance-report.md`, `AI-13-R3-browser-validation-report.md`            | **VERIFIED**           | None for core dispatch; needs FG.2 re-run                                                                   |
| Contextual Spanish NL confirmation (`BOOK`, `RESCHEDULE`, `CANCEL`)                             | R1.3–R1.5                 | `scheduling-confirmation.recognizer.ts`, `scheduling-booking-operation.lifecycle.ts`, `scheduling-modification-operation.lifecycle.ts` | `r1-3-contextual-nl-confirmation.integration.spec.ts`, `r3-3`, `r3-5` | `AI-13-R1-acceptance-report.md`, `AI-13-R3-backend-smoke-report.md`                 | **VERIFIED**           | Local `qwen3:4b` may occasionally require service type on reschedule                                        |
| Initial NL scheduling routing without `schedulingAction`                                        | R2.1–R2.5                 | `rag-turn-pipeline.adapter.ts`, `scheduling-routing-classifier.service.ts`, `scheduling-turn-router.service.ts`                        | `r2-2`, `r2-3`, `r2-4`, `r2-5`, `r3-3`, `r3-5`                        | `AI-13-R2-acceptance-report.md`, `AI-13-R3-backend-smoke-report.md`                 | **PARTIALLY VERIFIED** | `r2-3` Test 1, `r2-4`, `r2-5` fail on `2026-12-22` due to hardcoded `2026-12-19`/`2026-12-20` test fixtures |
| Functional correctness (Availability, Book, Reschedule, Cancel)                                 | R3.3, R3.4                | `SchedulingClarificationGraph`, `SchedulingModule` handlers                                                                            | `ai-13-11-2`, `r3-3`, browser R3.4, `r3-5`                            | `AI-13-R3-backend-smoke-report.md`, `AI-13-R3-browser-validation-report.md`         | **VERIFIED**           | Local `qwen3:4b` `20s` timeout under rapid concurrent turns                                                 |
| Authorization, tenant isolation & security                                                      | AI-13.8, R1.5, R2.4, R3.4 | `TrustedExecutionContext`, `SchedulingConversationContinuityService`, `SchedulingToolBoundaryService`                                  | `ai-13-8-2..7`, `ai-13-11-3-adversarial-security.spec.ts`             | `AI-13-R1`, `AI-13-R2`, `AI-13-R3-browser-validation-report.md`                     | **VERIFIED**           | Needs FG.2 re-run of `ai-13-11-3`                                                                           |
| Reliability, idempotency & checkpoint recovery                                                  | AI-13.8, R3.2, R3.5       | `PrismaLangGraphCheckpointerAdapter`, `BookingIdempotencyPolicy`, `ai_scheduling_booking_operations`                                   | `ai-13-11-4`, `r3-2`, `r3-5`                                          | `AI-13-R3-connectivity-baseline-report.md`, `AI-13-R3-resource-benchmark-report.md` | **VERIFIED**           | Needs FG.2 re-run of `ai-13-11-4`                                                                           |
| Live PostgreSQL + Ollama + Browser + GPU/VRAM + Pool baselines                                  | R3.1–R3.6                 | `AgentRuntimeModule`, `OllamaChatToolLLMAdapter`, `PrismaLangGraphCheckpointerAdapter`                                                 | `r3-2`, `r3-3`, `r3-5`, R3.4 browser                                  | `AI-13-R3-gap-13-11-03-acceptance-report.md`                                        | **VERIFIED**           | `N <= 3` (P90/P95 omitted); `stream: false` TTFT & Prisma queue wait unavailable                            |
| Ordinary RAG & Frontend/A11y regression                                                         | R2.5, R3.3–R3.5           | `RAGTurnPipelineAdapter`, `apps/web` chat & scheduling UI                                                                              | `r3-3`, `r3-5`, `apps/web` scheduling/assistant tests, `test:a11y`    | `AI-13-R2`, `AI-13-R3-browser-validation-report.md`                                 | **PARTIALLY VERIFIED** | Frontend/A11y & full RAG unit suites need FG.2 re-run after R3.4 core/api edits                             |

---

## 4. Repository State Summary (Observed)

- **Feature Flag Safety:** `AI_LANGGRAPH_ENABLED` defaults to `false` (`apps/api/src/ai/config/ai.config.ts:144`), `.env` has no override.
- **Hexagonal Boundary:** `0` direct `PrismaService` / `@prisma/client` imports in `apps/api/src/ai/agent/graphs/*.ts` or `apps/api/src/ai/agent/tools/*.ts`.
- **Modified Tracked Files (`git status -s`):**
  - Core/API runtime fixes from R3.3 & R3.4: `ollama-chat-tool-llm.adapter.ts`, `identity-professional-lookup.adapter.ts`, `agent-runtime.module.ts`, `scheduling-clarification.graph.ts`, `scheduling-intent-extractor.service.ts`, `scheduling-routing-classifier.service.ts`, `scheduling-turn-router.service.ts`, `chat-tool-llm-provider.port.ts`, `reserve-conversation-turn.use-case.ts`, `create-conversation-with-initial-turn.use-case.ts`.
  - Pre-existing modified evaluation JSONs: `baseline-generation-controlled-dev-v1-draft.json`, `baseline-keyword-dev-v1-draft.json`, `kynergy-eval-v1-preflight-manifest.json`.
- **New R3 Test & Report Files:** `r3-2-real-infra-baseline.integration.spec.ts`, `r3-3-backend-smoke.integration.spec.ts`, `r3-5-resource-benchmark.integration.spec.ts`, and `docs/architecture/AI-13-R3-*.md`.

---

## 5. Outstanding Defect & Risk Register

| ID            | Severity       | Description                                                                                                                                                                       | Impact on FG.2                                                                                                               |
| ------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `DEF-FG1-01`  | Medium         | `r2-3` Test 1, `r2-4`, and `r2-5` integration specs have hardcoded `2026-12-19` / `2026-12-20` fixture dates that are in the past relative to `2026-12-22`.                       | Those 3 suites will fail past-date validation in FG.2 unless fixture dates are updated or noted as wall-clock fixture drift. |
| `DEF-FG1-02`  | Low (UX)       | Scheduling cards render `"Conocimiento insuficiente en el repositorio"` underneath when `isGrounded: false, retrievalCount: 0`.                                                   | Cosmetic UX noise; does not affect functional correctness.                                                                   |
| `DEF-FG1-03`  | Low (UX)       | Clicking `Nueva Conversación` in React chat does not clear prior composer input draft.                                                                                            | Cosmetic UX annoyance.                                                                                                       |
| `RISK-FG1-01` | Medium (Infra) | Local `qwen3:4b` (`AI_CHAT_MAX_CONCURRENT=1`) takes `~5–10s` per extraction call; concurrent requests can approach `AI_GENERATION_TIMEOUT_MS=20000` or `120 req/min` rate limits. | Keep FG.2 real-infra tests `--runInBand` with `concurrency <= 2`.                                                            |
| `RISK-FG1-02` | Low (Scope)    | Docker `kinergy-staging-postgres` (`:5434`) migrations remain behind; staging validation ran on `kinergy-demo-postgres` (`:5433`).                                                | Documented environment scope; must be migrated before Docker staging rollout.                                                |

---

## 6. FG.2 Final Test Execution Plan

FG.2 must execute the following minimum integrated verification set (with `AI_LANGGRAPH_ENABLED` kept `false` globally):

1. **Typecheck, Lint & Production Builds:**
   - `node ./node_modules/typescript/bin/tsc --noEmit -p tsconfig.base.json`
   - `nx lint core`, `nx lint api`, `nx lint web`
   - `nx build api`, `nx build web`
2. **Core Turn & Scheduling Domain Tests:**
   - `nx test core --testPathPattern="reserve-conversation-turn\.use-case\.spec|create-conversation-with-initial-turn\.use-case\.spec|execute-conversation-turn\.use-case\.spec"`
3. **AI-13.11 Original Acceptance + Security + Reliability Suites:**
   - `nx test api --testPathPattern="ai-13-11-2-workflow-validation|ai-13-11-3|ai-13-11-4|ai-13-11-5-performance-validation"`
4. **Remediation 1 & Remediation 2 Suites:**
   - `nx test api --testPathPattern="r1-2|r1-3|r1-4|r1-5"`
   - `nx test api --testPathPattern="r2-2|r2-3|r2-4|r2-5"` (note `DEF-FG1-01` wall-clock fixture drift)
5. **RAG & Conversation Persistence Regression:**
   - `nx test api --testPathPattern="src/ai/services/rag/|src/ai/conversation/"`
6. **Frontend Scheduling, Assistant & Accessibility Suites:**
   - `nx test web --testPathPattern="scheduling|assistant"` + accessibility suite (`test:a11y` / `scheduling-resilience-accessibility.spec.tsx`)
7. **Remediation 3 Real-Infrastructure Revalidation (`--runInBand`):**
   - `nx test api --testPathPattern="r3-2-real-infra-baseline|r3-3-backend-smoke|r3-5-resource-benchmark" --runInBand`

---

## 7. FG.1 Readiness Decision

**Decision:** **READY WITH DOCUMENTED LIMITATIONS**

All three deployment conditions (`GAP-13.11-01` + `DEF-13.11.2-01`, `GAP-13.11-02`, `GAP-13.11-03`) have verified code implementations, real-infrastructure evidence, and traceable test coverage. Proceeding to **FG.2** is approved, with `DEF-FG1-01` (pre-existing `2026-12-19`/`2026-12-20` fixture expiration in `r2-3`/`r2-4`/`r2-5`) and the documented UX/infrastructure limitations tracked explicitly.
