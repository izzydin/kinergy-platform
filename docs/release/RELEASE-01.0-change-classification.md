# RELEASE-01.0 — Change Classification

**Date:** 2026-12-26  
**Scope:** Classification of all 115 modified and untracked files in the `main` working tree.

---

## Category Summary

| Category                                                     | Count |   Belongs in Release?    | Notes                                                                                                                                       |
| :----------------------------------------------------------- | :---: | :----------------------: | :------------------------------------------------------------------------------------------------------------------------------------------ |
| **1. DEMO-05 Completed Appointment-Booking Work**            |  22   |         **Yes**          | Timezone alignment (`America/La_Paz`), calendar cache invalidation, NL slot selection, and 6 DEMO-05 reports.                               |
| **2. Core Application Functionality (Recurrence Hardening)** |  48   |         **Yes**          | `AI-OPTIONAL-PRO-05B` recurrence command idempotency, UoW, validation, observability, and `RECURRENCE_API_ENABLED=false` guard.             |
| **3. Production Infrastructure & Deployment**                |  15   | **Yes (after test fix)** | `AI-OPTIONAL-PRO-05B.4.8` fail-closed secrets, TLS `sslmode=require`, least-privilege DB roles, CI compose checks.                          |
| **4. AI/RAG Implementation**                                 |   0   |            —             | No AI/RAG retrieval/ingestion files modified.                                                                                               |
| **5. LangGraph Implementation**                              |   5   |         **Yes**          | Included in Category 1 (`SchedulingClarificationGraph`, `SchedulingRoutingClassifierService`, `SchedulingSlotSelectionResolver` + 2 tests). |
| **6. Database Schema & Migrations**                          |   2   |         **Yes**          | `prisma/schema.prisma` + `20261224000003_add_recurrence_command_idempotency/migration.sql` (required by Category 2).                        |
| **7. Tests & Evaluation Artifacts**                          |   3   |  **Exclude / Restore**   | 3 `apps/api/src/ai/evaluation/results/*.json` files overwritten by `pnpm test:api` with new timestamps & unformatted JSON.                  |
| **8. Documentation**                                         |   7   |         **Yes**          | 6 `docs/demo/DEMO-05.*.md` reports + 1 `docs/deployment/AI-OPTIONAL-PRO-05B.4.8.3.0.7-isolated-verification-runbook.md`.                    |
| **9. Generated / Temporary Artifacts**                       |   0   |            —             | `infrastructure/docker/.local-tls/` is properly gitignored (`.gitignore`).                                                                  |
| **10. Unrelated / Unexplained Changes**                      |   0   |            —             | Every file maps cleanly to `DEMO-05`, `AI-OPTIONAL-PRO-05B`, or `test:api` evaluation output.                                               |

---

## Detailed Classification by Workstream

### Workstream A — DEMO-05 Appointment-Booking Work (22 files, including 5 LangGraph & 6 Docs)

- **Purpose:** End-to-end conversational booking in Cochabamba (`America/La_Paz`), calendar cache invalidation after `OPERATION_RESULT`, `Ver en calendario` navigation, and natural-language Spanish slot selection.
- **Dependencies:** Self-contained; no dependency on recurrence schema (`20261224000003`) or production TLS changes.
- **Files:**
  - _Frontend Timezone (`DEMO-05.1`):_ `apps/web/src/modules/scheduling/utils/calendar-date.utils.ts`, `week-view-grid.tsx`, `month-view-grid.tsx`, `schedule-maintenance-modal.tsx`, and 5 spec files (`calendar-date.utils.spec.ts`, `calendar-components.spec.tsx`, `scheduling-cross-feature-reliability.spec.tsx`, `recurrence-management.spec.tsx`, `calendar-page.spec.tsx`).
  - _Frontend Cache Invalidation & Navigation (`DEMO-05.2`):_ `apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`, `components/scheduling-outcome-card.tsx`, and 2 spec files (`scheduling-e2e-acceptance.spec.tsx`, `scheduling-confirmation-lifecycle.component.spec.tsx`).
  - _Backend LangGraph NL Slot Selection (`DEMO-05.3`):_ `apps/api/src/ai/agent/services/scheduling-slot-selection.resolver.ts`, `scheduling-routing-classifier.service.ts`, `graphs/scheduling-clarification.graph.ts`, and 2 spec files (`scheduling-slot-selection.resolver.spec.ts`, `scheduling-nl-slot-selection.workflow.spec.ts`).
  - _Documentation:_ `docs/demo/DEMO-05.{0,1,2,3,4.1,4.2}-*.md`.

### Workstream B — `AI-OPTIONAL-PRO-05B` Recurrence Hardening & Schema (50 files: 48 Core/API + 2 Prisma)

- **Purpose:** Adds PostgreSQL-backed idempotency (`RecurrenceCommandIdempotency`), `SchedulingUnitOfWork` atomicity, IANA timezone & date-order DTO validators, HTTP error mapping, and observability for recurring appointments, while keeping `RECURRENCE_API_ENABLED=false` by default.
- **Dependencies:** `packages/core/src/scheduling/*` and `apps/api/src/scheduling/*` depend on `prisma/schema.prisma` (`RecurrenceCommandIdempotency` model) and `prisma/migrations/20261224000003_add_recurrence_command_idempotency/migration.sql`.
- **Intentional & Release-Ready:** Yes. `PrismaRecurrenceIdempotencyAdapter` and `RecurrenceCommandIdempotency` are cleanly scoped and preserve `RECURRENCE_API_ENABLED=false`.

### Workstream C — `AI-OPTIONAL-PRO-05B.4.8` Production Infrastructure, TLS & Fail-Closed Config (15 files)

- **Purpose:** Removes hardcoded fallback secrets in `docker-compose.production.yml` and `docker-compose.staging.yml` (using `${VAR:?required}`), enforces `sslmode=require|verify-ca|verify-full` and `kinergy_app` DB user in `env.validation.ts` and `PrismaService`, updates `init-{prod,staging}-roles.sql`, adds `.gitignore` entry for `.local-tls/`, updates `.github/workflows/ci.yml` compose validation, and adds `docker-compose.production.{local,verify}.yml`, `generate-local-pg-tls.sh`, and `AI-OPTIONAL-PRO-05B.4.8.3.0.7-isolated-verification-runbook.md`.
- **Dependencies:** `env.validation.ts` + `PrismaService` TLS enforcement aligns with `docker-compose.production.yml`. Requires updating the outdated test fixture in `ai-14-4-canary-controls.spec.ts` before `pnpm validate` can pass.

### Excluded — Test-Generated Evaluation Output Artifacts (3 files)

- `apps/api/src/ai/evaluation/results/baseline-generation-controlled-dev-v1-draft.json`
- `apps/api/src/ai/evaluation/results/baseline-keyword-dev-v1-draft.json`
- `apps/api/src/ai/evaluation/results/kynergy-eval-v1-preflight-manifest.json`
- **Action:** Exclude from release commits and restore via `git checkout --` prior to committing.
