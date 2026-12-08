# AI-10 — Authorization Boundaries and Tenant Isolation Policies

**System Name:** Kynergy Intelligence Platform  
**Milestone:** AI-10.11-03 (Consolidating AI-10.1, AI-10.2, `ADR-AI-10-001`–`004`, and AI-10.10 verification)  
**Document ID:** `AI-10-AUTHORIZATION-POLICIES`  
**Date:** 2026-12-08  
**Baseline:** `main` @ `834175bb` + AI-10.10-08/10/11

---

## 1. Identity and Authentication Boundaries

- **Authoritative Entry:** HTTP requests enter `apps/api` through `AuthenticationGuard` and `AuthorizationGuard`, which validate the Bearer JWT and populate `request.user` (`AuthenticatedUserPayload`).
- **Identity Propagation:** Controllers extract trusted identity via `@CurrentUser()` or `@TrustedAiContext()` (`apps/api/src/ai/conversation/decorators/trusted-ai-context.decorator.ts`), mapping it to `AiActorContext` (`actorId`, `tenantId`, `roles`, `permissions`). Client-supplied `x-tenant-id` headers, body `userId` fields, or natural-language role claims are **never** trusted.
- **AuthN & Context Failures:** Missing/invalid JWTs fail closed (`401 Unauthorized`). Missing `tenantId`, `actorId`, or empty/unrecognized `roles` fail closed (`401`/`403` or `[]` allowed visibility scopes in `AiResourceAuthorizationPolicy.resolveAllowedVisibilityScopes()`).
- **Signed Citation Previews (`@Public()` Stream Route):** `GET /api/v1/ai/conversations/:conversationId/messages/:messageId/citations/:citationId/content` accepts either a Bearer JWT or a short-lived HMAC-SHA256 token signed by `PreviewTokenService` (`AI_PREVIEW_TOKEN_SECRET`, timing-safe verification, bound to user/tenant/citation).
- **Background Processing (`ADR-AI-10-002`):** Ingestion and turn generation workers (`IngestionOrchestratorService`, `AiTurnGenerationWorker`) propagate `tenantId` and `actorId` explicitly per job and rehydrate/validate ownership and `KnowledgeEligibilityPolicy` from PostgreSQL before processing or indexing—never inheriting ambient permissions.

---

## 2. RBAC Policy (Actual Seeded & Mapped Roles)

### 2.1 Implemented AI Permission Catalog (`apps/api/src/platform/identity/authorization/permissions.ts`)

| Constant (`PERMISSIONS.AI`) | Permission String         | Scope of Use                                                    |
| :-------------------------- | :------------------------ | :-------------------------------------------------------------- |
| `CONVERSATIONS_CREATE`      | `ai.conversations.create` | Create conversations, submit/regenerate/cancel turns            |
| `CONVERSATIONS_MANAGE`      | `ai.conversations.manage` | Manage/rename/delete own conversations                          |
| `CONVERSATIONS_AUDIT`       | `ai.conversations.audit`  | Query `SecurityAuditController` / audit trails                  |
| `DOCUMENTS_UPLOAD`          | `ai.documents.upload`     | Upload knowledge documents & trigger ingestion                  |
| `DOCUMENTS_MANAGE`          | `ai.documents.manage`     | Update metadata, review privacy scope, delete/restore documents |
| `KNOWLEDGE_QUERY`           | `ai.knowledge.query`      | Execute RAG queries & retrieve knowledge                        |

### 2.2 Role-to-VisibilityScope Mapping

- **Seeded Roles (`prisma/seeds/identity.seed.ts`):** `Owner`, `Trainer`, `Kitchen Staff`, `Receptionist`.
- **Policy Role Groups (`packages/core/src/ai/application/services/ai-resource-authorization.policy.ts`):**
  - **Management Roles** (`owner`, `superadmin`, `admin`, `administrator`, `management`, `manager`, `director`, `gestor`): `ALL_STAFF`, `CLINICAL_STAFF`, `MANAGEMENT`.
  - **Clinical Scope Roles** (`therapist`, `clinical staff`, `clinical_staff`, `clinical`, `clinician`, `doctor`, `physiotherapist`, `kinesiologist`, `professional`): `ALL_STAFF`, `CLINICAL_STAFF` _(note: `Therapist` is mapped in policy; `identity.seed.ts` seeds `Owner`, `Trainer`, `Kitchen Staff`, `Receptionist`)_.
  - **Staff Scope Roles** (`trainer`, `receptionist`, `staff`, `kitchen staff`): `ALL_STAFF` only.
  - **Unknown / Empty Roles:** `[]` (fail closed).

