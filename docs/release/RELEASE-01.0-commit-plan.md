# RELEASE-01.0 — Commit Plan & Release Integrity

**Date:** 2026-12-26  
**Final Verdict:** **`READY FOR RELEASE REMEDIATION`**

---

## 1. Release Integrity Assessment

- **Coherence:** The working tree contains three clean, intentional workstreams (`DEMO-05`, `AI-OPTIONAL-PRO-05B` recurrence idempotency, and `AI-OPTIONAL-PRO-05B.4.8` production TLS/security hardening) with zero unexplained code.
- **Feature Flag Safety:** `AI_LANGGRAPH_ENABLED=false` and `RECURRENCE_API_ENABLED=false` remain the repository defaults.
- **Secrets Check:** Inspected `docker-compose.production*.yml`, `docker-compose.staging.yml`, `.env.example`, `infrastructure/scripts/generate-local-pg-tls.sh`, and `docs/demo/DEMO-05.*.md`: no real credentials, private keys, or tokens are present (`infrastructure/docker/.local-tls/` is gitignored).
- **Untracked Runtime/Build Files:** `scheduling-slot-selection.resolver.ts`, `prisma-recurrence-idempotency.adapter.ts`, and `20261224000003_add_recurrence_command_idempotency/migration.sql` are untracked and **must** be committed with their respective workstreams.

---

## 2. Required Remediation Before Committing

1. **Update Outdated Test Fixture:** In `apps/api/src/ai/agent/__tests__/ai-14-4-canary-controls.spec.ts`, update `validProdBaseEnv.DATABASE_URL` to `'postgresql://kinergy_app:synthetic-prod-pass@db.internal:5432/kinergy_prod?sslmode=require'` so it complies with the production TLS and least-privilege DB user rules in `env.validation.ts`.
2. **Restore Test-Generated Evaluation Artifacts:** Run `git checkout -- apps/api/src/ai/evaluation/results/baseline-generation-controlled-dev-v1-draft.json apps/api/src/ai/evaluation/results/baseline-keyword-dev-v1-draft.json apps/api/src/ai/evaluation/results/kynergy-eval-v1-preflight-manifest.json` and exclude them from all commits.
3. **Run `pnpm validate`:** Confirm `format:check`, `lint`, `typecheck`, `test`, and `build` all pass with zero failures.

---

## 3. Ordered Conventional Commit Plan

> **Note:** If committing all workstreams cleanly, split into 3 logical commits in dependency order. If committing **only** `DEMO-05` for an immediate demo release, commit Group 1 alone (Wait: `ai-14-4-canary-controls.spec.ts` must still be fixed or Group 3's `env.validation.ts` not committed unless fixed, because `.husky/pre-commit` runs `pnpm validate` against the working tree).

### Commit 1 — `AI-OPTIONAL-PRO-05B` Recurrence Schema & Idempotency Hardening

**Message:** `feat(scheduling): add recurrence command idempotency and transactional hardening`  
**Files (`50`):**

- `prisma/schema.prisma`
- `prisma/migrations/20261224000003_add_recurrence_command_idempotency/migration.sql`
- All `packages/core/src/scheduling/**` modified & untracked files (`28` modified + `13` untracked)
- All `apps/api/src/scheduling/**` modified & untracked files (`17` modified + `12` untracked)

### Commit 2 — `AI-OPTIONAL-PRO-05B.4.8` Production TLS & Fail-Closed Infrastructure

**Message:** `chore(security): enforce production postgres tls and fail-closed compose secrets`  
**Dependencies:** Must include the `ai-14-4-canary-controls.spec.ts` fixture fix.  
**Files (`16`):**

- `.env.example`, `.gitignore`, `.github/workflows/ci.yml`
- `apps/api/src/config/env.validation.ts`, `env.validation.spec.ts`, `secrets-configuration-security.spec.ts`
- `apps/api/src/ai/agent/__tests__/ai-14-4-canary-controls.spec.ts` _(remediated)_
- `apps/api/src/platform/persistence/prisma/prisma.service.ts`
- `docker-compose.production.yml`, `docker-compose.production.local.yml`, `docker-compose.production.verify.yml`, `docker-compose.staging.yml`
- `infrastructure/docker/init-prod-roles.sql`, `infrastructure/docker/init-staging-roles.sql`, `infrastructure/scripts/generate-local-pg-tls.sh`
- `docs/deployment/AI-OPTIONAL-PRO-05B.4.8.3.0.7-isolated-verification-runbook.md`

### Commit 3 — `DEMO-05` End-to-End Conversational Booking & Calendar Integration

**Message:** `feat(scheduling): align facility timezone, invalidate calendar cache, and add nl slot selection`  
**Files (`22` + `docs/release/` if desired):**

- `apps/web/src/modules/scheduling/utils/calendar-date.utils.ts`, `components/week-view-grid.tsx`, `components/month-view-grid.tsx`, `components/rooms/schedule-maintenance-modal.tsx`, and 5 scheduling web spec files
- `apps/web/src/modules/intelligence/assistant/hooks/use-generation-lifecycle.ts`, `components/scheduling-outcome-card.tsx`, and 2 assistant spec files
- `apps/api/src/ai/agent/services/scheduling-slot-selection.resolver.ts`, `scheduling-routing-classifier.service.ts`, `graphs/scheduling-clarification.graph.ts`, and 2 agent spec files
- `docs/demo/DEMO-05.{0,1,2,3,4.1,4.2}-*.md`

---

## 4. Files Explicitly Excluded

- `apps/api/src/ai/evaluation/results/baseline-generation-controlled-dev-v1-draft.json`
- `apps/api/src/ai/evaluation/results/baseline-keyword-dev-v1-draft.json`
- `apps/api/src/ai/evaluation/results/kynergy-eval-v1-preflight-manifest.json`
