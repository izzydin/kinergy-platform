# AI-10 — Final Security Assessment: Kynergy Intelligence

**System Name:** Kynergy Intelligence Platform  
**Milestone:** AI-10.11-02 (Consolidating AI-10.0 through AI-10.10)  
**Document ID:** `AI-10-SECURITY-ASSESSMENT`  
**Assessment Date:** 2026-12-08  
**Baseline:** `main` @ `834175bb` + AI-10.10-08/10/11 verified fixes  
**Disclaimer:** This document is an internal technical security assessment grounded in source-code inspection and automated test execution. It does **not** constitute an external penetration test, formal third-party compliance certification, or production security sign-off.

---

## 1. System Purpose and Security Scope

Kynergy Intelligence is a multi-tenant Retrieval-Augmented Generation (RAG) assistant integrated into the Kinergy Platform for operational and organizational knowledge workflows. Under **AI-10.9** initial scope governance, **clinical records, PHI/ePHI, and patient-identifying data are explicitly prohibited** from the RAG pipeline; only approved non-sensitive operational categories (`OPERATIONAL_GUIDES`, `BUSINESS_PROCEDURES`, `FACILITY_POLICIES`, `TRAINING_MATERIALS`) are eligible for ingestion and retrieval.

This assessment consolidates all security controls implemented and verified across **AI-10.0 through AI-10.10** across:

- Browser client (`apps/web/src/modules/intelligence`)
- NestJS API & RAG orchestration (`apps/api/src/ai`, `apps/api/src/platform/identity`, `apps/api/src/platform/storage`, `apps/api/src/platform/audit`)
- Core domain policies & Prisma persistence (`packages/core/src/ai`, `prisma/schema.prisma`)
- Deployment & CI hygiene (`.github/workflows/ci.yml`, `docker-compose*.yml`)

---

## 2. Application Architecture and Trust Boundaries

```mermaid
flowchart TD
    Browser["Browser SPA (apps/web/src/modules/intelligence)"]
    API["NestJS API + Guards (apps/api/src/ai, platform/identity)"]
    DB[("PostgreSQL 16 + pgvector")]
    Storage["Object Storage (LocalStorageAdapter / S3StorageAdapter)"]
    Ollama["Local Ollama Runtime (qwen3:4b, bge-m3:latest)"]

    Browser -- "TB-01: HTTPS + JWT / Signed Preview Token" --> API
    API -- "TB-02: Parameterized SQL (tenant_id, VisibilityScope, lifecycle)" --> DB
    API -- "TB-03: Validated Multipart -> TempFileStorage -> Object Storage" --> Storage
    API -- "TB-04: Untrusted XML-Delimited Context (Read-Only, Zero Tools)" --> Ollama
```

1. **`TB-01` Perimeter / AuthN & RBAC Boundary:** Enforces JWT authentication (`AuthenticationGuard`), permission checks (`AuthorizationGuard`, `@RequirePermissions(PERMISSIONS.AI.*)`), and HMAC-signed preview tokens (`PreviewTokenService`) on `@Public()` citation streaming routes.
2. **`TB-02` Persistence & Multi-Tenant Boundary:** Enforces `tenant_id`, `VisibilityScope`, `deleted_at IS NULL`, `lifecycle_status = 'ACTIVE'`, and `approval_status = 'APPROVED_FOR_RAG'` across PostgreSQL + `pgvector` and Prisma repositories.
3. **`TB-03` Ingestion, Parsing & Storage Boundary:** Enforces file-size/magic-byte/archive-bomb validation, in-process malware scanning, isolated scratch directories, and `tenants/{tenantId}/knowledge_base/...` key partitioning.
4. **`TB-04` Model & Prompt Boundary:** Enforces pre-retrieval privacy guards, suspicious-chunk dropping, 5-char XML escaping, `<developer_instructions>` precedence, zero tool declarations, Zod `.strict()` output validation, and citation provenance cross-checking.

---

## 3. Control Posture by Security Domain

### 3.1 Authentication, Authorization & Tenant Isolation (AI-10.1, AI-10.2)

- **Implemented & Verified:**
  - `AuthenticationGuard` and `AuthorizationGuard` with `@RequirePermissions` protect all AI document, ingestion, RAG, conversation, and audit controllers; `TrustedAiContext` derives `tenantId`, `userId`, and `roles` strictly from the verified JWT payload (ignoring client-supplied tenant headers).
  - `AiResourceAuthorizationPolicy` (`packages/core/src/ai/application/services/ai-resource-authorization.policy.ts`) enforces role-based `VisibilityScope` clearance (`Owner`: `ALL_STAFF`, `CLINICAL_STAFF`, `MANAGEMENT`; `Trainer`/`Therapist`: `ALL_STAFF`, `CLINICAL_STAFF`; `Receptionist`/`Kitchen Staff`: `ALL_STAFF`) and conversation creator ownership.
  - `SecureSemanticSearchService`, `PrismaSemanticRetrievalRepository`, and `PrismaLexicalRetrievalRepository` enforce mandatory `tenant_id` predicates and visibility/eligibility filters; cross-tenant document lookups return uniform `404 NotFoundException` to prevent existence oracles.