### 2.3 Operation Enforcement Summary

| Operation                             | Required Permission                              | Ownership / Scope Policy                                               | Enforcement Layer                                                                                  | Denial Behavior                                                        |
| :------------------------------------ | :----------------------------------------------- | :--------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------- |
| **RAG Query / Turn**                  | `ai.knowledge.query` / `ai.conversations.create` | `tenantId` + role-derived `VisibilityScope` + `APPROVED_FOR_RAG`       | `AuthorizationGuard` + `SecureSemanticSearchService` + `RAGContextBuilderService`                  | Abstention on 0 eligible chunks; `401`/`403` on missing auth/perm      |
| **Document Upload / Ingest**          | `ai.documents.upload`                            | `tenantId` + `InitialKnowledgeCategory` + `DataClassification`         | `AuthorizationGuard` + `SecureDocumentUploadService`                                               | `400`/`403` + `DOCUMENT_UPLOAD_REJECTED` audit                         |
| **Document Read / Download**          | Authenticated + document read                    | `tenantId` + `VisibilityScope` clearance + non-deleted/approved        | `AiDocumentController` (`getDocument`, `downloadContent`)                                          | `404` cross-tenant; `403` + `DOCUMENT_ACCESS_DENIED` on scope mismatch |
| **Document Admin / Delete / Restore** | `ai.documents.manage`                            | `tenantId` + management role; quarantined docs cannot restore          | `AiDocumentController` + `DeletionOrchestrationService`                                            | `403`/`404` + audit event                                              |
| **Conversation Read / Mutate**        | `ai.conversations.*`                             | `conv.tenantId === actor.tenantId` AND `conv.userId === actor.actorId` | `AiConversationController` + `AiResourceAuthorizationPolicy` + `ConversationHistoryManagerService` | `404` cross-tenant; `403`/`404` peer BOLA                              |
| **Citation Preview Stream**           | JWT or `PreviewTokenService` HMAC                | Tenant + conversation owner + document `VisibilityScope` + `ACTIVE`    | `AiConversationController.getCitationDocumentContent`                                              | `401`/`403`/`404`                                                      |
| **Security Audit Query**              | `ai.conversations.audit` / `Owner`               | `tenantId` + `Owner` role                                              | `SecurityAuditController`                                                                          | `403` for non-Owner                                                    |

---

## 3. Tenant Isolation

- **Authoritative Source:** `tenantId` is derived strictly from the validated JWT (`TrustedAiContext` / `@CurrentUser()`); client headers or query parameters cannot override tenant context.
- **Persistence & Retrieval Constraints:** All document, version, chunk, embedding, conversation, and audit tables scope queries by `tenant_id`. `PrismaSemanticRetrievalRepository` and `PrismaLexicalRetrievalRepository` require `tenantId` and join across `knowledge_documents` (`d.tenant_id = $n`).
- **Missing / Inconsistent Metadata:** `SecureSemanticSearchService` and `KnowledgeEligibilityPolicy` fail closed when `tenantId` or `VisibilityScope` is missing (`RETRIEVAL_METADATA_INVALID` / `DocumentSecurityRiskException`).
- **Cache & Background Isolation:** Retrieval and context assembly re-verify `KnowledgeEligibilityPolicy.isEligibleForRetrieval()` before prompt inclusion (`RAGContextBuilderService`), preventing stale or cross-tenant cache reuse.
- **Architectural Exception (`FIND-02`):** Database-layer PostgreSQL Row-Level Security (RLS) is **not** enabled (`docs/ai/AI-10/AI-10.2-POSTGRES-RLS-DECISION.md`); tenant isolation relies on parameterized application/repository SQL predicates.

---

## 4. Document-Level Access

- **Classification & Processing Eligibility:** Uploads must declare an approved `InitialKnowledgeCategory` and non-prohibited `DataClassification`. Documents enter as `PENDING_CLASSIFICATION` and become retrievable only after passing `SensitiveContentDetectorService` and `KnowledgeEligibilityPolicy` (`lifecycleStatus = ACTIVE`, `approvalStatus = APPROVED_FOR_RAG`, `deletedAt IS NULL`).
- **Version, Chunk & Vector Ownership:** `KnowledgeDocumentVersion`, `KnowledgeChunk`, and `DocumentEmbedding` inherit ownership from `KnowledgeDocument` (`tenantId`, `visibilityScope`, `activeVersionId`). Outdated/superseded versions and `DELETION_PENDING`/`QUARANTINED` documents are excluded at SQL retrieval and context-build time.
- **Source Citations & Previews:** `CitationValidatorService` validates citations against the current turn's retrieved chunks; `getCitationDocumentContent()` re-checks conversation ownership, document `VisibilityScope`, and lifecycle status before streaming from `LocalStorageAdapter`/`S3StorageAdapter`.

