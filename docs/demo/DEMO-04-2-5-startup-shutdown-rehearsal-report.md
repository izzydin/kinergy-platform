# DEMO-04.2.5 — Controlled Startup/Shutdown Rehearsal Report

**Date:** 2026-12-23  
**Milestone:** `DEMO-04.2.5 — Controlled Startup/Shutdown Rehearsal`  
**Final Decision:** **`PASS`**  
**Scope:** Operational startup, health/checkpointer verification, and controlled shutdown rehearsal (no source, `.env`, or database changes)

---

## 1. Initial Process and Port Inventory (Phase A — Preserved)

|    Port | State                  |        Owning PID | Process / Command                                                                   | Classification                |
| ------: | ---------------------- | ----------------: | ----------------------------------------------------------------------------------- | ----------------------------- |
|  `3000` | `Listen` (`::`)        |           `26020` | `node.exe` (`node dist/apps/api/src/main.js`)                                       | Pre-existing API process      |
|  `4200` | `Listen` (`::1`)       |           `25916` | `node.exe` (`nx/bin/run-executor.js`, `pnpm nx serve web`)                          | Pre-existing Frontend process |
|  `5433` | `Listen` (`::`, `::1`) | `11708` / `23004` | `com.docker.backend.exe` / `wslrelay.exe` (`kinergy-demo-postgres`, Up 3h, healthy) | Pre-existing PostgreSQL       |
| `11434` | `Listen` (`127.0.0.1`) |           `26476` | `ollama.exe serve`                                                                  | Pre-existing Ollama           |

---

## 2. Operator Authorization, Revalidation & Old Process Shutdown

1. **Operator Authorization Received:**
   - Initial authorization granted stopping pre-existing API PID `26020` (port `3000`) and Frontend PID `25916` / `pnpm nx serve web` process tree (port `4200`), excluding PostgreSQL and Ollama.
   - Follow-up operator approval (`"Aproved"`) authorized forced termination (`/F`) after Windows rejected non-forced `WM_CLOSE` (`taskkill` without `/F`) on headless `node.exe` processes.
2. **Revalidated Ownership Before Stop:**
   - Port `3000`: PID `26020` (`node dist/apps/api/src/main.js`).
   - Port `4200`: PID `25916` (`nx/bin/run-executor.js` inside `21732` `pnpm nx serve web` tree).
3. **Old Process Shutdown Evidence:**
   - Executed `taskkill /F /PID 26020` and `taskkill /F /PID 25916 /T`, `taskkill /F /PID 21116 /T`, `taskkill /F /PID 21732 /T`.
   - Verified ports `3000` and `4200` became free while PostgreSQL (`5433`) and Ollama (`11434`) remained running.

---

## 3. Fresh Controlled Startup & Runtime Verification (Phases B & C)

### 3.1 API Startup & PostgreSQL Checkpointer Evidence

- **Command:** Process-scoped environment (`AI_ENABLED=true`, `AI_LLM_PROVIDER=ollama`, `AI_EMBEDDING_PROVIDER=ollama`, `AI_OLLAMA_BASE_URL=http://127.0.0.1:11434`, `AI_CHAT_MODEL=qwen3:4b`, `AI_EMBEDDING_MODEL=bge-m3:latest`, `AI_LANGGRAPH_ENABLED=true`, `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`) + `node dist/apps/api/src/main.js`
- **Assigned PID:** `25648` (listening on port `3000`)
- **Startup Logs Confirmed:**
  - `[LangGraphRegistryService] Registered and compiled LangGraph 'scheduling.clarification' (checkpointer=postgres).`
  - `[AiModule] Kynergy Intelligence enabled with provider 'ollama'. Startup health probe is deferred.`
  - `[Bootstrap] 🚀 Application is running on: http://localhost:3000/api/v1`
- **API Health (`GET http://127.0.0.1:3000/api/v1/health`):** `status: "ok"`, `database.status: "connected"`, `latencyMs: 5`, `uptime: 14.77 s`.

### 3.2 Frontend Startup & Access Evidence

- **Command:** `pnpm nx serve web` (separate daemon process)
- **Assigned Listening PID:** `20640` (listening on port `4200`)
- **HTTP Verification:**
  - `GET http://localhost:4200/` → `StatusCode: 200` (`Length: 1014`)
  - `GET http://localhost:4200/intelligence/chat` → `StatusCode: 200` (`Length: 1014`)

### 3.3 Ollama Availability

- `GET http://127.0.0.1:11434/api/tags` confirmed `qwen3:4b` (`2,497,293,931` bytes) and `bge-m3:latest` (`1,157,672,605` bytes).

---

## 4. Controlled Shutdown & Post-Rehearsal Verification (Phases D & E)

- **Shutdown:** Terminated only task-started daemons (`task-2623` / API PID `25648` and `task-2624` / Frontend PID `20640`) via `manage_task` `kill`.
- **Final Port & Process Inventory:**
  - Ports `3000` and `4200`: **Free** (verified via `Get-NetTCPConnection`).
  - PIDs `25648` and `20640`: **Exited** (verified via `Get-Process`).
  - Port `5433` (PostgreSQL `kinergy-demo-postgres`, PIDs `11708`/`23004`): **Running and healthy**.
  - Port `11434` (Ollama, PID `26476`): **Running** with `qwen3:4b` and `bge-m3:latest` available.
- **Database & Configuration Confirmation:**
  - `appointments = 28`, `ai_scheduling_booking_operations = 0`, `knowledge_documents = 2247` (unchanged).
  - No migrations, database mutations, `.env` edits, or persistent configuration changes occurred.
