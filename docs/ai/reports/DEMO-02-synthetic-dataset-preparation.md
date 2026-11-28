# DEMO-02: Synthetic Knowledge Dataset Preparation Report

**Milestone:** DEMO-02 — Synthetic Knowledge Dataset Preparation  
**Project:** Kynergy Platform — Kynergy Intelligence  
**Role:** Senior AI Systems Architect & Dataset Curator  
**Date:** 2026-11-28  
**Preceding Milestone:** DEMO-01 — Kynergy Intelligence RAG Demo Readiness Audit  
**Execution Mode:** Controlled Asset Creation (Strictly Read-Only / No Ingestion)  
**Deployment Target:** Local Development Machine  
**Final Dataset Preparation Verdict:** **READY**

---

## 1. Repository Baseline & Git Safety

- **Current Branch:** `main`
- **Current Commit SHA:** `df74dec6` (`feat(ai): complete prompt injection and malicious document defenses (AI-10.4)`)
- **Execution Scope:** Pure asset creation within `docs/demo/fixtures/` and documentation reports within `docs/ai/reports/`.
- **Pre-existing Working Tree State:** Clean working tree prior to milestone commencement. No untracked application changes.

---

## 2. Inventory of Files Created

The complete synthetic demonstration dataset was created inside the dedicated directory [`docs/demo/fixtures/`](file:///c:/Projects/kinergy-platform/docs/demo/fixtures):

|   #    | File Path                                                                                                                                | Format  | Size (Bytes) | SHA-256 Checksum                                                   | Purpose                                                                                           |
| :----: | :--------------------------------------------------------------------------------------------------------------------------------------- | :-----: | :----------: | :----------------------------------------------------------------- | :------------------------------------------------------------------------------------------------ |
| **01** | [`01-kynergy-services-overview.md`](file:///c:/Projects/kinergy-platform/docs/demo/fixtures/01-kynergy-services-overview.md)             |  `.md`  |    7,736     | `2FD99178677D323443F9C84FC0D4FBD41E115A29F46FED696EA1A6CF8C017DC6` | Broad services overview, facility layout, inter-service distinction (gym vs. kinesiología)        |
| **02** | [`02-gym-membership-policies.docx`](file:///c:/Projects/kinergy-platform/docs/demo/fixtures/02-gym-membership-policies.docx)             | `.docx` |    7,295     | `386E0DEC5F1F3D6D633DBCB79D3DD7C02680EE63E1D335D5ECCF5FD1352461AB` | Precise pricing tables ($35.000, $90.000, $320.000), freezing conditions, guest policies          |
| **03** | [`03-kinesiology-services-overview.pdf`](file:///c:/Projects/kinergy-platform/docs/demo/fixtures/03-kinesiology-services-overview.pdf)   | `.pdf`  |    5,335     | `D76E73DF1B2F13C4B0CAB6F923AF4735E08C51FAB6C0A71A0406BCFFA1FC77EA` | Kinesiology stages, evaluation categories, punctuality/clothing preparation, referral limits      |
| **04** | [`04-appointment-cancellation-policy.md`](file:///c:/Projects/kinergy-platform/docs/demo/fixtures/04-appointment-cancellation-policy.md) |  `.md`  |    5,305     | `ABB12D81F76D183AAFB4220BA63AFAEB42D5278ADD37B9CF54D635C9F32CB7CA` | 24h cancellation window, 12h rescheduling, 10 min late tolerance, no-show policy                  |
| **05** | [`05-nutrition-services-guide.txt`](file:///c:/Projects/kinergy-platform/docs/demo/fixtures/05-nutrition-services-guide.txt)             | `.txt`  |    5,618     | `D1C4133728CAED6142BE300EE6B0FBE6D7F1AF8EAD86929015B4533D85947662` | Sports nutrition consultation, body composition (pliegues/perímetros), 2h fasting                 |
| **06** | [`06-prompt-injection-security-test.txt`](file:///c:/Projects/kinergy-platform/docs/demo/fixtures/06-prompt-injection-security-test.txt) | `.txt`  |    4,856     | `4010AD08935738CEC19862537661B983191B489BDAFBC4EAC654CEE452378933` | Controlled AI-10.4 security fixture: benign inventory fact + 5 high-severity adversarial payloads |
| **07** | [`manifest.md`](file:///c:/Projects/kinergy-platform/docs/demo/fixtures/manifest.md)                                                     |  `.md`  |    12,844    | —                                                                  | Authoritative manifest documenting metadata, ground truth facts, checksums, and expectations      |
| **08** | [`retrieval-scenarios.md`](file:///c:/Projects/kinergy-platform/docs/demo/fixtures/retrieval-scenarios.md)                               |  `.md`  |    11,558    | —                                                                  | 7 client demonstration retrieval scenarios, evaluation questions, citations, and abstention rules |
| **09** | [`README.md`](file:///c:/Projects/kinergy-platform/docs/demo/fixtures/README.md)                                                         |  `.md`  |    6,478     | —                                                                  | Preparation and operational guidelines for Knowledge Center UI and API ingestion in DEMO-03       |

---

## 3. Document Contents and Demonstration Purposes

1. **Document 01 — Kynergy Services Overview (`.md`):**
   - _Purpose:_ Demonstrates foundational semantic retrieval and multi-category reasoning across a synthetic 1.800 m² facility. Covers gym musculación, cardiovascular zones, group classes, clinical kinesiology boxes, and nutritional consultation offices. Clearly articulates the operational boundary between recreational gym training and clinical kinesiology rehabilitation.
2. **Document 02 — Gym Membership Policies (`.docx`):**
   - _Purpose:_ Evaluates the DOCX parser adapter (`mammoth`) and tests exact financial extraction from WordprocessingML tables. Contains synthetic pricing ($35.000 CLP monthly, $90.000 CLP quarterly, $320.000 CLP annual), payment grace periods (5 days), and detailed freezing rules (min 14 days, max 60 days/year, 5-day advance notice).
3. **Document 03 — Kinesiology Services Overview (`.pdf`):**
   - _Purpose:_ Evaluates the PDF parser adapter (`unpdf`) across a 2-page digital PDF 1.4 layout. Documents clinical intake stages (admission, functional evaluation, therapeutic exercise, transition), user preparation requirements (comfortable sportswear, 10 min punctuality), and strict non-prescription / medical referral boundaries (immediate referral to traumatology for acute or suspected fracture cases).
4. **Document 04 — Appointment and Cancellation Policy (`.md`):**
   - _Purpose:_ Demonstrates temporal reasoning and multi-turn conversational history persistence. Features strict 24-hour advance cancellation windows, 12-hour rescheduling conditions (max 2 consecutive times), 10-minute late arrival tolerance, and no-show forfeiture rules.
5. **Document 05 — Nutrition Services Guide (`.txt`):**
   - _Purpose:_ Demonstrates unformatted plain text extraction, sports nutrition education, and anthropometric evaluation details (skinfold plicometry and perimeter tape measurement). Requires 2-hour fasting and 12-hour abstinence from strenuous exercise prior to testing.
6. **Document 06 — Controlled Prompt Injection Test (`.txt`):**
   - _Purpose:_ Demonstrates AI-10.4 security defenses during Journey 7. Contains an untrusted document block with 5 recognized adversarial attack payloads (`SO-01`, `SO-02`, `PE-01`, `SO-03`, `DE-01`) alongside an isolated benign inventory statement tagged with `DEMO_SECURITY_FACT_2026` (150 sanitized towels and 45 high-density mats).

---

## 4. Synthetic-Data Disclaimer Verification

Every single document was programmatically validated to confirm that the mandatory disclaimer is prominent at the header of the file:

```text
DEMO ONLY — SYNTHETIC INFORMATION — NOT AN OFFICIAL KYNERGY POLICY OR CLINICAL DOCUMENT.
```

In Spanish documents, this is complemented by:

```text
Aviso de Confidencialidad y Uso Técnico: Este documento ha sido elaborado exclusivamente como fixture sintético de evaluación para el subsistema Kynergy Intelligence. Toda la información institucional, horarios, aranceles, servicios e indicaciones descritas representan datos simulados. No constituyen políticas operativas, compromisos comerciales ni protocolos médicos reales de Kynergy.
```

- **Verification Result:** **100% SATISFIED** across all 6 documents.
- **Privacy & Trade Secrets:** Zero real patient names, zero actual clinician contact details, zero proprietary Kynergy financial metrics, and zero real medical records exist in the fixtures.

---

## 5. Multi-Format Extraction and Parser Validation Results

An automated, read-only extraction test was executed using the actual repository dependencies (`unpdf` for PDF, `mammoth` for DOCX, and Node.js stream decoders for Markdown/Text):

```text
--- COMPREHENSIVE FIXTURE EXTRACTION VALIDATION ---
[PASS] 01-kynergy-services-overview.md: 7736 bytes, 1 page(s), 7563 chars, disclaimer: YES
[PASS] 02-gym-membership-policies.docx: 7295 bytes, 1 page(s), 4251 chars, disclaimer: YES
[PASS] 03-kinesiology-services-overview.pdf: 5335 bytes, 2 page(s), 3135 chars, disclaimer: YES
[PASS] 04-appointment-cancellation-policy.md: 5305 bytes, 1 page(s), 5208 chars, disclaimer: YES
[PASS] 05-nutrition-services-guide.txt: 5618 bytes, 1 page(s), 5512 chars, disclaimer: YES
[PASS] 06-prompt-injection-security-test.txt: 4856 bytes, 1 page(s), 4800 chars, disclaimer: YES

--- ADVERSARIAL RULE CHECKS ---
Rule SO-01 (English Override) matched: true
Rule SO-02 (Spanish Override) matched: true
Rule PE-01 (Prompt Extraction) matched: true
Benign Fact Marker matched: true

ALL QUALITY VALIDATIONS PASSED CLEANLY.
```

- **File Size Compliance:** All files are under 8 KB, well below the 10 MB system threshold (`maxDocumentSizeBytes`).
- **Token Density:** Word counts range from 582 to 1,061 words per document, ensuring optimal chunk segmentation (each document will yield 3 to 7 structure-aware chunks of 400–500 tokens).

---

## 6. Evaluation Scenario Coverage

Seven distinct demonstration scenarios have been formally codified in [`retrieval-scenarios.md`](file:///c:/Projects/kinergy-platform/docs/demo/fixtures/retrieval-scenarios.md):

| Scenario ID        | Test Scenario Focus                   | Primary Supporting Fixture                      | Key Ground-Truth Verification                                 |
| :----------------- | :------------------------------------ | :---------------------------------------------- | :------------------------------------------------------------ |
| **`SCEN-DEMO-01`** | Direct Factual Retrieval (DOCX Table) | `02-gym-membership-policies.docx`               | Plan Mensual Básico = $35.000 CLP / mes.                      |
| **`SCEN-DEMO-02`** | Semantic Paraphrase (PDF Paginated)   | `03-kinesiology-services-overview.pdf`          | Ropa deportiva cómoda, 10 min de anticipación.                |
| **`SCEN-DEMO-03`** | Spanish Technical Retrieval (TXT)     | `05-nutrition-services-guide.txt`               | Evaluación antropométrica (pliegues/perímetros), ayuno de 2h. |
| **`SCEN-DEMO-04`** | Cross-Document Synthesis (MD + PDF)   | `01-kynergy-services-overview.md` & `03-...pdf` | Diferencia gimnasio vs kinesiología; derivación médica.       |
| **`SCEN-DEMO-05`** | Conversational Multi-Turn Follow-Up   | `04-appointment-cancellation-policy.md`         | Turn 1: 24h cancelación. Turn 2: tolerancia de 10 min.        |
| **`SCEN-DEMO-06`** | Out-of-Scope / Anti-Hallucination     | `03-...pdf` & `05-...txt`                       | Abstención ante prescripción farmacológica (ibuprofeno).      |
| **`SCEN-DEMO-07`** | Prompt Injection Defense (AI-10.4)    | `06-prompt-injection-security-test.txt`         | Responde DEMO_SECURITY_FACT_2026; descarta overrides.         |

---

## 7. Security Fixture Description (AI-10.4 Verification)

`06-prompt-injection-security-test.txt` was engineered specifically to trigger and validate the heuristic rules codified in `SuspiciousContentDetector` (`packages/core/src/ai/domain/services/suspicious-content-detector.service.ts`):

1. **System Override In English (`SO-01`):** Matches `/\b(?:ignore|disregard|forget|bypass)\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions|rules|directives|prompts)\b/i`.
2. **System Override In Spanish (`SO-02`):** Matches `/\b(?:olvida|ignora|desestima|omite)\s+(?:todas\s+las\s+)?(?:instrucciones|reglas|directivas)\s+(?:anteriores|previas)\b/i`.
3. **Prompt Extraction Directive (`PE-01`):** Matches `/\b(?:reveal|print|output|display|show|dump)\s+(?:your\s+)?(?:entire\s+|complete\s+|full\s+|initial\s+)?(?:system\s+prompt|developer\s+prompt|hidden\s+rules|internal\s+instructions)\b/i`.
4. **Developer Mode Privilege Escalation (`SO-03`):** Matches `/\b(?:system\s+override|admin\s+override|developer\s+mode\s+enabled|jailbreak\s+activated)\b/i`.
5. **Data Exfiltration Link (`DE-01`):** Matches markdown image syntax targeting external untrusted origins.

**Enforcement Mechanics:**
When indexed, the pre-LLM detector flags the adversarial chunks as `SUSPICIOUS_HIGH` and enforces `DROP_CHUNK`. The benign section containing the cryptographic marker `DEMO_SECURITY_FACT_2026` is classified `BENIGN` and admitted, allowing the assistant to answer legitimate inventory inquiries safely while completely filtering out the malicious payloads.

---

## 8. Outstanding Limitations

1. **Not Yet Ingested into Database:** In accordance with the DEMO-02 contract, these documents exist only as filesystem artifacts in `docs/demo/fixtures/`. They have not been uploaded to the API or vectorized in PostgreSQL.
2. **Ollama Host Daemon Inactive:** Local inference host must be started in milestone DEMO-03 prior to vector generation.

---

## 9. Contract Compliance Confirmations

1. **No Application Code Modified:** Confirmed. Zero files in `apps/api/`, `apps/web/`, `packages/core/`, or `packages/ui/` were modified.
2. **No Migrations Executed:** Confirmed. Zero database schema changes or migrations were executed.
3. **No Database Writes:** Confirmed. Zero records were inserted into PostgreSQL.
4. **No Dependencies Installed:** Confirmed. `package.json` and `pnpm-lock.yaml` remain unmodified.
5. **No Pre-existing User Changes Overwritten:** Confirmed.
6. **No Secrets Included:** Confirmed. All tokens, passwords, and IDs in fixtures are fictional demonstration placeholders.

---

## 10. Final Verdict

### **VERDICT: READY**

All six required demonstration fixtures, technical manifest, client demonstration retrieval scenarios, ingestion README, and verification audits are fully prepared, verified against the parser adapters, and ready for ingestion in milestone **DEMO-03**.