- **Documented-Only / Deferred:**
  - Database-layer PostgreSQL Row-Level Security (RLS) is deferred per `docs/ai/AI-10/AI-10.2-POSTGRES-RLS-DECISION.md` (`FIND-02`).

### 3.2 Document & Conversation Security (AI-10.1, AI-10.5)

- **Implemented & Verified:**
  - `ConversationHistoryManagerService` enforces `tenantId` and creator `userId` ownership, sanitizes role-spoof prefixes, and redacts previously persisted sensitive turns.
  - `AiConversationController.getCitationDocumentContent` verifies Bearer JWT or HMAC-SHA256 `PreviewTokenService` tokens (`AI_PREVIEW_TOKEN_SECRET`, no insecure fallback) and re-checks document authorization and lifecycle status before streaming.

### 3.3 Upload, Parser & Ingestion Security (AI-10.3)

- **Implemented & Verified:**
  - `DocumentContentValidatorService` enforces a 10 MB upload cap, magic-byte signature verification, and ZIP-bomb/DOCX EOCD compression limits.
  - `StreamMalwareScannerAdapter` performs in-process signature/heuristic checks; `ParserSandboxService` and `TempFileStorageService` isolate parsing and clean up scratch directories; `SecureDocumentUploadService` executes compensating storage deletion on DB persistence failure.
- **Partially Implemented / Not Executed:**
  - `PdfParserAdapter` fails closed with `OCR_REQUIRED` on scanned PDFs (no local OCR engine installed).
  - External AV daemon (ClamAV) is not deployed (`StreamMalwareScannerAdapter` runs in-process).

### 3.4 RAG Retrieval, Prompt Isolation & Output Controls (AI-10.4, AI-10.5)

- **Implemented & Verified (Deterministic):**
  - `RAGContextBuilderService` re-verifies `KnowledgeEligibilityPolicy.isEligibleForRetrieval()`, drops high-severity suspicious chunks (`SuspiciousContentDetector`), and applies 5-character XML entity escaping inside `<retrieved_evidence>`.
  - `GroundedGenerationService` passes zero tool/function declarations to `ILLMProviderPort` (`qwen3:4b`), enforces read-only prompt rules (`<developer_instructions>`), validates responses with `StructuredOutputValidator` (Zod `.strict()`), and strips unverified citations via `CitationValidatorService`.
  - `AiExceptionFilter` and `OllamaLLMAdapter` scrub internal URLs (`[REDACTED_INTERNAL_URL]`), API keys (`[REDACTED_API_KEY]`), stack traces, and `?token=` parameters.
- **Implemented, Incompletely Verified:**
  - Live Ollama (`qwen3:4b`, `bge-m3:latest`) adversarial prompt evaluation (`ollama-live.integration.spec.ts`) was **`NOT EXECUTED` / `INCONCLUSIVE`** during AI-10.10-09/11 because `127.0.0.1:11434` was offline.

### 3.5 Secrets, Infrastructure, Audit, Deletion & Privacy (AI-10.6 – AI-10.9)

- **Implemented & Verified:**
  - `GenerationObservabilityService` hashes queries (`SHA-256` `queryHash`) and pseudonymizes actors (`HMAC-SHA256` `userPseudonym`).
  - `SecurityAuditService` + `PrismaSecurityAuditEventRepository` persist `security_audit_events` with strict `ALLOWED_METADATA_KEYS` allowlisting (remediated for AI-10.9 keys in `FIND-03` and `AiDocumentController.getDocument()` scope denials in `FIND-01`).
  - `DeletionOrchestrationService`, `DeletionReconciliationService`, and `VectorCleanupService` immediately transition deleted/contained documents out of retrieval eligibility (`DELETION_PENDING` / `QUARANTINED`), purge storage/chunks/embeddings, and record `deletion_tombstones`.
  - `SensitiveContentDetectorService`, `ConversationPrivacyGuardService`, and `SensitiveContentContainmentService` enforce AI-10.9 initial scope boundaries and emergency quarantine.

---

## 4. Control Classification Summary

| Status Category                           | Controls                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| :---------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Implemented and Verified**              | AuthN/RBAC guards, `AiResourceAuthorizationPolicy`, SQL `tenant_id` & `VisibilityScope` filtering, conversation & preview token auth, upload magic-byte/ZIP-bomb checks, compensating storage cleanup, deterministic prompt XML escaping & suspicious-chunk dropping, zero LLM tool bindings, Zod `.strict()` + citation validation, secret/URL error scrubbing, `SecurityAuditService` + `ALLOWED_METADATA_KEYS`, deletion propagation, AI-10.9 privacy guard & containment. |
| **Implemented, Incompletely Verified**    | Live Ollama runtime prompt-injection resistance (`ollama-live.integration.spec.ts` offline); in-process `StreamMalwareScannerAdapter` without external ClamAV.                                                                                                                                                                                                                                                                                                                |
| **Partially Implemented**                 | Scanned-PDF OCR (disabled locally; fails closed with `OCR_REQUIRED`).                                                                                                                                                                                                                                                                                                                                                                                                         |
| **Documented-Only / Accepted Exceptions** | PostgreSQL RLS (`FIND-02`, deferred per `AI-10.2-POSTGRES-RLS-DECISION.md`); historical conversation excerpts and pre-existing immutable DB backups (`AI-10.8`).                                                                                                                                                                                                                                                                                                              |
| **Planned (Post-Initial Scope)**          | Clinical/ePHI RAG expansion (gated by `AI-10.9-CLINICAL-DATA-EXPANSION-GOVERNANCE.md`), third-party penetration testing.                                                                                                                                                                                                                                                                                                                                                      |

