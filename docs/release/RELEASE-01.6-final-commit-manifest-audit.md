# RELEASE-01.6 — Final Commit Manifest Audit

**Audit Date:** 2026-12-26  
**Scope:** Strictly read-only final commit manifest audit post-`RELEASE-01.5`  
**Verdict:** **READY FOR COMMIT EXECUTION**

---

## 1. Executive Summary and Verdict

Conducted a fresh read-only audit of the repository working tree after `RELEASE-01.5` (`live-ollama-generation-baseline.integration.spec.ts` isolation). Every modified and untracked file (`77` modified tracked, `48` untracked pre-report, `49` untracked including this report) is cleanly classified into the **six-commit sequence**, with zero overlapping paths, zero unclassified files, and zero unexpected changes.

**Verdict:** **READY FOR COMMIT EXECUTION**  
_(With the documented infrastructure limitation that live Ollama inference for `RUN_LIVE_OLLAMA_BASELINE=true` remains unverified while the local Ollama daemon is stopped, and `npx prettier --write` must be run on Commit 2's 3 JSONs and Commit 3's markdown reports during their respective commit steps.)_

---

## 2. Actual Git Baseline

Verified directly via read-only Git commands prior to writing this report:

- **Branch:** `main` (`## main...origin/main`)
- **HEAD:** `f1654851bcb208757f557230f356da59872aca70` (`feat(scheduling): enforce tenant ownership and transactional recurrence uow`)
- **Staged Modified / New Files:** `0`
- **Modified Tracked Files:** `77`
- **Untracked Files (before this report):** `48` (`49` after creating `docs/release/RELEASE-01.6-final-commit-manifest-audit.md`)
- **Deleted / Renamed Files:** `0`
- **Tracked Evaluation Results Diff (`git diff -- apps/api/src/ai/evaluation/results/`):** Empty

---

## 3. Complete File Inventory & 4. RELEASE-01.5 Isolation Verification

### RELEASE-01.5 Verification

Inspected `apps/api/src/ai/evaluation/__tests__/live-ollama-generation-baseline.integration.spec.ts`, `apps/api/src/ai/evaluation/cli/run-baseline-suite.ts`, and `apps/api/src/ai/evaluation/filesystem-evaluation-store.ts`:

1. `live-ollama-generation-baseline.integration.spec.ts` creates a unique `os.tmpdir()` directory (`kyn-live-gen-eval-*` / `kyn-live-gen-iso-*`) in `beforeEach` and removes only that temporary directory in `afterEach`.
2. It no longer unlinks or writes to `apps/api/src/ai/evaluation/results/`, and asserts `snapshotJsonHashes(trackedResultsDir)` remains unchanged.
3. The non-Ollama `AI-12.4.9: Live Ollama Baseline Output Isolation Contract` suite is present and passed in `RELEASE-01.5`.
4. `run-baseline-suite.ts` and `filesystem-evaluation-store.ts` are unmodified relative to `HEAD`, preserving intentional CLI baseline generation.
5. `live-ollama-generation-baseline.integration.spec.ts` is assigned to **Commit 1**, and `docs/release/RELEASE-01.5-live-evaluation-writer-isolation.md` is assigned to **Commit 3**.

---

## 5. Exact Six-Commit Manifest

### Commit 1 — `fix(ai): isolate evaluation test outputs from tracked artifacts` (`4` modified)

- `M` `apps/api/src/ai/evaluation/__tests__/baseline-generation-evaluation.integration.spec.ts`
- `M` `apps/api/src/ai/evaluation/__tests__/baseline-keyword-evaluation.integration.spec.ts`
- `M` `apps/api/src/ai/evaluation/__tests__/human-review-cli.spec.ts`
- `M` `apps/api/src/ai/evaluation/__tests__/live-ollama-generation-baseline.integration.spec.ts`

### Commit 2 — `chore(ai): format baseline evaluation artifacts` (`3` `HEAD`-tracked JSONs, formatted before staging)

- `apps/api/src/ai/evaluation/results/baseline-generation-controlled-dev-v1-draft.json`
- `apps/api/src/ai/evaluation/results/baseline-keyword-dev-v1-draft.json`
- `apps/api/src/ai/evaluation/results/kynergy-eval-v1-preflight-manifest.json`

### Commit 3 — `docs(release): add release audit, remediation, and commit preparation reports` (`10` untracked)

