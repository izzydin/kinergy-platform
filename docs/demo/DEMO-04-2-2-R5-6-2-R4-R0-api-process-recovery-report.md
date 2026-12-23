# DEMO-04.2.2-R5.6.2-R4-R0 — Authorized Local API Process Recovery Report

**Decision:** `PASS`

---

## 1. Pre-Stop Target Process & Build Verification

- **Working Directory:** `C:\Projects\kinergy-platform`
- **Previous Port `3000` Owner:**
  - `PID`: `27476`
  - `Name`: `node.exe`
  - `CreationDate`: `22/12/2026 16:38:30`
  - `CommandLine`: `"C:\Program Files\nodejs\node.exe" dist/apps/api/src/main.js`
- **Compiled Build Artifact:**
  - `dist\apps\api\src\main.js` `LastWriteTime`: `22/12/2026 17:47:22`
  - Verified newer than the relevant R5.6.2-R2/R3/R3-R1 source updates:
    - `scheduling-turn-router.service.ts`: `17:44:31`
    - `scheduling-clarification.graph.ts`: `17:41:35`
    - `rag-turn-pipeline.adapter.ts`: `17:30:25`

---

## 2. Graceful Stop of Authorized Process (`PID 27476`)

- Stopped `PID 27476` gracefully (previous daemon `task-1418` exited).
- Verified exit and port release:
  - `PID_27476_EXISTS=False`
  - `PORT_3000_LISTEN=False`

---

## 3. Restarted Local Demo API Process

Started latest compiled build (`node dist/apps/api/src/main.js`) as a process-scoped daemon (`task-1793`), logging to `api-demo-r562-r4.log`, with process-scoped environment overrides only (`.env` and `apps/api/src/ai/config/ai.config.ts` untouched):

- `AI_ENABLED=true`
- `AI_LLM_PROVIDER=ollama`
- `AI_EMBEDDING_PROVIDER=ollama`
- `AI_OLLAMA_BASE_URL=http://127.0.0.1:11434`
- `AI_CHAT_MODEL=qwen3:4b`
- `AI_EMBEDDING_MODEL=bge-m3:latest`
- `AI_LANGGRAPH_ENABLED=true`
- `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`

### New Process Identity

- `NEW_PORT_3000_PID`: `23208`
- `Name`: `node.exe`
- `CreationDate`: `22/12/2026 18:12:55`
- `CommandLine`: `"C:\Program Files\nodejs\node.exe" dist/apps/api/src/main.js`

---

## 4. Runtime Health, Checkpointer, Frontend & Ollama Verification

- **API Health Endpoint:**
  `{"status":"ok","timestamp":"2026-12-22T22:13:14.158Z","uptime":18.313314,"database":{"status":"connected","latencyMs":2}}`
- **Frontend (`http://localhost:4200/`):** `WEB_STATUS=200` (daemon `task-716`)
- **Startup Logs (`api-demo-r562-r4.log`):**
  - `[Nest] 23208 - 22/12/2026, 6:12:58 p.m. LOG [InstanceLoader] PrismaModule dependencies initialized +0ms`
  - `[Nest] 23208 - 22/12/2026, 6:12:58 p.m. LOG [InstanceLoader] AiModule dependencies initialized +2ms`
  - `[Nest] 23208 - 22/12/2026, 6:12:58 p.m. LOG [LangGraphRegistryService] Registered and compiled LangGraph 'scheduling.clarification' (checkpointer=postgres).`
  - `[Nest] 23208 - 22/12/2026, 6:12:58 p.m. LOG [AiModule] Kynergy Intelligence enabled with provider 'ollama'. Startup health probe is deferred.`
  - `[Nest] 23208 - 22/12/2026, 6:12:58 p.m. LOG [NestApplication] Nest application successfully started +0ms`
  - `[Nest] 23208 - 22/12/2026, 6:12:58 p.m. LOG [Bootstrap] 🚀 Application is running on: http://localhost:3000/api/v1`
- **Ollama (`http://127.0.0.1:11434/api/tags`):**
  - `qwen3:4b` (`size: 2497293931`)
  - `bge-m3:latest` (`size: 1157672605`)

---

## 5. Database Baseline & Protected Appointment Integrity

- **Baseline Counts:**
  - `appointments=28`
  - `ai_scheduling_booking_operations=0`
  - `ai_langgraph_checkpoints=55`
  - `knowledge_documents=17`
- **Protected Appointment:**
  `{"id":"appt_1794326167014_b54pvhh","status":"RESCHEDULED","type":"TREATMENT","startTime":"2026-12-28T18:00:00.000Z","endTime":"2026-12-28T19:00:00.000Z"}`

---

## 6. Conclusion

The stale API process (`PID 27476`) was safely stopped and replaced by the latest compiled build (`PID 23208`) with PostgreSQL LangGraph checkpointing (`checkpointer=postgres`) and Ollama (`qwen3:4b`, `bge-m3:latest`) active in the isolated demo process. The environment is ready to proceed to `DEMO-04.2.2-R5.6.2-R4` upon explicit continuation.
