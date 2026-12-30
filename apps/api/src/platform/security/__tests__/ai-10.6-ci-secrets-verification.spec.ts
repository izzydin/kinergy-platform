import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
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

  it('CI workflow validates Docker Compose configurations and runs workspace validation', () => {
    const ciYml = readRepoFile('.github/workflows/ci.yml');
    expect(ciYml).toContain('name: Verify Docker Compose Security Configurations');
    expect(ciYml).toContain(
      'docker compose -f docker-compose.production.yml --profile ai config -q',
    );
    expect(ciYml).toContain('name: Validate Workspace');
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
});