- `??` `docs/release/RELEASE-01.0-change-classification.md`
- `??` `docs/release/RELEASE-01.0-commit-plan.md`
- `??` `docs/release/RELEASE-01.0-validation-failure-analysis.md`
- `??` `docs/release/RELEASE-01.0-working-tree-inventory.md`
- `??` `docs/release/RELEASE-01.1-validation-remediation-report.md`
- `??` `docs/release/RELEASE-01.2-evaluation-artifact-isolation.md`
- `??` `docs/release/RELEASE-01.3-final-worktree-and-commit-audit.md`
- `??` `docs/release/RELEASE-01.4-commit-preparation-and-boundary-verification.md`
- `??` `docs/release/RELEASE-01.5-live-evaluation-writer-isolation.md`
- `??` `docs/release/RELEASE-01.6-final-commit-manifest-audit.md`

### Commit 4 — `feat(scheduling): add recurrence command idempotency and transactional hardening` (`72` files: `46` modified, `26` untracked)

- **Prisma (`2`):**
  - `M` `prisma/schema.prisma`
  - `??` `prisma/migrations/20261224000003_add_recurrence_command_idempotency/migration.sql`
- **Core (`41`: `26` modified, `15` untracked):**
  - `M` `packages/core/src/scheduling/application/appointment/commands/create-appointment.command.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/commands/create-recurrence-series.command.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/commands/edit-future-occurrences.command.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/commands/generate-recurring-occurrences.command.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/handlers/cancel-recurrence-series.handler.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/handlers/create-recurrence-series.handler.spec.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/handlers/create-recurrence-series.handler.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/handlers/edit-future-occurrences.handler.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/handlers/edit-single-occurrence.handler.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/handlers/generate-recurring-occurrences.handler.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/handlers/skip-recurrence-occurrence.handler.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/index.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/recurrence-exceptions.integration.spec.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/recurrence-pipeline-qa.integration.spec.ts`
  - `M` `packages/core/src/scheduling/application/recurrence/transactional-recurrence-uow.spec.ts`
  - `M` `packages/core/src/scheduling/application/shared/application-result.ts`
  - `M` `packages/core/src/scheduling/application/shared/index.ts`
  - `M` `packages/core/src/scheduling/application/shared/tenant-appointment-lookup.ts`
  - `M` `packages/core/src/scheduling/domain/exceptions/index.ts`
  - `M` `packages/core/src/scheduling/domain/exceptions/scheduling.exception.ts`
  - `M` `packages/core/src/scheduling/domain/recurrence/recurrence-series.aggregate.ts`
  - `M` `packages/core/src/scheduling/domain/repositories/recurrence-series.repository.ts`
  - `M` `packages/core/src/scheduling/domain/services/resource-conflict-hardening.integration.spec.ts`
  - `M` `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/index.ts`
  - `M` `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-appointment.repository.ts`
  - `M` `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-recurrence-series.repository.ts`
  - `M` `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-scheduling-persistence.spec.ts`
  - `M` `packages/core/src/scheduling/infrastructure/persistence/scheduling-performance-benchmark.spec.ts`
  - `??` `packages/core/src/scheduling/application/recurrence/edit-future-rollback.live.integration.spec.ts`
  - `??` `packages/core/src/scheduling/application/recurrence/recurrence-application-error.ts`
  - `??` `packages/core/src/scheduling/application/recurrence/recurrence-command-idempotency.spec.ts`
  - `??` `packages/core/src/scheduling/application/recurrence/recurrence-error-propagation.spec.ts`
  - `??` `packages/core/src/scheduling/application/recurrence/recurrence-lifecycle-remediation.spec.ts`
  - `??` `packages/core/src/scheduling/application/recurrence/recurrence-lifecycle.live.integration.spec.ts`
  - `??` `packages/core/src/scheduling/application/recurrence/recurrence-observability.port.ts`
  - `??` `packages/core/src/scheduling/application/recurrence/recurrence-observability.spec.ts`
  - `??` `packages/core/src/scheduling/application/shared/recurrence-idempotency.port.ts`
  - `??` `packages/core/src/scheduling/domain/exceptions/duplicate-occurrence.exception.ts`
  - `??` `packages/core/src/scheduling/domain/exceptions/idempotency.exceptions.ts`
  - `??` `packages/core/src/scheduling/domain/exceptions/recurrence-occurrence-conflict.exception.ts`
  - `??` `packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-recurrence-idempotency.adapter.ts`
    _(Correction check: `28` modified + `13` untracked = `41` Core files.)_
