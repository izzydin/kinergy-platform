# RELEASE-01.4 — Commit Preparation and Final Boundary Verification

**Preparation Date:** 2026-12-26  
**Scope:** Preparation-only commit manifest and boundary verification (no files staged, formatted, or committed)  
**Verdict:** **READY FOR COMMIT EXECUTION**

---

## 1. Executive Summary

This manifest converts the `RELEASE-01.3` audit into an exact, executable **6-commit sequence** that separates evaluation test isolation, whitespace-only JSON formatting, release documentation, recurrence/idempotency (`AI-OPTIONAL-PRO-05B`), production PostgreSQL TLS & secrets hardening (`AI-OPTIONAL-PRO-05B.4.8`), and conversational booking (`DEMO-05`).

- **Current working tree:** `0` staged, `76` modified tracked files, `46` untracked files (`122` total before creating this report; `123` total including this report).
- **Commit 1 discrepancy resolved:** `RELEASE-01.3` grouped evaluation isolation, JSON formatting, and release docs under a single commit with an imprecise `13`-file count. This manifest splits them into **Commit 1** (`3` files), **Commit 2** (`3` JSON files), and **Commit 3** (`8` release reports).
- **Feature-flag defaults preserved:** `AI_LANGGRAPH_ENABLED=false` and `RECURRENCE_API_ENABLED=false`.
- **Every changed/untracked file** has an explicit commit assignment and explicit `git add -- <paths>` command (no `git add .`).

---

## 2. Current Git Baseline

Verified via read-only Git inspection prior to writing this report:

- **Branch:** `main`
- **HEAD:** `f1654851bcb208757f557230f356da59872aca70` (`feat(scheduling): enforce tenant ownership and transactional recurrence uow`)
- **Staged Files:** `0`
- **Modified Tracked Files:** `76`
- **Untracked Files (non-ignored, before this report):** `46`
- **Deleted / Renamed Files:** `0`
- **Evaluation Results Diff (`git diff -- apps/api/src/ai/evaluation/results/`):** Empty (no modifications to tracked baseline JSONs)

---

## 3. Differences from RELEASE-01.3

| Metric             | RELEASE-01.3 Baseline | RELEASE-01.4 Baseline | Delta | Explanation                                                                |
| ------------------ | --------------------- | --------------------- | ----- | -------------------------------------------------------------------------- |
| Staged             | `0`                   | `0`                   | `0`   | No staging performed                                                       |
| Modified tracked   | `76`                  | `76`                  | `0`   | Identical tracked modifications                                            |
| Untracked          | `45`                  | `46`                  | `+1`  | Creation of `docs/release/RELEASE-01.3-final-worktree-and-commit-audit.md` |
| Total (pre-report) | `121`                 | `122`                 | `+1`  | Expected audit report only                                                 |

No unexpected modifications, deletions, or untracked artifacts were introduced since `RELEASE-01.3`.

---

## 4. Commit 1 — Evaluation Test Isolation Manifest

**Commit Message:** `fix(ai): isolate evaluation test outputs from tracked artifacts`  
**Total Files:** `3` (`3` modified, `0` untracked)

| Path                                                                                      | Git Status | Purpose                                                                                                | Reason for Inclusion                                    | Dependencies | Necessary |
| ----------------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- | ------------ | --------- |
| `apps/api/src/ai/evaluation/__tests__/baseline-generation-evaluation.integration.spec.ts` | `M`        | Redirects runtime generation eval output to `os.tmpdir()` and asserts SHA-256 immutability of baseline | Prevents `pnpm test:api` from mutating tracked JSON     | None         | Yes       |
| `apps/api/src/ai/evaluation/__tests__/baseline-keyword-evaluation.integration.spec.ts`    | `M`        | Redirects runtime keyword eval output to `os.tmpdir()` and asserts SHA-256 immutability of baseline    | Prevents `pnpm test:api` from mutating tracked JSON     | None         | Yes       |
| `apps/api/src/ai/evaluation/__tests__/human-review-cli.spec.ts`                           | `M`        | Redirects CLI preflight manifest test output to `os.tmpdir()` and asserts SHA-256 immutability         | Prevents `pnpm test:api` from mutating tracked manifest | None         | Yes       |

**Explicitly excluded:** `apps/api/src/ai/evaluation/__tests__/live-ollama-generation-baseline.integration.spec.ts` (skipped by default; unchanged) and the 3 baseline JSONs in `apps/api/src/ai/evaluation/results/`.

---

## 5. Commit 2 — Formatting-Only Baseline Artifacts Manifest

