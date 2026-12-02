# KYNERGY — Security Controls & Quality Assurance Audit

## 1. Authentication & Security Controls Matrix

| Control                             | Implementation & Symbols                                                                                                                                                                                          | Enforcement Point                                                                                             | Test Coverage                                                                                                                                             |
| :---------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Access & Refresh Tokens**         | `AccessTokenService`, `RefreshTokenService`, `JwtTokenFactory` (`jsonwebtoken@9.0.3`, HS256, `iss`/`aud`, SHA-256 hashed refresh tokens)                                                                          | `AuthenticationGuard` (`guards/authentication.guard.ts`), `AuthController` (`controllers/auth.controller.ts`) | **Verified**: `tokens/__tests__/*.spec.ts`, `identity-subsystem.e2e.spec.ts`                                                                              |
| **Token Rotation & Replay Defense** | `RefreshTokenUseCase.execute()` (`use-cases/refresh-token.use-case.ts:38-169`) revokes old token, issues new pair in `familyId`; revokes entire `familyId` + emits `RefreshTokenReplayDetected` on reuse          | `POST /api/v1/auth/refresh` inside `IUnitOfWork.executeInTransaction`                                         | **Verified**: `refresh-token.use-case.spec.ts`, `identity-subsystem.integration.spec.ts`                                                                  |
| **Password Hashing**                | `Argon2PasswordHasher` (`argon2@0.45.1`, `argon2id`: 65536 KB, `timeCost: 3`, `parallelism: 4`, `hashLength: 32`) + legacy `$pbkdf2-sha512$` verify; `DUMMY_ARGON2_HASH` timing mitigation                        | `LoginUseCase`, `ChangePasswordUseCase`, `ResetPasswordUseCase`, `CreateUserUseCase`                          | **Verified**: `argon2-password-hasher.spec.ts`, `login.use-case.spec.ts`                                                                                  |
| **Account States**                  | `UserStatusStateMachine` (`AUTHENTICATABLE_STATES = Set([UserStatus.ACTIVE])`)                                                                                                                                    | `LoginUseCase`, `RefreshTokenUseCase`, `AuthenticationGuard`, `AuthorizationGuard`                            | **Verified**: `user-status-state-machine.spec.ts`, `authentication-hardening.spec.ts`                                                                     |
| **RBAC & Permissions**              | `AuthorizationGuard`, `DefaultAuthorizationEvaluator`, `DefaultPermissionResolver`, `PERMISSIONS` catalog                                                                                                         | `@UseGuards(AuthenticationGuard, AuthorizationGuard)` + `@Roles(...)` / `@Permissions(...)`                   | **Verified**: `authorization/__tests__/*.spec.ts`, `trainer-receptionist-operational-equivalence.spec.ts`                                                 |
| **Tenant Isolation**                | Derived from `user.tenantId` in `AuthenticatedUserContext`; `@TrustedAi()` ignores client `tenantId`/`userId`; SQL `WHERE tenant_id = ...`. PostgreSQL RLS formally rejected (`AI-10.2-POSTGRES-RLS-DECISION.md`) | `TrustedAi` decorator, `RetrievalSecurityPolicyService`, Prisma repositories                                  | **Verified**: `trusted-ai-context.decorator.spec.ts`, `ai-ingestion-tenant-safety.integration.spec.ts`                                                    |
| **Rate Limiting**                   | `RateLimitingModule` (`@nestjs/throttler@5.2.0`), global `CustomThrottlerGuard` (`APP_GUARD`, 120 req/60s), tracks `user:<sub>` or proxy-aware `ip:<ip>`; `@LoginThrottle` (5/60s), `@RefreshThrottle` (20/60s)   | Global `APP_GUARD` + `AuthController` + `@SkipThrottle()` on `AppController`                                  | **Verified**: `custom-throttler.guard.spec.ts`, `config-rate-limit-configuration.spec.ts`                                                                 |
| **Input Validation & Sanitization** | `GlobalSanitizationValidationPipe` (`InputSanitizer.sanitize()` + `ValidationPipe` `whitelist`, `forbidNonWhitelisted`, `transform`)                                                                              | `main.ts` + `AppModule` `APP_PIPE` (registered twice)                                                         | **Verified**: `input-sanitizer.spec.ts`, `global-sanitization-validation.pipe.spec.ts`                                                                    |
| **CORS**                            | `ConfigCorsConfiguration` (`platform/web-security/cors/`): explicit origin list, optional `CORS_TENANT_DOMAIN_PATTERN`, blocks `*` in production                                                                  | `main.ts` (`app.enableCors(...)`)                                                                             | **Verified**: `config-cors-configuration.spec.ts`                                                                                                         |
| **Security Headers**                | `helmet(helmetSecurityOptions)` (CSP, HSTS 1yr, `frameguard: deny`, `noSniff`, `hidePoweredBy`) + `SecurityHeadersMiddleware` + `nginx.conf`                                                                      | `main.ts` & Nginx ingress                                                                                     | **Verified**: `security-headers.spec.ts`, `reverse-proxy-routing.spec.ts`                                                                                 |
| **Secrets Management**              | `validateEnv` Zod schema (`env.validation.ts`) + `ConfigSecretProvider.onModuleInit()` fail-fast in production on placeholder JWT secrets, localhost DB, wildcard CORS, missing AI/S3 secrets                     | `ConfigModule.forRoot({ validate: validateEnv })` & `IdentityModule` startup                                  | **Verified**: `secrets-configuration-security.spec.ts`, `ai-10.6-ci-secrets-verification.spec.ts`                                                         |
| **AI-Specific Security**            | XML delimiter prompt isolation, `SuspiciousContentDetector` (19 rules), `CitationValidatorService`, `ToolExecutionPolicyGuard` (read-only), magic-byte/ZIP-bomb/macro/ClamAV upload defense                       | `RAGOrchestratorService`, `RAGContextBuilderService`, `SecureDocumentUploadService`, `ParserSandboxService`   | **Verified**: `adversarial-prompt-injection-corpus.spec.ts`, `read-only-orchestration-security.spec.ts`, `ai-malware-archive-defense.integration.spec.ts` |

