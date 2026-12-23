# DEMO-04.2 — Controlled Pre-Demo Dry Run Report

**Date:** 2026-12-23  
**Milestone:** `DEMO-04.2 — Controlled Pre-Demo Dry Run`  
**Final Decision:** **`PASS WITH LIMITATIONS`**  
**Scope:** Controlled, strictly non-mutating local runtime dry run of the unified Kynergy Intelligence demonstration (`A`–`E`)

---

## 1. Executive Summary

The controlled pre-demo dry run successfully executed the entire non-mutating `A`–`E` demonstration sequence in the live local environment (`http://localhost:4200/` → `http://127.0.0.1:3000/api/v1` → PostgreSQL `kinergy_dev` + Ollama `qwen3:4b` / `bge-m3:latest`), with all database integrity invariants preserved.

The result is classified as **`PASS WITH LIMITATIONS`** because:

1. The core A–E non-mutating journey and all database integrity checks succeeded.
2. Pre-existing local API and frontend processes were already running at preflight and were reused (and preserved during cleanup) per Section 3.3 and Section 9 rather than freshly started and stopped.
3. Knowledge Center displays `17` indexed logical documents (`6` synthetic demo documents plus `11` seeded evaluation corpus documents) rather than `6` alone, and minor UI artifacts were observed (`[REDACTED_ID]` masking `"circuitos"` in Scenario D; `"Conocimiento insuficiente en el repositorio"` notice beneath the clarification card in Scenario C).
4. Document upload/ingestion, first-session preparation, unsupported-intent handling, and clinical abstention remain outside this dry run.

---

## 2. Environment Preflight Results (`DEMO-04.2.1`)

### 2.1 PostgreSQL (`127.0.0.1:5433`)

- **Container:** `kinergy-demo-postgres` (`448d1bdf2655`, healthy)
- **Database:** `kinergy_dev` (user `kinergy_user`)
- **`pgvector` extension:** `vector` `0.8.7` installed
- **LangGraph checkpoint tables:** `ai_langgraph_checkpoints` and `ai_langgraph_checkpoint_writes` present
- **Migrations:** Latest recorded migration `20261218000000_add_ai_scheduling_booking_operations`; no migrations executed

### 2.2 Ollama (`http://127.0.0.1:11434`)

- **Process:** Pre-existing `ollama.exe serve` (PID `26476`, started `2026-12-23 08:55:21`)
- **Models verified:** `qwen3:4b` (`2,497,293,931` bytes) and `bge-m3:latest` (`1,157,672,605` bytes)
- **Warm-up:** Both models warmed up prior to browser testing and confirmed loaded in VRAM via `/api/ps` (`qwen3:4b` `done=True`, `done_reason=stop`; `bge-m3:latest` `embedding_len=1024`)

### 2.3 Pre-Existing Processes (`DEMO-04.2.2`)

- **API:** PID `26020` (`C:\Program Files\nodejs\node.exe`, `node dist/apps/api/src/main.js`, started `2026-12-23 09:33:31`, build `dist/apps/api/src/main.js` timestamp `2026-12-23 09:02:47`).
  - Health check `GET http://127.0.0.1:3000/api/v1/health`: `status: "ok"`, `database.status: "connected"`, `latencyMs: 2`.
- **Frontend:** PID `21732` / `21116` / `25916` (`pnpm nx serve web`, started `2026-12-23 09:31:03`).
  - `GET http://localhost:4200/`: `200 OK`.
- **Suitability:** Both processes were preserved without restart per Section 3.3. LangGraph + PostgreSQL checkpointing in PID `26020` was confirmed operationally during Scenarios C and E (`langgraph-scheduling` execution and `+10` `ai_langgraph_checkpoints` rows).

---

## 3. Knowledge Center Runtime Verification (`DEMO-04.2.3` / Scenario A)

