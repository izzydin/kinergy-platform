import { AiMetricsService } from '../../../observability/ai-metrics.service';
import { AI_METRIC_NAMES } from '../../../observability/ai-metrics.types';
import { DockerApiTransport, DockerHealthAdapter } from '../docker-health.adapter';
import { PostgresInfrastructureHealthAdapter } from '../postgres-infrastructure-health.adapter';
import { PrismaService } from '../../../../platform/persistence/prisma/prisma.service';

describe('AI-11.6.6 — Docker, PostgreSQL, and Vector Database Health Monitoring', () => {
  it('1 & 2. distinguishes Docker service healthy vs container running but unhealthy and records metrics', async () => {
    const transport: DockerApiTransport = {
      isSocketAvailable: () => true,
      isRunningInContainer: () => true,
      requestJson: jest.fn(async (path: string) => {
        if (path === '/containers/json?all=1') {
          return [
            {
              Id: 'c-api',
              Names: ['/kinergy-prod-api'],
              State: 'running',
              Status: 'Up 2 hours (healthy)',
              Labels: { 'com.docker.compose.service': 'api' },
            },
            {
              Id: 'c-ollama',
              Names: ['/kinergy-prod-ollama'],
              State: 'running',
              Status: 'Up 5 minutes (unhealthy)',
              Labels: { 'com.docker.compose.service': 'ollama' },
            },
          ];
        }
        if (path === '/containers/c-api/json') {
          return {
            RestartCount: 0,
            State: { Status: 'running', Running: true, Health: { Status: 'healthy' } },
          };
        }
        if (path === '/containers/c-ollama/json') {
          return {
            RestartCount: 2,
            State: { Status: 'running', Running: true, Health: { Status: 'unhealthy' } },
          };
        }
        if (path.endsWith('/stats?stream=false')) {
          return {
            cpu_stats: {
              cpu_usage: { total_usage: 200_000_000 },
              system_cpu_usage: 2_000_000_000,
              online_cpus: 4,
            },
            precpu_stats: {
              cpu_usage: { total_usage: 100_000_000 },
              system_cpu_usage: 1_000_000_000,
            },
            memory_stats: {
              usage: 512 * 1024 * 1024,
              limit: 2048 * 1024 * 1024,
              stats: { inactive_file: 12 * 1024 * 1024 },
            },
          };
        }
        throw new Error(`Unexpected path: ${path}`);
      }) as unknown as DockerApiTransport['requestJson'],
    };

    const adapter = new DockerHealthAdapter(transport, { cacheTtlMs: 10_000 });
    const snapshot = await adapter.inspectDockerServices();

    expect(snapshot.status).toBe('AVAILABLE');
    expect(snapshot.daemonAvailable).toBe(true);
    expect(snapshot.services).toHaveLength(2);

    const apiSvc = snapshot.services.find((s) => s.service === 'api');
    const ollamaSvc = snapshot.services.find((s) => s.service === 'ollama');
    expect(apiSvc?.runningState).toBe('RUNNING');
    expect(apiSvc?.healthState).toBe('HEALTHY');
    expect(apiSvc?.cpuPercent).toBe(40);
    expect(apiSvc?.memoryUsedBytes).toBe(500 * 1024 * 1024);

    expect(ollamaSvc?.runningState).toBe('RUNNING');
    expect(ollamaSvc?.healthState).toBe('UNHEALTHY');
    expect(ollamaSvc?.restartCount).toBe(2);

    const metrics = new AiMetricsService();
    metrics.recordDockerInfrastructureHealth(snapshot);
    const series = metrics.getMetricSnapshot(AI_METRIC_NAMES.DOCKER_SERVICE_HEALTHY)?.scalarSeries;
    expect(series).toEqual(
      expect.arrayContaining([
        { labels: { service: 'api' }, value: 1 },
        { labels: { service: 'ollama' }, value: 0 },
      ]),
    );
  });

  it('3. handles Docker API unavailable gracefully', async () => {
    const transport: DockerApiTransport = {
      isSocketAvailable: () => true,
      isRunningInContainer: () => false,
      requestJson: jest
        .fn()
        .mockRejectedValue(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })),
    };

    const adapter = new DockerHealthAdapter(transport);
    const snapshot = await adapter.inspectDockerServices();

    expect(snapshot.status).toBe('UNAVAILABLE');
    expect(snapshot.daemonAvailable).toBe(false);
    expect(snapshot.reason).toBe('DOCKER_API_UNAVAILABLE');
    expect(snapshot.services).toEqual([]);
  });

  it('12. reports Docker telemetry UNSUPPORTED when socket is unmounted without failing startup', async () => {
    const transport: DockerApiTransport = {
      isSocketAvailable: () => false,
      isRunningInContainer: () => true,
      requestJson: jest.fn(),
    };

    const adapter = new DockerHealthAdapter(transport);
    const snapshot = await adapter.inspectDockerServices();

    expect(snapshot.status).toBe('UNSUPPORTED');
    expect(snapshot.daemonAvailable).toBeNull();
    expect(snapshot.selfContainerScoped).toBe(true);
    expect(snapshot.reason).toBe('DOCKER_SOCKET_UNMOUNTED');
    expect(transport.requestJson).not.toHaveBeenCalled();
  });

  it('4 & 11. verifies PostgreSQL reachable and pgvector capability healthy and records metrics', async () => {
    const prismaMock = {
      $queryRawUnsafe: jest.fn(async (sql: string) => {
        if (sql === 'SELECT 1 AS ok') return [{ ok: 1 }];
        if (sql.includes('pg_stat_activity')) {
          return [
            { state: 'active', cnt: 3 },
            { state: 'idle', cnt: 7 },
          ];
        }
        if (sql.includes('max_connections')) return [{ max_connections: 100 }];
        if (sql.includes('pg_database_size')) return [{ size_bytes: 52_428_800 }];
        if (sql.includes('pg_extension')) return [{ extversion: '0.7.0' }];
        if (sql.includes('pg_attribute')) return [{ column_type: 'vector(1024)' }];
        if (sql.includes('<=>')) return [{ distance: 0 }];
        throw new Error(`Unexpected SQL: ${sql}`);
      }),
    } as unknown as PrismaService;

    const adapter = new PostgresInfrastructureHealthAdapter(prismaMock);
    const snapshot = await adapter.checkDatabaseInfrastructure();

    expect(snapshot.postgres.status).toBe('AVAILABLE');
    expect(snapshot.postgres.reachable).toBe(true);
    expect(snapshot.postgres.activeConnections).toBe(3);
    expect(snapshot.postgres.idleConnections).toBe(7);
    expect(snapshot.postgres.maxConnections).toBe(100);
    expect(snapshot.postgres.databaseSizeBytes).toBe(52_428_800);
    expect(snapshot.postgres.poolExhausted).toBe(false);

    expect(snapshot.pgvector.status).toBe('AVAILABLE');
    expect(snapshot.pgvector.extensionInstalled).toBe(true);
    expect(snapshot.pgvector.extensionVersion).toBe('0.7.0');
    expect(snapshot.pgvector.schemaCompatible).toBe(true);
    expect(snapshot.pgvector.vectorQueryHealthy).toBe(true);

    const metrics = new AiMetricsService();
    metrics.recordDatabaseInfrastructureHealth(snapshot);
    expect(metrics.getMetricSnapshot(AI_METRIC_NAMES.DB_CONNECTIVITY)?.scalarSeries[0]?.value).toBe(
      1,
    );
    expect(
      metrics.getMetricSnapshot(AI_METRIC_NAMES.PGVECTOR_AVAILABLE)?.scalarSeries[0]?.value,
    ).toBe(1);
    expect(metrics.getMetricSnapshot(AI_METRIC_NAMES.DB_SIZE_BYTES)?.scalarSeries[0]?.value).toBe(
      52_428_800,
    );
  });

  it('5 & 6. classifies PostgreSQL unavailable (ECONNREFUSED) and connection timeout (ETIMEDOUT)', async () => {
    const refusedPrisma = {
      $queryRawUnsafe: jest
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' }),
        ),
    } as unknown as PrismaService;

    const refusedAdapter = new PostgresInfrastructureHealthAdapter(refusedPrisma);
    const refused = await refusedAdapter.checkDatabaseInfrastructure();
    expect(refused.postgres.reachable).toBe(false);
    expect(refused.postgres.failureCategory).toBe('CONNECTION_REFUSED');
    expect(refused.pgvector.failureCategory).toBe('DATABASE_UNAVAILABLE');

    const timeoutPrisma = {
      $queryRawUnsafe: jest
        .fn()
        .mockRejectedValue(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })),
    } as unknown as PrismaService;

    const timeoutAdapter = new PostgresInfrastructureHealthAdapter(timeoutPrisma);
    const timedOut = await timeoutAdapter.checkDatabaseInfrastructure();
    expect(timedOut.postgres.reachable).toBe(false);
    expect(timedOut.postgres.failureCategory).toBe('CONNECTION_TIMEOUT');
  });

  it('7. detects connection pool exhaustion via P2024 or active >= max_connections', async () => {
    const p2024Prisma = {
      $queryRawUnsafe: jest.fn().mockRejectedValue(
        Object.assign(new Error('Timed out fetching a new connection from the connection pool'), {
          code: 'P2024',
        }),
      ),
    } as unknown as PrismaService;

    const p2024Adapter = new PostgresInfrastructureHealthAdapter(p2024Prisma);
    const p2024 = await p2024Adapter.checkDatabaseInfrastructure();
    expect(p2024.postgres.poolExhausted).toBe(true);
    expect(p2024.postgres.failureCategory).toBe('POOL_EXHAUSTION');

    const saturatedPrisma = {
      $queryRawUnsafe: jest.fn(async (sql: string) => {
        if (sql === 'SELECT 1 AS ok') return [{ ok: 1 }];
        if (sql.includes('pg_stat_activity')) return [{ state: 'active', cnt: 20 }];
        if (sql.includes('max_connections')) return [{ max_connections: 20 }];
        if (sql.includes('pg_database_size')) return [{ size_bytes: 1024 }];
        if (sql.includes('pg_extension')) return [{ extversion: '0.7.0' }];
        if (sql.includes('pg_attribute')) return [{ column_type: 'vector(1024)' }];
        if (sql.includes('<=>')) return [{ distance: 0 }];
        return [];
      }),
    } as unknown as PrismaService;

    const saturatedAdapter = new PostgresInfrastructureHealthAdapter(saturatedPrisma);
    const saturated = await saturatedAdapter.checkDatabaseInfrastructure();
    expect(saturated.postgres.poolExhausted).toBe(true);
    expect(saturated.postgres.status).toBe('UNAVAILABLE');
    expect(saturated.postgres.failureCategory).toBe('POOL_EXHAUSTION');
  });

  it('8. detects PostgreSQL available while pgvector extension is missing', async () => {
    const prismaMock = {
      $queryRawUnsafe: jest.fn(async (sql: string) => {
        if (sql === 'SELECT 1 AS ok') return [{ ok: 1 }];
        if (sql.includes('pg_stat_activity')) return [{ state: 'active', cnt: 1 }];
        if (sql.includes('max_connections')) return [{ max_connections: 100 }];
        if (sql.includes('pg_database_size')) return [{ size_bytes: 1024 }];
        if (sql.includes('pg_extension')) return [];
        return [];
      }),
    } as unknown as PrismaService;

    const adapter = new PostgresInfrastructureHealthAdapter(prismaMock);
    const snapshot = await adapter.checkDatabaseInfrastructure();

    expect(snapshot.postgres.reachable).toBe(true);
    expect(snapshot.postgres.status).toBe('AVAILABLE');
    expect(snapshot.pgvector.status).toBe('UNAVAILABLE');
    expect(snapshot.pgvector.extensionInstalled).toBe(false);
    expect(snapshot.pgvector.failureCategory).toBe('VECTOR_EXTENSION_MISSING');
  });

  it('9. detects pgvector schema dimension mismatch without scanning document_embeddings', async () => {
    const prismaMock = {
      $queryRawUnsafe: jest.fn(async (sql: string) => {
        if (sql === 'SELECT 1 AS ok') return [{ ok: 1 }];
        if (sql.includes('pg_stat_activity')) return [{ state: 'active', cnt: 1 }];
        if (sql.includes('max_connections')) return [{ max_connections: 100 }];
        if (sql.includes('pg_database_size')) return [{ size_bytes: 1024 }];
        if (sql.includes('pg_extension')) return [{ extversion: '0.7.0' }];
        if (sql.includes('pg_attribute')) return [{ column_type: 'vector(768)' }];
        return [];
      }),
    } as unknown as PrismaService;

    const adapter = new PostgresInfrastructureHealthAdapter(prismaMock);
    const snapshot = await adapter.checkDatabaseInfrastructure();

    expect(snapshot.pgvector.extensionInstalled).toBe(true);
    expect(snapshot.pgvector.schemaCompatible).toBe(false);
    expect(snapshot.pgvector.status).toBe('UNAVAILABLE');
    expect(snapshot.pgvector.failureCategory).toBe('VECTOR_SCHEMA_MISMATCH');
  });

  it('10. classifies vector operation failure when extension and schema exist but probe fails', async () => {
    const prismaMock = {
      $queryRawUnsafe: jest.fn(async (sql: string) => {
        if (sql === 'SELECT 1 AS ok') return [{ ok: 1 }];
        if (sql.includes('pg_stat_activity')) return [{ state: 'active', cnt: 1 }];
        if (sql.includes('max_connections')) return [{ max_connections: 100 }];
        if (sql.includes('pg_database_size')) return [{ size_bytes: 1024 }];
        if (sql.includes('pg_extension')) return [{ extversion: '0.7.0' }];
        if (sql.includes('pg_attribute')) return [{ column_type: 'vector(1024)' }];
        if (sql.includes('<=>')) throw new Error('operator does not exist: vector <=> vector');
        return [];
      }),
    } as unknown as PrismaService;

    const adapter = new PostgresInfrastructureHealthAdapter(prismaMock);
    const snapshot = await adapter.checkDatabaseInfrastructure();

    expect(snapshot.pgvector.extensionInstalled).toBe(true);
    expect(snapshot.pgvector.schemaCompatible).toBe(true);
    expect(snapshot.pgvector.vectorQueryHealthy).toBe(false);
    expect(snapshot.pgvector.failureCategory).toBe('VECTOR_OPERATION_FAILURE');
  });

  it('13 & 14. enforces bounded health-check timeout and prevents concurrent/failing checks from exhausting DB pool', async () => {
    const hangingPrisma = {
      $queryRawUnsafe: jest.fn(() => new Promise(() => {})),
    } as unknown as PrismaService;

    const adapter = new PostgresInfrastructureHealthAdapter(hangingPrisma, {
      timeoutMs: 30,
      cacheTtlMs: 5_000,
    });

    // Fire 5 concurrent checks; single-flight deduplication must issue only 1 DB query
    const results = await Promise.all([
      adapter.checkDatabaseInfrastructure(),
      adapter.checkDatabaseInfrastructure(),
      adapter.checkDatabaseInfrastructure(),
      adapter.checkDatabaseInfrastructure(),
      adapter.checkDatabaseInfrastructure(),
    ]);

    expect((hangingPrisma.$queryRawUnsafe as jest.Mock).mock.calls).toHaveLength(1);
    for (const res of results) {
      expect(res.postgres.reachable).toBe(false);
      expect(res.postgres.failureCategory).toBe('QUERY_TIMEOUT');
    }

    // Subsequent check within cacheTtlMs uses cache instead of hitting DB again
    const cached = await adapter.checkDatabaseInfrastructure();
    expect(cached.cached).toBe(true);
    expect((hangingPrisma.$queryRawUnsafe as jest.Mock).mock.calls).toHaveLength(1);
  });
});