**Commit Message:** `chore(ai): format baseline evaluation artifacts`  
**Total Files:** `3` (currently clean `HEAD`-tracked files; formatted via Prettier immediately before staging)

| Path                                                                                  | Current Git Status | Current SHA-256                                                    | Purpose                        | Reason for Inclusion          | Necessary |
| ------------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------ | ------------------------------ | ----------------------------- | --------- |
| `apps/api/src/ai/evaluation/results/baseline-generation-controlled-dev-v1-draft.json` | Clean (`HEAD`)     | `151D8E1AC36A1728275F9A51CC6578B6AA65FF2C9A153A6093600EBB287BDDAA` | Controlled generation baseline | Only formatting blocker (1/3) | Yes       |
| `apps/api/src/ai/evaluation/results/baseline-keyword-dev-v1-draft.json`               | Clean (`HEAD`)     | `4800C12A6C734988DEE5F985D9601A115D3B748F0878F78D48FB9972D484DC80` | Keyword retrieval baseline     | Only formatting blocker (2/3) | Yes       |
| `apps/api/src/ai/evaluation/results/kynergy-eval-v1-preflight-manifest.json`          | Clean (`HEAD`)     | `2DBA947E10C6896DEAF32CC1F6932DE2C914619CE5EEB9E26182D49AD837EF5B` | Eval preflight manifest        | Only formatting blocker (3/3) | Yes       |

**Pre-commit verification:** In `RELEASE-01.3`, all 3 files passed `JSON.parse()` and `JSON.stringify(parsed, null, 2)` had `semanticallyIdentical: true` (whitespace-only change). `pnpm format:check` confirmed these 3 files are the sole formatting blockers across the entire repository.

---

## 6. Commit 3 — Release Documentation Decision and File List

**Decision:** Commit the `RELEASE-01.0` through `RELEASE-01.4` governance reports in a **dedicated documentation commit** (`docs(release): add release audit, remediation, and commit preparation reports`), rather than bundling them with functional changes or leaving them untracked.

- **Rationale:** Keeping audit/commit-plan artifacts separate from code commits preserves clean `git log` / `git bisect` history while keeping the release branch free of untracked documentation.

**Total Files:** `8` (`0` modified, `8` untracked)

| Path                                                                        | Git Status | Purpose                                      | Reason for Inclusion | Dependencies | Necessary   |
| --------------------------------------------------------------------------- | ---------- | -------------------------------------------- | -------------------- | ------------ | ----------- |
| `docs/release/RELEASE-01.0-change-classification.md`                        | `??`       | Initial workstream classification            | Release audit trail  | None         | Recommended |
| `docs/release/RELEASE-01.0-commit-plan.md`                                  | `??`       | Initial commit plan                          | Release audit trail  | None         | Recommended |
| `docs/release/RELEASE-01.0-validation-failure-analysis.md`                  | `??`       | Root-cause analysis of format & SSL failures | Release audit trail  | None         | Recommended |
| `docs/release/RELEASE-01.0-working-tree-inventory.md`                       | `??`       | Initial worktree inventory                   | Release audit trail  | None         | Recommended |
| `docs/release/RELEASE-01.1-validation-remediation-report.md`                | `??`       | Pre-commit validation remediation report     | Release audit trail  | None         | Recommended |
| `docs/release/RELEASE-01.2-evaluation-artifact-isolation.md`                | `??`       | Eval artifact isolation report               | Release audit trail  | Commit 1     | Recommended |
| `docs/release/RELEASE-01.3-final-worktree-and-commit-audit.md`              | `??`       | Final worktree & commit audit report         | Release audit trail  | None         | Recommended |
| `docs/release/RELEASE-01.4-commit-preparation-and-boundary-verification.md` | `??`       | Executable commit manifest (this file)       | Release audit trail  | None         | Recommended |

---

## 7. Commit 4 — Recurrence Commit Manifest (`AI-OPTIONAL-PRO-05B`)

**Commit Message:** `feat(scheduling): add recurrence command idempotency and transactional hardening`  
**Total Files:** `72` (`46` modified, `26` untracked)

- **Prisma Schema & Migration (`2`):**
  - `M` `prisma/schema.prisma`
  - `??` `prisma/migrations/20261224000003_add_recurrence_command_idempotency/migration.sql` (depends on `20261224000002_add_recurrence_occurrence_uniqueness`)
