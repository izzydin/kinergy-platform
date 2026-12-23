# DEMO-04.1.1 — Final Documentation Corrections Report

**Date:** 2026-12-23  
**Milestone:** `DEMO-04.1.1 — Final Documentation Corrections`  
**Decision:** `ACCEPTED`  
**Scope:** Documentation-only corrections to `DEMO-04-presenter-runbook.md` and `DEMO-04-client-demonstration-guide.md`

---

## 1. Files Modified

- `docs/demo/DEMO-04-presenter-runbook.md`
- `docs/demo/DEMO-04-client-demonstration-guide.md`

_(Report created: `docs/demo/DEMO-04-1-1-final-documentation-corrections-report.md`)_

---

## 2. Corrections Made

### 2.1 Workflow-Continuity Failure Recovery (`DEMO-04-presenter-runbook.md`, Section 4)

- Replaced the prior fallback instruction that suggested starting a new conversation and repeating Sections C–E when workflow resumption fails.
- Documented the required fail-closed recovery protocol:
  1. Stop the continuity demonstration and do not claim workflow continuity succeeded.
  2. Preserve the failed run's conversation identifier and available diagnostic evidence.
  3. Do not repeatedly resubmit the same turn or start a new conversation/workflow as a workaround, and never present a new conversation as proof of resuming an existing workflow.
  4. If appropriate, show previously recorded `R5.6.2-R4` evidence, clearly identified as a prior regression rather than the current live session.

### 2.2 30-Second Execution Budget Clarification (`DEMO-04-presenter-runbook.md`, Sections 3 & 4)

- Clarified that the scheduling pipeline uses a shared `30,000 ms` (`30 s`) backend execution budget, while recorded end-to-end turns took approximately `7–18` seconds (`6.9 s` to `18.0 s`).
- Explicitly stated that the `30,000 ms` budget is an execution boundary rather than a guaranteed frontend response-time SLA, and that user-visible behavior depends on frontend polling, network conditions, provider availability, and failure handling.
- Removed any implication that responses are guaranteed to terminate or appear in the UI at exactly `30` seconds.

### 2.3 Knowledge Center Verification Boundaries (`DEMO-04-presenter-runbook.md` & `DEMO-04-client-demonstration-guide.md`, Section A)

- Consistently stated across both documents that:
  - Only the 6 existing logical synthetic documents are shown.
  - The upload/ingestion UI is implemented and component-tested, but was **not** runtime-verified in the latest integrated browser regression (`R5.6.2-R4`).
  - No new document upload, approval, deletion, reprocessing, or live document ingestion is part of the client demonstration.

### 2.4 Separate Service Startup Instructions (`DEMO-04-presenter-runbook.md`, Section 1.2)

- Made explicit that:
  - PostgreSQL (`kinergy-demo-postgres`, port `5433`) and Ollama (`http://127.0.0.1:11434`) must already be available.
  - The API is started in its own terminal after applying process-scoped environment variables.
  - The frontend (`pnpm nx serve web`) is started in a separate terminal.
  - No persistent environment (`.env`) or configuration files (`ai.config.ts`) are modified.
  - The startup procedure belongs to the separately authorized pre-demo dry run.

### 2.5 Unsupported Scope Claims (`DEMO-04-presenter-runbook.md` & `DEMO-04-client-demonstration-guide.md`, Section B)

- Reinforced in both documents that first-session preparation, unsupported-intent handling, and clinical abstention were **not** verified in the latest integrated browser regression (`R5.6.2-R4`) and remain labeled strictly as rehearsal candidates pending separate verification.

---

## 3. Verification & Constraints Confirmation

- **Verified prompts & demonstration sequence unchanged:** Confirmed. The 5-section non-mutating sequence (`A`–`E`) and all three verified prompts (`¿Cuál es la diferencia entre los servicios del gimnasio y los de kinesiología en el centro?`, `Quiero agendar una cita para Joan Peterson el 2026-12-29`, and `Para Joan Peterson con Therapist Demo el 2026-12-29`) remain identical across both documents.
- **No runtime, source, test, configuration, or database state changed:** Confirmed. No application source files, tests, `.env`, configuration files, fixtures, or database records were modified; no services were started, stopped, or restarted; no tests or builds were executed.

---

## 4. Final Decision

**`ACCEPTED`** — All five required accuracy and operational-safety corrections have been applied to `docs/demo/DEMO-04-presenter-runbook.md` and `docs/demo/DEMO-04-client-demonstration-guide.md`, preserving structure, Spanish client-facing tone, verified prompts, and strict documentation-only boundaries.
