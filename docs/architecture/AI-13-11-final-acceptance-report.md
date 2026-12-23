# AI-13.11 Final Acceptance Report — Kynergy Kinesiology Scheduling Agent

**Date:** 2026-12-22  
**Git HEAD:** `34a901e02a1d858914bc5762c2468aba9b09ced1`  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (`apps/api/src/ai/config/ai.config.ts:144`, `.env` unset)  
**Final Acceptance Decision:** **CONDITIONALLY ACCEPTED** _(All 3 original deployment conditions `GAP-13.11-01`, `GAP-13.11-02`, and `GAP-13.11-03` are **RESOLVED** in code and isolated staging; safe to deploy immediately with `AI_LANGGRAPH_ENABLED=false`; production enablement is conditioned on production infrastructure, migration, alerting, and canary-scope prerequisites.)_  
**Supersedes:** Provisional Section 36.5 (`CONDITIONALLY READY`) in `docs/architecture/AI-13-appointment-agent-architecture.md` (preserved as historical baseline).

---

## 1. Executive Summary

Following the original AI-13.11 readiness assessment (`docs/architecture/AI-13-appointment-agent-architecture.md`, Sections 36.3–36.5), three remediation streams (`R1`, `R2`, `R3`) and four Final Gate activities (`FG.1`–`FG.4`) were executed and verified against the current repository state:

- **`GAP-13.11-01` + `DEF-13.11.2-01` (Structured Actions & Spanish NL Confirmation):** **RESOLVED.**
- **`GAP-13.11-02` (Natural-Language Scheduling Routing):** **RESOLVED.**
- **`GAP-13.11-03` (Real PostgreSQL + Ollama `qwen3:4b` + Browser Staging & Resource Baselines):** **RESOLVED.**

All core, security, reliability, RAG, conversation persistence, frontend, and accessibility regression suites passed (`0` errors, `0` skipped in executed FG.2 suites), and real-infrastructure staging workflows (availability, booking, rescheduling, cancellation, structured actions, refresh recovery, and ordinary RAG) were validated end-to-end. Production enablement (`AI_LANGGRAPH_ENABLED=true`) remains gated on target production infrastructure verification, Prometheus alerting, and canary boundary isolation.

---

## 2. AI-13.11 Scope & Acceptance Criteria

Original AI-13.11 acceptance requirements (`docs/architecture/AI-13-appointment-agent-architecture.md`, Section 36.3) preserved without relaxation:

1. Functional correctness for availability, booking, rescheduling, cancellation, and structured interactions.
2. Domain integrity (Kynergy application services and domain invariants remain authoritative).
3. Authorization, tenant/facility isolation, and operation-specific confirmation integrity.
4. Reliability, idempotency, concurrency safety, and checkpoint recovery.
5. Observability, tracing, and kill-switch (`AI_LANGGRAPH_ENABLED=false`) safety.
6. Frontend UX, accessibility (`WCAG`), and ordinary RAG / conversation persistence preservation.
7. Live PostgreSQL + Ollama (`qwen3:4b`) + browser staging verification with GPU/VRAM and DB pool baselines.

---

## 3. Remediation Summary

- **Remediation 1 (`R1.1`–`R1.5` + `R3.4` HTTP Fix):** Preserved `turnInput.schedulingAction` in `SchedulingClarificationGraph.getTurnInput()`, persisted `input.metadata` on `AiConversationMessage` in `ReserveConversationTurnUseCase` and `CreateConversationWithInitialTurnUseCase`, mapped `'beneficiary'` / `'assignedProfessional'` to `IDENTITY_DISAMBIGUATION` in `SchedulingTurnRouterService`, and added deterministic `SchedulingConfirmationRecognizer` for `"Sí, confirmo la reserva"`, `"Sí, confirmo el cambio"`, and `"Sí, confirmo la cancelación"`.
- **Remediation 2 (`R2.1`–`R2.5`):** Integrated `SchedulingTurnRouterService` and `SchedulingRoutingClassifierService` into `RAGTurnPipelineAdapter.executeTurn()` with `STRUCTURED_ACTION` precedence, active-workflow inspection, AI-13.3 intent extraction reuse, fail-closed errors, and ordinary RAG preservation.
- **Remediation 3 (`R3.1`–`R3.6`):** Validated real PostgreSQL (`127.0.0.1:5433`, `kinergy_dev`), real Ollama (`127.0.0.1:11434`, `qwen3:4b` + `bge-m3:latest`), real React browser SPA (`http://localhost:4200`), GPU/VRAM (`RTX 3060 Ti`), PostgreSQL pool, `concurrency=2`, and fault recovery; fixed `AgentRuntimeModule` imports, `OllamaChatToolLLMAdapter` `format: schema` & timeout detection, `Trainer` role casing, and deterministic `cancellationReason` handling.

