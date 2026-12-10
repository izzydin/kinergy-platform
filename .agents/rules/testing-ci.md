---
trigger: model_decision
description: 'Apply when writing or running unit, integration, e2e, or accessibility tests, debugging Jest or CI failures, or modifying .github/workflows/ci.yml or jest configs.'
---

# Testing & CI Conventions

## Test Frameworks & Actual Configuration

- **Runner:** All workspace projects (`api`, `web`, `core`, `ui`, `client-domain`) execute **Jest** via `@nx/jest:jest` and `ts-jest` (see `apps/api/jest.config.js`, `apps/web/jest.config.ts`, `jest.preset.js`). _(Note: `docs/frontend/testing.md` references Vitest as an earlier vision, but the actual executable runner for `apps/web` is Jest + `jsdom` + `@testing-library/react` + `jest-axe` + `msw`.)_
- **API Integration / E2E:** Use `@nestjs/testing` and `supertest`.
- **ESLint in Tests:** `@typescript-eslint/no-explicit-any` is relaxed in `*.spec.ts`/`*.test.ts` (`eslint.config.js`), though strong typing is still preferred.

## Resource & Memory Constraints

- `jest.preset.js` sets `workerIdleMemoryLimit: '512MB'`.
- `apps/api/jest.config.js` sets `maxWorkers: 2`, `workerIdleMemoryLimit: '512MB'`, and `--experimental-vm-modules` in `NODE_OPTIONS`.
- `.github/workflows/ci.yml` sets `NODE_OPTIONS: '--max-old-space-size=4096'`.
- Respect these worker/memory caps when running large suites locally or in CI.

## Database-Backed, Docker & Accessibility Tests

- **CI Databases:** GitHub Actions runs two `pgvector/pgvector:pg16` services on ports `5433` (`kinergy_dev`) and `5434` (`kinergy_staging`, provisioned with `infrastructure/docker/init-staging-roles.sql`), deploys Prisma migrations to both, and validates all `docker-compose*.yml` configs.
- **Docker & Infrastructure (`infrastructure/`):** Deployment Dockerfiles (`infrastructure/deployment/docker/Dockerfile.api`, `Dockerfile.web`, `nginx.conf`), DB role init scripts (`init-db.sql`, `init-staging-roles.sql`, `init-prod-roles.sql`), and backup/restore scripts (`infrastructure/scripts/`) must stay aligned with `docker-compose*.yml` (`--profile ai` for production). Validate Compose changes with `docker compose -f <file> config -q`.
- **Accessibility Gate:** `pnpm test:a11y` runs `nx test ui --testFile="accessibility|contrast"` and `nx test web --testFile=accessibility`.

## Required Validation Commands

- Targeted tests: `pnpm nx test <project>` (e.g., `api`, `web`, `core`, `ui`, `client-domain`) or `pnpm test:<project>`.
- Typechecking: `pnpm typecheck` (`tsc --noEmit -p tsconfig.base.json`).
- Formatting & Lint: `pnpm format:check`, `pnpm lint`.
- Full CI gate: `pnpm validate` (`run-s format:check lint typecheck test build`).

## Reporting Discipline

- Never skip failing tests or weaken assertions to force a pass.
- Report exact command names, scope (targeted vs full), pass/fail counts, and any skipped or unexecuted checks (e.g., if Docker/PostgreSQL or Ollama was not running).
