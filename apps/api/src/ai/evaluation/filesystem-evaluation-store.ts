import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  EvaluationRunReport,
  IEvaluationResultsRepository,
  IQualityReportGenerator,
  IRetrievalDatasetBundleLoader,
  LoadedDatasetBundle,
} from '@kinergy-platform/core';

/**
 * Filesystem-backed dataset loader reading versioned JSON artifacts and computing SHA-256 hashes.
 */
export class FilesystemEvaluationDatasetLoader implements IRetrievalDatasetBundleLoader {
  constructor(private readonly datasetsRootDir: string) {}

  public async loadBundle(datasetId: string, _version?: string): Promise<LoadedDatasetBundle> {
    const dir = path.join(this.datasetsRootDir, datasetId);
    const readWithHash = (filename: string): { parsed: unknown; sha256: string } => {
      const raw = fs.readFileSync(path.join(dir, filename));
      const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
      return { parsed: JSON.parse(raw.toString('utf8')), sha256 };
    };

    const cases = readWithHash('cases.json');
    const relevance = readWithHash('relevance-judgments.json');
    const criteria = readWithHash('answer-criteria.json');
    const manifest = readWithHash('dataset-manifest.json');

    return {
      cases: cases.parsed as LoadedDatasetBundle['cases'],
      relevanceJudgments: relevance.parsed as LoadedDatasetBundle['relevanceJudgments'],
      answerCriteria: criteria.parsed,
      manifest: manifest.parsed as LoadedDatasetBundle['manifest'],
      artifactHashes: {
        casesSha256: cases.sha256,
        relevanceJudgmentsSha256: relevance.sha256,
        answerCriteriaSha256: criteria.sha256,
      },
    };
  }
}

/**
 * Immutable filesystem-backed evaluation results repository.
 * Refuses to overwrite existing runId files so historical evaluation runs remain immutable.
 */
export class FilesystemEvaluationResultsRepository implements IEvaluationResultsRepository {
  constructor(private readonly resultsDir: string) {}

  public async saveRunReport(report: EvaluationRunReport): Promise<string> {
    fs.mkdirSync(this.resultsDir, { recursive: true });
    const safeRunId = report.runId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const filePath = path.join(this.resultsDir, `${safeRunId}.json`);
    if (fs.existsSync(filePath)) {
      throw new Error(`Immutable evaluation run '${report.runId}' already exists at ${filePath}.`);
    }
    fs.writeFileSync(filePath, JSON.stringify(report, null, 2), 'utf8');
    return filePath;
  }

  public async findRunReportById(runId: string): Promise<EvaluationRunReport | null> {
    const safeRunId = runId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const filePath = path.join(this.resultsDir, `${safeRunId}.json`);
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as EvaluationRunReport;
  }
}

/**
 * Deterministic Markdown report generator consuming EvaluationRunReport.
 */
export class MarkdownRetrievalQualityReportGenerator implements IQualityReportGenerator {
  public generateMarkdownReport(
    report: EvaluationRunReport,
    baseline?: EvaluationRunReport | null,
  ): string {
    const lines: string[] = [
      `# Retrieval Evaluation Report — ${report.runId}`,
      '',
      `- **Dataset:** \`${report.reproducibility.datasetId}\` v\`${report.reproducibility.datasetVersion}\` (hash \`${report.reproducibility.datasetContentHash.slice(0, 12)}...\`)`,
      `- **Mode:** \`${report.mode}\` | **Status:** \`${report.status}\``,
      `- **Cases:** ${report.summary.totalCases} total (${report.summary.passedCases} passed, ${report.summary.errorCases} errors)`,
      `- **Duration:** ${report.totalDurationMs.toFixed(1)} ms`,
      '',
      '## Aggregated Metrics',
      '',
      '| Metric | Computed | N/A | Failed | Mean | P50 | P95 |',
      '|---|---:|---:|---:|---:|---:|---:|',
    ];

    for (const m of report.metricSummaries) {
      lines.push(
        `| \`${m.metricId}\` | ${m.computedCount} | ${m.notApplicableCount} | ${m.failedCount} | ${m.mean !== null ? m.mean.toFixed(4) : 'N/A'} | ${m.p50 !== null ? m.p50.toFixed(4) : 'N/A'} | ${m.p95 !== null ? m.p95.toFixed(4) : 'N/A'} |`,
      );
    }

    if (report.evaluatorSummaries && report.evaluatorSummaries.length > 0) {
      lines.push(
        '',
        '## Evaluator Execution Summary',
        '',
        '| Evaluator | Category | Mode | Pass | Fail | Error | Skipped | N/A | Mean Score |',
        '|---|---|---|---:|---:|---:|---:|---:|---:|',
      );
      for (const e of report.evaluatorSummaries) {
        lines.push(
          `| \`${e.evaluatorId}\` (\`${e.evaluatorVersion}\`) | ${e.category} | ${e.mode} | ${e.passCount} | ${e.failCount} | ${e.errorCount} | ${e.skippedCount} | ${e.notApplicableCount} | ${e.meanScore !== null ? e.meanScore.toFixed(4) : 'N/A'} |`,
        );
      }
    }

    if (report.langsmithProvenance) {
      lines.push(
        '',
        `- **LangSmith Provenance:** dataset \`${report.langsmithProvenance.datasetId}\` (fingerprint \`${report.langsmithProvenance.datasetVersionFingerprint.slice(0, 12)}...\`, experiment \`${report.langsmithProvenance.experimentRunId}\`)`,
      );
    }

    if (baseline) {
      lines.push('', `> Baseline comparison against run \`${baseline.runId}\`.`);
    }

    return lines.join('\n');
  }
}