---

## 4. Final Status of `GAP-13.11-01`

**Status:** **RESOLVED**

- **Implementation:** `scheduling-clarification.graph.ts` (`getTurnInput`, `handleStructuredActionExtract`), `scheduling-confirmation.recognizer.ts`, `scheduling-booking-operation.lifecycle.ts`, `scheduling-modification-operation.lifecycle.ts`, `scheduling-turn-router.service.ts` (`IDENTITY_DISAMBIGUATION`), `reserve-conversation-turn.use-case.ts`, `create-conversation-with-initial-turn.use-case.ts`.
- **Verification:** `r1-2`, `r1-3`, `r1-4`, `r1-5` (`4/4` suites passed in FG.2), `reserve-conversation-turn` / `create-conversation-with-initial-turn` (`41/41` `core` tests), and live browser R3.4 validation of `SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, and `REJECT_OPERATION` over `POST /api/v1/ai/conversations/:id/turns`.
- **Remaining Risk:** Low-severity UX polish in browser UI (non-critical `"Conocimiento insuficiente"` banner under scheduling cards).

---

## 5. Final Status of `GAP-13.11-02`

**Status:** **RESOLVED**

- **Implementation:** `rag-turn-pipeline.adapter.ts` (`executeTurn`), `scheduling-routing-classifier.service.ts`, `scheduling-turn-router.service.ts`, `scheduling-conversation-continuity.service.ts` (`inspectActiveWorkflow`).
- **Verification:** `r2-2`, `r2-3`, `r2-4`, `r2-5` (`4/4` suites passed in FG.2), `r3-5` (`3/3` passed), and live browser R3.4 validation of initial NL requests, multi-turn continuity, mid-workflow RAG interruption, and standalone RAG (`INSUFFICIENT_EVIDENCE` + verified citations).
- **Remaining Risk:** `DEF-FG2-01` — local `qwen3:4b` (`4B`) exhibits occasional `EXTRACTION_SCHEMA_VALIDATION_FAILED` on terse Spanish phrasing (fails closed without RAG fallback).

---

## 6. Final Status of `GAP-13.11-03`

**Status:** **RESOLVED**

- **Environment & Date:** Isolated local staging (`kinergy-demo-postgres` `127.0.0.1:5433`, Ollama `127.0.0.1:11434` `qwen3:4b` + `bge-m3:latest`, React `:4200` → NestJS `:3000/api/v1`), executed `2026-12-21` to `2026-12-22`.
- **Verification:** `r3-2-real-infra-baseline` (`4/4` passed in FG.2), `r3-5-resource-benchmark` (`3/3` passed in R3.5 on unchanged prod code), and R3.4 live browser workflows verifying PostgreSQL `appointments` (`CREATED` → `RESCHEDULED` v2 → `CANCELLED` v3) and `106` `ai_langgraph_checkpoints` rows.
- **Remaining Limitations:** `N <= 3` per benchmark scenario (P90/P95 omitted); `stream: false` TTFT and Prisma internal wait-queue unavailable; Docker staging `:5434` migrations behind.

---

## 7. Cross-Condition Integration Results

Combined browser → API → `ReserveConversationTurnUseCase` → `ExecuteConversationTurnUseCase` → `RAGTurnPipelineAdapter` → `SchedulingTurnRouterService` → `SchedulingConversationContinuityService` → `SchedulingClarificationGraph` → `SchedulingToolBoundaryService` → `SchedulingModule` execution was verified end-to-end in R3.4 and R3.5:

- Initial NL prompts route to scheduling without `schedulingAction`, emit `IDENTITY_DISAMBIGUATION` / `AVAILABILITY_SLOTS` / `PROPOSAL_CONFIRMATION`, accept `SELECT_CANDIDATE` / `SELECT_SLOT` / `CONFIRM_OPERATION` / `REJECT_OPERATION` and Spanish NL confirmations, preserve state across browser refresh, and keep ordinary RAG isolated on `NON_SCHEDULING` turns.

---

## 8. Test Execution Summary (FG.2 Latest Observed)

| Group                                      | Suites (Pass/Total) | Tests (Pass/Fail/Skip)                 | Environment                     | Evidence                                |
| ------------------------------------------ | ------------------: | -------------------------------------- | ------------------------------- | --------------------------------------- |
| TypeScript & ESLint (`core`, `api`, `web`) |                 3/3 | 0 errors                               | Host                            | `task-5821`                             |
| Production Builds (`api`, `web`)           |                 2/2 | 0 errors                               | Host                            | `task-5930`                             |
| Core Turn Use Cases                        |                 3/3 | 41 / 0 / 0                             | Host                            | `task-5827`                             |
| AI-13.11 + R1 + R2 Matrix                  |               12/12 | 43 / 0 / 0                             | Host (clock `2026-12-18`)       | `task-5899`                             |
| RAG & Conversation Regression              |               31/31 | 355 / 0 / 0                            | Host                            | `task-5905`                             |
| Frontend Scheduling & Assistant            |               62/62 | 706 / 0 / 0                            | Host (`jsdom`)                  | `task-5905`                             |
| Accessibility (`ui` + `web`)               |               13/13 | 221 / 0 / 0                            | Host (`jsdom`)                  | `task-5913`                             |
| Real Infra Connectivity (`r3-2`)           |                 1/1 | 4 / 0 / 0                              | Real Postgres + Ollama          | `task-5913`                             |
| Real Infra Backend Smoke (`r3-3`)          |                 0/1 | 2 / 2 / 0 (`DEF-FG2-01`)               | Real Postgres + Ollama          | `task-5924`                             |
| Real Infra Benchmark & Recovery (`r3-5`)   |                 1/1 | 3 / 0 / 0                              | Real Postgres + Ollama          | `task-5754` (R3.5)                      |
| Real Browser E2E (`R3.4`)                  |                   — | All 3 workflows + 4 actions + RAG pass | Real Chrome + API + DB + Ollama | `AI-13-R3-browser-validation-report.md` |

---

## 9. Real Staging Infrastructure Evidence

- **PostgreSQL:** `kinergy-demo-postgres` (`pgvector:pg16`, `:5433`, `kinergy_dev`), `CheckHealth()` `{ isHealthy: true, backend: 'postgres' }` (`33 ms`), `ai_langgraph_checkpoints` & `ai_scheduling_booking_operations` verified.
- **Ollama:** `qwen3:4b` (`Q4_K_M`, `2.5 GB`) + `bge-m3:latest` (`F16`, `1.2 GB`), `100% GPU`, `num_ctx=4096`.
- **Browser & API:** React `:4200` → NestJS `:3000/api/v1` with `AI_LANGGRAPH_ENABLED=true` scoped to test daemon only.

---

## 10. GPU/VRAM & PostgreSQL Connection-Pool Baselines

- **GPU/VRAM (`RTX 3060 Ti`, `8192 MiB`):** `1426 MiB` idle before load; `5004–5088 MiB` used with `qwen3:4b` (`3033 MB`) + `bge-m3` (`657 MB`) resident (`~2.9–3.0 GB` free, `44%–94%` util); Node heap `758 MB` → `740 MB` (no leak).
- **PostgreSQL Pool (`kinergy_dev`, `max_connections=100`):** `1` active / `12` idle initial → `23–24` idle steady-state across 40+ turns and `concurrency=2` (zero leaks/timeouts).
- **Latencies (`r3-5`, `N < 20`):** Initial availability median `9,502 ms`; booking `5,726.5 ms`; rescheduling `12,451.5 ms`; cancellation `7,283.5 ms`; multi-turn disambig+reject `5,177 ms`; ordinary RAG `20,519 ms`. Graph overhead (`AiMetricsService`): `145.1 ms` new / `79.0 ms` continued (`>95%` latency is local `qwen3:4b`).

---

## 11. Security & Authorization Assessment

- `ai-13-11-3-adversarial-security` passed in FG.2; `0` direct Prisma references in `graphs/` or `tools/`.
- Backend `TrustedAiContext` / `TrustedGraphExecutionContext` remains authoritative; browser reload clears in-memory JWT; invalid/expired/cross-conversation actions fail closed.

---

## 12. Reliability & Failure-Recovery Assessment

- `ai-13-11-4-runtime-reliability` and `r3-5` fault tests passed: Ollama unavailable (`LLMProviderUnavailableException`), timeout (`ProviderTimeoutException`), Postgres unavailable (`isHealthy: false`), backend restart checkpoint resume, duplicate `CONFIRM_OPERATION` idempotency, expired operation rejection (`EXPIRED`), and `concurrency=2` double-booking prevention (`1` booked).

---

## 13. Observability & Operational Readiness

- AI-11 Prometheus metrics (`ai_scheduling_graph_executions_total`, `ai_scheduling_graph_duration_ms`, `ai_scheduling_operations_total`, `ai_scheduling_security_events`) and `x-correlation-id` tracing are active.
- Blind spots documented: Prisma internal wait queue not exposed; `stream: false` TTFT unavailable; production Alertmanager rules must be configured prior to enablement.

---

## 14. Production Deployment & Rollback Assessment

- `AI_LANGGRAPH_ENABLED` defaults to `false`; rolling back from `true` to `false` disables LangGraph immediately with zero destructive DB rollback and preserves all `appointments` and `ai_conversations`.
- `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` is mandatory in `NODE_ENV=production`.
- `AI_LANGGRAPH_ENABLED` is process/environment-wide (not per-tenant).

---

## 15. Outstanding Defects & Residual Risks

| ID              | Severity                       | Component                                       | Description & Plan                                                                                                                                                                 |
| --------------- | ------------------------------ | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DEF-FG2-01`    | Medium                         | `SchedulingIntentExtractorService` / `qwen3:4b` | Probabilistic `EXTRACTION_SCHEMA_VALIDATION_FAILED` on terse phrasing in `r3-3` (`2/4` pass vs `3/3` in `r3-5`); fails closed cleanly. Monitor timeout/validation rates in canary. |
| `RISK-PROD-01`  | Mandatory Blocker (for `true`) | Production Infra & Ops                          | Target production DB migrations, dedicated GPU/Ollama capacity, Prometheus alerts, and canary isolation boundary must be verified before setting `AI_LANGGRAPH_ENABLED=true`.      |
| `DEF-FG1-02/03` | Low (UX)                       | `apps/web` chat UI                              | `"Conocimiento insuficiente"` banner under scheduling cards; `Nueva Conversación` retains draft text. Non-blocking UI polish backlog.                                              |

