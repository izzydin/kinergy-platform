import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export type CiEvaluationTier =
  | 'TIER_1_DETERMINISTIC_PR'
  | 'TIER_2_INTEGRATION'
  | 'TIER_3_MODEL_BACKED'
  | 'TIER_4_SCHEDULED_REPEATED'
  | 'TIER_5_RELEASE_CANDIDATE';

export type EvaluationFailureCategory =
  | 'NONE'
  | 'EVALUATION_REGRESSION'
  | 'INFRASTRUCTURE_FAILURE'
  | 'EVALUATOR_ERROR'
  | 'DATASET_VALIDATION_FAILURE'
  | 'TIMEOUT'
  | 'RESOURCE_EXHAUSTION'
  | 'MISSING_BASELINE'
  | 'INCOMPLETE_EXECUTION';

export type ReleaseGateDecision =
  'NOT_ACTIVATED_PENDING_APPROVAL' | 'ADVISORY_PASS' | 'ADVISORY_FAIL' | 'BLOCKED_UNAPPROVED_GATE';

export interface CiEnvironmentContext {
  eventName: string;
  isForkPullRequest?: boolean;
  hasLangSmithSecret?: boolean;
  langSmithSyncRequested?: boolean;
  databaseReachable?: boolean;
  ollamaReachable?: boolean;
  requiredModelAvailable?: boolean;
  runnerMemoryAvailableMb?: number;
}

export interface CiExecutionRequest {
  tier: CiEvaluationTier;
  workspaceRoot: string;
  baselineManifestPath: string;
  artifactOutputDir: string;
  repetitions?: number;
  timeoutMs?: number;
  environment: CiEnvironmentContext;
  executeWorkload: (ctx: {
    tier: CiEvaluationTier;
    repetition: number;
    timeoutMs: number;
  }) => Promise<{
    completed: boolean;
    timedOut?: boolean;
    resourceExhausted?: boolean;
    evaluatorError?: string;
    regressionDetected?: boolean;
    passedCount: number;
    failedCount: number;
    summaryNote?: string;
  }>;
}

export interface CiExecutionArtifactBundle {
  tier: CiEvaluationTier;
  status: 'PASSED' | 'FAILED';
  failureCategory: EvaluationFailureCategory;
  releaseGateDecision: ReleaseGateDecision;
  secretIsolationEnforced: boolean;
  langSmithSyncAllowed: boolean;
  baselineApprovalStatus: string;
  baselineReleaseBlockingEnabled: boolean;
  datasetFingerprints: {
    ragBundleHash?: string;
    ragManifestSha256?: string;
    schedulingDatasetSha256?: string;
  };
  repetitionsRequested: number;
  repetitionsCompleted: number;
  durationMs: number;
  artifactFiles: string[];
  sanitizedLogs: string[];
}

interface BaselineManifestShape {
  schemaVersion: string;
  baselineId: string;
  approvalStatus: string;
  releaseBlockingEnabled: boolean;
  datasets?: {
    rag?: {
      datasetId: string;
      datasetVersion: string;
      bundleHash: string;
      manifestFileSha256: string;
      manifestPath: string;
    };
    scheduling?: {
      datasetId: string;
      datasetVersion: string;
      datasetFileSha256: string;
      datasetPath: string;
    };
  };
}

const DEFAULT_TIMEOUT_MS = 120_000;
const MIN_MEMORY_MB_FOR_MODEL_TIER = 4096;