- **API (`29`: `17` modified, `12` untracked):**
  - `M` `apps/api/src/scheduling/__tests__/recurring-appointments.controller.spec.ts`
  - `M` `apps/api/src/scheduling/__tests__/recurring-appointments.integration.spec.ts`
  - `M` `apps/api/src/scheduling/__tests__/scheduling-business-workflows.e2e.spec.ts`
  - `M` `apps/api/src/scheduling/__tests__/scheduling-uow-di.spec.ts`
  - `M` `apps/api/src/scheduling/controllers/recurring-appointments.controller.ts`
  - `M` `apps/api/src/scheduling/dto/__tests__/recurring-appointments-validation.spec.ts`
  - `M` `apps/api/src/scheduling/dto/cancel-recurrence-series.dto.ts`
  - `M` `apps/api/src/scheduling/dto/create-recurrence-series.dto.ts`
  - `M` `apps/api/src/scheduling/dto/edit-future-occurrences.dto.ts`
  - `M` `apps/api/src/scheduling/dto/edit-single-occurrence.dto.ts`
  - `M` `apps/api/src/scheduling/dto/index.ts`
  - `M` `apps/api/src/scheduling/dto/recurrence-response.dto.ts`
  - `M` `apps/api/src/scheduling/dto/skip-occurrence.dto.ts`
  - `M` `apps/api/src/scheduling/dto/zod-schemas.ts`
  - `M` `apps/api/src/scheduling/filters/index.ts`
  - `M` `apps/api/src/scheduling/filters/scheduling-exception.filter.ts`
  - `M` `apps/api/src/scheduling/scheduling.module.ts`
  - `??` `apps/api/src/scheduling/__tests__/recurring-appointments.correlation-http.integration.spec.ts`
  - `??` `apps/api/src/scheduling/__tests__/recurring-appointments.flag-integration.spec.ts`
  - `??` `apps/api/src/scheduling/__tests__/recurring-appointments.idempotency-postgres.integration.spec.ts`
  - `??` `apps/api/src/scheduling/dto/date-order.validator.ts`
  - `??` `apps/api/src/scheduling/dto/generate-recurring-occurrences.dto.ts`
  - `??` `apps/api/src/scheduling/dto/iana-timezone.validator.ts`
  - `??` `apps/api/src/scheduling/dto/recurrence-command.mapper.ts`
  - `??` `apps/api/src/scheduling/dto/recurrence-idempotency-header.ts`
  - `??` `apps/api/src/scheduling/filters/__tests__/recurrence-http-error.mapper.spec.ts`
  - `??` `apps/api/src/scheduling/filters/recurrence-http-error.mapper.ts`
  - `??` `apps/api/src/scheduling/observability/__tests__/nestjs-recurrence-observability.adapter.spec.ts`
  - `??` `apps/api/src/scheduling/observability/nestjs-recurrence-observability.adapter.ts`

### Commit 5 — `chore(security): enforce production postgres tls and fail-closed compose secrets` (`16` files: `12` modified, `4` untracked)

- `M` `.env.example`
- `M` `.github/workflows/ci.yml`
- `M` `.gitignore`
- `M` `apps/api/src/ai/agent/__tests__/ai-14-4-canary-controls.spec.ts`
- `M` `apps/api/src/config/__tests__/secrets-configuration-security.spec.ts`
- `M` `apps/api/src/config/env.validation.spec.ts`
- `M` `apps/api/src/config/env.validation.ts`
- `M` `apps/api/src/platform/persistence/prisma/prisma.service.ts`
- `M` `docker-compose.production.yml`
- `M` `docker-compose.staging.yml`
- `M` `infrastructure/docker/init-prod-roles.sql`
- `M` `infrastructure/docker/init-staging-roles.sql`
- `??` `docker-compose.production.local.yml`
- `??` `docker-compose.production.verify.yml`
- `??` `docs/deployment/AI-OPTIONAL-PRO-05B.4.8.3.0.7-isolated-verification-runbook.md`
- `??` `infrastructure/scripts/generate-local-pg-tls.sh`

