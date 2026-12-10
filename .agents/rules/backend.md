---
trigger: model_decision
description: 'Apply when working in apps/api/**/* or modifying NestJS controllers, modules, DTO validation, error handling, API versioning, or platform services.'
---

# Backend Conventions (`apps/api`)

## Module Structure & Layering

- **Entry & Bootstrap (`apps/api/src/main.ts`):** Configures `trust proxy`, `helmet(helmetSecurityOptions)`, `SecurityHeadersMiddleware`, `compression()`, `ConfigCorsConfiguration`, global prefix (`API_PREFIX`, default `api/v1`), `GlobalExceptionFilter`, `GlobalSanitizationValidationPipe`, and Swagger at `/api/docs` (controlled by `app.swaggerEnabled`).
- **Bounded Context Modules:** `ai/`, `gym/`, `kinesiology/`, `resources/`, `sales/`, `scheduling/`, plus `contexts/` for context registration.
- **Enterprise Platform Layer (`apps/api/src/platform/`):** Cross-cutting services (`audit`, `identity`, `logging`, `persistence`, `rate-limiting`, `security`, `storage`, `web-security`). Reuse `PrismaService`, `PlatformLoggerService`, `IAuditService`, and `IIdentityContext` rather than creating ad-hoc replacements.
- **Configuration (`apps/api/src/config/`):** Environment variables are validated at bootstrap via Zod schemas. Never read `process.env` ad-hoc in domain or controller code when typed config services exist.

## Controllers, Use Cases & Adapters

- **Thin Controllers:** Controllers handle HTTP routing, Swagger decorators, guard metadata (`@RequirePermissions`, `@CurrentUser`), and DTO serialization only. They MUST NOT contain business rules or direct Prisma queries.
- **Application Use Cases & Domain:** Delegate execution to application services/use cases (`packages/core` or module services) that depend on port interfaces/DI tokens (`Symbol` / injection tokens), not concrete adapters.
- **Infrastructure Adapters:** Implement ports defined in `@kinergy-platform/core` (or local `ports/`) and map between Prisma records and domain entities.

## DTO Validation & Error Handling

- **Global Validation (`GlobalSanitizationValidationPipe`):** Runs `InputSanitizer.sanitize(value)` followed by `ValidationPipe` with `whitelist: true`, `forbidNonWhitelisted: true`, and `transform: true` (`enableImplicitConversion: true`). Define explicit `class-validator` / `class-transformer` decorators on all request DTOs.
- **Exception Handling (`GlobalExceptionFilter`):** Maps domain/auth exceptions (`InvalidCredentialsException`, `AccountDisabledException`, `InvalidTokenException`, `AuthException`, `SecurityConfigurationException`) and `HttpException` to consistent, non-leaking HTTP responses. Never return raw stack traces or internal DB errors to clients; 5xx errors return generic `'Internal server error'`.

## API Versioning & Authorization

- All REST endpoints are mounted under `/api/v1/...` (via `API_PREFIX`, default `api/v1`).
- Every non-public route MUST enforce `AuthenticationGuard` and `AuthorizationGuard` with explicit `@RequirePermissions(...)` and server-side tenant/ownership checks.
