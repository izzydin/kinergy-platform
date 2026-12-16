import { z } from 'zod';

export type DatasetReviewLifecycleState =
  'draft' | 'in_review' | 'changes_requested' | 'approved' | 'rejected' | 'superseded';

export type PrimaryBusinessCategory =
  | 'business_policies'
  | 'gym_operations'
  | 'kinesiology_procedures'
  | 'scheduling_procedures'
  | 'sales_inventory'
  | 'technical_docs'
  | 'unanswerable';

export interface DatasetValidationIssue {
  readonly code: string;
  readonly severity: 'error' | 'warning';
  readonly caseId?: string;
  readonly message: string;
}

export interface DatasetValidationSummary {
  readonly totalCases: number;
  readonly categoryCounts: Readonly<Record<string, number>>;
  readonly partitionCounts: Readonly<Record<string, number>>;
  readonly approvedCases: number;
  readonly draftOrPendingCases: number;
}

export interface DatasetValidationReport {
  readonly valid: boolean;
  readonly errors: readonly DatasetValidationIssue[];
  readonly warnings: readonly DatasetValidationIssue[];
  readonly summary: DatasetValidationSummary;
}

export interface ValidateDatasetBundleOptions {
  readonly expectedTotalCases?: number;
  readonly expectedCategoryCounts?: Readonly<Record<PrimaryBusinessCategory, number>>;
  readonly artifactHashes?: {
    readonly casesSha256?: string;
    readonly relevanceJudgmentsSha256?: string;
    readonly answerCriteriaSha256?: string;
  };
}

export const APPROVED_CATEGORY_DISTRIBUTION: Readonly<Record<PrimaryBusinessCategory, number>> = {
  business_policies: 20,
  gym_operations: 15,
  kinesiology_procedures: 15,
  scheduling_procedures: 15,
  sales_inventory: 15,
  technical_docs: 10,
  unanswerable: 10,
};

const ReviewLifecycleEnum = z.enum([
  'draft',
  'in_review',
  'changes_requested',
  'approved',
  'rejected',
  'superseded',
]);

const PrimaryCategoryEnum = z.enum([
  'business_policies',
  'gym_operations',
  'kinesiology_procedures',
  'scheduling_procedures',
  'sales_inventory',
  'technical_docs',
  'unanswerable',
]);

const PartitionEnum = z.enum(['dev', 'val', 'test']);
const LanguageEnum = z.enum(['es', 'en']);
const AnswerabilityEnum = z.enum(['answerable', 'partially_answerable', 'unanswerable']);
const AbstentionReasonEnum = z.enum([
  'INSUFFICIENT_EVIDENCE',
  'OUT_OF_DOMAIN',
  'CONFLICTING_EVIDENCE',
]);
const RelevanceGradeSchema = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]);

const DraftCaseSchema = z.object({
  caseId: z.string().min(1),
  primaryCategory: PrimaryCategoryEnum,
  category: z.string().min(1),
  language: LanguageEnum,
  query: z.string().min(1),
  questionStructure: z.string().min(1),
  retrievalChallenge: z.string().min(1),
  linguisticProfile: z.string().min(1),
  riskLevel: z.enum(['low', 'medium', 'high', 'critical']),
  expectedAnswerability: AnswerabilityEnum,
  expectedAbstentionReason: AbstentionReasonEnum.optional(),
  corpusTier: z.enum(['tier1', 'tier2', 'controlled']),
  evidenceGroupId: z.string().min(1),
  proposedEvidenceDocumentKeys: z.array(z.string()),
  relatedCaseIds: z.array(z.string()),
  partition: PartitionEnum,
  tags: z.array(z.string()),
  review: z.object({
    status: ReviewLifecycleEnum,
    reviewerRef: z.string().min(1),
    reviewedAt: z.string().optional(),
    verifiedBy: z.string().nullable().optional(),
    notes: z.string().optional(),
  }),
});

