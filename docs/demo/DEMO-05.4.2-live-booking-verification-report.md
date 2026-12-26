# DEMO-05.4.2 — Complete Live Browser-to-API Booking Verification Report

**Date:** 2026-12-26  
**Overall Verdict:** **`PASS`**

All 12 acceptance criteria succeeded using the real local application stack: **live Chrome DevTools browser interaction → real NestJS API → live Ollama (`qwen3:4b`) → real PostgreSQL (`kinergy_dev`)**.

---

## 1. Started Services and Process Information

| Service                           | Command / Startup                                                                                                                                                                                                                                                                                                             | Endpoint                                                      | Disposition                  |
| :-------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------ | :--------------------------- |
| **PostgreSQL** _(pre-existing)_   | `kinergy-demo-postgres` (Docker, 41 migrations up to date)                                                                                                                                                                                                                                                                    | `127.0.0.1:5433` (`kinergy_dev`)                              | Left running (pre-existing). |
| **Ollama** _(task-started)_       | `ollama serve`                                                                                                                                                                                                                                                                                                                | `http://127.0.0.1:11434`                                      | Stopped after verification.  |
| **NestJS API** _(task-started)_   | `pnpm nx build api` → `node dist/apps/api/src/main.js` with process-scoped `AI_ENABLED=true`, `AI_LLM_PROVIDER=ollama`, `AI_EMBEDDING_PROVIDER=ollama`, `AI_CHAT_MODEL=qwen3:4b`, `AI_EMBEDDING_MODEL=bge-m3:latest`, `AI_LANGGRAPH_ENABLED=true`, `LANGGRAPH_CHECKPOINTER_PROVIDER=postgres`, `RECURRENCE_API_ENABLED=false` | `http://127.0.0.1:3000/api/v1` (`status: ok`, DB `connected`) | Stopped after verification.  |
| **Vite Web SPA** _(task-started)_ | `pnpm nx serve web`                                                                                                                                                                                                                                                                                                           | `http://localhost:4200/` (`HTTP 200`)                         | Stopped after verification.  |

---

## 2. Model Availability and Live Inference Evidence

- **`GET http://127.0.0.1:11434/api/tags`:** Confirmed `qwen3:4b` and `bge-m3:latest` available locally.
- **Warm-up Inference (`POST /api/generate` with `model: "qwen3:4b"`):** Completed (`done: true`).
- **Live Conversational Inference:** All 5 conversational turns in conversation `e9198e36-25ac-411d-bacf-07e2a51549bd` executed against live Ollama `qwen3:4b` and PostgreSQL LangGraph checkpoints.

---

## 3. Pre-Booking Baseline & Browser-to-API Request Sequence

- **Pre-Booking Read-Only Check (`2027-01-05`):**
  - `GET /api/v1/scheduling/appointments?startDate=2027-01-05T04:00:00.000Z&endDate=2027-01-06T03:59:59.999Z` → `PRE_BOOKING_APPT_COUNT=0`.
  - `GET /api/v1/scheduling/rooms` → `room-seed-kinesio-01`, `room-seed-consult-02`, `studio-b-facility` all `AVAILABLE`.
- **Browser-to-API Sequence (Logged in as `owner@kinergy.platform`):**
  1. `POST /api/v1/auth/login` → `201`
  2. `POST /api/v1/ai/conversations` (Turn 1) → `201` (`Conversation ID: e9198e36-25ac-411d-bacf-07e2a51549bd`)
  3. `POST /api/v1/ai/conversations/e9198e36-25ac-411d-bacf-07e2a51549bd/turns` (Turns 2–5) → `201`
  4. `GET /api/v1/ai/conversations/e9198e36-25ac-411d-bacf-07e2a51549bd/messages` → `200`
  5. `GET /api/v1/scheduling/appointments?startDate=2027-01-04T04%3A00%3A00.000Z&endDate=2027-01-11T03%3A59%3A59.999Z` → `200`

---

## 4. Availability Slots Returned (`America/La_Paz`)

After resolving two clarification turns from the live LLM (`"Me refiero al profesional llamado Therapist Demo."` and `"El tipo de servicio es TREATMENT."`), `scheduling-availability-card` rendered **10 of 57** available slots for `Therapist Demo` on `2027-01-05` (`facilityTimeZone: America/La_Paz`), starting with:

1. `08:00–09:00` (`room-seed-kinesio-01`, `2027-01-05T12:00:00.000Z` – `2027-01-05T13:00:00.000Z`)
2. `08:00–09:00` (`room-seed-consult-02`, `2027-01-05T12:00:00.000Z` – `2027-01-05T13:00:00.000Z`)
3. `08:00–09:00` (`studio-b-facility`, `2027-01-05T12:00:00.000Z` – `2027-01-05T13:00:00.000Z`)
4. `08:30–09:30` through `09:30–10:30` across the three active rooms.

