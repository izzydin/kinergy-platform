import * as fs from 'fs';
import * as path from 'path';
import {
  CanonicalDatasetBundle,
  CanonicalEvaluationCaseInput,
} from '../sync/dataset-sync.contracts';
import { LangSmithDatasetSyncAdapter } from '../sync/langsmith-dataset-sync.adapter';

export function loadCanonicalKynergyEvalV1Bundle(
  datasetDir = path.resolve(__dirname, '../datasets/kynergy-eval-v1'),
): CanonicalDatasetBundle {
  const manifestJson = JSON.parse(
    fs.readFileSync(path.join(datasetDir, 'dataset-manifest.json'), 'utf8'),
  ) as { datasetId: string; name: string; version: string; bundleHash: string };
  const casesJson = JSON.parse(fs.readFileSync(path.join(datasetDir, 'cases.json'), 'utf8')) as {
    metadata: { authorizationScope: string };
    cases: Array<{
      caseId: string;
      query: string;
      language: 'es' | 'en';
      primaryCategory: string;
      category?: string;
      partition: string;
    }>;
  };
  const criteriaJson = JSON.parse(
    fs.readFileSync(path.join(datasetDir, 'answer-criteria.json'), 'utf8'),
  ) as {
    answerCases: Array<{
      caseId: string;
      answerability: CanonicalEvaluationCaseInput['answerability'];
      generationGroundTruth: CanonicalEvaluationCaseInput['generationGroundTruth'];
      citationGroundTruth?: { expectedSources?: CanonicalEvaluationCaseInput['expectedSources'] };
    }>;
  };

  const criteriaById = new Map(criteriaJson.answerCases.map((a) => [a.caseId, a]));
  return {
    datasetId: manifestJson.datasetId,
    name: manifestJson.name,
    canonicalVersion: manifestJson.version,
    bundleHash: manifestJson.bundleHash,
    authorizationScope: casesJson.metadata.authorizationScope,
    cases: casesJson.cases.map((c) => {
      const crit = criteriaById.get(c.caseId)!;
      return {
        caseId: c.caseId,
        query: c.query,
        language: c.language,
        primaryCategory: c.primaryCategory,
        category: c.category,
        partition: c.partition,
        answerability: crit.answerability,
        generationGroundTruth: crit.generationGroundTruth,
        expectedSources: crit.citationGroundTruth?.expectedSources,
      };
    }),
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--list')) {
    console.log(JSON.stringify({ eligibleDatasets: ['kynergy-eval-v1'] }, null, 2));
    return;
  }

  const dryRun = args.includes('--dry-run');
  const bundle = loadCanonicalKynergyEvalV1Bundle();
  const adapter = new LangSmithDatasetSyncAdapter({
    langsmithDatasetSyncEnabled: process.env['AI_LANGSMITH_DATASET_SYNC_ENABLED'] === 'true',
    langsmithApiKey: process.env['AI_LANGSMITH_API_KEY'],
    langsmithEndpoint: process.env['AI_LANGSMITH_ENDPOINT'] ?? 'https://api.smith.langchain.com',
  });

  const report = await adapter.syncDataset(bundle, { dryRun });
  console.log(JSON.stringify(report, null, 2));
  if (report.status === 'FAILED') {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  void main();
}
