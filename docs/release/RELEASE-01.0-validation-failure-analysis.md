# RELEASE-01.0 — Validation Failure Analysis

**Date:** 2026-12-26  
**Scope:** Root-cause analysis of the two `pnpm validate` failures observed before committing.

---

## 1. Formatting Failures (`prettier --check .`)

### Affected Files

1. `apps/api/src/ai/evaluation/results/baseline-generation-controlled-dev-v1-draft.json`
2. `apps/api/src/ai/evaluation/results/baseline-keyword-dev-v1-draft.json`
3. `apps/api/src/ai/evaluation/results/kynergy-eval-v1-preflight-manifest.json`

### Root Cause & Findings

- **Why they exist:** They are baseline evaluation output manifests in `apps/api/src/ai/evaluation/results/`.
- **Why they failed `prettier --check .`:** Running `pnpm test` (`test:api`) executes evaluation tests that **overwrite** these three JSON files in place with fresh `startedAt`/`completedAt`/`totalDurationMs` timestamps (e.g., `2026-12-26T14:35:34.249Z`) and compact single-line JSON arrays (`JSON.stringify(..., null, 2)`), which diverge from Prettier's multi-line array formatting.
- **Formatting impact:** Formatting them with Prettier only changes JSON whitespace, not values, **but** their `startedAt`/`totalDurationMs` timestamps already mutated during `pnpm test:api`.
- **Release decision:** They are **not** source code or release deliverables for `DEMO-05` or `PRO-05B`. They should **not** be committed with dirty test-run timestamps; restore them to `HEAD` (`git checkout -- apps/api/src/ai/evaluation/results/*.json`) before running `git commit` (note: if `pnpm validate` runs `test:api` inside `.husky/pre-commit`, `test:api` may touch them again unless evaluation tests write to a temp/ignored directory in a future fix).

---

## 2. Production SSL Validation Failure (`ai-14-4-canary-controls.spec.ts`)

### Affected Files

- **Production code:** `apps/api/src/config/env.validation.ts` (`envSchema.superRefine`)
- **Failing test:** `apps/api/src/ai/agent/__tests__/ai-14-4-canary-controls.spec.ts:27`

### Root Cause & Findings

- **When & why introduced:** Uncommitted `AI-OPTIONAL-PRO-05B.4.8` security hardening in `apps/api/src/config/env.validation.ts` and `apps/api/src/platform/persistence/prisma/prisma.service.ts` added strict production checks requiring:
  1. `DATABASE_URL` in `NODE_ENV=production` must use the least-privilege `kinergy_app` username.
  2. `DATABASE_URL` in `NODE_ENV=production` must include `sslmode=require`, `verify-ca`, or `verify-full`.
  3. `DATABASE_SSL` cannot be `'false'` in `NODE_ENV=production`.
- **Is it correct for production?** **Yes.** It matches `docker-compose.production.yml` (`postgresql://kinergy_app:${APP_DB_PASSWORD}@${POSTGRES_HOST}:5432/...?schema=public&sslmode=require...` and `DATABASE_SSL: ${DATABASE_SSL:-true}`).
- **Why the test failed:** `ai-14-4-canary-controls.spec.ts` defines `validProdBaseEnv` with `DATABASE_URL: 'postgresql://user:pass@db.internal:5432/kinergy_prod'` (missing both `kinergy_app` and `?sslmode=require`). While `env.validation.spec.ts` and `secrets-configuration-security.spec.ts` were updated for the new rule, `ai-14-4-canary-controls.spec.ts` was missed.
- **Compatibility & other tests:** Compatible with `docker-compose.production.yml` and `docker-compose.production.local.yml`. All other `test:api` suites (465/466) passed.
- **Remediation:** Update `validProdBaseEnv.DATABASE_URL` in `apps/api/src/ai/agent/__tests__/ai-14-4-canary-controls.spec.ts` to `'postgresql://kinergy_app:synthetic-prod-pass@db.internal:5432/kinergy_prod?sslmode=require'` — **never** weaken `env.validation.ts`.
