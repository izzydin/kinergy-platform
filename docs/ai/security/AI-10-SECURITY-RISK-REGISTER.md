# AI-10 — Security Risk Register and Remediation Traceability

**System Name:** Kynergy Intelligence Platform  
**Milestone:** AI-10.11-06 (Consolidating AI-10.0 through AI-10.11)  
**Document ID:** `AI-10-SECURITY-RISK-REGISTER`  
**Date:** 2026-12-08  
**Baseline:** `main` @ `834175bb` + AI-10.10-08/10/11 & AI-10.11-05 verified evidence

---

## 1. Risk Methodology

- **Qualitative Rating Model:** Risks are rated `CRITICAL`, `HIGH`, `MEDIUM`, `LOW`, or `INFORMATIONAL` based on **Impact** (asset sensitivity, multi-tenant scope, data integrity), **Likelihood / Exploitability** (network vs. authenticated vs. physical/code-regression preconditions), **Required Attacker Privileges**, and **Compensating Controls**.
- **Historical Scores:** AI-10.0 (`AI-10-REMEDIATION-PLAN.md`) recorded indicative CVSS v3.1 scores for `KY-SEC-001`–`KY-SEC-014`; those historical identifiers are preserved for traceability without presenting them as formal external audit ratings.
- **Status Taxonomy:** `OPEN`, `IN PROGRESS`, `REMEDIATED — PENDING VERIFICATION`, `VERIFIED CLOSED`, `ACCEPTED EXCEPTION`, `DEFERRED`, `NOT APPLICABLE`. A finding is marked **`VERIFIED CLOSED`** only when its remediation has passed an automated retest.

---

## 2. Consolidated Findings Register (`KY-SEC-001`–`014`, `FIND-01`–`04`, `AI-10.11`)

