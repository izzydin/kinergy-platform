import { LangSmithPayloadSanitizer } from '../../../observability/langsmith-payload-sanitizer';
import {
  DATASET_EXPORT_SCHEMA_VERSION,
  DATASET_SYNC_MAPPING_VERSION,
  DatasetExportManifest,
} from '../dataset-sync.contracts';
import {
  EvaluationProvenanceService,
  ProvenanceValidationError,
} from '../evaluation-provenance.service';

describe('AI-15.8.6 Experiment-to-Dataset Relationships & Evaluation Provenance', () => {
  const service = new EvaluationProvenanceService();
  const sanitizer = new LangSmithPayloadSanitizer();

  const makeManifest = (overrides?: Partial<DatasetExportManifest>): DatasetExportManifest => ({
    datasetId: 'kynergy-eval-v1',
    canonicalVersion: '1.0.0',
    mappingVersion: DATASET_SYNC_MAPPING_VERSION,
    exportSchemaVersion: DATASET_EXPORT_SCHEMA_VERSION,
    remoteDatasetName: 'kynergy-eval-v1__v1.0.0__be1519fc',
    datasetFingerprint: 'fp-dataset-v1',
    datasetVersionFingerprint: 'fp-version-v1',
    caseCount: 100,
    eligibleCount: 100,
    excludedCount: 0,
    createdAtIso: '2026-12-28T10:00:00Z',
    ...overrides,
  });

  it('builds reproducible, allowlist-compliant provenance without forwarding arbitrary executionMetadata', () => {
    const manifest = makeManifest();
    const record = service.buildProvenanceRecord(
      {
        runId: 'eval-run-2026-001',
        datasetId: 'kynergy-eval-v1',
        caseId: 'KYN-EVAL-POL-001',
        expectedDatasetFingerprint: 'fp-dataset-v1',
        model: 'qwen3:4b',
        promptVersion: 'kinergy-rag-v1.0.0',
        searchMode: 'HYBRID',
        rerankConfig: 'bge-reranker-m3',
        rawExecutionMetadata: {
          tenantId: 'tenant-secret-1',
          userPrompt: 'Secret query',
          clientName: 'Carlos',
        },
      },
      manifest,
      { remoteDatasetId: 'ls-ds-uuid-1' },
    );

    expect(record.runId).toBe('eval-run-2026-001');
    expect(record.datasetId).toBe('kynergy-eval-v1');
    expect(record.remoteDatasetId).toBe('ls-ds-uuid-1');
    expect(record.langsmithSafeMetadata).toEqual({
      subsystem: 'evaluation',
      operation: 'eval.run',
      eval_run_id: 'eval-run-2026-001',
      eval_dataset_id: 'kynergy-eval-v1',
      eval_case_id: 'KYN-EVAL-POL-001',
      model: 'qwen3:4b',
      prompt_version: 'kinergy-rag-v1.0.0',
      search_mode: 'HYBRID',
      rerank_config: 'bge-reranker-m3',
    });

    const sanitized = sanitizer.sanitizeMetadata(record.langsmithSafeMetadata);
    expect(sanitized.ok).toBe(true);
    if (sanitized.ok) {
      expect(sanitized.value).toEqual(record.langsmithSafeMetadata);
    }
  });

  it('keeps experiments on different dataset fingerprints distinguishable', () => {
    const m1 = makeManifest({ datasetVersionFingerprint: 'fp-version-v1' });
    const m2 = makeManifest({
      datasetVersionFingerprint: 'fp-version-v2',
      remoteDatasetName: 'kynergy-eval-v1__v1.0.1__abcd1234',
    });

    const r1 = service.buildProvenanceRecord(
      { runId: 'eval-run-1', datasetId: 'kynergy-eval-v1' },
      m1,
    );
    const r2 = service.buildProvenanceRecord(
      { runId: 'eval-run-1', datasetId: 'kynergy-eval-v1' },
      m2,
    );

    expect(r1.experimentId).not.toBe(r2.experimentId);
    expect(r1.remoteDatasetName).not.toBe(r2.remoteDatasetName);
  });

  it('rejects missing runId, dataset mismatch, fingerprint mismatch, incompatible mappingVersion, and missing remoteDatasetName', () => {
    const manifest = makeManifest();

    expect(() =>
      service.buildProvenanceRecord({ runId: '', datasetId: 'kynergy-eval-v1' }, manifest),
    ).toThrow(ProvenanceValidationError);

    expect(() =>
      service.buildProvenanceRecord({ runId: 'r1', datasetId: 'other-dataset' }, manifest),
    ).toThrow(ProvenanceValidationError);

    expect(() =>
      service.buildProvenanceRecord(
        { runId: 'r1', datasetId: 'kynergy-eval-v1', expectedDatasetFingerprint: 'wrong-fp' },
        manifest,
      ),
    ).toThrow(ProvenanceValidationError);

    expect(() =>
      service.buildProvenanceRecord(
        { runId: 'r1', datasetId: 'kynergy-eval-v1' },
        makeManifest({ mappingVersion: '9.9.9' }),
      ),
    ).toThrow(ProvenanceValidationError);

    expect(() =>
      service.buildProvenanceRecord(
        { runId: 'r1', datasetId: 'kynergy-eval-v1' },
        makeManifest({ remoteDatasetName: '' }),
      ),
    ).toThrow(ProvenanceValidationError);
  });
});