### Commit 6 — `feat(scheduling): align facility timezone, invalidate calendar cache, and add nl slot selection` (`24` files: `15` modified, `9` untracked)

- `M` `apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts`
- `M` `apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts`
- `M` `apps/web/src/modules/intelligence/assistant/__tests__/scheduling-confirmation-lifecycle.component.spec.tsx`
- `M` `apps/web/src/modules/intelligence/assistant/__tests__/scheduling-e2e-acceptance.spec.tsx`
- `M` `apps/web/src/modules/intelligence/assistant/components/scheduling-outcome-card.tsx`
- `M` `apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`
- `M` `apps/web/src/modules/scheduling/components/__tests__/calendar-components.spec.tsx`
- `M` `apps/web/src/modules/scheduling/components/__tests__/recurrence-management.spec.tsx`
- `M` `apps/web/src/modules/scheduling/components/__tests__/scheduling-cross-feature-reliability.spec.tsx`
- `M` `apps/web/src/modules/scheduling/components/month-view-grid.tsx`
- `M` `apps/web/src/modules/scheduling/components/rooms/schedule-maintenance-modal.tsx`
- `M` `apps/web/src/modules/scheduling/components/week-view-grid.tsx`
- `M` `apps/web/src/modules/scheduling/routes/__tests__/calendar-page.spec.tsx`
- `M` `apps/web/src/modules/scheduling/utils/__tests__/calendar-date.utils.spec.ts`
- `M` `apps/web/src/modules/scheduling/utils/calendar-date.utils.ts`
- `??` `apps/api/src/ai/agent/__tests__/scheduling-nl-slot-selection.workflow.spec.ts`
- `??` `apps/api/src/ai/agent/__tests__/scheduling-slot-selection.resolver.spec.ts`
- `??` `apps/api/src/ai/agent/services/scheduling-slot-selection.resolver.ts`
- `??` `docs/demo/DEMO-05.0-end-to-end-booking-readiness-audit.md`
- `??` `docs/demo/DEMO-05.1-facility-timezone-alignment-report.md`
- `??` `docs/demo/DEMO-05.2-calendar-query-invalidation-report.md`
- `??` `docs/demo/DEMO-05.3-natural-language-slot-selection-report.md`
- `??` `docs/demo/DEMO-05.4.1-live-booking-verification-readiness-report.md`
- `??` `docs/demo/DEMO-05.4.2-live-booking-verification-report.md`

---

## 6. Historical Count Reconciliation & 7. Completeness Verification

| Commit   | Historical (`RELEASE-01.4`) | Current (`RELEASE-01.6`) | Delta Reason                                                                 |
| -------- | --------------------------- | ------------------------ | ---------------------------------------------------------------------------- |
| Commit 1 | `3`                         | `4`                      | Added `live-ollama-generation-baseline.integration.spec.ts` (`RELEASE-01.5`) |
| Commit 2 | `3`                         | `3`                      | Unchanged                                                                    |
| Commit 3 | `8`                         | `10`                     | Added `RELEASE-01.5` report + `RELEASE-01.6` report                          |
| Commit 4 | `72`                        | `72`                     | Unchanged (`46` modified + `26` untracked)                                   |
| Commit 5 | `16`                        | `16`                     | Unchanged (`12` modified + `4` untracked)                                    |
| Commit 6 | `24`                        | `24`                     | Unchanged (`15` modified + `9` untracked)                                    |

- **Totals Reconciled:** Modified tracked = `4 + 0 + 0 + 46 + 12 + 15 = 77`. Untracked (including this report) = `0 + 0 + 10 + 26 + 4 + 9 = 49`. Total working-tree paths = `126` (`129` entries including the `3` `HEAD`-tracked JSONs in Commit 2). Zero overlaps, zero unclassified paths.

---

## 8. Formatting and Validation Readiness

- `npx prettier --check` on the 3 baseline JSONs + `RELEASE-01.0`..`RELEASE-01.5` reports exited `1` on **6 files**:
  - The 3 baseline JSONs (`baseline-generation-controlled-dev-v1-draft.json`, `baseline-keyword-dev-v1-draft.json`, `kynergy-eval-v1-preflight-manifest.json`) — valid JSON, whitespace-only diff (`semanticallyIdentical: true`), isolated to **Commit 2**.
  - `RELEASE-01.3`, `RELEASE-01.4`, and `RELEASE-01.5` markdown reports — to be formatted with `npx prettier --write docs/release/RELEASE-01.*.md` immediately before staging **Commit 3**.
