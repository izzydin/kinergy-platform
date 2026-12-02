import * as fs from 'fs';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
}

describe('AI-10.6-06: Docker Hardening and Production Configuration', () => {
  it('Dockerfile.api and Dockerfile.web use pinned base images and non-root runtime users', () => {
    const apiDockerfile = readRepoFile('infrastructure/deployment/docker/Dockerfile.api');
    const webDockerfile = readRepoFile('infrastructure/deployment/docker/Dockerfile.web');

    expect(apiDockerfile).toContain('FROM node:24.12.0-bookworm-slim AS base');
    expect(apiDockerfile).toContain('USER node');
    expect(apiDockerfile).toContain('ENTRYPOINT ["/usr/bin/tini", "--"]');

    expect(webDockerfile).toContain('FROM node:24.12.0-bookworm-slim AS web-builder');
    expect(webDockerfile).toContain(
      'FROM nginxinc/nginx-unprivileged:1.27-alpine-slim AS web-runner',
    );
    expect(webDockerfile).toContain('USER nginx');
  });

  it('.dockerignore excludes environment files, private keys, and certificates', () => {
    const dockerignore = readRepoFile('.dockerignore');
    for (const pattern of ['.git', '.env', '.env.*', '*.pem', '*.key', '*.cert', '*.crt']) {
      expect(dockerignore).toContain(pattern);
    }
  });

  it('docker-compose.production.yml enforces least-privilege security_opt, cap_drop, read_only rootfs, resource limits, and safe defaults', () => {
    const prodCompose = readRepoFile('docker-compose.production.yml');

    // No-new-privileges & capability dropping on all 4 services
    expect(prodCompose.match(/no-new-privileges:true/g)?.length).toBe(4);
    expect(prodCompose.match(/cap_drop:\s*\r?\n\s*-\s*ALL/g)?.length).toBe(4);

    // Read-only rootfs on api and web
    expect(prodCompose.match(/read_only:\s*true/g)?.length).toBe(2);

    // Resource controls
    expect(prodCompose.match(/mem_limit:/g)?.length).toBe(4);
    expect(prodCompose.match(/pids_limit:/g)?.length).toBe(4);

    // Non-floating Ollama image tag
    expect(prodCompose).not.toContain('ollama/ollama:latest');
    expect(prodCompose).toContain('ollama/ollama:${OLLAMA_IMAGE_TAG:-0.5.7}');

    // Safe production defaults
    expect(prodCompose).toContain("SWAGGER_ENABLED: 'false'");
    expect(prodCompose).toContain('AI_ENABLED: ${AI_ENABLED:-false}');
  });

  it('no Compose file uses privileged: true, network_mode: host, or Docker socket mounts', () => {
    for (const file of [
      'docker-compose.yml',
      'docker-compose.demo.yml',
      'docker-compose.staging.yml',
      'docker-compose.production.yml',
    ]) {
      const content = readRepoFile(file);
      expect(content).not.toMatch(/privileged:\s*true/);
      expect(content).not.toMatch(/network_mode:\s*host/);
      expect(content).not.toContain('/var/run/docker.sock');
    }
  });
});