| Finding ID       | Milestone   | Title & Component                                                                             | Severity              | Status                              | Evidence / Remediation Reference                                                                                                                                                           |
| :--------------- | :---------- | :-------------------------------------------------------------------------------------------- | :-------------------- | :---------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`KY-SEC-001`** | AI-10.0     | Hardcoded fallback secret in `PreviewTokenService` (`preview-token.service.ts`)               | `HIGH` (AI-10.0 P1)   | **VERIFIED CLOSED**                 | Mandatory `AI_PREVIEW_TOKEN_SECRET`; `preview-token.service.spec.ts`, `ai-citation-security.integration.spec.ts` (**PASS**)                                                                |
| **`KY-SEC-002`** | AI-10.0     | Same-tenant BOLA/IDOR on conversation rename/delete (`ai-conversation.controller.ts`)         | `HIGH` (AI-10.0 P1)   | **VERIFIED CLOSED**                 | `AiResourceAuthorizationPolicy` + `ConversationHistoryManagerService`; `ai-10.10-authorization-verification.integration.spec.ts`, `ai-conversation-security.spec.ts` (**PASS**)            |
| **`KY-SEC-003`** | AI-10.0     | Missing tenant scoping in `IVectorStorePort.similaritySearch`                                 | `HIGH` (AI-10.0 P1)   | **VERIFIED CLOSED**                 | Mandatory `tenantId` & SQL joins; `database-vector-isolation.spec.ts`, `semantic-retrieval.integration.spec.ts` (**PASS**)                                                                 |
| **`KY-SEC-004`** | AI-10.0     | Async worker identity degradation (`AiTurnGenerationWorker`)                                  | `MEDIUM` (AI-10.0 P2) | **VERIFIED CLOSED**                 | Explicit `tenantId`/`actorId` propagation (`ADR-AI-10-002`); `ai-ingestion-authorization-context.spec.ts` (**PASS**)                                                                       |
| **`KY-SEC-005`** | AI-10.0     | Public SSE / citation stream clearance degradation                                            | `MEDIUM` (AI-10.0 P2) | **VERIFIED CLOSED**                 | JWT or HMAC `PreviewTokenService` + auth re-check; `ai-citation-security.integration.spec.ts` (**PASS**)                                                                                   |
| **`KY-SEC-006`** | AI-10.0     | Unbounded retention & physical storage purge gap                                              | `MEDIUM` (AI-10.0 P2) | **VERIFIED CLOSED**                 | `DeletionOrchestrationService`, `DeletionReconciliationService`, `VectorCleanupService`; `artifact-deletion-propagation.integration.spec.ts` (**PASS**)                                    |
| **`KY-SEC-007`** | AI-10.0     | Unsafe markdown / external link handling (`apps/web`)                                         | `MEDIUM` (AI-10.0 P2) | **VERIFIED CLOSED**                 | Sanitized markdown & URL blocking (`AI-10.5-FRONTEND-RENDERING-SECURITY.md`)                                                                                                               |
| **`KY-SEC-008`** | AI-10.0     | Insecure `localStorage` conversation caching (`apps/web`)                                     | `MEDIUM` (AI-10.0 P2) | **VERIFIED CLOSED**                 | Remediated in AI-10.5/10.6 client hardening (`AI-10.5-FINAL-ACCEPTANCE.md`)                                                                                                                |
| **`KY-SEC-009`** | AI-10.0     | Unpartitioned global HNSW index contention                                                    | `LOW` (AI-10.0 P3)    | **VERIFIED CLOSED**                 | Index generation lifecycle & tenant-filtered SQL (`AI-10.6-DATABASE-AND-VECTOR-ISOLATION.md`, `semantic-retrieval.integration.spec.ts`)                                                    |
| **`KY-SEC-010`** | AI-10.0     | In-process CPU-bound document parsing (`PdfParserAdapter` / `DocxParserAdapter`)              | `LOW` (AI-10.0 P3)    | **VERIFIED CLOSED**                 | `ParserSandboxService`, 10MB cap, DOCX ZIP-bomb limits, 30s timeout; `ai-parser-isolation.integration.spec.ts` (**PASS**)                                                                  |
| **`KY-SEC-011`** | AI-10.0     | System prompt extraction / output validation                                                  | `LOW` (AI-10.0 P3)    | **VERIFIED CLOSED** (Deterministic) | `<developer_instructions>`, `StructuredOutputValidator` (Zod `.strict()`), `CitationValidatorService`; `ai-10.10-adversarial-rag.integration.spec.ts` (**PASS**)                           |
| **`KY-SEC-012`** | AI-10.0     | Explicit S3 server-side encryption parameter (`S3StorageAdapter`)                             | `LOW` (AI-10.0 P3)    | **VERIFIED CLOSED**                 | Configured in `apps/api/src/platform/storage/s3-storage.adapter.ts` (`AI-10.6-FINAL-ACCEPTANCE.md`)                                                                                        |
| **`KY-SEC-013`** | AI-10.0     | Native `tenant_id` scoping on `document_embeddings`                                           | `LOW` (AI-10.0 P3)    | **VERIFIED CLOSED**                 | `index_generations.tenant_id` + `knowledge_chunks.tenant_id` enforced in SQL (`AI-10.2-POSTGRES-RLS-DECISION.md`, `vector-persistence.integration.spec.ts`)                                |
| **`KY-SEC-014`** | AI-10.0     | Unescaped delimiters in retrieved evidence (`RAGContextBuilderService`)                       | `LOW` (AI-10.0 P3)    | **VERIFIED CLOSED**                 | 5-char XML escaping + `SuspiciousContentDetector`; `ai-10.10-adversarial-rag.integration.spec.ts` (**PASS**)                                                                               |
| **`FIND-01`**    | AI-10.10-09 | Missing `DOCUMENT_ACCESS_DENIED` audit on `AiDocumentController.getDocument()`                | `LOW`                 | **VERIFIED CLOSED**                 | Remediated in AI-10.10-10 (`ai-document.controller.ts#L605-L625`); verified in `ai-10.10-authorization-verification.integration.spec.ts` (`5/5` **PASS**)                                  |
| **`FIND-02`**    | AI-10.10-09 | Database-layer PostgreSQL RLS deferred                                                        | `LOW`                 | **DEFERRED**                        | Architectural decision in `AI-10.2-POSTGRES-RLS-DECISION.md`; mitigated by SQL `tenant_id` predicates & `AiResourceAuthorizationPolicy`                                                    |
| **`FIND-03`**    | AI-10.10-09 | `SecurityAuditEvent.ALLOWED_METADATA_KEYS` missing AI-10.9 containment keys                   | `LOW`                 | **VERIFIED CLOSED**                 | Remediated in AI-10.10-08 (`security-audit-event.entity.ts`); verified in `ai-10.10-integrated-security-suite.integration.spec.ts` & `security-audit-event.integration.spec.ts` (**PASS**) |
| **`FIND-04`**    | AI-10.10-09 | Live Ollama (`qwen3:4b`/`bge-m3`) adversarial test & OCR/ClamAV unexecuted                    | `INFORMATIONAL`       | **OPEN** (Env / Coverage)           | `ollama-live.integration.spec.ts` skipped (`127.0.0.1:11434` offline); `PdfParserAdapter` fails closed (`OCR_REQUIRED`); no external ClamAV daemon                                         |
| **`AUDIT-01`**   | AI-10.11-05 | `init-staging-roles.sql` lacks table-level `REVOKE UPDATE, DELETE` on `security_audit_events` | `LOW`                 | **DEFERRED**                        | App/API layer is strictly append-only (`SecurityAuditController` read-only); DB-level WORM hardening pending infra script update                                                           |
| **`AUDIT-02`**   | AI-10.11-05 | Automated 90-day audit archival/purge worker not scheduled                                    | `INFORMATIONAL`       | **DEFERRED**                        | Policy documented in `AI-10.7` / `AI-10.8`; pending legal retention sign-off                                                                                                               |

---

## 3. Residual Risk Evaluation (Open & Deferred Items)

