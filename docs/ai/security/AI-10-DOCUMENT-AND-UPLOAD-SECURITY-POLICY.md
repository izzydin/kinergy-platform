# AI-10 — Document and Upload Security Policy

**System Name:** Kynergy Intelligence Platform  
**Milestone:** AI-10.11-04 (Consolidating AI-10.3 & AI-10.10-04 evidence)  
**Document ID:** `AI-10-DOCUMENT-AND-UPLOAD-SECURITY-POLICY`  
**Date:** 2026-12-08  
**Sources:** `docs/ai/AI-10/AI-10.3-FILE-SECURITY-POLICY.md`, `AI-10.3-MALWARE-AND-ARCHIVE-DECISION.md`, `docs/ai/security/AI-10.10-UPLOAD-SECURITY-TEST-REPORT.md`

---

## 1. Supported File Types, Sizes & Processing Limits

Enforced in `apps/api/src/ai/config/ai.config.ts` and `apps/api/src/ai/services/document-content-validator.service.ts`:

- **Permitted MIME Types / Formats:**
  - PDF (`application/pdf`, `.pdf`)
  - Word OpenXML (`application/vnd.openxmlformats-officedocument.wordprocessingml.document`, `.docx`)
  - Markdown (`text/markdown`, `text/x-markdown`, `.md`)
  - Plain Text (`text/plain`, `.txt`)
- **Size & Archive Limits:**
  - Maximum upload payload: **`10 MB`** (`maxDocumentSizeBytes: 10 * 1024 * 1024`).
  - DOCX decompression limits: max **`50 MB`** uncompressed (`MAX_DOCX_UNCOMPRESSED_BYTES`), max **`1,000`** archive entries (`MAX_DOCX_ENTRY_COUNT`), and max **`100:1`** compression ratio per entry (`MAX_DOCX_COMPRESSION_RATIO`).
- **Chunking Bounds:** Target `450` tokens (`min: 400`, `max: 500`).

---

## 2. Upload Validation, Storage Partitioning & Traversal Defense

- **MIME & Magic-Byte Signature Verification:** `DocumentContentValidatorService` inspects actual file signatures (e.g., `%PDF-`, ZIP/OOXML EOCD, UTF-8 text validation) rather than trusting client-declared `Content-Type` headers or extensions. Spoofed executables (e.g., PE `MZ` headers or PNG bytes labeled `.pdf`) and unsupported types are rejected (`400`/`415`) before storage write.
- **Filename Normalization & Path Traversal Prevention:** `StorageKeyUtil` (`apps/api/src/platform/storage/storage-key.util.ts`) strips directory components, rejects `../`, `..\`, URL-encoded traversal, absolute paths, and null bytes, and assigns UUID-keyed storage paths partitioned under `tenants/{tenantId}/knowledge_base/YYYY/MM/...` (`LocalStorageAdapter` / `S3StorageAdapter`).
- **In-Process Malware Scanning:** `StreamMalwareScannerAdapter` performs signature/heuristic checks before storage write (`AI-10.3-MALWARE-AND-ARCHIVE-DECISION.md`). _Limitation:_ No external ClamAV daemon is deployed in the local/CI runtime.

---

## 3. Parser Isolation, External Resources & Failure Cleanup

- **Parser Adapters (`apps/api/src/ai/adapters/parsers/`):** `CompositeDocumentParserAdapter` routes to `PdfParserAdapter`, `DocxParserAdapter`, `MarkdownParserAdapter`, and `PlainTextParserAdapter` inside `ParserSandboxService` resource/timeout limits.
- **Scanned PDFs & Malformed Documents:** Truncated PDFs, corrupt DOCX archives, and empty/unparseable payloads fail safely without crashing the worker. Image-only/scanned PDFs fail closed with `OCR_REQUIRED` (no local OCR engine installed).
- **External Resource Resolution:** Parsers operate strictly on local/in-memory buffers; external network fetching (e.g., XML external entities/remote DTDs) is not permitted during extraction.
- **Temporary Files & Compensating Cleanup:** `TempFileStorageService` isolates scratch files under `os.tmpdir()` per job and cleans them up in `finally` blocks (`cleanupTempPath`, `cleanupStaleScratch`). If DB persistence fails after object storage write, `SecureDocumentUploadService` executes compensating deletion of the orphaned object.

---

## 4. Retrieval Eligibility Gate

A document cannot become retrievable until **all** of the following hold (`KnowledgeEligibilityPolicy` + `IngestionOrchestratorService`):

1. Upload validation, malware scan, and initial category/classification checks succeed (`PENDING_CLASSIFICATION`).
2. Extraction, normalization, and `SensitiveContentDetectorService` pre-chunking checks pass without triggering quarantine/rejection.
3. Embeddings are generated and persisted, transitioning the document to `lifecycleStatus = ACTIVE`, `approvalStatus = APPROVED_FOR_RAG`, `deletedAt = NULL`, and `activeVersionId` set.

---

## 5. Verification Evidence

- `apps/api/src/ai/__tests__/ai-10.10-upload-parser-attack.spec.ts` (`3/3` **PASS**)
- `apps/api/src/ai/__tests__/ai-adversarial-file-security.integration.spec.ts`, `ai-malware-archive-defense.integration.spec.ts`, `ai-parser-isolation.integration.spec.ts`, `ai-storage-security.integration.spec.ts`, `ai-secure-upload-validation.integration.spec.ts` (**PASS**)
