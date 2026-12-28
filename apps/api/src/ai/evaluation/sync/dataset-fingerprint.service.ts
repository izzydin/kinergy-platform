import { createHash } from 'crypto';
import {
  CanonicalDatasetBundle,
  CanonicalEvaluationCaseInput,
  DATASET_EXPORT_SCHEMA_VERSION,
  DATASET_SYNC_MAPPING_VERSION,
  DatasetExportManifest,
} from './dataset-sync.contracts';

// Fixed Kinergy evaluation namespace UUID (RFC 4122 DNS-derived static constant)
const KINERGY_EVAL_NAMESPACE_BYTES = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex');

export class DuplicateDatasetCaseIdError extends Error {
  constructor(caseId: string) {
    super(`Duplicate canonical caseId detected in dataset: '${caseId}'.`);
    this.name = 'DuplicateDatasetCaseIdError';
  }
}

export class InvalidDatasetInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidDatasetInputError';
  }
}

export function canonicalizeJson(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new InvalidDatasetInputError(
        'Non-finite numbers are not permitted in dataset fingerprints.',
      );
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value.normalize('NFC'));
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => (item === undefined ? 'null' : canonicalizeJson(item)));
    return `[${items.join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    const entries = keys.map(
      (k) => `${JSON.stringify(k.normalize('NFC'))}:${canonicalizeJson(record[k])}`,
    );
    return `{${entries.join(',')}}`;
  }
  throw new InvalidDatasetInputError(
    `Unsupported value type '${typeof value}' in dataset fingerprint.`,
  );
}

export function sha256Canonical(value: unknown): string {
  return createHash('sha256').update(canonicalizeJson(value), 'utf8').digest('hex');
}

export function computeDeterministicUuidV5(namespaceSeed: string, name: string): string {
  const nsDigest = createHash('sha1')
    .update(KINERGY_EVAL_NAMESPACE_BYTES)
    .update(namespaceSeed, 'utf8')
    .digest()
    .subarray(0, 16);

  const hash = createHash('sha1').update(nsDigest).update(name, 'utf8').digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // RFC 4122 variant
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export class DatasetFingerprintService {
  public computeCaseFingerprint(testCase: CanonicalEvaluationCaseInput): string {
    const normalizedSources = [...(testCase.expectedSources ?? [])]
      .map((s) => ({
        documentKey: s.documentKey,
        revisionNumber: s.revisionNumber,
        requirement: s.requirement,
      }))
      .sort((a, b) => a.documentKey.localeCompare(b.documentKey));

    return sha256Canonical({
      caseId: testCase.caseId,
      query: testCase.query,
      language: testCase.language,
      primaryCategory: testCase.primaryCategory,
      category: testCase.category ?? null,
      partition: testCase.partition,
      answerability: testCase.answerability,
      generationGroundTruth: testCase.generationGroundTruth,
      expectedSources: normalizedSources,
    });
  }

  public computeExternalExampleId(datasetVersionFingerprint: string, caseId: string): string {
    return computeDeterministicUuidV5(datasetVersionFingerprint, caseId);
  }

  public buildVersionManifest(
    bundle: CanonicalDatasetBundle,
    options?: {
      readonly mappingVersion?: string;
      readonly eligibleCount?: number;
      readonly excludedCount?: number;
      readonly createdAtIso?: string;
    },
  ): {
    readonly manifest: DatasetExportManifest;
    readonly caseFingerprints: ReadonlyMap<string, string>;
  } {
    const datasetId = bundle.datasetId?.trim();
    const canonicalVersion = bundle.canonicalVersion?.trim();
    if (!datasetId || !canonicalVersion) {
      throw new InvalidDatasetInputError(
        'Dataset bundle requires non-empty datasetId and canonicalVersion.',
      );
    }
    if (!Array.isArray(bundle.cases) || bundle.cases.length === 0) {
      throw new InvalidDatasetInputError(
        'Dataset bundle must contain at least one evaluation case.',
      );
    }

    const mappingVersion = options?.mappingVersion ?? DATASET_SYNC_MAPPING_VERSION;
    const caseFingerprints = new Map<string, string>();
    const sortedCases = [...bundle.cases].sort((a, b) => a.caseId.localeCompare(b.caseId));

    for (const c of sortedCases) {
      const id = c.caseId?.trim();
      if (!id) {
        throw new InvalidDatasetInputError('Every evaluation case must have a non-empty caseId.');
      }
      if (caseFingerprints.has(id)) {
        throw new DuplicateDatasetCaseIdError(id);
      }
      caseFingerprints.set(id, this.computeCaseFingerprint(c));
    }

    const fingerprintEntries = Array.from(caseFingerprints.entries()).map(([caseId, fp]) => ({
      caseId,
      fp,
    }));

    const datasetFingerprint = sha256Canonical({
      datasetId,
      canonicalVersion,
      bundleHash: bundle.bundleHash ?? null,
      cases: fingerprintEntries,
    });

    const datasetVersionFingerprint = sha256Canonical({
      datasetFingerprint,
      mappingVersion,
      exportSchemaVersion: DATASET_EXPORT_SCHEMA_VERSION,
    });

    const remoteDatasetName = `${datasetId}__v${canonicalVersion}__${datasetVersionFingerprint.slice(0, 8)}`;

    const manifest: DatasetExportManifest = {
      datasetId,
      canonicalVersion,
      mappingVersion,
      exportSchemaVersion: DATASET_EXPORT_SCHEMA_VERSION,
      remoteDatasetName,
      datasetFingerprint,
      datasetVersionFingerprint,
      caseCount: sortedCases.length,
      eligibleCount: options?.eligibleCount ?? sortedCases.length,
      excludedCount: options?.excludedCount ?? 0,
      createdAtIso: options?.createdAtIso ?? new Date().toISOString(),
      ...(bundle.sourceRevision ? { sourceRevision: bundle.sourceRevision } : {}),
    };

    return { manifest, caseFingerprints };
  }
}
