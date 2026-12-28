export const DATASET_SYNC_MAPPING_VERSION = '1.0.0' as const;
export const DATASET_EXPORT_SCHEMA_VERSION = '1.0.0' as const;

export const AI_DATASET_SYNC_PORT = Symbol('IAiDatasetSyncPort');

export interface CanonicalExpectedSourceRef {
  readonly documentKey: string;
  readonly revisionNumber: number;
  readonly requirement: 'required' | 'optional';
}

export interface CanonicalGenerationGroundTruth {
  readonly expectedFacts: readonly string[];
  readonly requiredClaims: readonly string[];
  readonly prohibitedClaims: readonly string[];
  readonly evaluationCriteria: readonly string[];
  readonly referenceSummary?: string;
}

export interface CanonicalAnswerability {
  readonly status: 'answerable' | 'partially_answerable' | 'unanswerable';
  readonly abstentionExpected: boolean;
  readonly expectedAbstentionReason?: string;
}

export interface CanonicalEvaluationCaseInput {
  readonly caseId: string;
  readonly query: string;
  readonly language: 'es' | 'en';
  readonly primaryCategory: string;
  readonly category?: string;
  readonly partition: string;
  readonly tags?: readonly string[];
  readonly answerability: CanonicalAnswerability;
  readonly generationGroundTruth: CanonicalGenerationGroundTruth;
  readonly expectedSources?: readonly CanonicalExpectedSourceRef[];
}

export interface CanonicalDatasetBundle {
  readonly datasetId: string;
  readonly name: string;
  readonly canonicalVersion: string;
  readonly bundleHash?: string;
  readonly authorizationScope: string;
  readonly sourceRevision?: string;
  readonly cases: readonly CanonicalEvaluationCaseInput[];
}

export interface ExportedDatasetExample {
  readonly externalExampleId: string;
  readonly caseId: string;
  readonly caseFingerprint: string;
  readonly inputs: {
    readonly query: string;
    readonly language: 'es' | 'en';
  };
  readonly outputs: {
    readonly answerability: CanonicalAnswerability;
    readonly generation_ground_truth: CanonicalGenerationGroundTruth;
    readonly expected_document_keys: readonly CanonicalExpectedSourceRef[];
  };
  readonly metadata: {
    readonly dataset_id: string;
    readonly canonical_version: string;
    readonly case_id: string;
    readonly primary_category: string;
    readonly partition: string;
    readonly mapping_version: string;
    readonly case_fingerprint: string;
  };
}

export interface DatasetExportManifest {
  readonly datasetId: string;
  readonly canonicalVersion: string;
  readonly mappingVersion: string;
  readonly exportSchemaVersion: string;
  readonly remoteDatasetName: string;
  readonly datasetFingerprint: string;
  readonly datasetVersionFingerprint: string;
  readonly caseCount: number;
  readonly eligibleCount: number;
  readonly excludedCount: number;
  readonly createdAtIso: string;
  readonly sourceRevision?: string;
}

export type DatasetSyncStatus =
  | 'SYNCED_CREATED'
  | 'SYNCED_UNCHANGED'
  | 'DRY_RUN_PLANNED'
  | 'SKIPPED_DISABLED'
  | 'PARTIAL'
  | 'FAILED';

export interface DatasetSyncReport {
  readonly status: DatasetSyncStatus;
  readonly manifest: DatasetExportManifest;
  readonly createdExamples: number;
  readonly skippedExamples: number;
  readonly excludedCaseIds: readonly string[];
  readonly failedCaseIds: readonly string[];
  readonly errorCode?: string;
  readonly safeMessage?: string;
}

export interface IAiDatasetSyncPort {
  syncDataset(
    bundle: CanonicalDatasetBundle,
    options?: { readonly dryRun?: boolean; readonly mappingVersion?: string },
  ): Promise<DatasetSyncReport>;
}