---

## 16. Final Acceptance Decision

**Decision:** **CONDITIONALLY ACCEPTED**

- **Immediate Deploy (`AI_LANGGRAPH_ENABLED=false`):** Approved.
- **Production Scheduling Enablement (`AI_LANGGRAPH_ENABLED=true`):** Conditioned on completing `RISK-PROD-01` (production DB migrations, GPU/Ollama sizing, Prometheus alerting, and canary boundary).

---

## 17. Controlled Rollout Recommendation

1. **Approved Scope:** Deploy code with `AI_LANGGRAPH_ENABLED=false`; enable `AI_LANGGRAPH_ENABLED=true` + `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres` only in an isolated canary/staging environment first.
2. **Operational Owner:** Platform / AI Operations + Backend AI Engineering.
3. **Success Indicators:** `ai_scheduling_graph_executions_total{status="COMPLETED"}`, `0` duplicate bookings, `OUTCOME_UNKNOWN == 0`, Postgres pool `< 60%` of `max_connections`.
4. **Abort / Rollback Criteria:** Any duplicate booking, `OUTCOME_UNKNOWN` spike, or `EXTRACTION_TIMEOUT` > `10%` → set `AI_LANGGRAPH_ENABLED=false`, restart API, and reconcile `ai_scheduling_booking_operations`.

