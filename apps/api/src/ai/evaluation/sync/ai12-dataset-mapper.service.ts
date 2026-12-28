import {
  CanonicalDatasetBundle,
  CanonicalEvaluationCaseInput,
  DATASET_SYNC_MAPPING_VERSION,
  ExportedDatasetExample,
} from './dataset-sync.contracts';
import { DatasetFingerprintService } from './dataset-fingerprint.service';

export const MAX_EXPORTED_EXAMPLE_BYTES = 32_768;

const PROHIBITED_EXAMPLE_PATTERNS: readonly RegExp[] = [
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{3,}\b/,
  /\bsk-[A-Za-z0-9_-]{8,}\b/,
  /\b(?:postgres(?:ql)?|mysql|redis|mongodb|amqp):\/\/\S+/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:historia\s+cl[ií]nica|nota\s+soap|cie-?10|icd-?10|signos\s+vitales|presi[oó]n\s+arterial|c[eé]dula|mrn)\b|(?:^|\s)s:\s*.*\bo:\s*/im,
  /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/,
  /\+\d{1,3}[-.\s]?\d{6,12}\b/,
];

export interface ExcludedDatasetCase {
  readonly caseId: string;
  readonly reason: string;
}

export interface DatasetMappingResult {
  readonly eligibleExamples: readonly ExportedDatasetExample[];
  readonly excludedCases: readonly ExcludedDatasetCase[];
}

export class Ai12DatasetMapperService {
  private readonly fingerprintService = new DatasetFingerprintService();

  public mapAndValidate(
    bundle: CanonicalDatasetBundle,
    datasetVersionFingerprint: string,
    mappingVersion: string = DATASET_SYNC_MAPPING_VERSION,
  ): DatasetMappingResult {
    if (bundle.authorizationScope !== 'synthetic_unprivileged') {
      return {
        eligibleExamples: [],
        excludedCases: bundle.cases.map((c) => ({
          caseId: c.caseId || 'UNKNOWN',
          reason: 'UNAPPROVED_AUTHORIZATION_SCOPE',
        })),
      };
    }

    const eligibleExamples: ExportedDatasetExample[] = [];
    const excludedCases: ExcludedDatasetCase[] = [];

    for (const c of bundle.cases) {
      const rejection = this.validateCaseEligibility(c);
      if (rejection) {
        excludedCases.push({ caseId: c.caseId || 'UNKNOWN', reason: rejection });
        continue;
      }

      const caseFingerprint = this.fingerprintService.computeCaseFingerprint(c);
      const externalExampleId = this.fingerprintService.computeExternalExampleId(
        datasetVersionFingerprint,
        c.caseId,
      );

      const expectedDocumentKeys = (c.expectedSources ?? []).map((src) => ({
        documentKey: src.documentKey,
        revisionNumber: src.revisionNumber,
        requirement: src.requirement,
      }));

      const example: ExportedDatasetExample = {
        externalExampleId,
        caseId: c.caseId,
        caseFingerprint,
        inputs: {
          query: c.query,
          language: c.language,
        },
        outputs: {
          answerability: {
            status: c.answerability.status,
            abstentionExpected: c.answerability.abstentionExpected,
            ...(c.answerability.expectedAbstentionReason
              ? { expectedAbstentionReason: c.answerability.expectedAbstentionReason }
              : {}),
          },
          generation_ground_truth: {
            expectedFacts: [...c.generationGroundTruth.expectedFacts],
            requiredClaims: [...c.generationGroundTruth.requiredClaims],
            prohibitedClaims: [...c.generationGroundTruth.prohibitedClaims],
            evaluationCriteria: [...c.generationGroundTruth.evaluationCriteria],
            ...(c.generationGroundTruth.referenceSummary
              ? { referenceSummary: c.generationGroundTruth.referenceSummary }
              : {}),
          },
          expected_document_keys: expectedDocumentKeys,
        },
        metadata: {
          dataset_id: bundle.datasetId,
          canonical_version: bundle.canonicalVersion,
          case_id: c.caseId,
          primary_category: c.primaryCategory,
          partition: c.partition,
          mapping_version: mappingVersion,
          case_fingerprint: caseFingerprint,
        },
      };

      const serialized = JSON.stringify(example);
      if (Buffer.byteLength(serialized, 'utf8') > MAX_EXPORTED_EXAMPLE_BYTES) {
        excludedCases.push({ caseId: c.caseId, reason: 'EXAMPLE_SIZE_EXCEEDED' });
        continue;
      }
      if (PROHIBITED_EXAMPLE_PATTERNS.some((p) => p.test(serialized))) {
        excludedCases.push({ caseId: c.caseId, reason: 'PROHIBITED_SECRET_CONTENT' });
        continue;
      }

      eligibleExamples.push(example);
    }

    return { eligibleExamples, excludedCases };
  }

  private validateCaseEligibility(c: CanonicalEvaluationCaseInput): string | null {
    if (!c.caseId || typeof c.caseId !== 'string' || c.caseId.trim().length === 0) {
      return 'MISSING_CASE_ID';
    }
    if (!c.query || typeof c.query !== 'string' || c.query.trim().length === 0) {
      return 'MISSING_QUERY';
    }
    if (c.language !== 'es' && c.language !== 'en') {
      return 'INVALID_LANGUAGE';
    }
    if (!c.primaryCategory || !c.partition) {
      return 'MISSING_CATEGORY_OR_PARTITION';
    }
    if (!c.answerability || typeof c.answerability.abstentionExpected !== 'boolean') {
      return 'MISSING_ANSWERABILITY';
    }
    if (
      !c.generationGroundTruth ||
      !Array.isArray(c.generationGroundTruth.expectedFacts) ||
      !Array.isArray(c.generationGroundTruth.requiredClaims) ||
      !Array.isArray(c.generationGroundTruth.evaluationCriteria)
    ) {
      return 'MISSING_GROUND_TRUTH';
    }
    if (
      !c.answerability.abstentionExpected &&
      c.generationGroundTruth.expectedFacts.length === 0 &&
      c.generationGroundTruth.requiredClaims.length === 0
    ) {
      return 'EMPTY_GROUND_TRUTH_FOR_ANSWERABLE_CASE';
    }
    return null;
  }
}
