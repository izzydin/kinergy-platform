import { computeDeterministicUuidV5 } from './dataset-fingerprint.service';
import { DATASET_SYNC_MAPPING_VERSION, DatasetExportManifest } from './dataset-sync.contracts';
import { validateMetadataField } from '../../observability/langsmith-metadata.schema';

export class ProvenanceValidationError extends Error {
  constructor(
    public readonly code:
      | 'MISSING_RUN_ID'
      | 'MISSING_DATASET_ID'
      | 'DATASET_FINGERPRINT_MISMATCH'
      | 'INCOMPATIBLE_MAPPING_VERSION'
      | 'MISSING_REMOTE_DATASET',
    message: string,
  ) {
    super(message);
    this.name = 'ProvenanceValidationError';
  }
}

export interface Ai12RunProvenanceInput {
  readonly runId: string;
  readonly datasetId: string;
  readonly caseId?: string;
  readonly expectedDatasetFingerprint?: string;
  readonly model?: string;
  readonly promptVersion?: string;
  readonly searchMode?: string;
  readonly rerankConfig?: string;
  readonly executedAtIso?: string;
  readonly rawExecutionMetadata?: Readonly<Record<string, unknown>>;
}

export interface ExperimentDatasetProvenanceRecord {
  readonly experimentId: string;
  readonly runId: string;
  readonly datasetId: string;
  readonly caseId?: string;
  readonly datasetFingerprint: string;
  readonly datasetVersionFingerprint: string;
  readonly mappingVersion: string;
  readonly remoteDatasetName: string;
  readonly remoteDatasetId?: string;
  readonly executedAtIso: string;
  readonly langsmithSafeMetadata: Readonly<Record<string, string | number | boolean>>;
}

export class EvaluationProvenanceService {
  public buildProvenanceRecord(
    input: Ai12RunProvenanceInput,
    manifest: DatasetExportManifest,
    options?: { readonly remoteDatasetId?: string },
  ): ExperimentDatasetProvenanceRecord {
    const runId = input.runId?.trim();
    if (!runId) {
      throw new ProvenanceValidationError('MISSING_RUN_ID', 'AI-12 evaluation runId is required.');
    }

    const datasetId = input.datasetId?.trim();
    if (!datasetId || datasetId !== manifest.datasetId) {
      throw new ProvenanceValidationError(
        'MISSING_DATASET_ID',
        `Dataset ID '${String(datasetId)}' does not match manifest '${manifest.datasetId}'.`,
      );
    }

    if (
      input.expectedDatasetFingerprint &&
      input.expectedDatasetFingerprint !== manifest.datasetFingerprint
    ) {
      throw new ProvenanceValidationError(
        'DATASET_FINGERPRINT_MISMATCH',
        'Canonical datasetFingerprint does not match export manifest fingerprint.',
      );
    }

    if (manifest.mappingVersion !== DATASET_SYNC_MAPPING_VERSION) {
      throw new ProvenanceValidationError(
        'INCOMPATIBLE_MAPPING_VERSION',
        `Unsupported mappingVersion '${manifest.mappingVersion}'.`,
      );
    }

    if (!manifest.remoteDatasetName || manifest.remoteDatasetName.trim().length === 0) {
      throw new ProvenanceValidationError(
        'MISSING_REMOTE_DATASET',
        'Export manifest is missing remoteDatasetName.',
      );
    }

    const experimentId = computeDeterministicUuidV5(
      manifest.datasetVersionFingerprint,
      `${runId}::${input.caseId ?? 'ALL'}`,
    );

    // Explicitly map ONLY AI-15.6 allowlisted metadata keys; never forward rawExecutionMetadata
    const candidates: Record<string, unknown> = {
      subsystem: 'evaluation',
      operation: 'eval.run',
      eval_run_id: runId,
      eval_dataset_id: datasetId,
      ...(input.caseId ? { eval_case_id: input.caseId } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.promptVersion ? { prompt_version: input.promptVersion } : {}),
      ...(input.searchMode ? { search_mode: input.searchMode } : {}),
      ...(input.rerankConfig ? { rerank_config: input.rerankConfig } : {}),
    };

    const langsmithSafeMetadata: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(candidates)) {
      const validated = validateMetadataField(k, v);
      if (validated !== undefined) {
        langsmithSafeMetadata[k] = validated;
      }
    }

    return {
      experimentId,
      runId,
      datasetId,
      ...(input.caseId ? { caseId: input.caseId } : {}),
      datasetFingerprint: manifest.datasetFingerprint,
      datasetVersionFingerprint: manifest.datasetVersionFingerprint,
      mappingVersion: manifest.mappingVersion,
      remoteDatasetName: manifest.remoteDatasetName,
      ...(options?.remoteDatasetId ? { remoteDatasetId: options.remoteDatasetId } : {}),
      executedAtIso: input.executedAtIso ?? new Date().toISOString(),
      langsmithSafeMetadata,
    };
  }
}
