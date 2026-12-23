# DEMO-04.2.1-R5.6.1-RECOVERY — Controlled Local API Restart and Readiness Verification Report

- **Date:** 2026-12-22
- **Milestone:** `DEMO-04.2.1-R5.6.1-RECOVERY`
- **Explicit Decision:** **`READY`**

---

## 1. Explicit Decision

**`READY`**

The stale local demo API process (`PID 23936`) on port `3000` was verified, gracefully terminated, and replaced with `PID 27476` running the latest compiled build (`dist/apps/api/src/main.js`, `2026-12-22 12:03:18`) with process-scoped `AI_ENABLED=true`, `AI_LANGGRAPH_ENABLED=true`, and `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`. LangGraph registered with `checkpointer=postgres`, API health and frontend reachability passed, and all PostgreSQL baseline counts and the protected appointment remain unchanged.

---

## 2. Pre-Stop Process Verification

- **Repository Working Directory:** `C:\Projects\kinergy-platform`
- **Port `3000` Owner:** `PID 23936`
- **Executable & Command Line:** `node.exe` — `"C:\Program Files\nodejs\node.exe" dist/apps/api/src/main.js`
- **Stale Process Creation Time:** `22/12/2026 10:21:32`
- **Artifact & Source Timestamps:**
  - `dist/apps/api/src/main.js`: `22/12/2026 12:03:18`
  - `apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts`: `22/12/2026 11:27:24`
  - `apps/api/src/ai/agent/services/scheduling-entity-normalizer.service.ts`: `22/12/2026 11:07:49`
  - `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`: `22/12/2026 11:07:49`

---

## 3. Authorized Process Termination Evidence

- Gracefully stopped `PID 23936` (`CloseMainWindow()` + `Stop-Process -Id 23936` without `-Force`).
- Verified termination:
  - `PID_23936_EXISTS=False`
  - `PORT_3000_LISTEN=False`
- PostgreSQL, Ollama, and the Vite frontend on port `4200` were not terminated.

---

## 4. New Process Identity and Startup Time

- **New PID:** `27476` (`task-1418`)
- **Executable & Command Line:** `node.exe` — `"C:\Program Files\nodejs\node.exe" dist/apps/api/src/main.js`
- **Listening Port:** `3000`
- **Process Start Time:** `22/12/2026 16:38:30`
- **Log File:** `C:\Users\MI EQUIPO\.gemini\antigravity\brain\9f4b8904-3ea0-4b85-b51a-126fed281265\scratch\api-demo-r561-recovery.log`

---

## 5. Build Freshness Evidence

- Compiled artifact `dist/apps/api/src/main.js` was built at `22/12/2026 12:03:18` (after the `11:07:49`–`11:27:24` `R5.1`–`R5.3` source edits).
- New API process `PID 27476` started at `22/12/2026 16:38:30`, strictly after the `12:03:18` build, and loaded with zero build or module errors.

---

## 6. Runtime Configuration Verification (Secrets Redacted)

Applied strictly to the `PID 27476` PowerShell process (not persisted to `.env`, `ai.config.ts`, or Windows environment variables):

- `AI_ENABLED=true`
- `AI_LLM_PROVIDER=ollama`
- `AI_EMBEDDING_PROVIDER=ollama`
- `AI_OLLAMA_BASE_URL=http://127.0.0.1:11434`
- `AI_CHAT_MODEL=qwen3:4b`
- `AI_EMBEDDING_MODEL=bge-m3:latest`
- `AI_LANGGRAPH_ENABLED=true`
- `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`

---

## 7. LangGraph Registration and Checkpointer Evidence

Observed in `api-demo-r561-recovery.log` (`PID 27476`):

- `[InstanceLoader] PrismaModule dependencies initialized +0ms`
- `[LangGraphRegistryService] Registered and compiled LangGraph 'scheduling.clarification' (checkpointer=postgres).`
- `[AiModule] Kynergy Intelligence enabled with provider 'ollama'. Startup health probe is deferred.`
- `[NestApplication] Nest application successfully started +1ms`
- `[Bootstrap] 🚀 Application is running on: http://localhost:3000/api/v1`

No fatal errors, no Prisma/database connection errors, and no fallback to an in-memory checkpointer occurred.

---

## 8. API and Frontend Health Checks

- **API Health (`GET http://127.0.0.1:3000/api/v1/health`):**
  - `{"status":"ok","timestamp":"2026-12-22T20:38:47.820Z","uptime":17.1515311,"database":{"status":"connected","latencyMs":4}}`
- **Frontend (`GET http://localhost:4200/`):** `HTTP 200`

---

## 9. PostgreSQL Before/After Data-Safety Comparison

| Resource                                             |                                              R5.6.1 Preflight Baseline |                                          Post-Recovery Read-Only Check |     Delta |
| ---------------------------------------------------- | ---------------------------------------------------------------------: | ---------------------------------------------------------------------: | --------: |
| `appointments`                                       |                                                                   `28` |                                                                   `28` |       `0` |
| `ai_scheduling_booking_operations`                   |                                                                    `0` |                                                                    `0` |       `0` |
| `ai_langgraph_checkpoints`                           |                                                                   `40` |                                                                   `40` |       `0` |
| Protected appointment (`appt_1794326167014_b54pvhh`) | `RESCHEDULED`, `TREATMENT`, `2026-12-28T18:00:00.000Z`–`19:00:00.000Z` | `RESCHEDULED`, `TREATMENT`, `2026-12-28T18:00:00.000Z`–`19:00:00.000Z` | Unchanged |

---

## 10. Warnings, Limitations, or Unexpected Behavior

- None. `[AiModule]` logs `Startup health probe is deferred.` as expected by design; live Ollama inference will be exercised in `R5.6.1`.

---

## 11. Exact Next Action

Await review and approval of this recovery report, then re-execute **`DEMO-04.2.1-R5.6.1`** (Integrated Browser Regression: Policy Classification and Availability Extraction).