- **Core Scheduling Domain, Application & Infrastructure (`38`: `25` modified, `13` untracked):**
  - `M` `packages/core/src/scheduling/application/appointment/commands/create-appointment.command.ts` (adds `correlationId?: string` to `TrustedAppointmentCommandContext` used by recurrence command mappers)
  - `M` `packages/core/src/scheduling/application/shared/application-result.ts`
  - `M` `packages/core/src/scheduling/application/shared/index.ts`
  - `??` `packages/core/src/scheduling/application/shared/recurrence-idempotency.port.ts`
  - `M` `packages/core/src/scheduling/application/shared/tenant-appointment-lookup.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/index.ts`
  - `??` `packages/core/src/scheduling/application/recurrence/recurrence-application-error.ts`
  - `??` `packages/core/src/scheduling/application/recurrence/recurrence-observability.port.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/commands/create-recurrence-series.command.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/commands/edit-future-occurrences.command.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/commands/generate-recurring-occurrences.command.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/handlers/cancel-recurrence-series.handler.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/handlers/create-recurrence-series.handler.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/handlers/edit-future-occurrences.handler.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/handlers/edit-single-occurrence.handler.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/handlers/generate-recurring-occurrences.handler.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/handlers/skip-recurrence-occurrence.handler.ts`
  - `M` `packages/core/src/scheduling/domain/exceptions/index.ts`
  - `M` `packages/core/src/scheduling/domain/exceptions/scheduling.exception.ts`
  - `??` `packages/core/src/scheduling/domain/exceptions/duplicate-occurrence.exception.ts`
  - `??` `packages/core/src/scheduling/domain/exceptions/idempotency.exceptions.ts`
  - `??` `packages/core/src/scheduling/domain/exceptions/recurrence-occurrence-conflict.exception.ts`
  - `M` `packages/core/src/scheduling/domain/recurrence/recurrence-series.aggregate.ts`
  - `M` `packages/core/src/scheduling/domain/repositories/recurrence-series.repository.ts`
  - `M` `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/index.ts`
  - `M` `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-appointment.repository.ts`
  - `M` `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-recurrence-series.repository.ts`
  - `??` `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-recurrence-idempotency.adapter.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/handlers/create-recurrence-series.handler.spec.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/recurrence-exceptions.integration.spec.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/recurrence-pipeline-qa.integration.spec.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/transactional-recurrence-uow.spec.ts`
  - `??` `packages/core/src/scheduling/application/recurrence/edit-future-rollback.live.integration.spec.ts`
  - `??` `packages/core/src/scheduling/application/recurrence/recurrence-command-idempotency.spec.ts`
  - `??` `packages/core/src/scheduling/application/recurrence/recurrence-error-propagation.spec.ts`
  - `??` `packages/core/src/scheduling/application/recurrence/recurrence-lifecycle-remediation.spec.ts`
  - `??` `packages/core/src/scheduling/application/recurrence/recurrence-lifecycle.live.integration.spec.ts`
  - `??` `packages/core/src/scheduling/application/recurrence/recurrence-observability.spec.ts`
  - `M` `packages/core/src/scheduling/domain/services/resource-conflict-hardening.integration.spec.ts`
  - `M` `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-scheduling-persistence.spec.ts`
  - `M` `packages/core/src/scheduling/infrastructure/persistence/scheduling-performance-benchmark.spec.ts`