---

## 2. Testing & Quality Assurance Audit

### 2.1 Frameworks & Configuration

- **Test Runner**: Jest `29.7.0` + `ts-jest` `29.4.12` via `@nx/jest` `20.8.4` (`jest.preset.js` sets `workerIdleMemoryLimit: '512MB'`).
- **Project Configs**:
  - `apps/api/jest.config.js` (`node`, `maxWorkers: 2`, `--experimental-vm-modules`)
  - `apps/web/jest.config.ts` (`jsdom`)
  - `modules/client/jest.config.ts` (`node`)
  - `packages/core/jest.config.ts` (`node`)
  - `packages/ui/jest.config.ts` (`jsdom`, extends `@testing-library/jest-dom` & `jest-axe`)
- **API / E2E**: `@nestjs/testing` `10.4.22` + `supertest` `7.2.2` (no Playwright or Cypress).
- **Frontend**: `@testing-library/react` `16.3.2`, `@testing-library/jest-dom` `7.0.0`, `jest-axe` `11.0.0`.

### 2.2 Test Inventory (**984 Total Test Files**)

- `packages/core`: **367**
- `apps/api`: **297** (including **121** AI specs)
- `apps/web`: **277** (including **67** AI specs)
- `modules/client`: **29**
- `packages/ui`: **10**
- `packages/testing`: **3**
- `packages/validation`: **1**

### 2.3 Test Categories & Representative Files

- **Unit**: `argon2-password-hasher.spec.ts`, `input-sanitizer.spec.ts`.
- **Integration**: `identity-subsystem.integration.spec.ts`, `treatment-sessions-http-api.integration.spec.ts`.
- **E2E / Acceptance**: `identity-subsystem.e2e.spec.ts`, `gym-business-journey-acceptance.e2e.spec.ts`, `kinesiology-business-journey-acceptance.e2e.spec.ts`, `rag-acceptance-e2e.spec.ts`, `ai-09-10-it08-e2e-acceptance.spec.tsx`.
- **Architecture**: `packages/core/src/sales/sales-architecture-boundaries.spec.ts`, `packages/core/src/__tests__/browser-boundary.spec.ts`.
- **Accessibility**: `packages/ui/src/components/__tests__/accessibility-wcag.spec.tsx`, `packages/ui/src/tokens/__tests__/contrast-matrix.spec.ts`, `apps/web/src/shared/__tests__/application-accessibility.spec.tsx`.
- **DB Staging Acceptance**: `apps/api/src/platform/persistence/__tests__/staging-acceptance/01-migration-and-schema-integrity.spec.ts` through `05-concurrency-and-transactions.spec.ts`, `phase-7-postgresql-full-graph-integration.spec.ts`.
- **AI Live & Security**: `ollama-live.integration.spec.ts`, `chunking-quality-evaluation.spec.ts`, `adversarial-prompt-injection-corpus.spec.ts`, `llm-security-evaluation.spec.ts`.

### 2.4 Exact Behavior of `pnpm validate`

Defined in `package.json:23` as `run-s format:check lint typecheck test build` (executed sequentially via `npm-run-all2`):

1. `format:check`: `prettier --check .`
2. `lint`: `nx run-many -t lint` (ESLint 9 across all 10 projects)
3. `typecheck`: `tsc --noEmit -p tsconfig.base.json`
4. `test`: `run-s test:client-domain test:core test:ui test:web test:api`
5. `build`: `nx run-many -t build`

### 2.5 Known Limitations & External Dependencies

- **Coverage**: `coverageDirectory` is configured per project, but **no global `coverageThreshold`** is enforced in `jest.preset.js`.
- **MSW v2 in Jest**: Disabled in Jest (`apps/web/src/test/jest-msw-setup.ts:1-14`) due to ESM/CJS incompatibility with `ts-jest`; Jest tests spy on `global.fetch` directly.
- **External Infrastructure**:
  - Staging DB acceptance tests skip gracefully locally when PostgreSQL is unavailable, but **fail fatally in CI** (`process.env['CI']`).
  - `ollama-live.integration.spec.ts` skips when local Ollama (`127.0.0.1:11434`) is offline.
