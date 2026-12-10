# Kinergy Platform — Project Instructions (`AGENTS.md`)

## Project Identity

**Kinergy Platform** is a multi-tenant health, wellness, gym, kinesiology, and clinic management platform with an integrated RAG assistant (**Kinergy Intelligence**).

- **Monorepo:** Nx Integrated Workspace with `pnpm` (`pnpm-workspace.yaml`, `nx.json`).
- **Applications:**
  - `apps/api` — NestJS 10 REST API (`@nestjs/platform-express`, Prisma, PostgreSQL 16 + `pgvector`).
  - `apps/web` — React 18 + Vite SPA (`@tanstack/react-query`, `react-router-dom`, `react-hook-form`, Tailwind CSS, Radix UI).
- **Shared Packages & Domain Modules:**
  - `packages/core` (`@kinergy-platform/core`, `@kinergy-platform/core/server`) — Framework-agnostic domain entities, value objects, ports, use cases, and server persistence adapters across bounded contexts (`ai`, `gym`, `kinesiology`, `resources`, `sales`, `scheduling`).
  - `modules/client` (`@kinergy-platform/client-domain`) — Client Management bounded context.
  - `packages/ui` (`@kinergy-platform/ui`) — Shared accessible UI primitives.
  - `packages/types`, `packages/utils`, `packages/config`, `packages/validation`, `packages/testing` — Shared contracts, helpers, Zod config, validation, and test utilities.

## Engineering Principles

- **Clean & Hexagonal Architecture (DDD):** Enforce strict inward dependency flow: `Infrastructure -> Presentation -> Application -> Domain`. Domain logic in `packages/core` and `modules/client` MUST remain framework-agnostic (no NestJS, Express, React, or Prisma imports in domain entities/value objects).
- **Dependency Inversion:** Depend on port interfaces/tokens (`Symbol` / NestJS DI tokens), never concrete adapters.
- **Strict TypeScript:** `tsconfig.base.json` enforces `strict: true`, `noImplicitAny`, `strictNullChecks`, and `noUncheckedIndexedAccess`. Never use `any` in production code (ESLint `@typescript-eslint/no-explicit-any: error`; relaxed only in `*.spec.ts`/`*.test.ts`).
- **Module Boundaries & Public APIs:** Import through package barrel exports (`index.ts` / `server.ts`) and respect bounded context isolation. Cross-context references use scalar IDs or explicit facade/port contracts.

## Implementation Workflow

- **Inspect First:** Read the relevant source code, tests, and ADRs before proposing or making changes.
- **Root-Cause Fixes:** Identify the underlying cause of defects before patching symptoms.
- **Reuse Over Duplication:** Reuse existing `@kinergy-platform/*` primitives, `@shared/*` utilities, and platform services (`apps/api/src/platform/`).
- **Scoped Changes:** Preserve existing behavior, keep diffs focused on the task, and follow Conventional Commits (`.commitlintrc.json`) and Prettier/ESLint formatting.

## Security

- **Tenant & Facility Isolation:** Enforce `tenantId` (and resource/facility ownership) server-side on every query, command, and mutation. Never trust client-supplied `tenantId`, `facilityId`, or `userId`.
- **RBAC & Server-Side Authorization:** Protect endpoints with `AuthenticationGuard`, `AuthorizationGuard`, and `@RequirePermissions(...)`.
- **Data Protection:** Never expose sensitive clinical, financial, or authentication data in logs, error responses, or client bundles. Never store JWTs in `localStorage`/`sessionStorage`. Never commit secrets or `.env` credentials.

## Testing and Quality

- **Regression Tests:** Add targeted regression tests for bug fixes and security boundaries; preserve meaningful assertions.
- **No Skipped Failures:** Never skip, relax, or silence failing tests to achieve a green build.
- **Verification Commands:** Run targeted Jest suites (`pnpm nx test <project>`) for changed areas, `pnpm test:a11y` for UI changes, and `pnpm validate` (`format:check`, `lint`, `typecheck`, `test`, `build`) when full-workspace verification is appropriate.
- **Honest Reporting:** Report unexecuted, mocked, or failing checks accurately without extrapolation.

## Documentation & Source-of-Truth Priority

When sources disagree, follow this strict priority order:

1. **Source code and executable configuration** (`apps/`, `packages/`, `modules/`, `prisma/`, `package.json`, `nx.json`, `.github/workflows/ci.yml`) for actual implemented behavior.
2. **ADRs** (`docs/adr/`, `docs/architecture/resources/adr/`, `docs/ai/AI-01-ADRS/`) for recorded architectural decisions.
3. **Architecture documentation** (`docs/`) for maintained system descriptions.
4. **Agent rules** (`AGENTS.md`, `.agents/rules/`) for constraints and working instructions.

Do not represent planned or blocked functionality as implemented. If a rule conflicts with actual code, do not silently alter application behavior—report the discrepancy and request clarification or propose a documented update. Keep ADRs and implementation reports in their established `docs/` locations and update docs when behavior or architecture changes.

## Agent Behavior

- Audit before implementing; explain important architectural tradeoffs.
- Do not make speculative changes or modify unrelated files.
- Do not claim completion without running and observing verification.
- Always report changed files, exact command/test results, limitations, and unresolved risks.
