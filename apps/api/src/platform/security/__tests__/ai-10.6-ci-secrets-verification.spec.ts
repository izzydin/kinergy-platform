import * as fs from 'fs';
import * as path from 'path';
import { execSync, spawnSync } from 'child_process';

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
}

const VALIDATION_JOBS = [
  'static-and-build',
  'frontend',
  'core-unit',
  'api-unit',
  'db-integration-and-e2e',
] as const;

type ValidationJobId = (typeof VALIDATION_JOBS)[number];
type JobResult = 'success' | 'failure' | 'cancelled' | 'skipped';

function extractFinalGateScript(ciYml: string): string {
  const finalGateMatch = ciYml.match(/^ {2}final-gate:\r?\n([\s\S]*)$/m);
  if (!finalGateMatch?.[1]) {
    throw new Error('Could not locate final-gate job in .github/workflows/ci.yml');
  }
  const runMatch = finalGateMatch[1].match(/run:\s*\|\r?\n([\s\S]*)$/);
  if (!runMatch?.[1]) {
    throw new Error('Could not locate final-gate run script in .github/workflows/ci.yml');
  }
  return runMatch[1]
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/^\s{10}/, ''))
    .join('\n');
}

function executeFinalGateWithResults(
  ciYml: string,
  results: Record<ValidationJobId, JobResult>,
): number {
  let script = extractFinalGateScript(ciYml);
  for (const jobId of VALIDATION_JOBS) {
    script = script.replace(
      new RegExp(`\\$\\{\\{\\s*needs\\.${jobId}\\.result\\s*\\}\\}`, 'g'),
      results[jobId],
    );
  }
  const res = spawnSync('bash', ['-s'], { input: script, encoding: 'utf8' });
  if (res.error) {
    throw res.error;
  }
  return res.status ?? 1;
}

describe('AI-10.6-07: Secrets Exposure & CI Infrastructure Verification', () => {
  it('tracks zero .env files in git other than .env.example templates', () => {
    const trackedEnvFiles = execSync('git ls-files "*.env*"', {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    expect(trackedEnvFiles).toEqual(['.env.example', 'apps/web/.env.example']);
  });

  it('environment templates contain placeholders only and zero real secret markers', () => {
    for (const file of ['.env.example', 'apps/web/.env.example']) {
      const content = readRepoFile(file);
      expect(content).not.toMatch(/BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY/);
      expect(content).not.toMatch(/\b(?:sk_live_|ghp_|AKIA[0-9A-Z]{16})\b/);
    }
    const rootEnvExample = readRepoFile('.env.example');
    expect(rootEnvExample).toMatch(/^AI_PREVIEW_TOKEN_SECRET=\s*$/m);
  });

  it('.gitignore excludes .env, local overrides, backups, and storage artifacts', () => {
    const gitignore = readRepoFile('.gitignore');
    for (const entry of [
      '.env',
      '.env.local',
      '.env.development.local',
      '.env.test.local',
      '.env.production.local',
      '*.env.override',
      'backups/',
      '*.dump',
      '.storage/',
    ]) {
      expect(gitignore).toContain(entry);
    }
  });

  it('CI workflow enforces minimum permissions, six-job parallel architecture, Docker Compose checks, and workspace validation', () => {
    const ciYml = readRepoFile('.github/workflows/ci.yml');
    expect(ciYml).toContain('permissions:\n  contents: read');
    expect(ciYml).not.toContain('pull_request_target');
    expect(ciYml).toContain('name: Verify Docker Compose Security Configurations');
    expect(ciYml).toContain(
      'docker compose -f docker-compose.production.yml --profile ai config -q',
    );
    for (const jobHeader of [
      'static-and-build:',
      'frontend:',
      'core-unit:',
      'api-unit:',
      'db-integration-and-e2e:',
      'final-gate:',
      'name: CI / Final Gate',
    ]) {
      expect(ciYml).toContain(jobHeader);
    }
    expect(ciYml).toContain('if: ${{ always() }}');
    for (const requiredCommand of [
      'pnpm format:check',
      'pnpm lint',
      'pnpm typecheck',
      'pnpm nx run client-domain:test-unit',
      'pnpm nx run client-domain:test-integration',
      'pnpm nx run core:test-unit',
      'pnpm nx run core:test-integration',
      'pnpm test:ui',
      'pnpm test:web',
      'pnpm nx run api:test-unit',
      'pnpm nx run api:test-integration',
      'pnpm nx run api:test-e2e',
      'pnpm build',
      'pnpm ai:eval:ci-tier --tier TIER_1_DETERMINISTIC_PR',
    ]) {
      expect(ciYml).toContain(requiredCommand);
    }
  });

  describe('CI / Final Gate upstream result enforcement', () => {
    const ciYml = readRepoFile('.github/workflows/ci.yml');

    it('succeeds when all five validation jobs succeed', () => {
      const exitCode = executeFinalGateWithResults(ciYml, {
        'static-and-build': 'success',
        frontend: 'success',
        'core-unit': 'success',
        'api-unit': 'success',
        'db-integration-and-e2e': 'success',
      });
      expect(exitCode).toBe(0);
    });

    it('fails when one validation job fails', () => {
      const exitCode = executeFinalGateWithResults(ciYml, {
        'static-and-build': 'success',
        frontend: 'failure',
        'core-unit': 'success',
        'api-unit': 'success',
        'db-integration-and-e2e': 'success',
      });
      expect(exitCode).toBe(1);
    });

    it('fails when one validation job is cancelled', () => {
      const exitCode = executeFinalGateWithResults(ciYml, {
        'static-and-build': 'success',
        frontend: 'success',
        'core-unit': 'cancelled',
        'api-unit': 'success',
        'db-integration-and-e2e': 'success',
      });
      expect(exitCode).toBe(1);
    });

    it('fails when one validation job is skipped', () => {
      const exitCode = executeFinalGateWithResults(ciYml, {
        'static-and-build': 'success',
        frontend: 'success',
        'core-unit': 'success',
        'api-unit': 'skipped',
        'db-integration-and-e2e': 'success',
      });
      expect(exitCode).toBe(1);
    });

    it('fails when multiple validation jobs fail or are cancelled', () => {
      const exitCode = executeFinalGateWithResults(ciYml, {
        'static-and-build': 'failure',
        frontend: 'success',
        'core-unit': 'cancelled',
        'api-unit': 'success',
        'db-integration-and-e2e': 'failure',
      });
      expect(exitCode).toBe(1);
    });
  });
});
