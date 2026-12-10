---
trigger: model_decision
description: 'Apply when modifying authentication, authorization, RBAC permissions, JWT/refresh tokens, tenant isolation, file uploads, CORS/Helmet, or sensitive clinical/financial data handling.'
---

# Security & Authorization Standards

## Authentication & Token Lifecycle

- **Password Hashing:** Hardened `argon2` (Argon2id) with timing-attack defenses and password reuse/complexity checks.
- **Dual-Token JWT Architecture:**
  - Short-lived Access Token (`15m`, `JWT_ACCESS_SECRET` >= 32 chars) carrying `tokenVersion` for instant global revocation on password change/reset/forced logout.
  - Refresh Token (`7d` sliding, `JWT_REFRESH_SECRET` >= 32 chars) persisted as `tokenHash` in `RefreshToken` with `familyId`.
- **Refresh Token Rotation (RTR):** Every `/auth/refresh` invalidates the presented token and issues a new pair. Presenting an already-consumed token triggers replay detection, revoking the entire `familyId` and returning `401 Unauthorized`.
- **Frontend Storage:** Keep tokens in memory / `httpOnly` cookies only. Never store tokens in `localStorage` or `sessionStorage`.

## RBAC & Server-Side Tenant/Facility Boundaries

- **Guards & Decorators:** Enforce `AuthenticationGuard` and `AuthorizationGuard` with explicit `@RequirePermissions(...)` on all protected endpoints. Extract identity via `@CurrentUser` (`IIdentityContext`).
- **Zero Client Trust:** Always derive `tenantId` and `userId` from verified server-side auth context. Never trust client-supplied `tenantId`, `facilityId`, `userId`, or price/total overrides.
- **Object-Level Scoping:** Verify ownership and facility/resource scope on every read, mutation, and AI retrieval query (e.g., Trainer dashboard scoping, Knowledge document `visibilityScope`, Sales/Payments authorization matrix).

## Input, Upload & Transport Hardening

- **Sanitization & Validation:** `GlobalSanitizationValidationPipe` strips control characters/XSS vectors and rejects non-whitelisted DTO properties (`forbidNonWhitelisted: true`).
- **File Uploads:** Validate max file size, MIME allowlist, magic bytes, archive/parser limits, and malware scan hooks (`SecureDocumentUploadService`). Never construct filesystem paths from unsanitized filenames.
- **HTTP Security:** Maintain `helmet(helmetSecurityOptions)`, `SecurityHeadersMiddleware`, environment-driven `ConfigCorsConfiguration`, and `@nestjs/throttler` rate limiting.
- **Error & Audit Hygiene:** `GlobalExceptionFilter` MUST return generic messages for auth failures (`Invalid email or password.`) and 5xx errors. Emit `SecurityAuditEvent` records for security-relevant actions without logging raw secrets, tokens, or PII/clinical payloads.

## Security Regression Testing

- Any change to auth, RBAC, tenant isolation, uploads, or AI security MUST include or preserve regression tests (e.g., `apps/api/src/platform/security/__tests__/`, `apps/api/src/ai/__tests__/ai-10.*`).