---

## 5. Natural-Language Selection, Proposal, Confirmation & Outcome

- **Natural-Language Selection (Turn 4, typed in composer without clicking buttons):** `"Quiero el primero."`
- **Resolved Proposal (`PROPOSAL_CONFIRMATION`, before confirmation):**
  - `operationId`: `bkop_4b9e974e-8c3c-4abd-9c94-478daa757c3a`
  - `status`: `AWAITING_CONFIRMATION`
  - `beneficiaryLabel`: `Jane Doe` | `professionalLabel`: `Therapist Demo` | `serviceLabel`: `TREATMENT`
  - `slotLabel`: `2027-01-05T12:00:00.000Z - 2027-01-05T13:00:00.000Z` (`2027-01-05`, `08:00–09:00 America/La_Paz`)
- **Explicit Confirmation (Turn 5):** `"Sí, confirmo la reserva."`
- **`OPERATION_RESULT` & UI Card (`scheduling-result-card`):**
  - `outcome`: `CREATED`, `operationType`: `BOOK`, `appointmentId`: **`appt_1798293842519_ytogv5r`**
  - Visible text: `"Cita confirmada y creada exitosamente (ID: appt_1798293842519_ytogv5r) para Jane Doe con Therapist Demo."`
  - `"Ver en calendario"` button rendered.
  - Chat Outcome Screenshot: `C:\Users\MI EQUIPO\.gemini\antigravity\brain\93abd1bc-8eec-4794-b60b-c819ed6438c1\.system_generated\steps\113\media_0.png`

---

## 6. Persisted Appointment & Calendar Visibility Evidence

- **API Persistence Check (`GET /api/v1/scheduling/appointments/appt_1798293842519_ytogv5r`):**
  - `POST_BOOKING_RANGE_COUNT=1` (exactly one appointment created on `2027-01-05`).
  - `id`: `"appt_1798293842519_ytogv5r"`
  - `tenantId`: `"tenant-kinergy-main"`
  - `clientId`: `"cli-seed-jane-01"`
  - `therapistId`: `"usr-demo-therapist-001"`
  - `roomId`: `"room-seed-kinesio-01"`
  - `type`: `"TREATMENT"`
  - `status`: `"SCHEDULED"`
  - `ownershipStatus`: `"VERIFIED"`
  - `startTime`: `"2027-01-05T12:00:00.000Z"` (`08:00 AM America/La_Paz`)
  - `endTime`: `"2027-01-05T13:00:00.000Z"` (`09:00 AM America/La_Paz`)
- **SPA Calendar Navigation & Cache Invalidation:**
  - Clicked `"Ver en calendario"` → navigated to `/scheduling` within the same SPA session (no page reload), firing `GET /api/v1/scheduling/appointments` (`200 OK`) and displaying `"Appointment: 8:00 AM – 9:00 AM, Jane Doe. Status: SCHEDULED"` on `TUE 5` (`Jan 4, 2027 – Jan 10, 2027`).
  - Calendar Screenshot: `C:\Users\MI EQUIPO\.gemini\antigravity\brain\93abd1bc-8eec-4794-b60b-c819ed6438c1\.system_generated\steps\129\media_0.png`
  - Browser Recording: `C:\Users\MI EQUIPO\.gemini\antigravity\brain\93abd1bc-8eec-4794-b60b-c819ed6438c1\recording.mp4`

---

## 7. Controlled Cleanup Result

- **Cancellation API Call:** `POST /api/v1/scheduling/appointments/appt_1798293842519_ytogv5r/cancel` with `{"reason":"Local DEMO-05.4.2 verification cleanup"}` → `CANCELLED_STATUS=CANCELLED`.
- **Post-Cleanup Verification:** `GET /api/v1/scheduling/appointments?startDate=2027-01-05T04:00:00.000Z&endDate=2027-01-06T03:59:59.999Z` → `ACTIVE_AFTER_CLEANUP=0`.

---

## 8. Warnings, Limitations & Repository Defaults Check

- **LLM Clarification Turns:** In Turn 1, `qwen3:4b` initially flagged `"Therapist Demo"` as ambiguous with a role name and `"tratamiento"` as unmapped to `AppointmentTypeEnum` (`TREATMENT`), requiring two brief clarification turns before `AVAILABILITY_SLOTS` rendered. Once slots were shown, `"Quiero el primero."` and `"Sí, confirmo la reserva."` resolved cleanly without extra turns.
- **Expected Console 401/404:** Browser console logged initial pre-login `401` on silent refresh and `404` responses from `/feedback` polling on unrated messages; zero uncaught JS exceptions or scheduling errors occurred.
- **Repository Defaults Unchanged:** `AI_LANGGRAPH_ENABLED=false` and `RECURRENCE_API_ENABLED=false` remain unchanged in `.env` and `apps/api/src/config/env.validation.ts`.