- **API Scheduling Module, Controllers, DTOs, Filters, Observability & Tests (`32`: `20` modified, `12` untracked):**
  - `M` `apps/api/src/scheduling/scheduling.module.ts`
  - `M` `apps/api/src/scheduling/controllers/recurring-appointments.controller.ts`
  - `M` `apps/api/src/scheduling/dto/index.ts`
  - `M` `apps/api/src/scheduling/dto/cancel-recurrence-series.dto.ts`
  - `M` `apps/api/src/scheduling/dto/create-recurrence-series.dto.ts`
  - `M` `apps/api/src/scheduling/dto/edit-future-occurrences.dto.ts`
  - `M` `apps/api/src/scheduling/dto/edit-single-occurrence.dto.ts`
  - `M` `apps/api/src/scheduling/dto/recurrence-response.dto.ts`
  - `M` `apps/api/src/scheduling/dto/skip-occurrence.dto.ts`
  - `M` `apps/api/src/scheduling/dto/zod-schemas.ts`
  - `??` `apps/api/src/scheduling/dto/date-order.validator.ts`
  - `??` `apps/api/src/scheduling/dto/generate-recurring-occurrences.dto.ts`
  - `??` `apps/api/src/scheduling/dto/iana-timezone.validator.ts`
  - `??` `apps/api/src/scheduling/dto/recurrence-command.mapper.ts`
  - `??` `apps/api/src/scheduling/dto/recurrence-idempotency-header.ts`
  - `M` `apps/api/src/scheduling/filters/index.ts`
  - `M` `apps/api/src/scheduling/filters/scheduling-exception.filter.ts`
  - `??` `apps/api/src/scheduling/filters/recurrence-http-error.mapper.ts`
  - `??` `apps/api/src/scheduling/observability/nestjs-recurrence-observability.adapter.ts`
  - `M` `apps/api/src/scheduling/__tests__/recurring-appointments.controller.spec.ts`
  - `M` `apps/api/src/scheduling/__tests__/recurring-appointments.integration.spec.ts`
  - `M` `apps/api/src/scheduling/__tests__/scheduling-business-workflows.e2e.spec.ts`
  - `M` `apps/api/src/scheduling/__tests__/scheduling-uow-di.spec.ts`
  - `??` `apps/api/src/scheduling/__tests__/recurring-appointments.correlation-http.integration.spec.ts`
  - `??` `apps/api/src/scheduling/__tests__/recurring-appointments.flag-integration.spec.ts`
  - `??` `apps/api/src/scheduling/__tests__/recurring-appointments.idempotency-postgres.integration.spec.ts`
  - `M` `apps/api/src/scheduling/dto/__tests__/recurring-appointments-validation.spec.ts`
  - `??` `apps/api/src/scheduling/filters/__tests__/recurrence-http-error.mapper.spec.ts`
  - `??` `apps/api/src/scheduling/observability/__tests__/nestjs-recurrence-observability.adapter.spec.ts`

_(Count check: `2 + 41 + 29 = 72` files; `46` modified + `26` untracked.)_

---

## 8. Commit 5 — TLS/Security Commit Manifest (`AI-OPTIONAL-PRO-05B.4.8` + SSL Fixture)

**Commit Message:** `chore(security): enforce production postgres tls and fail-closed compose secrets`  
**Total Files:** `16` (`12` modified, `4` untracked)

- **Production TLS & Env Validation (`5` modified):**
  - `M` `apps/api/src/config/env.validation.ts` (enforces `kinergy_app`, `sslmode=require|verify-ca|verify-full`, rejects `DATABASE_SSL=false` in prod, keeps `RECURRENCE_API_ENABLED=false` & `AI_LANGGRAPH_ENABLED=false`)
  - `M` `apps/api/src/platform/persistence/prisma/prisma.service.ts` (fail-closed constructor check)
  - `M` `apps/api/src/config/env.validation.spec.ts`
  - `M` `apps/api/src/config/__tests__/secrets-configuration-security.spec.ts`
  - `M` `apps/api/src/ai/agent/__tests__/ai-14-4-canary-controls.spec.ts` (aligns `validProdBaseEnv.DATABASE_URL` to `kinergy_app` + `?sslmode=require`)
- **Compose, SQL Role Init, CI & Gitignore (`7` modified, `4` untracked):**
  - `M` `.env.example`
  - `M` `.gitignore` (ignores `infrastructure/docker/.local-tls/`)
  - `M` `.github/workflows/ci.yml`
  - `M` `docker-compose.production.yml`
  - `M` `docker-compose.staging.yml`
  - `M` `infrastructure/docker/init-prod-roles.sql`
  - `M` `infrastructure/docker/init-staging-roles.sql`
  - `??` `docker-compose.production.local.yml`
  - `??` `docker-compose.production.verify.yml`
  - `??` `infrastructure/scripts/generate-local-pg-tls.sh`
  - `??` `docs/deployment/AI-OPTIONAL-PRO-05B.4.8.3.0.7-isolated-verification-runbook.md`

---

## 9. Commit 6 — DEMO-05 Commit Manifest

**Commit Message:** `feat(scheduling): align facility timezone, invalidate calendar cache, and add nl slot selection`  
**Total Files:** `24` (`15` modified, `9` untracked)

- **API NL Slot Selection (`2` modified, `3` untracked):**
  - `??` `apps/api/src/ai/agent/services/scheduling-slot-selection.resolver.ts`
  - `M` `apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts`
  - `M` `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`
  - `??` `apps/api/src/ai/agent/__tests__/scheduling-slot-selection.resolver.spec.ts`
  - `??` `apps/api/src/ai/agent/__tests__/scheduling-nl-slot-selection.workflow.spec.ts`
