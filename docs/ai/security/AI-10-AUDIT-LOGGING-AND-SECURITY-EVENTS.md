# AI-10 — Audit Logging and Security Events

**System Name:** Kynergy Intelligence Platform  
**Milestone:** AI-10.11-05 (Consolidating AI-10.7, AI-10.10-07, and AI-10.10-10 fixes)  
**Document ID:** `AI-10-AUDIT-LOGGING-AND-SECURITY-EVENTS`  
**Date:** 2026-12-08  
**Baseline:** `main` @ `834175bb` + AI-10.10-08/10 verified fixes

---

## 1. Audit Event Inventory (Verified Producers)

Only event types confirmed by actual code inspection in `apps/api/src/` and `packages/core/src/` are listed as actively emitted:

| Category (`SecurityAuditEventCategory`) | Confirmed Emitted Event Types (`eventType`)                                                                                                                                                                                                                                                                                                                                                                                                                  | Verified Producer Files                                                                                                                            |
| :-------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`DOCUMENT_LIFECYCLE`**                | `DOCUMENT_UPLOAD_COMPLETED`, `DOCUMENT_UPLOAD_REJECTED`, `DOCUMENT_SENSITIVE_CONTENT_REJECTED`, `DOCUMENT_QUARANTINED`, `DOCUMENT_SCOPE_APPROVED`, `DOCUMENT_SCOPE_REJECTED`, `DOCUMENT_DELETED`, `DOCUMENT_RESTORED`, `DOCUMENT_DELETION_REQUESTED`, `DOCUMENT_DELETION_ACCEPTED`, `DOCUMENT_DELETION_DENIED`, `DOCUMENT_DELETION_COMPLETED`, `DOCUMENT_DELETION_FAILED`, `DOCUMENT_DELETION_RETRY_REQUESTED`, `DOCUMENT_DELETION_RECONCILIATION_COMPLETED` | `ai-document.controller.ts`, `sensitive-content-containment.service.ts`, `deletion-orchestration.service.ts`, `deletion-reconciliation.service.ts` |
| **`DOCUMENT_ACCESS`**                   | `DOCUMENT_ACCESS_GRANTED`, `DOCUMENT_ACCESS_DENIED` (including `getDocument()`, `downloadContent()`, `updateDocumentMetadata()`), `DOCUMENT_PERMISSION_CHANGED`                                                                                                                                                                                                                                                                                              | `ai-document.controller.ts`                                                                                                                        |
| **`RETRIEVAL_SECURITY`**                | `RETRIEVAL_AUTHORIZATION_FAILURE`, `RETRIEVAL_METADATA_INVALID`                                                                                                                                                                                                                                                                                                                                                                                              | `ai-rag.controller.ts`                                                                                                                             |
| **`CONVERSATION_SECURITY`**             | `CONVERSATION_ACCESS_DENIED`, `CONVERSATION_OWNERSHIP_VALIDATION_FAILED`, `CONVERSATION_PRIVILEGED_INSPECTED`                                                                                                                                                                                                                                                                                                                                                | `ai-rag.controller.ts`, `ai-conversation.controller.ts` (plus `AiConversationAuditLog` table)                                                      |
| **`ADMIN_PROCESSING`**                  | `DOCUMENT_RETRY_REQUESTED`, `DOCUMENT_RETRY_DENIED`, `DOCUMENT_REPROCESSING_REQUESTED`, `DOCUMENT_REPROCESSING_COMPLETED`, `DOCUMENT_REPROCESSING_FAILED`                                                                                                                                                                                                                                                                                                    | `ai-document.controller.ts`, `ingestion-orchestrator.service.ts`                                                                                   |

- **Events Defined in `SecurityAuditEventType` Without Active Controller/Service Producers (Not Claimed as Emitted):** `KNOWLEDGE_SOURCE_*`, `DOCUMENT_OWNERSHIP_CHANGED`, `DOCUMENT_ARCHIVED`, `RETRIEVAL_ACCESS_DENIED` (retrieval denials emit `RETRIEVAL_AUTHORIZATION_FAILURE` / `DOCUMENT_ACCESS_DENIED`), `AUTHORIZATION_DENIED`, `AUTHENTICATION_DENIED`, and `SECURITY_AUDIT_EVENTS_QUERIED`.

---

## 2. Event Structure (`security_audit_events` & `ai_conversation_audit_logs`)

Defined in `prisma/schema.prisma` and `packages/core/src/ai/domain/models/security-audit-event.entity.ts`:

