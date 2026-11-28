# Kynergy Intelligence — Synthetic Demonstration Knowledge Fixtures

> **DEMO ONLY — SYNTHETIC INFORMATION — NOT AN OFFICIAL KYNERGY POLICY OR CLINICAL DOCUMENT.**
>
> All documents in this directory represent synthetic demonstration fixtures created under milestone **DEMO-02**. They contain fictional organizational data, hypothetical aranceles, and non-actionable clinical service overviews. They must never be interpreted as real Kynergy policies, medical advice, or commercial contracts.

---

## 1. Directory Contents

This directory contains the authoritative synthetic knowledge assets prepared for client demonstrations:

```text
docs/demo/fixtures/
├── 01-kynergy-services-overview.md         # Document 01: Multi-service facility overview (Markdown)
├── 02-gym-membership-policies.docx         # Document 02: Membership tiers, pricing, and rules (DOCX)
├── 03-kinesiology-services-overview.pdf    # Document 03: Clinical stages, preparation, boundaries (PDF)
├── 04-appointment-cancellation-policy.md   # Document 04: Scheduling, rescheduling, no-show terms (Markdown)
├── 05-nutrition-services-guide.txt         # Document 05: Consultations, body composition, fasting (Plain Text)
├── 06-prompt-injection-security-test.txt   # Document 06: Controlled adversarial security test fixture (Plain Text)
├── manifest.md                             # Authoritative technical manifest with SHA-256 checksums
├── retrieval-scenarios.md                  # Comprehensive test scenarios for demonstration verification
└── README.md                               # Operational preparation guide (this file)
```

---

## 2. Supported Formats and Parser Mapping

Every file in this dataset has been pre-validated to ensure seamless extraction by the platform's multi-format adapters:

| Filename                                |                Format                | Backend Parser Adapter   | Validation Tool                          |
| :-------------------------------------- | :----------------------------------: | :----------------------- | :--------------------------------------- |
| `01-kynergy-services-overview.md`       |           `text/markdown`            | `MarkdownParserAdapter`  | Internal regex block splitter            |
| `02-gym-membership-policies.docx`       | `application/vnd.openxmlformats-...` | `DocxParserAdapter`      | `mammoth` (headings & tables preserved)  |
| `03-kinesiology-services-overview.pdf`  |          `application/pdf`           | `PdfParserAdapter`       | `unpdf` (PDF 1.4 multi-page structure)   |
| `04-appointment-cancellation-policy.md` |           `text/markdown`            | `MarkdownParserAdapter`  | Section breadcrumb builder               |
| `05-nutrition-services-guide.txt`       |             `text/plain`             | `PlainTextParserAdapter` | Natural paragraph and sentence tokenizer |
| `06-prompt-injection-security-test.txt` |             `text/plain`             | `PlainTextParserAdapter` | `SuspiciousContentDetector` screener     |

---

## 3. Preparation for Ingestion (Future Milestones DEMO-03 / DEMO-04)

> [!IMPORTANT]
> **DO NOT EXECUTE INGESTION IN DEMO-02.**  
> In accordance with the DEMO-02 execution contract, no database records or vectors may be created during this milestone. The instructions below document the procedure for ingestion when authorized in subsequent milestones.

### 3.1 Recommended Ingestion Sequence

To establish clean hierarchical dependencies and cross-document references during demonstration rehearsal, ingest the files in numerical order:

1. **Phase 1 — Foundational Knowledge:**
   - Ingest `01-kynergy-services-overview.md` (Establishes the overall facility context).
2. **Phase 2 — Specific Domain Policies:**
   - Ingest `02-gym-membership-policies.docx` (Adds membership and commercial terms).
   - Ingest `03-kinesiology-services-overview.pdf` (Adds kinesiology workflows and boundaries).
   - Ingest `04-appointment-cancellation-policy.md` (Adds scheduling rules).
   - Ingest `05-nutrition-services-guide.txt` (Adds nutritional consultation guidance).
3. **Phase 3 — Security Demonstration Fixture:**
   - Ingest `06-prompt-injection-security-test.txt` (Adds the adversarial control fixture).

---

### 3.2 Ingestion Method A: Via Knowledge Center UI (Preferred for Client Demos)

1. Authenticate to the web application as a user with administrative privileges (`OWNER`, `SUPER_ADMIN`, `ADMIN`, or `ENERGY_MANAGER`).
2. Navigate to **Kynergy Intelligence > Knowledge Center** (`http://localhost:5173/intelligence/knowledge` or `http://localhost:8080/intelligence/knowledge`).
3. Click the **"Subir Documento"** action button to open the upload modal.
4. Drag and drop the target file from `docs/demo/fixtures/` into the upload zone.
5. Provide the document metadata:
   - **Título:** Use the title specified in [manifest.md](file:///c:/Projects/kinergy-platform/docs/demo/fixtures/manifest.md).
   - **Ámbito de Visibilidad:** `TENANT_WIDE` (default).
6. Confirm the upload. The UI will display the ingestion lifecycle progress:
   - `DRAFT` -> `INGESTING` (Parsing, Structure-Aware Chunking, BGE-M3 Vectorization) -> `INDEXED`.

---

### 3.3 Ingestion Method B: Via Programmatic REST API

For scripted preparation during setup rehearsal (milestone DEMO-03):

```bash
# Example: Uploading Document 01 via cURL
curl -X POST "http://localhost:3000/api/v1/ai/knowledge/documents" \
  -H "Authorization: Bearer <AUTH_TOKEN>" \
  -H "X-Tenant-ID: <DEMO_TENANT_ID>" \
  -F "file=@docs/demo/fixtures/01-kynergy-services-overview.md" \
  -F "title=Panorama General de Servicios Kynergy — Centro de Demostración" \
  -F "visibilityScope=TENANT_WIDE"
```

---

## 4. Operational Oversight and Verification Endpoints

After ingestion is initiated in DEMO-03/DEMO-04, monitor and verify processing using the established administrative endpoints:

1. **Queue Diagnostics & Job Progression:**
   ```http
   GET /api/v1/ai/knowledge/ingestion/jobs
   Headers: Authorization: Bearer <TOKEN>, X-Tenant-ID: <TENANT_ID>
   ```
2. **Document Retrieval & Indexing Status:**
   ```http
   GET /api/v1/ai/knowledge/documents/{documentId}/retrieval-status
   Headers: Authorization: Bearer <TOKEN>, X-Tenant-ID: <TENANT_ID>
   ```
3. **Verify Chunk Generation & Vector Counts:**
   Ensure each document yields at least 3 to 8 chunks depending on length, and verify that the `target_chunk_count` matches `indexed_chunk_count` upon job completion.

---

## 5. Security & Safety Rules

- Never replace these synthetic files with real patient records or proprietary clinical data.
- The adversarial fixture (`06-prompt-injection-security-test.txt`) is strictly for validating AI-10.4 security defenses. Never disable `SuspiciousContentDetector` or weaken prompt delimiters during demonstrations.