- **Web Facility Timezone & Calendar Cache Invalidation (`13` modified):**
  - `M` `apps/web/src/modules/scheduling/utils/calendar-date.utils.ts`
  - `M` `apps/web/src/modules/scheduling/components/week-view-grid.tsx`
  - `M` `apps/web/src/modules/scheduling/components/month-view-grid.tsx`
  - `M` `apps/web/src/modules/scheduling/components/rooms/schedule-maintenance-modal.tsx`
  - `M` `apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`
  - `M` `apps/web/src/modules/intelligence/assistant/components/scheduling-outcome-card.tsx`
  - `M` `apps/web/src/modules/scheduling/utils/__tests__/calendar-date.utils.spec.ts`
  - `M` `apps/web/src/modules/scheduling/components/__tests__/calendar-components.spec.tsx`
  - `M` `apps/web/src/modules/scheduling/components/__tests__/recurrence-management.spec.tsx`
  - `M` `apps/web/src/modules/scheduling/components/__tests__/scheduling-cross-feature-reliability.spec.tsx`
  - `M` `apps/web/src/modules/scheduling/routes/__tests__/calendar-page.spec.tsx`
  - `M` `apps/web/src/modules/intelligence/assistant/__tests__/scheduling-confirmation-lifecycle.component.spec.tsx`
  - `M` `apps/web/src/modules/intelligence/assistant/__tests__/scheduling-e2e-acceptance.spec.tsx`
- **DEMO-05 Reports (`6` untracked):**
  - `??` `docs/demo/DEMO-05.0-end-to-end-booking-readiness-audit.md`
  - `??` `docs/demo/DEMO-05.1-facility-timezone-alignment-report.md`
  - `??` `docs/demo/DEMO-05.2-calendar-query-invalidation-report.md`
  - `??` `docs/demo/DEMO-05.3-natural-language-slot-selection-report.md`
  - `??` `docs/demo/DEMO-05.4.1-live-booking-verification-readiness-report.md`
  - `??` `docs/demo/DEMO-05.4.2-live-booking-verification-report.md`

---

## 10. Exact Commit Order and Staging Commands

> [!IMPORTANT]
> Never use `git add .` or directory wildcards. Stage only the explicit file paths listed per commit.