---

## 5. Conversation Authorization

- **Creator Ownership (`ADR-AI-10-001`):** Conversations are owned by `(tenantId, userId)`. Having `ai.conversations.create` or `ai.conversations.manage` within the same tenant does **not** grant access to another user's conversation.
- **Operations Covered:** Message history retrieval, turn continuation/regeneration/cancellation, title rename, and conversation deletion all invoke `AiResourceAuthorizationPolicy` / `ConversationHistoryManagerService` ownership checks.
- **Anti-Enumeration:** Cross-tenant conversation or document lookups return uniform `404 Not Found` without disclosing resource existence.

---

## 6. Authorization Decision Flow (Implemented)

```mermaid
flowchart TD
    Req["Incoming HTTP Request"] --> AuthN["AuthenticationGuard (JWT)"]
    AuthN -- "Invalid / Missing" --> Deny401["401 Unauthorized"]
    AuthN -- "Valid JWT" --> AuthZ["AuthorizationGuard (@RequirePermissions)"]
    AuthZ -- "Missing Permission" --> Deny403Perm["403 Forbidden"]
    AuthZ -- "Permitted" --> Ctx["TrustedAiContext / @CurrentUser (tenantId, actorId, roles)"]
    Ctx --> Policy["AiResourceAuthorizationPolicy & Tenant SQL Query"]
    Policy -- "Cross-Tenant / Not Found" --> Deny404["404 Not Found (Anti-Enumeration)"]
    Policy -- "Scope / Owner Mismatch" --> Audit["SecurityAuditService (DOCUMENT_ACCESS_DENIED)"] --> Deny403Res["403 Forbidden"]
    Policy -- "Authorized" --> Elig["KnowledgeEligibilityPolicy + RAGContextBuilderService"]
    Elig -- "Ineligible / Deleted / Quarantined" --> Exclude["Exclude / Abstain"]
    Elig -- "Eligible" --> Allow["Execute Operation / Grounded Response"]
```

---

## 7. Verification Mapping

| Policy Area                         | Primary Source Files                                                                                   | Key Endpoints                                                                      | Automated Security Tests (AI-10.1–10.10)                                                                                                                                     |
| :---------------------------------- | :----------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **AuthN, RBAC & Identity**          | `trusted-ai-context.decorator.ts`, `permissions.ts`, `ai-resource-authorization.policy.ts`             | All `/api/v1/ai/*` routes                                                          | `ai-endpoint-authorization-enforcement.spec.ts`, `ai-rbac-permission-enforcement.spec.ts`, `trusted-ai-context.decorator.spec.ts`                                            |
| **Tenant & Document Isolation**     | `secure-semantic-search.service.ts`, `ai-document.controller.ts`, `knowledge-eligibility.policy.ts`    | `GET/PATCH/DELETE /api/v1/ai/knowledge/documents/:id`, `POST /api/v1/ai/rag/query` | `ai-10.10-authorization-verification.integration.spec.ts` (**PASS**, including `FIND-01` fix), `database-vector-isolation.spec.ts`, `semantic-retrieval.integration.spec.ts` |
| **Conversation & Citation Preview** | `ai-conversation.controller.ts`, `conversation-history-manager.service.ts`, `preview-token.service.ts` | `/api/v1/ai/conversations/*`, `.../citations/:citationId/content`                  | `ai-10.10-authorization-verification.integration.spec.ts`, `ai-conversation-security.spec.ts`, `ai-citation-security.integration.spec.ts`, `preview-token.service.spec.ts`   |
| **Background Context & Audit**      | `ingestion-orchestrator.service.ts`, `security-audit.service.ts`, `security-audit-event.entity.ts`     | `GET /api/v1/platform/audit/security-events`                                       | `ai-ingestion-authorization-context.spec.ts`, `ai-10.7-audit-security.integration.spec.ts`, `security-audit-event.integration.spec.ts`                                       |