- `pnpm test:api` (`467/467` non-skipped suites), `pnpm typecheck`, `pnpm lint`, and `pnpm build` passed in `RELEASE-01.5`, and the 4 targeted evaluation suites passed after `live-ollama-generation-baseline.integration.spec.ts` was formatted.
- Live Ollama inference (`RUN_LIVE_OLLAMA_BASELINE=true`) remains unverified (`OLLAMA_DOWN`).

---

## 9. Explicit Exclusions

Never stage or commit: `infrastructure/docker/.local-tls/`, any `.env*` local overrides, `os.tmpdir()` runtime artifacts, or unrequested edits.

---

## 10. Exact PowerShell Commit Execution Instructions

Before **every** commit, run:

```powershell
git diff --cached --check
git diff --cached --stat
git diff --cached --name-status
git status --short
```

After **every** commit, run:

```powershell
git show --stat --oneline HEAD
git status --short
```

### Commit 1

```powershell
git add -- `
  apps/api/src/ai/evaluation/__tests__/baseline-generation-evaluation.integration.spec.ts `
  apps/api/src/ai/evaluation/__tests__/baseline-keyword-evaluation.integration.spec.ts `
  apps/api/src/ai/evaluation/__tests__/human-review-cli.spec.ts `
  apps/api/src/ai/evaluation/__tests__/live-ollama-generation-baseline.integration.spec.ts
git commit -m "fix(ai): isolate evaluation test outputs from tracked artifacts"
```

### Commit 2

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

### Commit 3

```powershell
npx prettier --write docs/release/RELEASE-01.*.md
git add -- `
  docs/release/RELEASE-01.0-change-classification.md `
  docs/release/RELEASE-01.0-commit-plan.md `
  docs/release/RELEASE-01.0-validation-failure-analysis.md `
  docs/release/RELEASE-01.0-working-tree-inventory.md `
  docs/release/RELEASE-01.1-validation-remediation-report.md `
  docs/release/RELEASE-01.2-evaluation-artifact-isolation.md `
  docs/release/RELEASE-01.3-final-worktree-and-commit-audit.md `
  docs/release/RELEASE-01.4-commit-preparation-and-boundary-verification.md `
  docs/release/RELEASE-01.5-live-evaluation-writer-isolation.md `
  docs/release/RELEASE-01.6-final-commit-manifest-audit.md
git commit -m "docs(release): add release audit, remediation, and commit preparation reports"
```

### Commit 4

