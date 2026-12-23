# DEMO-04.2.1 — Post-Dry-Run Findings Audit

**Date:** 2026-12-23  
**Milestone:** `DEMO-04.2.1 — Post-Dry-Run Findings Audit`  
**Executive Decision:** **`READY FOR REMEDIATION PLANNING`**  
**Scope:** Strictly read-only technical audit of Findings A–D from `DEMO-04.2 — Controlled Pre-Demo Dry Run`

---

## 1. Executive Summary

All four findings from `DEMO-04.2` have been traced to verified implementation and database evidence. None represent data corruption, authorization bypass, or appointment-mutation defects, and none require architectural redesign. Two small, narrowly scoped code remediations (Finding B and Finding C) plus one documentation update (Finding A) and a clean startup/shutdown rehearsal (Finding D) will resolve all observed issues prior to the client demonstration.

---

## 2. Finding A — Knowledge Center Document Count (`17` vs `6` vs `2,247`)

- **Root Cause (Confirmed):**
  1. The demo account `owner@kinergy.platform` (`id: a74eb9bd-bf86-4061-b2b0-caa8badd31bf`) belongs to `tenant_id = 'tenant-kinergy-main'`.
  2. PostgreSQL `knowledge_documents` holds `2,247` rows across all tenants (`tenant-alpha`: `1,203`, `tenant-beta`: `600`, `tenant-gamma`: `200`, `tenant-kinergy-main`: `17`, plus `sec_tenant_*` test tenants).
  3. Within `tenant-kinergy-main`, all `17` `ACTIVE` documents share `visibilityScope = ALL_STAFF` and consist of:
     - `6` synthetic demo documents (uploaded `2026-11-28` by `a74eb9bd-bf86-4061-b2b0-caa8badd31bf`).
     - `11` Tier-2 evaluation corpus documents (`eval-01` through `eval-11`), idempotently seeded into `tenant-kinergy-main` by `seedTier2CorpusIdempotently()` (`apps/api/src/ai/evaluation/tier2-corpus-seeder.service.ts:78-115`, `uploadedBy = 'system-eval-corpus-seeder'`).
  4. The Knowledge Center UI (`use-knowledge-library-filters.ts`, `knowledge-library-toolbar.tsx`) supports filtering by title (`q`), `visibilityScope`, `mimeType`, and date range, with no uploader or demo-vs-eval category filter.
- **Root-Cause Confidence:** **High (Confirmed)**
- **Severity:** **LOW** (Documentation mismatch; no functional, security, or data-integrity impact)
- **Demo Impact:** Does not block the client demonstration, though saying "only 6 documents exist in the Knowledge Center" contradicts the `Total Documentos: 17` counter visible on screen.
- **Recommended Remediation (Documentation-only):** **Keep all 17 documents visible and update the presenter runbook and client guide** to explain that `tenant-kinergy-main` displays `17` indexed documents (`6` core demo documents + `11` evaluation-corpus documents). Do **not** hide or delete `eval-01..11` in the database or add artificial auth/tenant filtering, which could disrupt Tier-2 evaluation suites.
- **Verification:** Re-read updated docs against the Knowledge Center UI (`Total Documentos: 17`).

---

## 3. Finding B — Unexpected `[REDACTED_ID]` Replacement (`"circuitos"`)

- **Root Cause (Confirmed):**
  - `ConversationPrivacyGuardService.CI_DNI_MRN_PATTERN` (`apps/api/src/ai/services/rag/conversation-privacy-guard.service.ts:32-33`):
    ```ts
    /\b(?:c\.?i\.?|cédula(?:\s+de\s+identidad)?|dni|mrn|historia\s+cl[ií]nica\s*(?:nro\.?|n[°º#:]|id)?|nro\.?\s*de\s*ficha|ssn|pasaporte)\s*[:#-]?\s*[a-z0-9-]{5,20}\b/gi;
    ```
  - Because `c\.?i\.?` matches `"ci"` (case-insensitive) and `\s*[:#-]?\s*` allows **zero** delimiter/whitespace characters, any 7–22 character word starting with `ci` (such as `"circuitos"` = `"ci"` + `""` + `"rcuitos"`) matches `[a-z0-9-]{5,20}\b` and is replaced with `'[REDACTED_ID]'` in `validateAndSanitizeResponse()` (`apps/api/src/ai/services/rag/conversation-privacy-guard.service.ts:211-218`), called by `RAGOrchestratorService` (`apps/api/src/ai/services/rag/rag-orchestrator.service.ts:693`).
  - Note: `CI_DNI_MRN_PATTERN` is also used in `evaluatePrompt()` and `sanitizeHistoryMessages()`; `SchedulingTurnRouterService` does not call `validateAndSanitizeResponse()`.
- **Root-Cause Confidence:** **High (Confirmed)**
- **Severity:** **MEDIUM** (False-positive redaction corrupting ordinary Spanish words like `"circuitos"` in RAG answers; no security leak)
- **Demo Impact:** Non-blocking, but visibly degrades answer quality in Scenarios B/D.
- **Recommended Remediation (Backend):** Tighten `CI_DNI_MRN_PATTERN` so an identifier prefix (`c.i.`, `dni`, `mrn`, `ssn`, etc.) requires either a separator/whitespace (`(?:\s+|[:#-]\s*)`) or an explicit punctuated prefix (`c\.i\.`) before `[a-z0-9-]{5,20}\b`, rather than matching bare `"ci"` concatenated directly with letters.
- **Security Regression Risk & Required Tests:** Must preserve redaction of real IDs (`CI 12345678`, `CI: 12345678`, `C.I.12345678`, `DNI-12345678`, `MRN 998877`, `SSN 123-45-6789`) while adding unit tests in `conversation-privacy-boundaries.spec.ts` proving ordinary Spanish words (`circuitos`, `ciudadano`, `cinturón`, `científico`) are not redacted.