const CasesFileSchema = z.object({
  metadata: z.object({
    datasetId: z.string().min(1),
    version: z.string().min(1),
    schemaVersion: z.literal('1.0.0'),
  }),
  cases: z.array(DraftCaseSchema),
});

const DocumentJudgmentSchema = z.object({
  documentKey: z.string().min(1),
  documentId: z.string().nullable(),
  revisionId: z.string().nullable(),
  revisionNumber: z.number().int().min(1).nullable(),
  grade: RelevanceGradeSchema,
  role: z.string().min(1),
  justification: z.string().min(1),
  reviewStatus: z.string().min(1),
  proposedBy: z.string().min(1),
  verifiedBy: z.string().nullable(),
});

const ChunkJudgmentSchema = z.object({
  chunkId: z.string().min(1),
  documentKey: z.string().min(1),
  documentId: z.string().min(1),
  revisionId: z.string().min(1),
  revisionNumber: z.number().int().min(1),
  sequence: z.number().int().min(0),
  grade: RelevanceGradeSchema,
  evidenceLocation: z.string().min(1),
  role: z.string().min(1),
  justification: z.string().min(1),
  reviewStatus: z.string().min(1),
  proposedBy: z.string().min(1),
  verifiedBy: z.string().nullable(),
});

const RelevanceFileSchema = z.object({
  metadata: z.object({
    datasetId: z.string().min(1),
    datasetVersion: z.string().min(1),
    corpusSnapshot: z.object({
      snapshotId: z.string().min(1),
      tier1RuntimeDb: z.object({
        indexGenerationId: z.string().min(1),
        documents: z.record(
          z.string(),
          z.object({
            documentId: z.string().min(1),
            revisionId: z.string().min(1),
            revisionNumber: z.number().int().min(1),
          }),
        ),
      }),
    }),
  }),
  caseAssessments: z.array(
    z.object({
      caseId: z.string().min(1),
      primaryCategory: PrimaryCategoryEnum,
      corpusTier: z.enum(['tier1', 'tier2', 'controlled']),
      expectedAnswerability: AnswerabilityEnum,
      evidenceAssessmentStatus: z.string().min(1),
      documentJudgments: z.array(DocumentJudgmentSchema),
      chunkJudgments: z.array(ChunkJudgmentSchema),
      unjudgedCandidates: z.array(z.string()),
    }),
  ),
});

const AnswerCriteriaFileSchema = z.object({
  metadata: z.object({
    datasetId: z.string().min(1),
    datasetVersion: z.string().min(1),
    exactStringMatchingProhibited: z.literal(true),
  }),
  answerCases: z.array(
    z.object({
      caseId: z.string().min(1),
      primaryCategory: PrimaryCategoryEnum,
      language: LanguageEnum,
      partition: PartitionEnum,
      answerability: z.discriminatedUnion('status', [
        z.object({ status: z.literal('answerable'), abstentionExpected: z.literal(false) }),
        z.object({
          status: z.literal('partially_answerable'),
          abstentionExpected: z.literal(false),
          missingInformationNote: z.string().min(1),
        }),
        z.object({
          status: z.literal('unanswerable'),
          abstentionExpected: z.literal(true),
          expectedAbstentionReason: AbstentionReasonEnum,
        }),
      ]),
      generationGroundTruth: z.object({
        expectedFacts: z.array(z.string()),
        requiredClaims: z.array(z.string().min(1)),
        prohibitedClaims: z.array(z.string().min(1)),
        evaluationCriteria: z.array(z.string().min(1)),
        referenceSummary: z.string().optional(),
      }),
      citationGroundTruth: z.object({
        expectedSources: z.array(
          z.object({
            documentKey: z.string().min(1),
            revisionNumber: z.number().int().min(1),
            chunkKey: z.string().min(1),
            requirement: z.enum(['required', 'optional']),
          }),
        ),
        claimEvidenceLinks: z.array(
          z.object({
            factId: z.string().min(1),
            claimSummary: z.string().min(1),
            supportingChunkKeys: z.array(z.string().min(1)),
          }),
        ),
        requireZeroCitationsOnAbstention: z.boolean(),
      }),
      criteriaChecks: z.array(
        z.object({
          criterionId: z.string().min(1),
          description: z.string().min(1),
          criterionType: z.string().min(1),
          required: z.boolean(),
          evaluationMethod: z.string().min(1),
          expectedOutcome: z.literal('PASS'),
        }),
      ),
      review: z.object({
        status: ReviewLifecycleEnum,
        reviewerRef: z.string().min(1),
        verifiedBy: z.string().nullable(),
        reviewedAt: z.string().optional(),
        requiresHumanApproval: z.boolean(),
      }),
    }),
  ),
});

