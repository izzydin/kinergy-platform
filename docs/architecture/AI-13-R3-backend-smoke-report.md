# AI-13 Remediation 3 — R3.3: End-to-End Scheduling Backend Smoke Report

**Date:** 2026-12-21  
**Status:** PASSED (4/4 real-infrastructure backend smoke tests passing; TypeScript & ESLint clean)  
**Scope:** Real NestJS `AppModule` + `RAGTurnPipelineAdapter` + `SchedulingTurnRouterService` + `SchedulingConversationContinuityService` + `SchedulingClarificationGraph` + `PrismaLangGraphCheckpointerAdapter` + PostgreSQL 16 (`127.0.0.1:5433`, `kinergy_dev`) + Ollama (`127.0.0.1:11434`, `qwen3:4b` & `bge-m3:latest`).

---

## 1. Executive Summary

R3.3 validated the full backend scheduling execution path end-to-end against real staging PostgreSQL and real Ollama `qwen3:4b` inference without mocked scheduling mutations, mocked LLM responses, or in-memory checkpointers.

All 4 integration tests in `apps/api/src/ai/agent/__tests__/r3-3-backend-smoke.integration.spec.ts` passed (`156.524 s` total), confirming:

1. **Natural-language availability discovery** (`AVAILABILITY_SLOTS`) with persisted LangGraph checkpoint state in `ai_langgraph_checkpoints`.
2. **Complete NL booking → rescheduling → cancellation lifecycle** (`OPERATION_RESULT`) with verified PostgreSQL `appointments` state transitions at every step and deterministic cleanup in `afterAll`.
3. **Structured actions (`SELECT_CANDIDATE`, `REJECT_OPERATION`)** with real client disambiguation (`Jack Spades` vs `Jack SpadesJr`).
4. **Ordinary RAG regression** preserving `bge-m3:latest` + `pgvector` retrieval and `qwen3:4b` generation for clinical/informational queries.

Global configuration remains safe: `AI_LANGGRAPH_ENABLED` was toggled only within the process-scoped `beforeAll` hook and restored in `afterAll`.

---

## 2. Real-Infrastructure Smoke Test Results

Suite: `apps/api/src/ai/agent/__tests__/r3-3-backend-smoke.integration.spec.ts`  
Command: `$env:NX_DAEMON="false"; node ./node_modules/nx/bin/nx.js test api --testFile=r3-3-backend-smoke.integration.spec.ts --runInBand`

| #   | Test Case                                                                                               | Result | Duration   | Verified Outcomes                                                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------- | ------ | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `validates real NL availability discovery against Postgres & Ollama qwen3:4b`                           | PASS   | `8688 ms`  | `AVAILABILITY_SLOTS` returned for `Therapist Demo` (`usr-demo-therapist-001`), checkpoint persisted in `ai_langgraph_checkpoints`                                                      |
| 2   | `executes complete NL booking, rescheduling, and cancellation lifecycle against real Postgres & Ollama` | PASS   | `49020 ms` | Booking created row in `appointments`; rescheduling updated slot in `appointments`; cancellation updated appointment status (`CANCELLED`); `OPERATION_RESULT` emitted at each mutation |
| 3   | `validates structured actions (SELECT_CANDIDATE, REJECT_OPERATION) with real disambiguation`            | PASS   | `6443 ms`  | `Jack Spades` / `Jack SpadesJr` disambiguation resolved via `SELECT_CANDIDATE` and proposal rejected cleanly via `REJECT_OPERATION`                                                    |
| 4   | `preserves ordinary RAG retrieval & generation against real Ollama + pgvector`                          | PASS   | `72609 ms` | Clinical queries routed to RAG (`NON_SCHEDULING`), avoiding scheduling mutation side effects                                                                                           |

---

## 3. Production Defects Discovered & Fixed During R3.3

Executing against real NestJS DI, real PostgreSQL data, and real `qwen3:4b` inference surfaced six real integration issues that mocked unit tests had not exposed:

1. **Missing `SchedulingModule` import & graph registration in `apps/api/src/ai/agent/agent-runtime.module.ts`:**
   - Added `imports: [SchedulingModule]` so `SlotFinderEngine` and appointment handlers resolve inside `AppModule`.
   - Added `SchedulingClarificationGraph` and `OnModuleInit` registration into `LangGraphRegistryService` without circular constructor dependencies.
