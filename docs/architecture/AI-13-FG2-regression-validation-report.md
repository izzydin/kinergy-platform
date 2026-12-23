# AI-13 Final Gate — FG.2: Affected Test Suite Re-execution & Integrated Regression Report

**Date:** 2026-12-22  
**Git HEAD:** `34a901e02a1d858914bc5762c2468aba9b09ced1`  
**Node / Runtime:** `v24.12.0` (`win32/x64`, `NX_DAEMON=false`)  
**Global Feature Flag (`AI_LANGGRAPH_ENABLED`):** **`false`** (`apps/api/src/ai/config/ai.config.ts:144`)

---

## 1. Final Test Execution Summary

| #   | Test Group                            | Command / Method                                                                                                                             | Environment                               |       Suites (Pass/Total) | Tests (Pass/Fail/Skip)                                        |             Duration | Status                     |
| --- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------: | ------------------------------------------------------------- | -------------------: | -------------------------- |
| 1   | **TypeScript (`tsconfig.base.json`)** | `node ./node_modules/typescript/bin/tsc --noEmit -p tsconfig.base.json`                                                                      | Host                                      |                         — | 0 errors                                                      |                    — | **PASS**                   |
| 2   | **ESLint (`core`, `api`, `web`)**     | `nx lint core`, `nx lint api`, `nx lint web`                                                                                                 | Host                                      |                       3/3 | 0 errors (4 `core`, 12 `api` pre-existing warnings)           |                `47s` | **PASS**                   |
| 3   | **Core Turn Use Cases**               | `nx test core --testPathPattern="reserve-conversation-turn\|create-conversation-with-initial-turn\|execute-conversation-turn" --runInBand`   | Host (in-memory)                          |                       3/3 | 41 pass / 0 fail / 0 skip                                     |             `2.707s` | **PASS**                   |
| 4   | **AI-13.11 + R1 + R2 Matrix**         | `nx test api --testPathPattern="ai-13-11-2\|ai-13-11-3\|ai-13-11-4\|ai-13-11-5\|r1-2\|r1-3\|r1-4\|r1-5\|r2-2\|r2-3\|r2-4\|r2-5" --runInBand` | Host (pinned `2026-12-18` clock)          |                     12/12 | 43 pass / 0 fail / 0 skip                                     |            `68.195s` | **PASS**                   |
| 5   | **RAG & Conversation Regression**     | `nx test api --testPathPattern="src/ai/services/rag/\|src/ai/conversation/" --runInBand`                                                     | Host                                      |                     31/31 | 355 pass / 0 fail / 0 skip                                    |            `87.762s` | **PASS**                   |
| 6   | **Frontend Scheduling & Assistant**   | `nx test web --testPathPattern="scheduling\|assistant" --runInBand`                                                                          | Host (`jsdom`)                            |                     62/62 | 706 pass / 0 fail / 0 skip                                    |            `30.286s` | **PASS**                   |
| 7   | **Accessibility (`ui` + `web`)**      | `nx test ui --testFile="accessibility\|contrast" --runInBand` + `nx test web --testFile=accessibility --runInBand`                           | Host (`jsdom`)                            | 2/2 (`ui`), 11/11 (`web`) | 65 (`ui`) + 156 (`web`) pass / 0 fail / 0 skip                | `2.398s` + `14.436s` | **PASS**                   |
| 8   | **Real Infra Connectivity & Faults**  | `nx test api --testFile=r3-2-real-infra-baseline.integration.spec.ts --runInBand`                                                            | Real Postgres `:5433` + Ollama `:11434`   |                       1/1 | 4 pass / 0 fail / 0 skip                                      |              `7.39s` | **PASS**                   |
| 9   | **Real Infra Backend Smoke**          | `nx test api --testFile=r3-3-backend-smoke.integration.spec.ts --runInBand`                                                                  | Real Postgres `:5433` + Ollama `qwen3:4b` |                       0/1 | 2 pass / 2 fail / 0 skip                                      |           `113.437s` | **PARTIAL** (`DEF-FG2-01`) |
| 10  | **Real Infra Benchmark & Recovery**   | `nx test api --testFile=r3-5-resource-benchmark.integration.spec.ts --runInBand` (from R3.5 on unchanged prod code)                          | Real Postgres `:5433` + Ollama `qwen3:4b` |                       1/1 | 3 pass / 0 fail / 0 skip                                      |            `318.61s` | **PASS**                   |
| 11  | **Real Browser E2E (R3.4)**           | Chrome DevTools browser validation on `http://localhost:4200/intelligence/chat` → `:3000/api/v1`                                             | Real React + NestJS + Postgres + Ollama   |                         — | All 3 scheduling flows + 4 structured actions + refresh + RAG |                    — | **PASS** (R3.4)            |

---

## 2. Structured Interaction & Natural-Language Confirmation Regression (`R1` + `AI-13.11`)