```powershell
git add -- `
  prisma/schema.prisma `
  prisma/migrations/20261224000003_add_recurrence_command_idempotency/migration.sql `
  packages/core/src/scheduling/application/appointment/commands/create-appointment.command.ts `
  packages/core/src/scheduling/application/recurrence/commands/create-recurrence-series.command.ts `
  packages/core/src/scheduling/application/recurrence/commands/edit-future-occurrences.command.ts `
  packages/core/src/scheduling/application/recurrence/commands/generate-recurring-occurrences.command.ts `
  packages/core/src/scheduling/application/recurrence/handlers/cancel-recurrence-series.handler.ts `
  packages/core/src/scheduling/application/recurrence/handlers/create-recurrence-series.handler.spec.ts `
  packages/core/src/scheduling/application/recurrence/handlers/create-recurrence-series.handler.ts `
  packages/core/src/scheduling/application/recurrence/handlers/edit-future-occurrences.handler.ts `
  packages/core/src/scheduling/application/recurrence/handlers/edit-single-occurrence.handler.ts `
  packages/core/src/scheduling/application/recurrence/handlers/generate-recurring-occurrences.handler.ts `
  packages/core/src/scheduling/application/recurrence/handlers/skip-recurrence-occurrence.handler.ts `
  packages/core/src/scheduling/application/recurrence/index.ts `
  packages/core/src/scheduling/application/recurrence/recurrence-exceptions.integration.spec.ts `
  packages/core/src/scheduling/application/recurrence/recurrence-pipeline-qa.integration.spec.ts `
  packages/core/src/scheduling/application/recurrence/transactional-recurrence-uow.spec.ts `
  packages/core/src/scheduling/application/recurrence/edit-future-rollback.live.integration.spec.ts `
  packages/core/src/scheduling/application/recurrence/recurrence-application-error.ts `
  packages/core/src/scheduling/application/recurrence/recurrence-command-idempotency.spec.ts `
  packages/core/src/scheduling/application/recurrence/recurrence-error-propagation.spec.ts `
  packages/core/src/scheduling/application/recurrence/recurrence-lifecycle-remediation.spec.ts `
  packages/core/src/scheduling/application/recurrence/recurrence-lifecycle.live.integration.spec.ts `
  packages/core/src/scheduling/application/recurrence/recurrence-observability.port.ts `
  packages/core/src/scheduling/application/recurrence/recurrence-observability.spec.ts `
  packages/core/src/scheduling/application/shared/application-result.ts `
  packages/core/src/scheduling/application/shared/index.ts `
  packages/core/src/scheduling/application/shared/recurrence-idempotency.port.ts `
  packages/core/src/scheduling/application/shared/tenant-appointment-lookup.ts `
  packages/core/src/scheduling/domain/exceptions/index.ts `
  packages/core/src/scheduling/domain/exceptions/scheduling.exception.ts `
  packages/core/src/scheduling/domain/exceptions/duplicate-occurrence.exception.ts `
  packages/core/src/scheduling/domain/exceptions/idempotency.exceptions.ts `
  packages/core/src/scheduling/domain/exceptions/recurrence-occurrence-conflict.exception.ts `
  packages/core/src/scheduling/domain/recurrence/recurrence-series.aggregate.ts `
  packages/core/src/scheduling/domain/repositories/recurrence-series.repository.ts `
  packages/core/src/scheduling/domain/services/resource-conflict-hardening.integration.spec.ts `
  packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/index.ts `
  packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-appointment.repository.ts `
  packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-recurrence-series.repository.ts `
  packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-recurrence-idempotency.adapter.ts `
  packages/core/src/scheduling/infrastructure/persistence/prisma/repositories/prisma-scheduling-persistence.spec.ts `
  packages/core/src/scheduling/infrastructure/persistence/scheduling-performance-benchmark.spec.ts `
  apps/api/src/scheduling/__tests__/recurring-appointments.controller.spec.ts `
  apps/api/src/scheduling/__tests__/recurring-appointments.integration.spec.ts `
  apps/api/src/scheduling/__tests__/scheduling-business-workflows.e2e.spec.ts `
  apps/api/src/scheduling/__tests__/scheduling-uow-di.spec.ts `
  apps/api/src/scheduling/__tests__/recurring-appointments.correlation-http.integration.spec.ts `
  apps/api/src/scheduling/__tests__/recurring-appointments.flag-integration.spec.ts `
  apps/api/src/scheduling/__tests__/recurring-appointments.idempotency-postgres.integration.spec.ts `
  apps/api/src/scheduling/controllers/recurring-appointments.controller.ts `
  apps/api/src/scheduling/dto/__tests__/recurring-appointments-validation.spec.ts `
  apps/api/src/scheduling/dto/cancel-recurrence-series.dto.ts `
  apps/api/src/scheduling/dto/create-recurrence-series.dto.ts `
  apps/api/src/scheduling/dto/edit-future-occurrences.dto.ts `
  apps/api/src/scheduling/dto/edit-single-occurrence.dto.ts `
  apps/api/src/scheduling/dto/index.ts `
  apps/api/src/scheduling/dto/recurrence-response.dto.ts `
  apps/api/src/scheduling/dto/skip-occurrence.dto.ts `
  apps/api/src/scheduling/dto/zod-schemas.ts `
  apps/api/src/scheduling/dto/date-order.validator.ts `
  apps/api/src/scheduling/dto/generate-recurring-occurrences.dto.ts `
  apps/api/src/scheduling/dto/iana-timezone.validator.ts `
  apps/api/src/scheduling/dto/recurrence-command.mapper.ts `
  apps/api/src/scheduling/dto/recurrence-idempotency-header.ts `
  apps/api/src/scheduling/filters/__tests__/recurrence-http-error.mapper.spec.ts `
  apps/api/src/scheduling/filters/index.ts `
  apps/api/src/scheduling/filters/recurrence-http-error.mapper.ts `
  apps/api/src/scheduling/filters/scheduling-exception.filter.ts `
  apps/api/src/scheduling/observability/__tests__/nestjs-recurrence-observability.adapter.spec.ts `
  apps/api/src/scheduling/observability/nestjs-recurrence-observability.adapter.ts `
  apps/api/src/scheduling/scheduling.module.ts
git commit -m "feat(scheduling): add recurrence command idempotency and transactional hardening"
```