function redactSensitiveText(input: string): string {
  return input
    .replace(/lsv2_[a-zA-Z0-9_]+/g, '[REDACTED_LANGSMITH_KEY]')
    .replace(/(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, '$1[REDACTED_TOKEN]')
    .replace(/(postgres(?:ql)?:\/\/[^:\s]+:)[^@\s]+(@)/gi, '$1[REDACTED_PASSWORD]$2');
}

function sha256Upper(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex').toUpperCase();
}

export async function runCiEvaluationTier(
  request: CiExecutionRequest,
): Promise<CiExecutionArtifactBundle> {
  const startedAt = Date.now();
  const logs: string[] = [];
  const repetitionsRequested =
    request.tier === 'TIER_4_SCHEDULED_REPEATED'
      ? Math.max(3, request.repetitions ?? 3)
      : (request.repetitions ?? 1);
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const isUntrustedPr =
    request.environment.eventName === 'pull_request' ||
    request.environment.eventName === 'pull_request_target' ||
    Boolean(request.environment.isForkPullRequest);

  const secretIsolationEnforced = isUntrustedPr;
  const langSmithSyncAllowed =
    !isUntrustedPr &&
    Boolean(request.environment.hasLangSmithSecret) &&
    Boolean(request.environment.langSmithSyncRequested);

  if (
    isUntrustedPr &&
    (request.environment.hasLangSmithSecret || request.environment.langSmithSyncRequested)
  ) {
    logs.push('SECURITY: Untrusted PR context detected; LangSmith secrets and sync disabled.');
  }

  let status: 'PASSED' | 'FAILED' = 'PASSED';
  let failureCategory: EvaluationFailureCategory = 'NONE';
  let baselineApprovalStatus = 'UNKNOWN';
  let baselineReleaseBlockingEnabled = false;
  const datasetFingerprints: CiExecutionArtifactBundle['datasetFingerprints'] = {};
  let repetitionsCompleted = 0;

  const resolvedBaselinePath = resolve(request.workspaceRoot, request.baselineManifestPath);
  if (!existsSync(resolvedBaselinePath)) {
    status = 'FAILED';
    failureCategory = 'MISSING_BASELINE';
    logs.push(`Missing baseline manifest at ${request.baselineManifestPath}`);
  } else {
    const baseline = JSON.parse(
      readFileSync(resolvedBaselinePath, 'utf8'),
    ) as BaselineManifestShape;
    baselineApprovalStatus = baseline.approvalStatus;
    baselineReleaseBlockingEnabled = Boolean(baseline.releaseBlockingEnabled);

    const ragManifestPath = baseline.datasets?.rag?.manifestPath
      ? resolve(request.workspaceRoot, baseline.datasets.rag.manifestPath)
      : undefined;
    const schedDatasetPath = baseline.datasets?.scheduling?.datasetPath
      ? resolve(request.workspaceRoot, baseline.datasets.scheduling.datasetPath)
      : undefined;

    if (
      !ragManifestPath ||
      !existsSync(ragManifestPath) ||
      !schedDatasetPath ||
      !existsSync(schedDatasetPath)
    ) {
      status = 'FAILED';
      failureCategory = 'DATASET_VALIDATION_FAILURE';
      logs.push('Canonical RAG or Scheduling dataset file missing.');
    } else {
      const actualRagSha = sha256Upper(ragManifestPath);
      const actualSchedSha = sha256Upper(schedDatasetPath);
      datasetFingerprints.ragBundleHash = baseline.datasets?.rag?.bundleHash;
      datasetFingerprints.ragManifestSha256 = actualRagSha;
      datasetFingerprints.schedulingDatasetSha256 = actualSchedSha;

      if (
        actualRagSha !== baseline.datasets?.rag?.manifestFileSha256 ||
        actualSchedSha !== baseline.datasets?.scheduling?.datasetFileSha256
      ) {
        status = 'FAILED';
        failureCategory = 'DATASET_VALIDATION_FAILURE';
        logs.push('Dataset SHA-256 mismatch against pinned baseline manifest.');
      }
    }
  }

  // Infrastructure preflight for non-Tier-1 tiers
  if (status === 'PASSED') {
    const needsDb =
      request.tier === 'TIER_2_INTEGRATION' ||
      request.tier === 'TIER_3_MODEL_BACKED' ||
      request.tier === 'TIER_4_SCHEDULED_REPEATED' ||
      request.tier === 'TIER_5_RELEASE_CANDIDATE';
    const needsModel =
      request.tier === 'TIER_3_MODEL_BACKED' ||
      request.tier === 'TIER_4_SCHEDULED_REPEATED' ||
      request.tier === 'TIER_5_RELEASE_CANDIDATE';

    if (needsDb && request.environment.databaseReachable === false) {
      status = 'FAILED';
      failureCategory = 'INFRASTRUCTURE_FAILURE';
      logs.push(`Database unavailable for tier ${request.tier}.`);
    } else if (needsModel && request.environment.ollamaReachable === false) {
      status = 'FAILED';
      failureCategory = 'INFRASTRUCTURE_FAILURE';
      logs.push(`Ollama service unavailable for tier ${request.tier}.`);
    } else if (needsModel && request.environment.requiredModelAvailable === false) {
      status = 'FAILED';
      failureCategory = 'INFRASTRUCTURE_FAILURE';
      logs.push(`Required model unavailable for tier ${request.tier}.`);
    } else if (
      needsModel &&
      typeof request.environment.runnerMemoryAvailableMb === 'number' &&
      request.environment.runnerMemoryAvailableMb < MIN_MEMORY_MB_FOR_MODEL_TIER
    ) {
      status = 'FAILED';
      failureCategory = 'RESOURCE_EXHAUSTION';
      logs.push(
        `Insufficient runner memory (${request.environment.runnerMemoryAvailableMb}MB < ${MIN_MEMORY_MB_FOR_MODEL_TIER}MB).`,
      );
    }
  }

  const runResults: Array<Record<string, unknown>> = [];
  if (status === 'PASSED') {
    for (let rep = 1; rep <= repetitionsRequested; rep += 1) {
      const outcome = await request.executeWorkload({
        tier: request.tier,
        repetition: rep,
        timeoutMs,
      });

      runResults.push({
        repetition: rep,
        completed: outcome.completed,
        passedCount: outcome.passedCount,
        failedCount: outcome.failedCount,
        summaryNote: outcome.summaryNote ? redactSensitiveText(outcome.summaryNote) : undefined,
      });

      if (outcome.timedOut) {
        status = 'FAILED';
        failureCategory = 'TIMEOUT';
        logs.push(`Evaluation timed out on repetition ${rep} (limit ${timeoutMs}ms).`);
        break;
      }
      if (outcome.resourceExhausted) {
        status = 'FAILED';
        failureCategory = 'RESOURCE_EXHAUSTION';
        logs.push(`Runner resource exhaustion on repetition ${rep}.`);
        break;
      }
      if (outcome.evaluatorError) {
        status = 'FAILED';
        failureCategory = 'EVALUATOR_ERROR';
        logs.push(
          `Evaluator error on repetition ${rep}: ${redactSensitiveText(outcome.evaluatorError)}`,
        );
        break;
      }
      if (!outcome.completed) {
        status = 'FAILED';
        failureCategory = 'INCOMPLETE_EXECUTION';
        logs.push(`Incomplete execution on repetition ${rep}; cannot pass.`);
        break;
      }

      repetitionsCompleted += 1;

      if (outcome.regressionDetected || outcome.failedCount > 0) {
        status = 'FAILED';
        failureCategory = 'EVALUATION_REGRESSION';
        logs.push(`Regression detected on repetition ${rep} (failedCount=${outcome.failedCount}).`);
      }
    }

    if (status === 'PASSED' && repetitionsCompleted < repetitionsRequested) {
      status = 'FAILED';
      failureCategory = 'INCOMPLETE_EXECUTION';
      logs.push(`Completed ${repetitionsCompleted}/${repetitionsRequested} repetitions.`);
    }
  }

  const releaseGateDecision: ReleaseGateDecision =
    baselineApprovalStatus !== 'APPROVED' || !baselineReleaseBlockingEnabled
      ? 'NOT_ACTIVATED_PENDING_APPROVAL'
      : status === 'PASSED'
        ? 'ADVISORY_PASS'
        : 'ADVISORY_FAIL';

  const durationMs = Date.now() - startedAt;
  const outputDir = resolve(request.workspaceRoot, request.artifactOutputDir, request.tier);
  mkdirSync(outputDir, { recursive: true });

  const sanitizedLogs = logs.map(redactSensitiveText);

  const manifestFile = resolve(outputDir, 'experiment-manifest.json');
  const fingerprintFile = resolve(outputDir, 'dataset-fingerprint.json');
  const resultsFile = resolve(outputDir, 'evaluation-results.json');
  const comparisonFile = resolve(outputDir, 'regression-comparison.json');
  const summaryFile = resolve(outputDir, 'execution-summary.json');
  const logFile = resolve(outputDir, 'execution.log');

  writeFileSync(
    manifestFile,
    JSON.stringify(
      {
        tier: request.tier,
        baselineApprovalStatus,
        baselineReleaseBlockingEnabled,
        releaseGateDecision,
        repetitionsRequested,
      },
      null,
      2,
    ),
  );
  writeFileSync(fingerprintFile, JSON.stringify(datasetFingerprints, null, 2));
  writeFileSync(resultsFile, JSON.stringify({ status, failureCategory, runResults }, null, 2));
  writeFileSync(
    comparisonFile,
    JSON.stringify(
      {
        baselineId: 'ai-regression-baseline-v1',
        releaseGateDecision,
        regressionDetected: failureCategory === 'EVALUATION_REGRESSION',
      },
      null,
      2,
    ),
  );
  writeFileSync(
    summaryFile,
    JSON.stringify(
      {
        tier: request.tier,
        status,
        failureCategory,
        releaseGateDecision,
        secretIsolationEnforced,
        langSmithSyncAllowed,
        repetitionsRequested,
        repetitionsCompleted,
        durationMs,
      },
      null,
      2,
    ),
  );
  writeFileSync(logFile, sanitizedLogs.join('\n'));

  return {
    tier: request.tier,
    status,
    failureCategory,
    releaseGateDecision,
    secretIsolationEnforced,
    langSmithSyncAllowed,
    baselineApprovalStatus,
    baselineReleaseBlockingEnabled,
    datasetFingerprints,
    repetitionsRequested,
    repetitionsCompleted,
    durationMs,
    artifactFiles: [
      manifestFile,
      fingerprintFile,
      resultsFile,
      comparisonFile,
      summaryFile,
      logFile,
    ],
    sanitizedLogs,
  };
}