const ManifestSchema = z.object({
  datasetId: z.string().min(1),
  version: z.string().min(1),
  schemaVersion: z.literal('1.0.0'),
  releaseStatus: z.string().min(1),
  immutable: z.boolean(),
  corpusSnapshotId: z.string().min(1),
  caseCount: z.number().int().min(1),
  categoryDistribution: z.record(z.string(), z.number().int().min(0)),
  partitionDistribution: z.object({
    dev: z.number().int().min(0),
    val: z.number().int().min(0),
    test: z.number().int().min(0),
  }),
  artifacts: z.object({
    cases: z.object({ path: z.string().min(1), sha256: z.string().length(64) }),
    relevanceJudgments: z.object({ path: z.string().min(1), sha256: z.string().length(64) }),
    answerCriteria: z.object({ path: z.string().min(1), sha256: z.string().length(64) }),
  }),
  bundleHash: z.string().length(64),
});

function detectObviousLanguageMismatch(language: 'es' | 'en', query: string): boolean {
  const hasSpanishMarks = /[¿¡áéíóúñü]/i.test(query);
  const englishFunctionWords = (
    query.match(
      /\b(the|what|how|which|when|where|does|are|is|for|with|and|from|under|according)\b/gi,
    ) || []
  ).length;
  const spanishFunctionWords = (
    query.match(/\b(qué|cuál|cómo|cuánto|cuántos|según|para|entre|sobre|dónde)\b/gi) || []
  ).length;

  if (
    language === 'es' &&
    !hasSpanishMarks &&
    englishFunctionWords >= 3 &&
    spanishFunctionWords === 0
  ) {
    return true;
  }
  if (language === 'en' && (hasSpanishMarks || spanishFunctionWords >= 1)) {
    return true;
  }
  return false;
}

/**
 * Deterministically validates structural, ground-truth, dataset-level, and version integrity
 * across the four-file evaluation dataset bundle (cases, relevance-judgments, answer-criteria, manifest).
 */