---

## 18. Evidence Index & Traceability Matrix

| Artifact                         | Purpose                                                             | Path                                                                     |
| -------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Historical AI-13.11 Baseline     | Original acceptance & gap definitions                               | `docs/architecture/AI-13-appointment-agent-architecture.md` (Section 36) |
| R1 Acceptance Report             | `GAP-13.11-01` & `DEF-13.11.2-01`                                   | `docs/architecture/AI-13-R1-acceptance-report.md`                        |
| R2 Acceptance Report             | `GAP-13.11-02`                                                      | `docs/architecture/AI-13-R2-acceptance-report.md`                        |
| R3 Reports (`R3.1`–`R3.6`)       | Staging audit, baselines, smoke, browser, benchmark, `GAP-13.11-03` | `docs/architecture/AI-13-R3-*.md`                                        |
| FG.1 Audit & Traceability Matrix | Pre-execution audit & FG.2 plan                                     | `docs/architecture/AI-13-FG1-evidence-audit-and-scope.md`                |
| FG.2 Regression Report           | Latest repository test results                                      | `docs/architecture/AI-13-FG2-regression-validation-report.md`            |
| FG.3 Readiness Assessment        | Architecture, security, rollout & rollback                          | `docs/architecture/AI-13-FG3-production-readiness-assessment.md`         |