### Commit 5

```powershell
git add -- `
  .env.example `
  .github/workflows/ci.yml `
  .gitignore `
  apps/api/src/ai/agent/__tests__/ai-14-4-canary-controls.spec.ts `
  apps/api/src/config/__tests__/secrets-configuration-security.spec.ts `
  apps/api/src/config/env.validation.spec.ts `
  apps/api/src/config/env.validation.ts `
  apps/api/src/platform/persistence/prisma/prisma.service.ts `
  docker-compose.production.yml `
  docker-compose.production.local.yml `
  docker-compose.production.verify.yml `
  docker-compose.staging.yml `
  docs/deployment/AI-OPTIONAL-PRO-05B.4.8.3.0.7-isolated-verification-runbook.md `
  infrastructure/docker/init-prod-roles.sql `
  infrastructure/docker/init-staging-roles.sql `
  infrastructure/scripts/generate-local-pg-tls.sh
git commit -m "chore(security): enforce production postgres tls and fail-closed compose secrets"
```

### Commit 6

```powershell
git add -- `
  apps/api/src/ai/agent/__tests__/scheduling-nl-slot-selection.workflow.spec.ts `
  apps/api/src/ai/agent/__tests__/scheduling-slot-selection.resolver.spec.ts `
  apps/api/src/ai/agent/graphs/scheduling-clarification.graph.ts `
  apps/api/src/ai/agent/services/scheduling-routing-classifier.service.ts `
  apps/api/src/ai/agent/services/scheduling-slot-selection.resolver.ts `
  apps/web/src/modules/intelligence/assistant/__tests__/scheduling-confirmation-lifecycle.component.spec.tsx `
  apps/web/src/modules/intelligence/assistant/__tests__/scheduling-e2e-acceptance.spec.tsx `
  apps/web/src/modules/intelligence/assistant/components/scheduling-outcome-card.tsx `
  apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts `
  apps/web/src/modules/scheduling/components/__tests__/calendar-components.spec.tsx `
  apps/web/src/modules/scheduling/components/__tests__/recurrence-management.spec.tsx `
  apps/web/src/modules/scheduling/components/__tests__/scheduling-cross-feature-reliability.spec.tsx `
  apps/web/src/modules/scheduling/components/month-view-grid.tsx `
  apps/web/src/modules/scheduling/components/rooms/schedule-maintenance-modal.tsx `
  apps/web/src/modules/scheduling/components/week-view-grid.tsx `
  apps/web/src/modules/scheduling/routes/__tests__/calendar-page.spec.tsx `
  apps/web/src/modules/scheduling/utils/__tests__/calendar-date.utils.spec.ts `
  apps/web/src/modules/scheduling/utils/calendar-date.utils.ts `
  docs/demo/DEMO-05.0-end-to-end-booking-readiness-audit.md `
  docs/demo/DEMO-05.1-facility-timezone-alignment-report.md `
  docs/demo/DEMO-05.2-calendar-query-invalidation-report.md `
  docs/demo/DEMO-05.3-natural-language-slot-selection-report.md `
  docs/demo/DEMO-05.4.1-live-booking-verification-readiness-report.md `
  docs/demo/DEMO-05.4.2-live-booking-verification-report.md
git commit -m "feat(scheduling): align facility timezone, invalidate calendar cache, and add nl slot selection"
```

---

## 11. Remaining Risks and Limitations

1. Live Ollama inference (`RUN_LIVE_OLLAMA_BASELINE=true`) was not executed against `qwen3:4b` because the local Ollama daemon was stopped (`OLLAMA_DOWN`).
2. `prisma/migrations/20261224000003_add_recurrence_command_idempotency/migration.sql` must be deployed before enabling `RECURRENCE_API_ENABLED=true`.
3. `pnpm validate` should be run after Commit 6 completes and before pushing to remote.

---

## 12. Final Recommendation

Proceed to controlled commit execution using the six-commit PowerShell sequence in Section 10, followed by `pnpm validate` and `git status --short` verification before pushing.
