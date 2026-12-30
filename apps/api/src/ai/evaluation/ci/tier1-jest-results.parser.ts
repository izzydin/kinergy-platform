import { existsSync, readFileSync } from 'node:fs';
import { CiWorkloadOutcome } from './ci-evaluation-tier-runner';

export const TIER_1_REQUIRED_SUITES = [
  'apps/api/src/ai/agent/__tests__/scheduling-calibration-regression.spec.ts',
  'apps/api/src/ai/agent/__tests__/scheduling-authorization-safety.evaluators.spec.ts',
  'apps/api/src/ai/evaluation/__tests__/ai-regression-baseline.manifest.spec.ts',
] as const;

interface JestAssertionResultShape {
  readonly status?: unknown;
  readonly fullName?: unknown;
  readonly title?: unknown;
}

interface JestSuiteResultShape {
  readonly name?: unknown;
  readonly status?: unknown;
  readonly message?: unknown;
  readonly assertionResults?: unknown;
}

interface JestJsonOutputShape {
  readonly success?: unknown;
  readonly numTotalTestSuites?: unknown;
  readonly testResults?: unknown;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * Validates a Jest `--json` output file against the three required Tier 1
 * deterministic regression suites and aggregates their actual assertion counts
 * without spawning a second Jest process.
 */
export function evaluateTier1FromJestResults(
  jestResultsPath: string,
  requiredSuites: readonly string[] = TIER_1_REQUIRED_SUITES,
): CiWorkloadOutcome {
  if (!existsSync(jestResultsPath)) {
    return {
      completed: false,
      passedCount: 0,
      failedCount: 1,
      evaluatorError: `JEST_RESULTS_MISSING: File not found at ${jestResultsPath}`,
    };
  }

  let parsed: JestJsonOutputShape;
  try {
    parsed = JSON.parse(readFileSync(jestResultsPath, 'utf8')) as JestJsonOutputShape;
  } catch (err: unknown) {
    return {
      completed: false,
      passedCount: 0,
      failedCount: 1,
      evaluatorError: `JEST_RESULTS_MALFORMED: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof parsed.success !== 'boolean' ||
    !Array.isArray(parsed.testResults)
  ) {
    return {
      completed: false,
      passedCount: 0,
      failedCount: 1,
      evaluatorError: 'JEST_RESULTS_INVALID_SCHEMA: Expected boolean success and array testResults',
    };
  }

  const suiteResults = parsed.testResults as readonly JestSuiteResultShape[];
  let totalPassed = 0;
  let totalFailed = 0;
  const failedSuites: string[] = [];

  for (const requiredSuite of requiredSuites) {
    const normalizedReq = normalizePath(requiredSuite);
    const matches = suiteResults.filter(
      (s) => typeof s.name === 'string' && normalizePath(s.name).endsWith(normalizedReq),
    );

    if (matches.length === 0) {
      return {
        completed: false,
        passedCount: totalPassed,
        failedCount: totalFailed + 1,
        evaluatorError: `JEST_RESULTS_MISSING_SUITE: ${requiredSuite}`,
      };
    }

    if (matches.length > 1) {
      return {
        completed: false,
        passedCount: totalPassed,
        failedCount: totalFailed + 1,
        evaluatorError: `JEST_RESULTS_DUPLICATE_SUITE: ${requiredSuite} appeared ${matches.length} times`,
      };
    }

    const suite = matches[0]!;
    if (suite.status !== 'passed' && suite.status !== 'failed') {
      return {
        completed: false,
        passedCount: totalPassed,
        failedCount: totalFailed + 1,
        evaluatorError: `JEST_RESULTS_INVALID_SUITE_STATUS: ${requiredSuite} had status=${String(suite.status)}`,
      };
    }

    const assertions = Array.isArray(suite.assertionResults)
      ? (suite.assertionResults as readonly JestAssertionResultShape[])
      : [];

    let suitePassed = 0;
    let suiteFailed = 0;
    for (const assertion of assertions) {
      if (assertion.status === 'passed') {
        suitePassed += 1;
      } else if (assertion.status === 'failed') {
        suiteFailed += 1;
      }
    }

    if (suite.status === 'failed' && suiteFailed === 0) {
      suiteFailed = 1;
    }

    totalPassed += suitePassed;
    totalFailed += suiteFailed;

    if (suite.status === 'failed' || suiteFailed > 0) {
      failedSuites.push(requiredSuite);
    }
  }

  return {
    completed: true,
    passedCount: totalPassed,
    failedCount: totalFailed,
    regressionDetected: totalFailed > 0 || failedSuites.length > 0,
    summaryNote:
      failedSuites.length > 0
        ? `Tier 1 Jest results failed in: ${failedSuites.join(', ')}`
        : `Verified ${requiredSuites.length}/3 Tier 1 suites (${totalPassed} assertions passed) from shared Jest results`,
  };
}
