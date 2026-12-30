import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  evaluateTier1FromJestResults,
  TIER_1_REQUIRED_SUITES,
} from '../ci/tier1-jest-results.parser';

describe('evaluateTier1FromJestResults', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'kinergy-tier1-jest-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function writeJson(filename: string, data: unknown): string {
    const file = join(tempDir, filename);
    writeFileSync(file, JSON.stringify(data), 'utf8');
    return file;
  }

  it('aggregates passed assertions when all three required suites pass', () => {
    const file = writeJson('pass.json', {
      success: true,
      testResults: TIER_1_REQUIRED_SUITES.map((s) => ({
        name: `C:\\Projects\\kinergy-platform\\${s.replace(/\//g, '\\')}`,
        status: 'passed',
        assertionResults: [{ status: 'passed' }, { status: 'passed' }],
      })),
    });

    const outcome = evaluateTier1FromJestResults(file);
    expect(outcome.completed).toBe(true);
    expect(outcome.passedCount).toBe(6);
    expect(outcome.failedCount).toBe(0);
    expect(outcome.regressionDetected).toBe(false);
    expect(outcome.evaluatorError).toBeUndefined();
  });

  it('detects regression when a required suite or assertion fails', () => {
    const file = writeJson('fail.json', {
      success: false,
      testResults: TIER_1_REQUIRED_SUITES.map((s, idx) => ({
        name: `/workspace/${s}`,
        status: idx === 1 ? 'failed' : 'passed',
        assertionResults:
          idx === 1 ? [{ status: 'passed' }, { status: 'failed' }] : [{ status: 'passed' }],
      })),
    });

    const outcome = evaluateTier1FromJestResults(file);
    expect(outcome.completed).toBe(true);
    expect(outcome.passedCount).toBe(3);
    expect(outcome.failedCount).toBe(1);
    expect(outcome.regressionDetected).toBe(true);
  });

  it('fails explicitly when the Jest results file is missing', () => {
    const outcome = evaluateTier1FromJestResults(join(tempDir, 'does-not-exist.json'));
    expect(outcome.completed).toBe(false);
    expect(outcome.evaluatorError).toContain('JEST_RESULTS_MISSING');
  });

  it('fails explicitly when the Jest results file contains malformed JSON', () => {
    const file = join(tempDir, 'bad.json');
    writeFileSync(file, '{ not valid json', 'utf8');
    const outcome = evaluateTier1FromJestResults(file);
    expect(outcome.completed).toBe(false);
    expect(outcome.evaluatorError).toContain('JEST_RESULTS_MALFORMED');
  });

  it('fails explicitly when the Jest results schema is invalid', () => {
    const file = writeJson('invalid-schema.json', { ok: true });
    const outcome = evaluateTier1FromJestResults(file);
    expect(outcome.completed).toBe(false);
    expect(outcome.evaluatorError).toContain('JEST_RESULTS_INVALID_SCHEMA');
  });

  it('fails explicitly when a required suite is missing', () => {
    const file = writeJson('missing-suite.json', {
      success: true,
      testResults: TIER_1_REQUIRED_SUITES.slice(0, 2).map((s) => ({
        name: s,
        status: 'passed',
        assertionResults: [{ status: 'passed' }],
      })),
    });

    const outcome = evaluateTier1FromJestResults(file);
    expect(outcome.completed).toBe(false);
    expect(outcome.evaluatorError).toContain('JEST_RESULTS_MISSING_SUITE');
  });

  it('fails explicitly when a required suite appears more than once', () => {
    const duplicated = [...TIER_1_REQUIRED_SUITES, TIER_1_REQUIRED_SUITES[0]];
    const file = writeJson('dup-suite.json', {
      success: true,
      testResults: duplicated.map((s) => ({
        name: s,
        status: 'passed',
        assertionResults: [{ status: 'passed' }],
      })),
    });

    const outcome = evaluateTier1FromJestResults(file);
    expect(outcome.completed).toBe(false);
    expect(outcome.evaluatorError).toContain('JEST_RESULTS_DUPLICATE_SUITE');
  });

  it('fails explicitly when a required suite has an invalid status', () => {
    const file = writeJson('bad-status.json', {
      success: false,
      testResults: TIER_1_REQUIRED_SUITES.map((s, idx) => ({
        name: s,
        status: idx === 0 ? 'pending' : 'passed',
        assertionResults: [],
      })),
    });

    const outcome = evaluateTier1FromJestResults(file);
    expect(outcome.completed).toBe(false);
    expect(outcome.evaluatorError).toContain('JEST_RESULTS_INVALID_SUITE_STATUS');
  });
});