---

## 4. Finding C — Grounding Notice on Scheduling Clarification

- **Root Cause (Confirmed):**
  - On scheduling turns, `RAGTurnPipelineAdapter` / `SchedulingTurnRouterService` returns `isGrounded: false` (`apps/api/src/ai/adapters/rag/rag-turn-pipeline.adapter.ts:67, 118, 162, 210, 294, 315, 342`), which is persisted in `metadata.isGrounded` (`packages/core/src/ai/application/use-cases/execute-conversation-turn.use-case.ts:155, 394, 533`).
  - In the frontend, `AssistantMessage` (`apps/web/src/modules/intelligence/assistant/components/assistant-message.tsx:64-69, 137-160`) sets:
    ```ts
    const isAbstention =
      isTerminalSuccess &&
      (message.grounded === false || ...);
    ```
    and renders `data-testid="insufficient-knowledge-banner"` (`"Conocimiento insuficiente en el repositorio"`) without checking whether the message is a structured scheduling interaction (`message.schedulingInteraction` or `message.schedulingInteractionInvalid`).
  - Because `isAbstention` triggers on `message.grounded === false` regardless of response type, any terminal `success` scheduling clarification message carrying `grounded: false` displays the RAG insufficient-knowledge banner.
- **Root-Cause Confidence:** **High (Confirmed)**
- **Severity:** **MEDIUM** (Misleading UI banner implying the scheduling request lacked repository knowledge)
- **Demo Impact:** Non-blocking, but confusing to clients during Scenario C.
- **Recommended Remediation (Frontend):** Update `AssistantMessage` (`apps/web/src/modules/intelligence/assistant/components/assistant-message.tsx`) so `isAbstention` is `false` whenever `Boolean(message.schedulingInteraction || message.schedulingInteractionInvalid)` is true. Keep backend `isGrounded: false` and RAG abstention logic untouched so RAG grounding safeguards remain intact.
- **Required Tests:** Component test in `apps/web/src/modules/intelligence/__tests__/intelligence-rag-failure-ux.spec.tsx` (or scheduling interaction spec) verifying that a `success` message with `schedulingInteraction` and `grounded: false` renders the scheduling card without `insufficient-knowledge-banner`, while ordinary RAG abstentions with `grounded: false` still render the banner.

---

## 5. Finding D — Pre-Existing Process Reuse

- **Root Cause (Confirmed):**
  - During `DEMO-04.2`, API PID `26020` (`StartTime 09:33:31`) and Frontend PIDs `21732`/`21116`/`25916` (`StartTime 09:31:03`) were already running, so `DEMO-04.2` preserved them per Sections 3.3 and 9.
  - PostgreSQL checkpointing and LangGraph execution were confirmed operationally through Scenarios C and E (`langgraph-scheduling` responses and `ai_langgraph_checkpoints` increasing `124` → `134`).
  - However, Windows process inspection did not directly read PID `26020`'s environment block, and fresh terminal startup (`node dist/apps/api/src/main.js` with process-scoped env vars + `pnpm nx serve web` in a separate terminal) plus clean shutdown were not exercised in `DEMO-04.2`.
- **Root-Cause Confidence:** **High (Confirmed)**
- **Severity:** **LOW** (Operational verification gap only)
- **Recommended Remediation & Startup Rehearsal:** Perform a brief, controlled startup/shutdown rehearsal when ports `3000` and `4200` are free (or after the operator explicitly stops the pre-existing demo processes), verifying API startup logs, `GET /api/v1/health`, frontend `http://localhost:4200`, and clean termination of only the task-started processes.

---

## 6. Recommended Remediation Order & Granular Tasks

1. **Task 1 — Backend Privacy Guard Regex Fix (Finding B, MEDIUM):**
   - Tighten `CI_DNI_MRN_PATTERN` in `conversation-privacy-guard.service.ts` + add unit tests in `conversation-privacy-boundaries.spec.ts` (including `"circuitos"` and real `CI`/`DNI`/`MRN`/`SSN` regression cases).
2. **Task 2 — Frontend Scheduling Abstention Banner Guard (Finding C, MEDIUM):**
   - Guard `isAbstention` in `assistant-message.tsx` against `schedulingInteraction` / `schedulingInteractionInvalid` + add component regression test.
3. **Task 3 — Demo Documentation Alignment (Finding A, LOW):**
   - Update `DEMO-04-presenter-runbook.md` and `DEMO-04-client-demonstration-guide.md` to reflect the `17` visible Knowledge Center documents (`6` demo + `11` evaluation corpus).
4. **Task 4 — Controlled Startup/Shutdown Rehearsal (Finding D, LOW):**
   - Execute once ports `3000` and `4200` are clear (requires operator sign-off if pre-existing processes must be stopped first).

_(Tasks 1, 2, and 3 are independent and can be executed in any order; Task 4 should run after rebuilding `api`/`web` if Tasks 1–2 are implemented.)_

---

## 7. Unverified Scope & Read-Only Confirmation

- **Unverified capabilities:** Knowledge Center upload/ingestion UI (component-tested only), first-session preparation prompt, unsupported-intent handling, clinical abstention, and fresh API/frontend terminal startup/shutdown.
- **Read-only confirmation:** No application source code, tests, existing documentation, `.env`, configuration files, database records, migrations, or running processes were modified during this audit.