---

## 5. Security Testing Evidence Summary

- **AI-10.10 Dedicated Suites:** `4/4` suites, `12/12` tests **PASS** against PostgreSQL 16 + `pgvector` (`ai-10.10-authorization-verification`, `ai-10.10-upload-parser-attack`, `ai-10.10-adversarial-rag`, `ai-10.10-integrated-security-suite`).
- **Broader AI Security & Regression (`apps/api` + `packages/core`):** `218` suites (`2,281` tests) passed across `src/ai/__tests__/`, controllers/conversations/filters/services/adapters, and `packages/core/src/ai/` (`ollama-live.integration.spec.ts` reclassified `NOT EXECUTED` / `INCONCLUSIVE`).
- **Full Monorepo Gate (`pnpm validate`):** `format:check`, `lint` (10 projects), `typecheck`, `test:client-domain`, `test:core`, `test:ui`, and `test:web` passed; `test:api` exited `1` on 3 non-security `AI-09.3`/`AI-10.8` shared-DB concurrency/queue-state flakes (`npx nx build api` passed separately).

---

## 6. Known Limitations and Residual Risks

1. **Live-Model Uncertainty:** Probabilistic LLM compliance against novel natural-language injections cannot be claimed 100% immune while `ollama-live.integration.spec.ts` is unexecuted offline; security relies on deterministic backend boundaries.
2. **Application-Layer Multi-Tenancy (`FIND-02`):** Without PostgreSQL RLS, any future raw SQL query omitting `tenant_id` would not be blocked at the DB layer.
3. **No External Pen-Test / Production Telemetry:** All verification reflects local/CI test environments as of `2026-12-08`.

---

## 7. Security Maintenance Guidance

- **Authoritative Documents (`docs/ai/security/`):** `AI-10-SECURITY-ASSESSMENT.md`, `AI-10-RAG-THREAT-MODEL.md`, `AI-10-ATTACK-SURFACE-INVENTORY.md`, `AI-10-AUTHORIZATION-POLICIES.md`, `AI-10-DOCUMENT-AND-UPLOAD-SECURITY-POLICY.md`, `AI-10-PROMPT-INJECTION-AND-OUTPUT-SECURITY.md`, `AI-10-DATA-GOVERNANCE-AND-RETENTION.md`, `AI-10-PRIVACY-AND-KNOWLEDGE-SCOPE.md`, `AI-10-AUDIT-LOGGING-AND-SECURITY-EVENTS.md`, `AI-10-SECURITY-RISK-REGISTER.md`, and `AI-10-SECURITY-ACCEPTANCE.md` (with `docs/ai/AI-10/` & `docs/ai/AI-10-ADRS/` retained as historical AI-10.0–10.3 records).
- **Required Regression Suites on Security Changes:** Run `npx nx test api --testPathPattern="ai-10.10-|ai-10.9-|ai-10.8-|ai-10.7-" --skip-nx-cache`, `npx nx test core --testPathPattern="src/ai/" --skip-nx-cache`, `npx nx test web --testPathPattern="modules/intelligence/" --skip-nx-cache`, and `pnpm validate`; run `ollama-live.integration.spec.ts` whenever Ollama or prompt templates change.
- **Architecture & Policy Review Triggers:** Review `AI-10-AUTHORIZATION-POLICIES.md`, `AI-10-RAG-THREAT-MODEL.md`, and `AI-10-SECURITY-RISK-REGISTER.md` before changing `PrismaSemanticRetrievalRepository`, `AiResourceAuthorizationPolicy`, `PERMISSIONS.AI`, or database roles (`init-staging-roles.sql`).
- **New RAG Capabilities & Tools:** Any new LLM provider, tool/function declaration, or external integration requires an updated threat-model entry, zero-trust authorization check, and explicit approval before enabling (`GroundedGenerationService` currently permits zero tools).
- **New Document Categories:** Expanding beyond `InitialKnowledgeCategory` (especially clinical/ePHI data) is prohibited until passing the multi-disciplinary review gates in `AI-10-PRIVACY-AND-KNOWLEDGE-SCOPE.md` (`AI-10.9-CLINICAL-DATA-EXPANSION-GOVERNANCE.md`).
- **Findings, Exceptions & Periodic Reassessment:** Track all open findings and exceptions in `AI-10-SECURITY-RISK-REGISTER.md`; reassess `FIND-02` (RLS), `FIND-04` (live Ollama / OCR / ClamAV), `AUDIT-01`/`AUDIT-02`, and backup-tombstone reconciliation before staging/production promotion or model upgrades.
