# AI-10 — Data Governance, Retention, and Deletion Policy

**System Name:** Kynergy Intelligence Platform  
**Milestone:** AI-10.11-04 (Consolidating AI-10.8 & AI-10.10-06 evidence)  
**Document ID:** `AI-10-DATA-GOVERNANCE-AND-RETENTION`  
**Date:** 2026-12-08  
**Sources:** `docs/ai/security/AI-10.8-RETENTION-AND-DELETION-POLICY.md`, `AI-10.8-DATA-CLASSIFICATION-POLICY.md`, `AI-10.10-DELETION-VERIFICATION.md`

---

## 1. Immediate Retrieval Ineligibility vs. Eventual Physical Deletion

Kynergy Intelligence strictly separates **immediate retrieval exclusion** from **asynchronous physical purge**:

- **Immediate Ineligibility (Synchronous):** When a document is deleted (`DELETE /api/v1/ai/knowledge/documents/:id`) or emergency-quarantined (`SensitiveContentContainmentService`), `lifecycleStatus` transitions to `DELETION_PENDING` (`deletedAt != null`) or `approvalStatus = QUARANTINED`. Active ingestion jobs are cancelled, `VectorCleanupService` removes vectors, and SQL retrieval predicates (`deleted_at IS NULL`, `lifecycle_status = 'ACTIVE'`, `approval_status = 'APPROVED_FOR_RAG'`) plus `RAGContextBuilderService` eligibility re-checks exclude the document immediately.
- **Eventual Physical Purge (Asynchronous):** `DeletionOrchestrationService` and `DeletionReconciliationService` idempotently remove object-storage binaries (`LocalStorageAdapter` / `S3StorageAdapter`), `knowledge_chunks` (including `tsv` full-text index columns), `document_embeddings`, and derivative manifests, recording `deletion_tombstones` and `DOCUMENT_DELETION_COMPLETED`.

---

## 2. Lifecycle, Versioning & Artifact Cleanup

| Asset Class                         | Lifecycle & Versioning Behavior                                                                                                                                              | Cleanup / Deletion Mechanism                                                                                                                                                                                    |
| :---------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Knowledge Documents & Versions**  | `DocumentLifecycleStatus`: `ACTIVE`, `ARCHIVED`, `DELETION_PENDING`, `DELETION_IN_PROGRESS`, `DELETION_FAILED`, `DELETED`. Only `activeVersionId` is eligible for retrieval. | Soft-delete blocks retrieval/previews (`404`/`DocumentArchivedOrDeletedError`); physical purge cascades chunks and deletes storage keys. Quarantined documents cannot be restored (`403`).                      |
| **Extracted Text & Scratch**        | Ephemeral only (`TempFileStorageService` under `os.tmpdir()`).                                                                                                               | Garbage-collected post-pipeline; scratch dirs unlinked in `finally` blocks (`cleanupStaleScratch`).                                                                                                             |
| **Chunks, Vectors & Lexical Index** | `knowledge_chunks` + `tsv` GIN index + `document_embeddings` HNSW index.                                                                                                     | Immediately excluded via SQL predicates; `VectorCleanupService` removes embeddings; hard purge deletes chunks.                                                                                                  |
| **Caches & Previews**               | Previews streamed dynamically (zero persistent preview storage).                                                                                                             | `RAGContextBuilderService.verifyAuthoritativeEligibility` drops stale/cached chunks; preview endpoints fail closed.                                                                                             |
| **Conversations & Citations**       | Retained independently of source document deletion (`ai_conversations`, `ai_conversation_messages`).                                                                         | Deleting a source document marks citations unavailable (`DOCUMENT_SOFT_DELETED` / blocked stream) without auto-deleting user conversation threads.                                                              |
| **Security Audit Logs (`AI-10.7`)** | `security_audit_events` & `ai_conversation_audit_logs` have **zero FK cascades** from documents/conversations.                                                               | Never deleted by document/conversation deletion; operational defaults (e.g., 30-day soft-delete grace / 90-day hot audit retention) are **policy defaults pending legal sign-off**, not fixed statutory claims. |

---

## 3. Reconciliation, Failures & Backup Limitations

- **Failure Recovery:** Failed cleanup transitions to `DELETION_FAILED` and is retried idempotently by `DeletionReconciliationService`.
- **Immutable Backups (`AI-10.8` Limitation):** Live deletion prevents inclusion in _future_ backups, but cannot retroactively erase existing immutable database snapshots. Post-restore replay against `deletion_tombstones` is required to prevent data resurrection after backup restoration.

---

## 4. Verification Evidence

- `apps/api/src/ai/__tests__/artifact-deletion-propagation.integration.spec.ts`, `retrieval-and-cache-safety.integration.spec.ts`, `deletion-orchestration.spec.ts`, `document-lifecycle-governance.spec.ts`, `ai-10.10-integrated-security-suite.integration.spec.ts` (**PASS**).