- **Required Fields on `SecurityAuditEvent`:** `id` (UUID), `eventType`, `schemaVersion` (`"1.0"`), `timestamp` (`Timestamptz(3)`), `category`, `actorType` (`USER | ADMIN | WORKER | SYSTEM | ANONYMOUS`), `actorId`, `actorRoles`, `tenantId`, `resourceType`, `resourceId`, `outcome` (`SUCCESS | DENIED | REJECTED | FAILED`), `reasonCode`, `correlationId`, `requestId`, `sourceChannel` (`API | WORKER | SYSTEM`), `ipAddress`, `userAgent`, and `metadata` (`Json`).
- **Indexes:** Composite indexes on `(tenantId, timestamp)`, `(tenantId, eventType, timestamp)`, `(tenantId, actorId, timestamp)`, `(tenantId, resourceType, resourceId, timestamp)`, and `(correlationId)`.
- **Privileged Conversation Inspection (`AiConversationAuditLog`):** Dedicated table (`ai_conversation_audit_logs`) capturing `conversationTitleSnapshot`, `conversationOwnerUserId`, `inspectorUserId`, `inspectorRole`, `action`, `reason`, `ipAddress`, `userAgent`, and `createdAt`.

---

## 3. Audit Integrity, Access Control & Retention

- **Creation:** Centralized through `SecurityAuditService.record()` / `recordAtomic()` (joins active Prisma transaction) and `recordIndependent()` (uses root `PrismaClient` so `401`/`403` denials persist even when business operations abort).
- **Read Access:** Strictly read-only via `GET /api/v1/security/audit-events` (`apps/api/src/platform/audit/security-audit.controller.ts`), guarded by `AuthenticationGuard`, `AuthorizationGuard`, `@Roles('Owner')`, and `@RequirePermissions(PERMISSIONS.AI.CONVERSATIONS_AUDIT)`, and scoped to `tenantId`.
- **Modification / Deletion Protections:** `SecurityAuditController` exposes **no** create/update/delete routes, and `PrismaSecurityAuditEventRepository` exposes only `append`, `findById`, and `query`.
  - **Honest Storage Limitation:** `infrastructure/docker/init-staging-roles.sql` revokes `CREATE ON SCHEMA public` from `kinergy_app` but does **not** currently execute table-specific `REVOKE UPDATE, DELETE ON security_audit_events FROM kinergy_app`. Audit storage is therefore **append-only at the application/API layer**, not cryptographically tamper-proof or database-WORM enforced.
- **Retention & Independence:** `security_audit_events` and `ai_conversation_audit_logs` have **zero foreign-key cascades** from `knowledge_documents` or `ai_conversations`; deleting document or conversation content leaves audit history intact. Automated archival/purge (AI-10.7 policy default: 90-day hot retention pending legal sign-off) is not yet implemented as a scheduled background worker.

---

## 4. Privacy and Secret Protection

- **Strict Metadata Allowlist (`ALLOWED_METADATA_KEYS`):** `SecurityAuditEvent.create()` rejects any metadata key not in the explicit allowlist (`fileSizeBytes`, `mimeType`, `validatedFileFormat`, `visibilityScope`, `previousVisibilityScope`, `newVisibilityScope`, `requiredPermission`, `requiredRole`, `permissionCategory`, `processingStage`, `safeErrorCode`, `adminActionType`, `attemptNumber`, `endpoint`, `schemaVersionCompatibility`, `incidentId`, `safeClassification`, `approvalStatus`, `cancelledIngestionJobCount`, `deletionOperationId`, `deletionSkippedReason`, `containmentTimestamp`, `category`, `dataClassification`, `signalCount`, `durationMs`), throwing `InvalidSecurityAuditEventException` if raw prompts, document text, or embeddings are passed.
- **Observability & Error Scrubbing:** `GenerationObservabilityService` logs `SHA-256` `queryHash` and `HMAC-SHA256` `userPseudonym`; `AiExceptionFilter` and `OllamaLLMAdapter` scrub `?token=`, internal URLs, API keys, and stack traces.

---

## 5. Implementation Gaps & Operational Behavior

- **Remediated Gaps (`FIND-01` & `FIND-03`):** Both `SecurityAuditEvent.ALLOWED_METADATA_KEYS` (missing AI-10.9 containment keys) and `AiDocumentController.getDocument()` (missing `DOCUMENT_ACCESS_DENIED` on scope denial) were fixed in AI-10.10-08 and AI-10.10-10 and verified with PostgreSQL integration tests.
- **Deferred / Residual Gaps:**
  1. Database-role `REVOKE UPDATE, DELETE ON security_audit_events FROM kinergy_app` is not yet scripted in `init-staging-roles.sql`.
  2. Automated 90-day audit archival/purge worker is policy-documented (`AI-10.7`) but not yet implemented.
  3. Events not emitted as separate `SecurityAuditEvent` rows include routine `GET` list queries, `AUTHENTICATION_DENIED` (handled at NestJS guard/HTTP filter layer), and `SECURITY_AUDIT_EVENTS_QUERIED`.
- **Correlation & Failure Handling:** `CorrelationContext` (`x-correlation-id`, `x-request-id`) links HTTP requests, ingestion/deletion jobs, and audit rows. On persistence failure, `SecurityAuditService.record()` logs a safe error name (`[SECURITY AUDIT PERSISTENCE FAILURE]`) without sensitive payloads and **rethrows** `err` rather than silently suppressing failures.