| ID                                             | Likelihood | Impact              | Exploitability & Attacker Privileges                                          | Compensating Controls                                                                                                                                           | Residual Risk                                                 |
| :--------------------------------------------- | :--------- | :------------------ | :---------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------ |
| **`FIND-02`** (No PostgreSQL RLS)              | Low        | High (if regressed) | Requires future developer SQL bug omitting `tenant_id`; not exploitable today | Parameterized `tenant_id` predicates across all repositories, `AiResourceAuthorizationPolicy`, automated cross-tenant tests                                     | **Low**                                                       |
| **`FIND-04`** (Live Ollama / OCR / ClamAV)     | Low–Medium | Medium              | Authenticated user submitting novel NL injection or unsupported binary        | Deterministic context escaping, `SuspiciousContentDetector`, zero LLM tool bindings, Zod `.strict()`, `StreamMalwareScannerAdapter`, `OCR_REQUIRED` fail-closed | **Low–Medium** (Model behavior `INCONCLUSIVE` until live run) |
| **`AUDIT-01`** (No DB `REVOKE UPDATE, DELETE`) | Low        | Medium              | Requires compromised DB app credentials (`kinergy_app`) or SQL injection      | Prisma parameterized queries; `SecurityAuditController` exposes zero mutation/delete routes                                                                     | **Low**                                                       |
| **`AUDIT-02`** (Manual Audit Archival)         | Low        | Low                 | Operational table growth over long periods                                    | Zero FK cascades; `security_audit_events` indexed by `(tenantId, timestamp)`                                                                                    | **Low**                                                       |

---

## 4. Accepted & Proposed Exceptions

| Exception ID             | Description                                                                                                            | Justification & Decision Record                                                                                                                       | Approval Status                                                                                                              | Conditions Requiring Reassessment                                                               |
| :----------------------- | :--------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------- |
| **`EXC-01`** (`FIND-02`) | Defer PostgreSQL RLS in favor of application/SQL `tenant_id` predicates                                                | Prisma connection pooling risk (`SET LOCAL` leakage) & `pgvector` HNSW plan degradation (`AI-10.2-POSTGRES-RLS-DECISION.md`)                          | **Architectural Decision Documented** (No external/legal sign-off record)                                                    | Any move to shared-DB raw SQL queries, external BI connections, or clinical/ePHI data expansion |
| **`EXC-02`** (`FIND-04`) | In-process `StreamMalwareScannerAdapter` without live ClamAV sidecar in dev/CI                                         | Avoids external ClamAV daemon dependency in local/CI (`AI-10.3-MALWARE-AND-ARCHIVE-DECISION.md`)                                                      | **Architectural Decision Documented** (`ACCEPTED / IMPLEMENTED` in AI-10.3; staging/prod deployment requires ClamAV sidecar) | Production deployment or expansion to untrusted public uploaders                                |
| **`EXC-03`** (`AI-10.8`) | Retain historical conversation threads (with unavailable citation state) & immutable prior DB backups after doc delete | Preserves user conversation continuity; physical backups require post-restore `deletion_tombstones` replay (`AI-10-DATA-GOVERNANCE-AND-RETENTION.md`) | **Proposed / Operational Policy** (Pending legal/compliance validation)                                                      | Formal legal retention sign-off or `RESTRICTED`/clinical data introduction                      |

---

## 5. Remediation Roadmap & Closure Criteria

1. **`FIND-04` (Live Ollama Verification):**
   - **Action:** Run `npx nx test api --testFile=apps/api/src/ai/__tests__/ollama-live.integration.spec.ts --skip-nx-cache` with Ollama (`qwen3:4b`, `bge-m3:latest`) running at `127.0.0.1:11434`.
   - **Closure Criteria:** Live suite passes without early `daemon offline` skip.
2. **`AUDIT-01` (DB-Layer Audit Immutability):**
   - **Action:** Add `REVOKE UPDATE, DELETE ON security_audit_events, ai_conversation_audit_logs FROM kinergy_app;` to `infrastructure/docker/init-staging-roles.sql`.
   - **Closure Criteria:** Staging/CI role verification confirms `kinergy_app` cannot `UPDATE` or `DELETE` audit rows.
3. **`FIND-02` & `EXC-03` (Future Clinical Expansion / Production Hardening):**
   - **Action:** Re-evaluate PostgreSQL RLS and legal retention schedules before enabling clinical/ePHI data (`AI-10-PRIVACY-AND-KNOWLEDGE-SCOPE.md`).

---

## 6. Review Requirements

- **Reassessment Triggers:** Any change to `InitialKnowledgeCategory` (clinical expansion), switching `llmProvider` to `ollama` in staging/production, changes to `PrismaSemanticRetrievalRepository` / `AiDocumentController` auth boundaries, or new external integrations.
- **Cross-Document Consistency:** Matches `AI-10-SECURITY-ASSESSMENT.md`, `AI-10-RAG-THREAT-MODEL.md`, `AI-10-AUDIT-LOGGING-AND-SECURITY-EVENTS.md`, `AI-10.10-REMEDIATION-REPORT.md`, and `AI-10.10-FINAL-ACCEPTANCE.md`.