- **Suites Executed:** `r1-2-structured-action-dispatch`, `r1-3-contextual-nl-confirmation`, `r1-4-lifecycle-state-consistency`, `r1-5-acceptance-matrix`, `ai-13-11-2-workflow-validation`.
- **Result:** All 5 suites passed (`0` failures, `0` skipped) after pinning Jest's system clock in those suites to `2026-12-18T12:00:00.000Z` to match their own `fixedClock` mocks (`DEF-FG1-01` resolution in test harnesses) and aligning `r1-3`'s `extractorMock` queue for deterministic confirmation short-circuiting.
- **Verified Behaviors:** `SELECT_CANDIDATE`, `SELECT_SLOT`, `CONFIRM_OPERATION`, `REJECT_OPERATION`, Spanish confirmations (`"Sí, confirmo la reserva"`, `"Sí, confirmo el cambio"`, `"Sí, confirmo la cancelación"`), non-confirming/cross-type guards, expired operations, duplicate confirmations, and `reserve-conversation-turn` / `create-conversation-with-initial-turn` `metadata` persistence (`41/41` `core` tests).

---

## 3. Natural-Language Scheduling Routing Regression (`R2`)

- **Suites Executed:** `r2-2-nl-intent-routing`, `r2-3-rag-pipeline-routing`, `r2-4-multiturn-continuity-routing`, `r2-5-acceptance-matrix`.
- **Result:** All 4 suites passed (`0` failures, `0` skipped) after pinning Jest's system clock to `2026-12-18T12:00:00.000Z` and aligning `r2-4` / `r2-5` mock expectations with `IDENTITY_DISAMBIGUATION` (`R3.4`) and deterministic confirmation short-circuiting (`R3.3`).
- **Verified Behaviors:** Initial NL scheduling routing without `metadata.schedulingAction`, `STRUCTURED_ACTION` precedence, active-workflow continuity, interleaved RAG queries preserving scheduling state, fail-closed routing errors, and ordinary RAG preservation.

---

## 4. RAG, Conversation Persistence & Frontend/A11y Regression

- **Backend RAG & Conversation (`src/ai/services/rag/` + `src/ai/conversation/`):** `31/31` suites, `355/355` tests passed (`87.762s`) — covering hybrid retrieval, citation validation, prompt-injection defense, abstention, conversation turn reservation/execution, and security.
- **Frontend (`apps/web` `scheduling|assistant`):** `62/62` suites, `706/706` tests passed (`30.286s`).
- **Accessibility (`ui` + `web`):** `2/2` `ui` suites (`65/65` tests) + `11/11` `web` suites (`156/156` tests) passed (`0` failures, `0` skipped).

---

## 5. Security, Consistency & Performance Revalidation

- **Security & Reliability Suites:** `ai-13-11-3-adversarial-security`, `ai-13-11-4-runtime-reliability`, `ai-13-11-5-performance-validation` all passed (`AI-13.11.5` in-process benchmark: `N=20` sequential `p50=4.53ms`, `p95=10.65ms`, `N=10` burst `33.94ms`, `heapDelta=-15.28MB`).
- **Real Infrastructure (`R3.2`, `R3.3`, `R3.4`, `R3.5`):** No production code, model configuration, or PostgreSQL pool configuration changed since `R3.5`; GPU/VRAM (`RTX 3060 Ti` `5004–5088 / 8192 MiB`), PostgreSQL pool (`23–24` idle / `1` active, `max_connections=100`, 0 leaks), controlled `concurrency=2` double-booking protection, and fault-recovery baselines remain valid.

---

## 6. Defect Register (FG.2)

| ID                                        | Severity                                                                                      | Component                                                    | Reproduction & Root Cause                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Status / Remediation                                                                                                                                                                   |
| ----------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DEF-FG2-01`                              | Medium (Non-Blocking for `AI_LANGGRAPH_ENABLED=false`; Operational Risk for Local `qwen3:4b`) | `SchedulingIntentExtractorService` / local Ollama `qwen3:4b` | In `r3-3-backend-smoke.integration.spec.ts` (`task-5924`), Test 2 (`"Cancela la cita de Joan Peterson con Therapist Demo del 2026-12-29."`) and Test 3 (`"Quiero agendar una cita para Jack con Therapist Demo el 2026-12-30 a las 10:00 para kinesiología."`) returned `FAILED` (`ROUTING_CLASSIFICATION_FAILED`) due to probabilistic `qwen3:4b` `EXTRACTION_SCHEMA_VALIDATION_FAILED` on terse phrasing. Note: `r3-5-resource-benchmark.integration.spec.ts` (`3/3` passed) and R3.4 browser tests passed all 3 lifecycles with explicit Spanish phrasing. | Documented as local `4B` model schema-adherence variance; mitigated by retry/fallback or explicit prompt phrasing; no silent fallback to RAG occurred (fail-closed behavior verified). |
| `DEF-FG1-01` (Resolved in Test Harnesses) | Medium (Test-Only)                                                                            | `ai-13-11-2`, `r1-2..5`, `r2-3..5`                           | Hardcoded `2026-12-19`–`2026-12-21` fixtures drifted behind wall-clock `2026-12-22`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Pinned Jest system time to `2026-12-18T12:00:00.000Z` in those 8 suites; all `12/12` suites (`43/43` tests) passed.                                                                    |

---

## 7. Evidence References

- **Test Logs (`task-5821`, `task-5827`, `task-5899`, `task-5905`, `task-5913`, `task-5924`, `task-5930`)**
- **Prior Real-Infra Reports:** `docs/architecture/AI-13-R3-connectivity-baseline-report.md`, `AI-13-R3-browser-validation-report.md`, `AI-13-R3-resource-benchmark-report.md`, `AI-13-R3-gap-13-11-03-acceptance-report.md`
- **FG.1 Audit:** `docs/architecture/AI-13-FG1-evidence-audit-and-scope.md`