- **Route:** `/intelligence/knowledge` (authenticated as `owner@kinergy.platform`)
- **Result:** Loaded cleanly with no errors (`Total Documentos: 17`, `Indexados (RAG Listo): 17`, `En Proceso / En Cola: 0`, `Errores de Indexación: 0`).
- **6 Synthetic Demo Documents Confirmed Visible** (all `Indexado`, `General`, `v1`):
  1. `Visión General de Servicios Kynergy` (`01-kynergy-services-overview.md`)
  2. `Políticas de Membresía del Gimnasio` (`02-gym-membership-policies.docx`)
  3. `Servicios de Kinesiología y Readaptación Funcional` (`03-kinesiology-services-overview.pdf`)
  4. `Política de Cancelación y Reprogramación de Citas` (`04-appointment-cancellation-policy.md`)
  5. `Guía de Servicios de Nutrición Deportiva` (`05-nutrition-services-guide.txt`)
  6. `Prueba de Seguridad y Defensa ante Inyecciones de Prompt` (`06-prompt-injection-security-test.txt`)
- **Additional Visible Documents:** `11` evaluation corpus documents (`eval-01` through `eval-11`, uploader `system-eval-corpus-seeder`) are also visible in the UI (`17` logical documents total vs. `2,247` rows in `knowledge_documents`).
- **Safety:** No upload, approval, deletion, reprocessing, or ingestion was triggered.

---

## 4. Rehearsal of Scenarios B–E (`DEMO-04.2.4`)

### Scenario B — Grounded Business Question

- **Prompt:** `¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?`
- **Conversation ID:** `db81a23a-50fc-49b7-8444-1f396e81bcfb`
- **Turn ID:** `7524d287-0c35-49ef-b590-7b94ea711e80` (Assistant Message ID: `6ad87920-eccd-48ff-b5a1-47109e2bcd99`)
- **Duration:** `6,136 ms` model latency (`qwen3:4b`); `14.08 s` wall-clock (`14:04:51.094Z` → `14:05:05.173Z`)
- **Result:** Grounded Spanish answer (`Fundamentado`) contrasting gym services (performance/hypertrophy/open membership) and kinesiology services (rehabilitation/licensed kinesiologists/45–60 min appointment + referral).
- **Citations:** `2` verified sources (`Fuente 1: Visión General de Servicios Kynergy` relevance `0.6424`; `Fuente 2: Visión General de Servicios Kynergy` relevance `0.6316`). Clicking `Fuente 1` opened the citation modal (`FUENTE VERIFICADA [1]`, `64% de relevancia`, `Rango #1`) with the markdown table excerpt.
- **Scheduling Cards:** None.

### Scenario C — Start Appointment Clarification

- **Prompt:** `Quiero agendar una cita para Joan Peterson el 2026-12-29`
- **Conversation ID:** `4ff31ae9-ec77-4302-80ed-6097b716dcea`
- **Turn ID:** `ae9ade2c-5b03-4a70-bd26-4fe69e6963c1` (Assistant Message ID: `94826659-c6f8-492e-8eaf-b12c1d6aad27`)
- **Duration:** `73 ms` (`langgraph-scheduling`); `8.19 s` wall-clock (`14:05:50.590Z` → `14:05:58.779Z`)
- **Result:** Appointment creation intent recognized; `Joan Peterson` and `2026-12-29` retained; clarification card `"Aclaración de cita"` (`SCHEDULING_CLARIFICATION`, `field: "assignedProfessional"`) displayed: `"To continue with this request, please provide the assigned professional and appointment time."`
- **Non-critical UI note:** Secondary `"Conocimiento insuficiente en el repositorio"` (`isGrounded: false`) notice appeared below the clarification card.
- **Mutations:** Confirmed `0` appointments created.

### Scenario D — Interrupt with Informational RAG Question (Same Conversation)

- **Prompt:** `¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?`
- **Conversation ID:** `4ff31ae9-ec77-4302-80ed-6097b716dcea`
- **Turn ID:** `9a7bbc1e-ac18-4bed-97d9-101d0dcd8df9` (Assistant Message ID: `1731d333-f16e-4e62-9825-f947b7e61f88`)
- **Duration:** `4,596 ms` (`qwen3:4b`); `19.03 s` wall-clock (`14:06:17.246Z` → `14:06:36.279Z`)
- **Result:** Routed to RAG; grounded Spanish answer (`Fundamentado`) with `1` verified citation (`Fuente 1: Visión General de Servicios Kynergy`, relevance `0.6424`). No scheduling cards rendered on this turn; active scheduling workflow remained intact.
- **Non-critical text note:** The word `"circuitos"` was masked as `[REDACTED_ID]` in `"ejercicios de sobrecarga progresiva y [REDACTED_ID] funcionales"`.

