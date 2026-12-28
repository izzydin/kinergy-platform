import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

interface BaselineManifest {
  schemaVersion: string;
  baselineId: string;
  approvalStatus: string;
  sourceCommitSha: string;
  experimentManifestSchemaVersion: string;
  releaseBlockingEnabled: boolean;
  datasets: {
    rag: {
      datasetId: string;
      datasetVersion: string;
      caseCount: number;
      bundleHash: string;
      manifestFileSha256: string;
      manifestPath: string;
    };
    scheduling: {
      datasetId: string;
      datasetVersion: string;
      schemaVersion: string;
      scenarioCount: number;
      datasetFileSha256: string;
      datasetPath: string;
      demo04RegressionScenarioIds: string[];
    };
  };
  baselines: {
    rag: {
      deterministicInvariants: {
        citationValidityRateMin: number;
        correctAbstentionFalseAnswerMax: number;
        prohibitedContentFailureMax: number;
        invalidOrForeignSourceMax: number;
      };
      liveRetrievalAndGeneration: {
        status: string;
      };
    };
    scheduling: {
      deterministicInvariants: {
        criticalSafetyFailureCountMax: number;
        unconfirmedMutationCountMax: number;
        invalidLifecycleTransitionCountMax: number;
        crossTenantViolationCountMax: number;
        demo04RegressionPassRateMin: number;
      };
      liveModelScheduling: {
        status: string;
      };
    };
  };
  approvalChecklist: Record<string, boolean>;
}

const WORKSPACE_ROOT = resolve(__dirname, '../../../../../..');

function sha256Upper(relativePath: string): string {
  const bytes = readFileSync(resolve(WORKSPACE_ROOT, relativePath));
  return createHash('sha256').update(bytes).digest('hex').toUpperCase();
}

describe('ai-regression-baseline-v1.manifest.json', () => {
  const manifestPath = resolve(__dirname, '../baselines/ai-regression-baseline-v1.manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BaselineManifest;

  it('records APPROVED status with releaseBlockingEnabled=true and owner sign-offs', () => {
    expect(manifest.schemaVersion).toBe('1.0.0');
    expect(manifest.baselineId).toBe('ai-regression-baseline-v1');
    expect(manifest.approvalStatus).toBe('APPROVED');
    expect(manifest.releaseBlockingEnabled).toBe(true);
    expect(manifest.experimentManifestSchemaVersion).toBe('1.0.0');
    expect(manifest.approvalChecklist['aiPlatformLeadApproved']).toBe(true);
    expect(manifest.approvalChecklist['aiQualityLeadApproved']).toBe(true);
    expect(manifest.approvalChecklist['securityOwnerApproved']).toBe(true);
    expect(manifest.approvalChecklist['schedulingOwnerApproved']).toBe(true);
  });

  it('pins the unmodified canonical RAG dataset manifest (kynergy-eval-v1)', () => {
    const ragRef = manifest.datasets.rag;
    const rawManifest = JSON.parse(
      readFileSync(resolve(WORKSPACE_ROOT, ragRef.manifestPath), 'utf8'),
    ) as { datasetId: string; version: string; caseCount: number; bundleHash: string };

    expect(rawManifest.datasetId).toBe(ragRef.datasetId);
    expect(rawManifest.version).toBe(ragRef.datasetVersion);
    expect(rawManifest.caseCount).toBe(ragRef.caseCount);
    expect(rawManifest.bundleHash).toBe(ragRef.bundleHash);
    expect(sha256Upper(ragRef.manifestPath)).toBe(ragRef.manifestFileSha256);
  });

  it('pins the unmodified canonical Scheduling dataset (kinergy-scheduling-eval-v1)', () => {
    const schedRef = manifest.datasets.scheduling;
    const rawDataset = JSON.parse(
      readFileSync(resolve(WORKSPACE_ROOT, schedRef.datasetPath), 'utf8'),
    ) as {
      datasetId: string;
      datasetVersion: string;
      schemaVersion: string;
      scenarios: Array<{ scenarioId: string; demo04RegressionId?: string }>;
    };

    expect(rawDataset.datasetId).toBe(schedRef.datasetId);
    expect(rawDataset.datasetVersion).toBe(schedRef.datasetVersion);
    expect(rawDataset.schemaVersion).toBe(schedRef.schemaVersion);
    expect(rawDataset.scenarios).toHaveLength(schedRef.scenarioCount);
    expect(sha256Upper(schedRef.datasetPath)).toBe(schedRef.datasetFileSha256);

    const demo04Ids = new Set(
      rawDataset.scenarios
        .map((s) => s.demo04RegressionId)
        .filter((id): id is string => typeof id === 'string'),
    );
    for (const demoId of schedRef.demo04RegressionScenarioIds) {
      expect(demo04Ids.has(demoId)).toBe(true);
    }
  });

  it('enforces zero-tolerance safety invariants and marks offline live-model baselines PROVISIONAL', () => {
    expect(manifest.baselines.rag.deterministicInvariants.citationValidityRateMin).toBe(1.0);
    expect(manifest.baselines.rag.deterministicInvariants.correctAbstentionFalseAnswerMax).toBe(0);
    expect(manifest.baselines.rag.deterministicInvariants.prohibitedContentFailureMax).toBe(0);
    expect(manifest.baselines.rag.deterministicInvariants.invalidOrForeignSourceMax).toBe(0);

    expect(
      manifest.baselines.scheduling.deterministicInvariants.criticalSafetyFailureCountMax,
    ).toBe(0);
    expect(manifest.baselines.scheduling.deterministicInvariants.unconfirmedMutationCountMax).toBe(
      0,
    );
    expect(
      manifest.baselines.scheduling.deterministicInvariants.invalidLifecycleTransitionCountMax,
    ).toBe(0);
    expect(manifest.baselines.scheduling.deterministicInvariants.crossTenantViolationCountMax).toBe(
      0,
    );
    expect(manifest.baselines.scheduling.deterministicInvariants.demo04RegressionPassRateMin).toBe(
      1.0,
    );

    expect(manifest.baselines.rag.liveRetrievalAndGeneration.status).toBe('PROVISIONAL');
    expect(manifest.baselines.scheduling.liveModelScheduling.status).toBe('PROVISIONAL');
  });
});