1. **Commit 1 — Evaluation test isolation** (`fix(ai): isolate evaluation test outputs from tracked artifacts`)

   ```powershell
   git add -- `
     apps/api/src/ai/evaluation/__tests__/baseline-generation-evaluation.integration.spec.ts `
     apps/api/src/ai/evaluation/__tests__/baseline-keyword-evaluation.integration.spec.ts `
     apps/api/src/ai/evaluation/__tests__/human-review-cli.spec.ts
   git commit -m "fix(ai): isolate evaluation test outputs from tracked artifacts"
   ```
   - _Depends on:_ None.

2. **Commit 2 — Formatting-only baseline artifacts** (`chore(ai): format baseline evaluation artifacts`)

   ```powershell
   npx prettier --write `
     apps/api/src/ai/evaluation/results/baseline-generation-controlled-dev-v1-draft.json `
     apps/api/src/ai/evaluation/results/baseline-keyword-dev-v1-draft.json `
     apps/api/src/ai/evaluation/results/kynergy-eval-v1-preflight-manifest.json
   git add -- `
     apps/api/src/ai/evaluation/results/baseline-generation-controlled-dev-v1-draft.json `
     apps/api/src/ai/evaluation/results/baseline-keyword-dev-v1-draft.json `
     apps/api/src/ai/evaluation/results/kynergy-eval-v1-preflight-manifest.json
   git commit -m "chore(ai): format baseline evaluation artifacts"
   ```
   - _Depends on:_ Commit 1 (so subsequent eval test runs do not overwrite the formatted baselines).

3. **Commit 3 — Release documentation** (`docs(release): add release audit, remediation, and commit preparation reports`)

   ```powershell
   git add -- `
     docs/release/RELEASE-01.0-change-classification.md `
     docs/release/RELEASE-01.0-commit-plan.md `
     docs/release/RELEASE-01.0-validation-failure-analysis.md `
     docs/release/RELEASE-01.0-working-tree-inventory.md `
     docs/release/RELEASE-01.1-validation-remediation-report.md `
     docs/release/RELEASE-01.2-evaluation-artifact-isolation.md `
     docs/release/RELEASE-01.3-final-worktree-and-commit-audit.md `
     docs/release/RELEASE-01.4-commit-preparation-and-boundary-verification.md
   git commit -m "docs(release): add release audit, remediation, and commit preparation reports"
   ```
   - _Depends on:_ Commit 2 (so `pnpm format:check` passes cleanly on the whole repo).

4. **Commit 4 — Recurrence and idempotency** (`feat(scheduling): add recurrence command idempotency and transactional hardening`)

   ```powershell
   git add -- `
     prisma/schema.prisma `
     prisma/migrations/20261224000003_add_recurrence_command_idempotency/migration.sql `
     packages/core/src/scheduling/application/appointment/commands/create-appointment.command.ts `
     packages/core/src/scheduling/application/shared/application-result.ts `
     packages/core/src/scheduling/application/shared/index.ts `
     packages/core/src/scheduling/application/shared/recurrence-idempotency.port.ts `
     packages/core/src/scheduling/application/shared/tenant-appointment-lookup.ts `
     packages/core/src/scheduling/application/recurrence/index.ts `
     packages/core/src/scheduling/application/recurrence/recurrence-application-error.ts `
     packages/core/src/scheduling/application/recurrence/recurrence-observability.port.ts `
     packages/core/src/scheduling/application/recurrence/commands/create-recurrence-series.command.ts `
     packages/core/src/scheduling/application/recurrence/commands/edit-future-occurrences.command.ts `
     packages/core/src/scheduling/application/recurrence/commands/generate-recurring-occurrences.command.ts `
     packages/core/src/scheduling/application/recurrence/handlers/cancel-recurrence-series.handler.ts `
     packages/core/src/scheduling/application/recurrence/handlers/create-recurrence-series.handler.ts `
     packages/core/src/scheduling/application/recurrence/handlers/edit-future-occurrences.handler.ts `
     packages/core/src/scheduling/application/recurrence/handlers/edit-single-occurrence.handler.ts `
     packages/core/src/scheduling/application/recurrence/handlers/generate-recurring-occurrences.handler.ts `
     packages/core/src/scheduling/application/recurrence/handlers/skip-recurrence-occurrence.handler.ts `
     packages/core/src/scheduling/domain/exceptions/index.ts `
     packages/core/src/scheduling/domain/exceptions/scheduling.exception.ts `
     packages/core/src/scheduling/domain/exceptions/duplicate-occurrence.exception.ts `
     packages/core/src/scheduling/domain/exceptions/idempotency.exceptions.ts `
     packages/core/src/scheduling/domain/exceptions/recurrence-occurrence-conflict.exception.ts `
     packages/core/src/scheduling/domain/recurrence/recurrence-series.aggregate.ts `
     packages/core/src/scheduling/domain/repositories/recurrence-series.repository.ts `
     packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/index.ts `
     packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-appointment.repository.ts `
     packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-recurrence-series.repository.ts `
     packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-recurrence-idempotency.adapter.ts `
     packages/core/src/scheduling/application/recurrence/handlers/create-recurrence-series.handler.spec.ts `
     packages/core/src/scheduling/application/recurrence/recurrence-exceptions.integration.spec.ts `
     packages/core/src/scheduling/application/recurrence/recurrence-pipeline-qa.integration.spec.ts `
     packages/core/src/scheduling/application/recurrence/transactional-recurrence-uow.spec.ts `
     packages/core/src/scheduling/application/recurrence/edit-future-rollback.live.integration.spec.ts `
     packages/core/src/scheduling/application/recurrence/recurrence-command-idempotency.spec.ts `
     packages/core/src/scheduling/application/recurrence/recurrence-error-propagation.spec.ts `
     packages/core/src/scheduling/application/recurrence/recurrence-lifecycle-remediation.spec.ts `
     packages/core/src/scheduling/application/recurrence/recurrence-lifecycle.live.integration.spec.ts `
     packages/core/src/scheduling/application/recurrence/recurrence-observability.spec.ts `
     packages/core/src/scheduling/domain/services/resource-conflict-hardening.integration.spec.ts `
     packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-scheduling-persistence.spec.ts `
     packages/core/src/scheduling/infrastructure/persistence/scheduling-performance-benchmark.spec.ts `
     apps/api/src/scheduling/scheduling.module.ts `
     apps/api/src/scheduling/controllers/recurring-appointments.controller.ts `
     apps/api/src/scheduling/dto/index.ts `
     apps/api/src/scheduling/dto/cancel-recurrence-series.dto.ts `
     apps/api/src/scheduling/dto/create-recurrence-series.dto.ts `
     apps/api/src/scheduling/dto/edit-future-occurrences.dto.ts `
     apps/api/src/scheduling/dto/edit-single-occurrence.dto.ts `
     apps/api/src/scheduling/dto/recurrence-response.dto.ts `
     apps/api/src/scheduling/dto/skip-occurrence.dto.ts `
     apps/api/src/scheduling/dto/zod-schemas.ts `
     apps/api/src/scheduling/dto/date-order.validator.ts `
     apps/api/src/scheduling/dto/generate-recurring-occurrences.dto.ts `
     apps/api/src/scheduling/dto/iana-timezone.validator.ts `
     apps/api/src/scheduling/dto/recurrence-command.mapper.ts `
     apps/api/src/scheduling/dto/recurrence-idempotency-header.ts `
     apps/api/src/scheduling/filters/index.ts `
     apps/api/src/scheduling/filters/scheduling-exception.filter.ts `
     apps/api/src/scheduling/filters/recurrence-http-error.mapper.ts `
     apps/api/src/scheduling/observability/nestjs-recurrence-observability.adapter.ts `
     apps/api/src/scheduling/__tests__/recurring-appointments.controller.spec.ts `
     apps/api/src/scheduling/__tests__/recurring-appointments.integration.spec.ts `
     apps/api/src/scheduling/__tests__/scheduling-business-workflows.e2e.spec.ts `
     apps/api/src/scheduling/__tests__/scheduling-uow-di.spec.ts `
     apps/api/src/scheduling/__tests__/recurring-appointments.correlation-http.integration.spec.ts `
     apps/api/src/scheduling/__tests__/recurring-appointments.flag-integration.spec.ts `
     apps/api/src/scheduling/__tests__/recurring-appointments.idempotency-postgres.integration.spec.ts `
     apps/api/src/scheduling/dto/__tests__/recurring-appointments-validation.spec.ts `
     apps/api/src/scheduling/filters/__tests__/recurrence-http-error.mapper.spec.ts `
     apps/api/src/scheduling/observability/__tests__/nestjs-recurrence-observability.adapter.spec.ts
   git commit -m "feat(scheduling): add recurrence command idempotency and transactional hardening"
   ```
   - _Depends on:_ Commit 2 (for passing `format:check`).

5. **Commit 5 — TLS/security hardening** (`chore(security): enforce production postgres tls and fail-closed compose secrets`)

   ```powershell
   git add -- `
     .env.example `
     .gitignore `
     .github/workflows/ci.yml `
     docker-compose.production.yml `
     docker-compose.production.local.yml `
     docker-compose.production.verify.yml `
     docker-compose.staging.yml `
     infrastructure/docker/init-prod-roles.sql `
     infrastructure/docker/init-staging-roles.sql `
     infrastructure/scripts/generate-local-pg-tls.sh `
     docs/deployment/AI-OPTIONAL-PRO-05B.4.8.3.0.7-isolated-verification-runbook.md `
     apps/api/src/config/env.validation.ts `
     apps/api/src/config/env.validation.spec.ts `
     apps/api/src/config/__tests__/secrets-configuration-security.spec.ts `
     apps/api/src/platform/persistence/prisma/prisma.service.ts `
     apps/api/src/ai/agent/__tests__/ai-14-4-canary-controls.spec.ts
   git commit -m "chore(security): enforce production postgres tls and fail-closed compose secrets"
   ```
   - _Depends on:_ Commit 2 (for `format:check`).

6. **Commit 6 — DEMO-05 conversational booking** (`feat(scheduling): align facility timezone, invalidate calendar cache, and add nl slot selection`)
   ```powershell
   git add -- `
     apps/api/src/ai/agent/services/scheduling-slot-selection.resolver.ts `
     apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts `
     apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts `
     apps/api/src/ai/agent/__tests__/scheduling-slot-selection.resolver.spec.ts `
     apps/api/src/ai/agent/__tests__/scheduling-nl-slot-selection.workflow.spec.ts `
     apps/web/src/modules/scheduling/utils/calendar-date.utils.ts `
     apps/web/src/modules/scheduling/components/week-view-grid.tsx `
     apps/web/src/modules/scheduling/components/month-view-grid.tsx `
     apps/web/src/modules/scheduling/components/rooms/schedule-maintenance-modal.tsx `
     apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts `
     apps/web/src/modules/intelligence/assistant/components/scheduling-outcome-card.tsx `
     apps/web/src/modules/scheduling/utils/__tests__/calendar-date.utils.spec.ts `
     apps/web/src/modules/scheduling/components/__tests__/calendar-components.spec.tsx `
     apps/web/src/modules/scheduling/components/__tests__/recurrence-management.spec.tsx `
     apps/web/src/modules/scheduling/components/__tests__/scheduling-cross-feature-reliability.spec.tsx `
     apps/web/src/modules/scheduling/routes/__tests__/calendar-page.spec.tsx `
     apps/web/src/modules/intelligence/assistant/__tests__/scheduling-confirmation-lifecycle.component.spec.tsx `
     apps/web/src/modules/intelligence/assistant/__tests__/scheduling-e2e-acceptance.spec.tsx `
     docs/demo/DEMO-05.0-end-to-end-booking-readiness-audit.md `
     docs/demo/DEMO-05.1-facility-timezone-alignment-report.md `
     docs/demo/DEMO-05.2-calendar-query-invalidation-report.md `
     docs/demo/DEMO-05.3-natural-language-slot-selection-report.md `
     docs/demo/DEMO-05.4.1-live-booking-verification-readiness-report.md `
     docs/demo/DEMO-05.4.2-live-booking-verification-report.md
   git commit -m "feat(scheduling): align facility timezone, invalidate calendar cache, and add nl slot selection"
   ```
   - _Depends on:_ Commit 2 (for `format:check`).

---

## 11. Commit-by-Commit Validation Matrix

| Commit                         | Targeted Validation Commands (Run Before Next Commit)                                                                                                                                                                | Gate Type              |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| **Commit 1**                   | `pnpm nx test api --testPathPattern="baseline-generation-evaluation\|baseline-keyword-evaluation\|human-review-cli"` + verify `git diff -- apps/api/src/ai/evaluation/results/` is empty                             | Targeted               |
| **Commit 2**                   | `pnpm format:check` + `node -e` JSON parse/readback on the 3 formatted files                                                                                                                                         | Targeted + Repo Format |
| **Commit 3**                   | `pnpm format:check` + `git status --short -- docs/release/`                                                                                                                                                          | Targeted               |
| **Commit 4**                   | `pnpm typecheck` + `pnpm nx test core --testPathPattern=scheduling` + `pnpm nx test api --testPathPattern=scheduling` + `pnpm prisma validate`                                                                       | Targeted               |
| **Commit 5**                   | `pnpm nx test api --testPathPattern="env\.validation\|secrets-configuration-security\|ai-14-4-canary-controls"` + `docker compose -f docker-compose.production.yml --profile ai config -q` (with synthetic env vars) | Targeted               |
| **Commit 6**                   | `pnpm nx test api --testPathPattern="scheduling-slot-selection\|scheduling-nl-slot-selection"` + `pnpm nx test web`                                                                                                  | Targeted               |
| **Integrated (Post-Commit 6)** | `pnpm validate` (`format:check`, `lint`, `typecheck`, `test`, `build`), `pnpm test:a11y`, `git status --short` (clean tree)                                                                                          | Full Release Gate      |

---

## 12. Explicit Exclusions

Never stage or commit:

- `infrastructure/docker/.local-tls/` (gitignored self-signed local Postgres TLS certificates)
- Any local `.env`, `.env.local`, `.env.development.local`, `.env.production.local`, or `*.env.override` files
- Any runtime outputs written to `os.tmpdir()`
- Any unrequested changes to `apps/api/src/ai/evaluation/__tests__/live-ollama-generation-baseline.integration.spec.ts`

---

## 13. Residual Risks and Follow-Up Work

1. **Live Ollama Evaluation Writer (`live-ollama-generation-baseline.integration.spec.ts`):** Skipped by default (`RUN_LIVE_OLLAMA_BASELINE !== 'true'`), so it does not affect normal CI or `pnpm validate`. However, running it explicitly with `RUN_LIVE_OLLAMA_BASELINE=true` writes `baseline-generation-live-qwen3-dev-v1-0-0.json` directly to `apps/api/src/ai/evaluation/results/`. **Follow-up:** Isolate this test's output to `os.tmpdir()` while preserving intentional CLI baseline generation in `apps/api/src/ai/evaluation/cli/run-baseline-suite.ts`.
2. **Database Migration Deployment Dependency:** Before enabling `RECURRENCE_API_ENABLED=true` in any environment, `prisma/migrations/20261224000003_add_recurrence_command_idempotency/migration.sql` must be applied via `pnpm prisma:migrate:deploy`.

---

## 14. Final Git Integrity Verification

Verified immediately after writing this report:

- `git status --short` shows `0` staged files, `76` modified tracked files, and `47` untracked files (`46` pre-existing + `docs/release/RELEASE-01.4-commit-preparation-and-boundary-verification.md`).
- Zero commits were created and zero existing repository files were modified or formatted.

---

## 15. Final Verdict

**READY FOR COMMIT EXECUTION**

All `123` working-tree files (plus the `3` `HEAD`-tracked baseline JSONs to be formatted in Commit 2) have exact, non-overlapping commit assignments, explicit `git add -- <paths>` commands, and a commit-by-commit validation matrix.