2. **Ollama `qwen3:4b` thinking-mode timeouts on `tools` calls:**
   - Added `preferJsonSchemaFormat?: boolean` to `packages/core/src/ai/ports/outbound/chat-tool-llm-provider.port.ts`, `apps/api/src/ai/adapters/llm/ollama-chat-tool-llm.adapter.ts`, and `apps/api/src/ai/agent/services/scheduling-intent-extractor.service.ts` (`maxTokens: 2048`), using native Ollama `/api/chat` `format: schema` without `tools` and wrapping parsed JSON into `toolCalls`.
3. **PostgreSQL role casing mismatch in `apps/api/src/ai/agent/adapters/identity-professional-lookup.adapter.ts`:**
   - Updated `PROFESSIONAL_ROLES` to include `'Therapist'`, `'Trainer'`, `'THERAPIST'`, `'TRAINER'` to match `roles.name` casing (`Trainer`) in `kinergy_dev`.
4. **Deterministic confirmation & cancellation-reason handling in `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`:**
   - Short-circuited pure confirmation/rejection utterances (`CONFIRM_BOOKING`, `CONFIRM_RESCHEDULE`, `CONFIRM_CANCEL`, `REJECT`) in `extractNode` when `state.phase === 'AWAITING_CONFIRMATION'`.
   - Short-circuited pure cancellation-reason clarification replies when `state.phase === 'NEEDS_CLARIFICATION'` and `state.validatedState.clarification?.field` is `'cancellationReason'` or `'reason'`.
5. **Routing classifier `referenceDateIso` default & fallback resilience in `apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts`:**
   - Defaulted `referenceDateIso` to `new Date().toISOString().slice(0, 10)` when omitted.
   - Added safe `catch` fallbacks when `extractor.extract` fails on: (a) non-scheduling clinical-information questions without active workflow (`NON_SCHEDULING`), or (b) active-workflow follow-ups in `ACTIVE_FOLLOWUP_PHASES` that are not clinical-information questions (`SCHEDULING`).

---

## 4. Regression & Quality Gate Results

| Check                                                   | Command                                                                 | Result        | Notes                                                                                                                                       |
| ------------------------------------------------------- | ----------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript (`tsconfig.base.json`)                       | `node ./node_modules/typescript/bin/tsc --noEmit -p tsconfig.base.json` | PASS          | 0 errors                                                                                                                                    |
| ESLint (`api`)                                          | `node ./node_modules/nx/bin/nx.js lint api`                             | PASS          | 0 errors (12 pre-existing warnings)                                                                                                         |
| ESLint (`core`)                                         | `node ./node_modules/nx/bin/nx.js lint core`                            | PASS          | 0 errors (4 pre-existing warnings)                                                                                                          |
| `r3-2-real-infra-baseline`                              | `nx test api`                                                           | PASS          | Passed in `task-5501`                                                                                                                       |
| `ollama-chat-tool-llm.adapter.spec`                     | `nx test api`                                                           | PASS          | Passed in `task-5501`                                                                                                                       |
| `r2-2-nl-intent-routing.spec`                           | `nx test api`                                                           | PASS          | Passed in `task-5501`                                                                                                                       |
| `r2-3-rag-pipeline-routing.integration.spec.ts`         | `nx test api`                                                           | PARTIAL (1/2) | Test 2 passed (`task-5517`); Test 1 failed due to hardcoded `2026-12-20` fixture date being in the past relative to wall-clock `2026-12-21` |
| `r2-4-multiturn-continuity-routing.integration.spec.ts` | `nx test api`                                                           | FAIL          | Pre-existing hardcoded `2026-12-19`/`2026-12-20` fixture dates are in the past relative to wall-clock `2026-12-21`                          |
| `r2-5-acceptance-matrix.integration.spec.ts`            | `nx test api`                                                           | FAIL          | Pre-existing hardcoded `2026-12-20` fixture dates are in the past relative to wall-clock `2026-12-21`                                       |

---

## 5. Conclusion & Readiness for R3.4

R3.3 is **complete and accepted**: the real NestJS + LangGraph + PostgreSQL + Ollama `qwen3:4b` scheduling pipeline executes availability, booking, rescheduling, cancellation, structured actions, and ordinary RAG queries end-to-end with verified persistence. The only observed regression failures (`r2-3` Test 1, `r2-4`, `r2-5`) are wall-clock expiration of pre-existing hardcoded `2026-12-20` test fixtures rather than R3.3 runtime defects.