export function validateEvaluationDatasetBundle(
  bundle: {
    readonly cases: unknown;
    readonly relevanceJudgments: unknown;
    readonly answerCriteria: unknown;
    readonly manifest: unknown;
  },
  options: ValidateDatasetBundleOptions = {},
): DatasetValidationReport {
  const errors: DatasetValidationIssue[] = [];
  const warnings: DatasetValidationIssue[] = [];

  const casesParsed = CasesFileSchema.safeParse(bundle.cases);
  const relParsed = RelevanceFileSchema.safeParse(bundle.relevanceJudgments);
  const ansParsed = AnswerCriteriaFileSchema.safeParse(bundle.answerCriteria);
  const manParsed = ManifestSchema.safeParse(bundle.manifest);

  if (!casesParsed.success) {
    errors.push({
      code: 'INVALID_CASES_SCHEMA',
      severity: 'error',
      message: casesParsed.error.message,
    });
  }
  if (!relParsed.success) {
    errors.push({
      code: 'INVALID_RELEVANCE_SCHEMA',
      severity: 'error',
      message: relParsed.error.message,
    });
  }
  if (!ansParsed.success) {
    errors.push({
      code: 'INVALID_ANSWER_CRITERIA_SCHEMA',
      severity: 'error',
      message: ansParsed.error.message,
    });
  }
  if (!manParsed.success) {
    errors.push({
      code: 'INVALID_MANIFEST_SCHEMA',
      severity: 'error',
      message: manParsed.error.message,
    });
  }

  if (!casesParsed.success || !relParsed.success || !ansParsed.success || !manParsed.success) {
    return {
      valid: false,
      errors,
      warnings,
      summary: {
        totalCases: 0,
        categoryCounts: {},
        partitionCounts: {},
        approvedCases: 0,
        draftOrPendingCases: 0,
      },
    };
  }

  const casesDoc = casesParsed.data;
  const relDoc = relParsed.data;
  const ansDoc = ansParsed.data;
  const manifest = manParsed.data;

  // Version & manifest alignment
  if (
    casesDoc.metadata.datasetId !== manifest.datasetId ||
    relDoc.metadata.datasetId !== manifest.datasetId ||
    ansDoc.metadata.datasetId !== manifest.datasetId
  ) {
    errors.push({
      code: 'DATASET_ID_MISMATCH',
      severity: 'error',
      message: 'datasetId does not match across manifest and dataset artifacts.',
    });
  }

  if (
    casesDoc.metadata.version !== manifest.version ||
    relDoc.metadata.datasetVersion !== manifest.version ||
    ansDoc.metadata.datasetVersion !== manifest.version
  ) {
    errors.push({
      code: 'DATASET_VERSION_MISMATCH',
      severity: 'error',
      message: 'version does not match across manifest and dataset artifacts.',
    });
  }

  if (relDoc.metadata.corpusSnapshot.snapshotId !== manifest.corpusSnapshotId) {
    errors.push({
      code: 'CORPUS_SNAPSHOT_MISMATCH',
      severity: 'error',
      message: 'corpusSnapshotId does not match manifest.',
    });
  }

  // Hash verification when raw hashes are provided
  if (
    options.artifactHashes?.casesSha256 &&
    options.artifactHashes.casesSha256 !== manifest.artifacts.cases.sha256
  ) {
    errors.push({
      code: 'CASES_HASH_MISMATCH',
      severity: 'error',
      message: 'cases.json SHA-256 mismatch.',
    });
  }
  if (
    options.artifactHashes?.relevanceJudgmentsSha256 &&
    options.artifactHashes.relevanceJudgmentsSha256 !== manifest.artifacts.relevanceJudgments.sha256
  ) {
    errors.push({
      code: 'RELEVANCE_HASH_MISMATCH',
      severity: 'error',
      message: 'relevance-judgments.json SHA-256 mismatch.',
    });
  }
  if (
    options.artifactHashes?.answerCriteriaSha256 &&
    options.artifactHashes.answerCriteriaSha256 !== manifest.artifacts.answerCriteria.sha256
  ) {
    errors.push({
      code: 'ANSWER_CRITERIA_HASH_MISMATCH',
      severity: 'error',
      message: 'answer-criteria.json SHA-256 mismatch.',
    });
  }

  const expectedTotal = options.expectedTotalCases ?? 100;
  if (casesDoc.cases.length !== expectedTotal || manifest.caseCount !== casesDoc.cases.length) {
    errors.push({
      code: 'CASE_COUNT_MISMATCH',
      severity: 'error',
      message: `Expected ${expectedTotal} cases, found ${casesDoc.cases.length} (manifest=${manifest.caseCount}).`,
    });
  }

  const seenIds = new Set<string>();
  const seenQueries = new Set<string>();
  const categoryCounts: Record<string, number> = {};
  const partitionCounts: Record<string, number> = { dev: 0, val: 0, test: 0 };
  const evidenceGroupPartitions = new Map<string, Set<string>>();

  const relByCaseId = new Map(relDoc.caseAssessments.map((a) => [a.caseId, a]));
  const ansByCaseId = new Map(ansDoc.answerCases.map((a) => [a.caseId, a]));
  const tier1Docs = relDoc.metadata.corpusSnapshot.tier1RuntimeDb.documents;

  let approvedCases = 0;
  let draftOrPendingCases = 0;

  for (const c of casesDoc.cases) {
    if (seenIds.has(c.caseId)) {
      errors.push({
        code: 'DUPLICATE_CASE_ID',
        severity: 'error',
        caseId: c.caseId,
        message: `Duplicate caseId: ${c.caseId}`,
      });
    }
    seenIds.add(c.caseId);

    const normQ = c.query.trim().toLowerCase();
    if (seenQueries.has(normQ)) {
      errors.push({
        code: 'DUPLICATE_QUERY',
        severity: 'error',
        caseId: c.caseId,
        message: 'Duplicate query text.',
      });
    }
    seenQueries.add(normQ);

    categoryCounts[c.primaryCategory] = (categoryCounts[c.primaryCategory] ?? 0) + 1;
    partitionCounts[c.partition] = (partitionCounts[c.partition] ?? 0) + 1;

    const grpSet = evidenceGroupPartitions.get(c.evidenceGroupId) ?? new Set<string>();
    grpSet.add(c.partition);
    evidenceGroupPartitions.set(c.evidenceGroupId, grpSet);

    if (detectObviousLanguageMismatch(c.language, c.query)) {
      errors.push({
        code: 'LANGUAGE_CLASSIFICATION_MISMATCH',
        severity: 'error',
        caseId: c.caseId,
        message: `Query language appears inconsistent with declared language '${c.language}'.`,
      });
    }

    if (c.review.status === 'approved') {
      approvedCases++;
      if (
        !c.review.verifiedBy ||
        !c.review.reviewedAt ||
        c.review.reviewerRef === 'pending_human_review'
      ) {
        errors.push({
          code: 'MISSING_APPROVAL_METADATA',
          severity: 'error',
          caseId: c.caseId,
          message:
            'Approved case must include non-placeholder reviewerRef, verifiedBy, and reviewedAt.',
        });
      }
    } else {
      draftOrPendingCases++;
    }

    const rel = relByCaseId.get(c.caseId);
    if (!rel) {
      errors.push({
        code: 'MISSING_RELEVANCE_ASSESSMENT',
        severity: 'error',
        caseId: c.caseId,
        message: 'Case missing in relevance-judgments.json.',
      });
    } else {
      for (const dj of rel.documentJudgments) {
        const t1 = tier1Docs[dj.documentKey];
        if (t1 && (dj.documentId !== t1.documentId || dj.revisionId !== t1.revisionId)) {
          errors.push({
            code: 'TIER1_REVISION_MISMATCH',
            severity: 'error',
            caseId: c.caseId,
            message: `Document/revision mismatch for ${dj.documentKey}.`,
          });
        }
      }
      for (const cj of rel.chunkJudgments) {
        const t1 = tier1Docs[cj.documentKey];
        if (t1 && (cj.documentId !== t1.documentId || cj.revisionId !== t1.revisionId)) {
          errors.push({
            code: 'TIER1_CHUNK_REVISION_MISMATCH',
            severity: 'error',
            caseId: c.caseId,
            message: `Chunk document/revision mismatch for ${cj.documentKey}.`,
          });
        }
      }
      if (c.expectedAnswerability !== 'unanswerable' && rel.documentJudgments.length === 0) {
        errors.push({
          code: 'MISSING_EVIDENCE_FOR_ANSWERABLE',
          severity: 'error',
          caseId: c.caseId,
          message:
            'Answerable or partially answerable case must have at least one document judgment.',
        });
      }
    }

    const ans = ansByCaseId.get(c.caseId);
    if (!ans) {
      errors.push({
        code: 'MISSING_ANSWER_CRITERIA',
        severity: 'error',
        caseId: c.caseId,
        message: 'Case missing in answer-criteria.json.',
      });
    } else {
      if (ans.answerability.status !== c.expectedAnswerability) {
        errors.push({
          code: 'ANSWERABILITY_MISMATCH',
          severity: 'error',
          caseId: c.caseId,
          message: `Answerability mismatch between cases (${c.expectedAnswerability}) and answer-criteria (${ans.answerability.status}).`,
        });
      }
      if (
        ans.answerability.status === 'answerable' &&
        ans.generationGroundTruth.expectedFacts.length === 0
      ) {
        errors.push({
          code: 'EMPTY_EXPECTED_FACTS',
          severity: 'error',
          caseId: c.caseId,
          message: 'Answerable case must have at least one expectedFact.',
        });
      }
      if (ans.answerability.status === 'unanswerable') {
        if (
          !ans.citationGroundTruth.requireZeroCitationsOnAbstention ||
          ans.citationGroundTruth.expectedSources.length > 0
        ) {
          errors.push({
            code: 'INVALID_UNANSWERABLE_CITATIONS',
            severity: 'error',
            caseId: c.caseId,
            message:
              'Unanswerable case must require zero citations and have empty expectedSources.',
          });
        }
      } else if (ans.citationGroundTruth.expectedSources.length === 0) {
        errors.push({
          code: 'MISSING_EXPECTED_CITATIONS',
          severity: 'error',
          caseId: c.caseId,
          message: 'Answerable or partially answerable case must specify expectedSources.',
        });
      }
      if (ans.review.status === 'approved' && (!ans.review.verifiedBy || !ans.review.reviewedAt)) {
        errors.push({
          code: 'MISSING_ANSWER_APPROVAL_METADATA',
          severity: 'error',
          caseId: c.caseId,
          message: 'Approved answer criteria must include verifiedBy and reviewedAt.',
        });
      }
    }
  }

  // Check evidenceGroupId partition leakage
  for (const [grpId, parts] of evidenceGroupPartitions.entries()) {
    if (parts.size > 1) {
      errors.push({
        code: 'PARTITION_LEAKAGE_DETECTED',
        severity: 'error',
        message: `evidenceGroupId '${grpId}' spans multiple partitions: ${[...parts].join(', ')}`,
      });
    }
  }

  // Check category distribution
  const expectedCats = options.expectedCategoryCounts ?? APPROVED_CATEGORY_DISTRIBUTION;
  for (const [cat, expectedCount] of Object.entries(expectedCats)) {
    const actualCount = categoryCounts[cat] ?? 0;
    if (actualCount !== expectedCount) {
      errors.push({
        code: 'CATEGORY_DISTRIBUTION_MISMATCH',
        severity: 'error',
        message: `Category '${cat}' expected ${expectedCount}, found ${actualCount}.`,
      });
    }
  }

  // Check manifest partition counts
  if (
    partitionCounts['dev'] !== manifest.partitionDistribution.dev ||
    partitionCounts['val'] !== manifest.partitionDistribution.val ||
    partitionCounts['test'] !== manifest.partitionDistribution.test
  ) {
    errors.push({
      code: 'MANIFEST_PARTITION_MISMATCH',
      severity: 'error',
      message: 'Manifest partitionDistribution does not match actual case partitions.',
    });
  }

  if (draftOrPendingCases > 0) {
    warnings.push({
      code: 'CASES_PENDING_HUMAN_REVIEW',
      severity: 'warning',
      message: `${draftOrPendingCases} cases remain in draft/pending_human_review state awaiting human sign-off.`,
    });
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    summary: {
      totalCases: casesDoc.cases.length,
      categoryCounts,
      partitionCounts,
      approvedCases,
      draftOrPendingCases,
    },
  };
}
