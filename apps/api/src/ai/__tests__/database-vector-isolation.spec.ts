import * as fs from 'fs';
import * as path from 'path';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { VectorIndexingErrorCode } from '@kinergy-platform/core';
import { PrismaSemanticRetrievalRepository } from '@kinergy-platform/core/server';
import { AuthenticationGuard } from '../../platform/identity/guards/authentication.guard';
import { AuthorizationGuard } from '../../platform/identity/authorization/authorization.guard';
import { AiRAGController } from '../controllers/ai-rag.controller';
import { AiDocumentController } from '../controllers/ai-document.controller';
import { AiIngestionController } from '../controllers/ai-ingestion.controller';

const REPO_ROOT = path.resolve(__dirname, '../../../../..');

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
}

describe('AI-10.6-05: Database, Vector Storage, and Network Isolation', () => {
  describe('Browser & Reverse-Proxy Database Isolation', () => {
    it('vite.config.ts never exposes DATABASE_URL or database credentials to browser bundles', () => {
      const viteConfig = readRepoFile('apps/web/vite.config.ts');
      expect(viteConfig).not.toContain('DATABASE_URL');
      expect(viteConfig).not.toContain('DATABASE_SSL');
      expect(viteConfig).not.toContain('POSTGRES_PASSWORD');
    });

    it('nginx.conf does not expose PostgreSQL ports or internal vector endpoints', () => {
      const nginxConf = readRepoFile('infrastructure/deployment/docker/nginx.conf');
      expect(nginxConf).not.toMatch(/5432|5433|5434|5435/);
      expect(nginxConf).not.toContain('pgvector');
      expect(nginxConf).toContain('proxy_pass http://api:3000;');
    });
  });

  describe('Database Network, Port, & Role Least-Privilege', () => {
    it('production Compose publishes zero postgres ports and connects api as least-privilege kinergy_app', () => {
      const prodCompose = readRepoFile('docker-compose.production.yml');
      const postgresBlock =
        prodCompose.split(/\n\s{2}postgres:\s*\r?\n/)[1]?.split(/\n\s{2}api:\s*\r?\n/)[0] ?? '';
      const apiBlock =
        prodCompose.split(/\n\s{2}api:\s*\r?\n/)[1]?.split(/\n\s{2}ollama:\s*\r?\n/)[0] ?? '';

      expect(postgresBlock).not.toMatch(/\bports:/);
      expect(postgresBlock).toContain('init-prod-roles.sql');
      expect(postgresBlock).not.toContain('kinergy-ai-internal');

      expect(apiBlock).toContain('kinergy_app');
      expect(apiBlock).toContain('connection_limit=10');
      expect(apiBlock).toContain('pool_timeout=20');
      expect(apiBlock).toContain('DATABASE_SSL');
    });

    it('init-prod-roles.sql and init-staging-roles.sql revoke CREATE ON SCHEMA public from kinergy_app', () => {
      for (const file of [
        'infrastructure/docker/init-prod-roles.sql',
        'infrastructure/docker/init-staging-roles.sql',
      ]) {
        const sql = readRepoFile(file);
        expect(sql).toContain('CREATE ROLE kinergy_app');
        expect(sql).toContain('CREATE ROLE kinergy_migrator');
        expect(sql).toContain('REVOKE CREATE ON SCHEMA public FROM kinergy_app;');
      }
    });
  });

  describe('Vector Retrieval Authorization & Cross-Scope Isolation', () => {
    const createRepoWithMockPrisma = () => {
      const queryRawUnsafe = jest.fn().mockResolvedValue([]);
      const mockPrisma = {
        $queryRawUnsafe: queryRawUnsafe,
      } as unknown as ConstructorParameters<typeof PrismaSemanticRetrievalRepository>[0];
      return {
        repo: new PrismaSemanticRetrievalRepository(mockPrisma),
        queryRawUnsafe,
      };
    };

    const validVector = new Array(1024).fill(0.1);

    it('rejects vector similarity search when tenantId is missing or blank', async () => {
      const { repo, queryRawUnsafe } = createRepoWithMockPrisma();
      const query = {
        queryText: 'clinical protocol',
        criteria: { tenantId: '   ' },
      } as unknown as Parameters<typeof repo.search>[1];

      await expect(repo.search(validVector, query)).rejects.toMatchObject({
        code: VectorIndexingErrorCode.EMPTY_PAYLOAD,
      });
      expect(queryRawUnsafe).not.toHaveBeenCalled();
    });

    it('enforces tenant_id on index_generations, knowledge_documents, and knowledge_chunks plus fail-closed 1=0 for empty scopes', async () => {
      const { repo, queryRawUnsafe } = createRepoWithMockPrisma();
      const query = {
        queryText: 'clinical protocol',
        criteria: {
          tenantId: 'tenant-alpha',
          allowedVisibilityScopes: [],
        },
      } as unknown as Parameters<typeof repo.search>[1];

      await repo.search(validVector, query);

      expect(queryRawUnsafe).toHaveBeenCalledTimes(1);
      const [sql, ...params] = queryRawUnsafe.mock.calls[0] as [string, ...unknown[]];
      expect(sql).toContain('ig."tenant_id" = $2');
      expect(sql).toContain('kd."tenant_id" = $2');
      expect(sql).toContain('kc."tenant_id" = $2');
      expect(sql).toContain('kd."deleted_at" IS NULL');
      expect(sql).toContain('AND 1 = 0');
      expect(params[1]).toBe('tenant-alpha');
    });

    it('parameterizes allowedVisibilityScopes and documentIds instead of interpolating SQL', async () => {
      const { repo, queryRawUnsafe } = createRepoWithMockPrisma();
      const maliciousDocId = "doc-1'; DROP TABLE knowledge_chunks; --";
      const query = {
        queryText: 'clinical protocol',
        criteria: {
          tenantId: 'tenant-alpha',
          allowedVisibilityScopes: ['CLINICAL_STAFF'],
          documentIds: [maliciousDocId],
        },
      } as unknown as Parameters<typeof repo.search>[1];

      await repo.search(validVector, query);

      expect(queryRawUnsafe).toHaveBeenCalledTimes(1);
      const [sql, ...params] = queryRawUnsafe.mock.calls[0] as [string, ...unknown[]];
      expect(sql).not.toContain('DROP TABLE');
      expect(sql).toContain('kd."visibility_scope"::text IN ($3)');
      expect(sql).toContain('kd."id" IN ($4)');
      expect(params).toContain('CLINICAL_STAFF');
      expect(params).toContain(maliciousDocId);
    });
  });

  describe('User-Facing RAG & Document Endpoint Authentication', () => {
    it('enforces AuthenticationGuard and AuthorizationGuard on AI RAG, Document, and Ingestion controllers', () => {
      const reflector = new Reflector();
      for (const ctrl of [AiRAGController, AiDocumentController, AiIngestionController]) {
        const guards = reflector.get<unknown[]>(GUARDS_METADATA, ctrl) ?? [];
        expect(guards).toContain(AuthenticationGuard);
        expect(guards).toContain(AuthorizationGuard);
      }
    });
  });
});