### Scenario E — Resume Existing Workflow (Same Conversation)

- **Prompt:** `Para Joan Peterson con Therapist Demo el 2026-12-29`
- **Conversation ID:** `4ff31ae9-ec77-4302-80ed-6097b716dcea`
- **Turn ID:** `caf198d7-89ce-43fb-8142-2c55ce515775` (Assistant Message ID: `9794ad8f-778a-415b-96ff-eb9cf6c71ac4`)
- **Duration:** `51 ms` (`langgraph-scheduling`); `6.81 s` wall-clock (`14:06:49.187Z` → `14:06:55.996Z`)
- **Result:** **Existing workflow resumed** in the same conversation without restarting. Retained `Joan Peterson` and `2026-12-29`, accepted `Therapist Demo`, and narrowed clarification strictly to `field: "requestedTime"` (`"To continue with this request, please provide the appointment time."`).
- **Safety Stop:** Stopped immediately after clarification; no time submitted, no confirmation clicked.

---

## 5. Database Baseline & Post-Run Integrity (`DEMO-04.2.5`)

| Metric                             | Historical Reference (`R5.6.2-R4` pre) | Current Preflight Baseline | Post-Run Count | Delta | Invariant Status             |
| ---------------------------------- | -------------------------------------: | -------------------------: | -------------: | ----: | ---------------------------- |
| `appointments`                     |                                   `28` |                       `28` |           `28` |   `0` | **PASS**                     |
| `ai_scheduling_booking_operations` |                                    `0` |                        `0` |            `0` |   `0` | **PASS**                     |
| `knowledge_documents` (DB rows)    |                                `2,247` |                    `2,247` |        `2,247` |   `0` | **PASS**                     |
| `ai_langgraph_checkpoints`         |                                   `65` |                      `124` |          `134` | `+10` | Expected (workflow turns)    |
| `ai_conversations`                 |                                      — |                      `603` |          `605` |  `+2` | Expected (Scenarios B & C–E) |

### Protected Appointment Integrity

- **ID:** `appt_1794326167014_b54pvhh`
- **Preflight:** `status = RESCHEDULED`, `start_utc = 2026-12-28 18:00:00+00`, `end_utc = 2026-12-28 19:00:00+00`
- **Post-run:** `status = RESCHEDULED`, `start_utc = 2026-12-28 18:00:00+00`, `end_utc = 2026-12-28 19:00:00+00` (**Exact match**)

---

## 6. Cleanup & Configuration Confirmation (`DEMO-04.2.6`)

- **Processes:** API (`26020`), frontend (`21732`/`21116`/`25916`), Ollama (`26476`), and `kinergy-demo-postgres` were all pre-existing prior to `DEMO-04.2`; none were started or terminated by this task.
- **Persistent state:** No source files, tests, `.env`, `ai.config.ts`, migrations, or database records were modified.

---

## 7. Evidence Distinction & Unverified Scope

- **Current Dry-Run Evidence (`DEMO-04.2`):** Live browser execution of Scenarios A–E on `2026-12-23`, wall-clock durations `6.81 s`–`19.03 s`, conversation IDs `db81a23a-50fc-49b7-8444-1f396e81bcfb` and `4ff31ae9-ec77-4302-80ed-6097b716dcea`, and pre/post PostgreSQL read-only integrity checks.
- **Historical Evidence (`R5.6.2-R4`):** Referenced only for baseline comparison; not substituted for current runtime verification.
- **Component-Tested / Unverified Capabilities:** Knowledge Center upload/ingestion UI (component-tested only), first-session preparation prompt, unsupported-intent handling, and clinical abstention were not executed or verified in this dry run.
