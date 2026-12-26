import { ForbiddenException, INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import {
  RecurrenceCommandIdempotencyStatus,
  RecurrenceCommandOperationType,
  RecurrenceFrequency,
  Room,
  RoomId,
  TestClock,
  TherapistSchedule,
  WorkingHours,
} from '@kinergy-platform/core';
import { PrismaRoomRepository } from '@kinergy-platform/core/server';
import { GlobalSanitizationValidationPipe } from '../../common/pipes';
import { CorrelationContextMiddleware } from '../../platform/audit/correlation-context';
import { AuthorizationGuard } from '../../platform/identity/authorization/authorization.guard';
import { AuthenticatedUserContext } from '../../platform/identity/context/authenticated-user-context';
import { AuthenticationGuard } from '../../platform/identity/guards/authentication.guard';
import { PrismaService } from '../../platform/persistence/prisma/prisma.service';
import { RECURRENCE_API_CONFIG, SCHEDULING_CLOCK_TOKEN } from '../controllers';
import { SchedulingModule, THERAPIST_SCHEDULE_REPOSITORY_TOKEN } from '../scheduling.module';

const RUN_LIVE_IDEMPOTENCY = process.env.RUN_PG_RECURRENCE_IDEMPOTENCY_TESTS === 'true';
const describeLivePg = RUN_LIVE_IDEMPOTENCY ? describe : describe.skip;

const EXPECTED_DB_NAME = 'kinergy_tx_verify';
const ALLOWED_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost']);
const EXPECTED_PORT = '5433';

const TENANT_A = 'tenant-idem-pg-a';
const TENANT_B = 'tenant-idem-pg-b';
const CLIENT_PREFIX = 'idem_pg_client_';

function assertSafeDisposableDatabaseUrl(rawUrl: string | undefined): void {
  if (!rawUrl || !rawUrl.trim()) {
    throw new Error('DATABASE_URL must be set for live PostgreSQL idempotency tests.');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('DATABASE_URL is not a valid URL.');
  }

  const dbName = parsed.pathname.replace(/^\//, '');
  const lowerUrl = rawUrl.toLowerCase();
  if (
    lowerUrl.includes('kinergy_dev') ||
    lowerUrl.includes('staging') ||
    lowerUrl.includes('prod') ||
    dbName !== EXPECTED_DB_NAME
  ) {
    throw new Error(
      `Refusing to run live PostgreSQL idempotency suite against non-disposable database '${dbName}' (host '${parsed.hostname}'). Expected '${EXPECTED_DB_NAME}'.`,
    );
  }

  if (!ALLOWED_LOCAL_HOSTS.has(parsed.hostname) || parsed.port !== EXPECTED_PORT) {
    throw new Error(
      `Refusing to run live PostgreSQL idempotency suite against '${parsed.hostname}:${parsed.port}'. Expected local PostgreSQL on port ${EXPECTED_PORT}.`,
    );
  }
}

describeLivePg(
  'PRO-05B.4.7.5.3 RecurringAppointments HTTP-to-PostgreSQL Idempotency Integration',
  () => {
    let app: INestApplication | undefined;
    let prisma: PrismaService | undefined;
    let dbVerified = false;

    const clock = new TestClock(new Date('2026-08-01T08:00:00.000Z'));

    let authState: {
      authenticated: boolean;
      authorized: boolean;
      user: AuthenticatedUserContext;
    };

    function makeUser(tenantId: string, userId: string): AuthenticatedUserContext {
      return new AuthenticatedUserContext({
        userId,
        email: `${userId}@kinergy.test`,
        status: 'ACTIVE',
        roles: ['ADMIN'],
        permissions: ['appointments.create', 'appointments.update', 'appointments.delete'],
        tenantId,
      });
    }

    async function cleanupSyntheticData(): Promise<void> {
      if (!prisma || !dbVerified) {
        return;
      }

      // Delete in FK-safe order: appointments -> recurrence_series -> recurrence_command_idempotency
      await prisma.appointment.deleteMany({
        where: {
          OR: [
            { tenantId: { in: [TENANT_A, TENANT_B] } },
            { clientId: { startsWith: CLIENT_PREFIX } },
          ],
        },
      });

      await prisma.recurrenceSeries.deleteMany({
        where: {
          OR: [
            { tenantId: { in: [TENANT_A, TENANT_B] } },
            { clientId: { startsWith: CLIENT_PREFIX } },
          ],
        },
      });

      await prisma.recurrenceCommandIdempotency.deleteMany({
        where: { tenantId: { in: [TENANT_A, TENANT_B] } },
      });
    }

    beforeAll(async () => {
      assertSafeDisposableDatabaseUrl(process.env.DATABASE_URL);

      authState = {
        authenticated: true,
        authorized: true,
        user: makeUser(TENANT_A, 'actor-idem-pg-a'),
      };

      const moduleRef: TestingModule = await Test.createTestingModule({
        imports: [SchedulingModule],
      })
        .overrideProvider(RECURRENCE_API_CONFIG)
        .useValue({ enabled: true })
        .overrideProvider(SCHEDULING_CLOCK_TOKEN)
        .useValue(clock)
        .overrideProvider(PrismaRoomRepository)
        .useValue({
          findById: async (id: RoomId | string) =>
            Room.create({
              id: RoomId.create(typeof id === 'string' ? id : id.getValue()),
              name: 'Idempotency Verify Room',
              capacity: 2,
            }),
          findAvailableRooms: async () => [],
          findAll: async () => [],
          save: async () => undefined,
        })
        .overrideProvider(THERAPIST_SCHEDULE_REPOSITORY_TOKEN)
        .useValue({
          findByTherapistId: async (therapistId: string) =>
            TherapistSchedule.create({
              therapistId,
              workingHours: [0, 1, 2, 3, 4, 5, 6].map((d) => WorkingHours.create(d, 0, 1440)),
              timezone: 'UTC',
            }),
          save: async () => undefined,
        })
        .overrideGuard(AuthenticationGuard)
        .useValue({
          canActivate: (context: {
            switchToHttp: () => { getRequest: () => { user?: AuthenticatedUserContext } };
          }) => {
            if (!authState.authenticated) {
              throw new UnauthorizedException('Authentication required');
            }
            context.switchToHttp().getRequest().user = authState.user;
            return true;
          },
        })
        .overrideGuard(AuthorizationGuard)
        .useValue({
          canActivate: () => {
            if (!authState.authorized) {
              throw new ForbiddenException('Insufficient permissions');
            }
            return true;
          },
        })
        .compile();

      const prismaClient = moduleRef.get(PrismaService);
      prisma = prismaClient;

      const rows = await prismaClient.$queryRaw<Array<{ db: string }>>`
        SELECT current_database() AS db
      `;
      if (rows[0]?.db !== EXPECTED_DB_NAME) {
        throw new Error(
          `Connected database '${rows[0]?.db}' does not match required '${EXPECTED_DB_NAME}'.`,
        );
      }
      dbVerified = true;

      app = moduleRef.createNestApplication();
      const correlationMiddleware = new CorrelationContextMiddleware();
      app.use((req: Request, res: Response, next: NextFunction) =>
        correlationMiddleware.use(req, res, next),
      );
      app.useGlobalPipes(new GlobalSanitizationValidationPipe());
      await app.init();

      await cleanupSyntheticData();
    });

    afterAll(async () => {
      try {
        await cleanupSyntheticData();
        if (prisma && dbVerified) {
          const remainingIdem = await prisma.recurrenceCommandIdempotency.count({
            where: { tenantId: { in: [TENANT_A, TENANT_B] } },
          });
          const remainingSeries = await prisma.recurrenceSeries.count({
            where: { tenantId: { in: [TENANT_A, TENANT_B] } },
          });
          expect(remainingIdem).toBe(0);
          expect(remainingSeries).toBe(0);
        }
      } finally {
        if (app) {
          await app.close();
        }
        if (prisma) {
          await prisma.$disconnect();
        }
      }
    });

    beforeEach(async () => {
      authState.authenticated = true;
      authState.authorized = true;
      authState.user = makeUser(TENANT_A, 'actor-idem-pg-a');
      await cleanupSyntheticData();
    });

    function buildCreatePayload(clientSuffix: string, overrides?: Record<string, unknown>) {
      return {
        clientId: `${CLIENT_PREFIX}${clientSuffix}`,
        therapistId: `idem_pg_therapist_${clientSuffix}`,
        roomId: `idem_pg_room_${clientSuffix}`,
        serviceType: 'TREATMENT',
        frequency: RecurrenceFrequency.WEEKLY,
        startDate: '2026-08-03T10:00:00.000Z',
        maxOccurrences: 3,
        localStartTime: { hour: 10, minute: 0 },
        durationMinutes: 60,
        timezone: 'UTC',
        horizonDays: 21,
        ...overrides,
      };
    }

    it('4.1–4.3: persists COMPLETED record on first Create, replays identical request, and rejects key reuse with 409', async () => {
      const server = app!.getHttpServer();
      const key = 'pg-http-create-1';
      const payload = buildCreatePayload('41');

      // 4.1 First request
      const firstRes = await request(server)
        .post('/api/v1/scheduling/recurring-appointments')
        .set('Idempotency-Key', key)
        .send(payload)
        .expect(201);

      const idemRows = await prisma!.recurrenceCommandIdempotency.findMany({
        where: {
          tenantId: TENANT_A,
          operationType: RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
          idempotencyKey: key,
        },
      });
      expect(idemRows).toHaveLength(1);
      expect(idemRows[0]?.status).toBe(RecurrenceCommandIdempotencyStatus.COMPLETED);

      const seriesCount = await prisma!.recurrenceSeries.count({
        where: { tenantId: TENANT_A, clientId: payload.clientId },
      });
      expect(seriesCount).toBe(1);

      // 4.2 Replay identical request
      const replayRes = await request(server)
        .post('/api/v1/scheduling/recurring-appointments')
        .set('Idempotency-Key', key)
        .send(payload)
        .expect(201);

      expect(replayRes.body).toEqual(firstRes.body);
      expect(
        await prisma!.recurrenceSeries.count({
          where: { tenantId: TENANT_A, clientId: payload.clientId },
        }),
      ).toBe(1);
      expect(
        await prisma!.recurrenceCommandIdempotency.count({
          where: { tenantId: TENANT_A, idempotencyKey: key },
        }),
      ).toBe(1);

      // 4.3 Key reuse conflict with different fingerprint
      const conflictRes = await request(server)
        .post('/api/v1/scheduling/recurring-appointments')
        .set('Idempotency-Key', key)
        .send(buildCreatePayload('41', { durationMinutes: 45 }))
        .expect(409);

      expect(conflictRes.body.code).toBe('IDEMPOTENCY_KEY_REUSE_CONFLICT');
      const unchangedRow = await prisma!.recurrenceCommandIdempotency.findUnique({
        where: {
          uq_recurrence_cmd_idempotency_scope: {
            tenantId: TENANT_A,
            operationType: RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
            idempotencyKey: key,
          },
        },
      });
      expect(unchangedRow?.status).toBe(RecurrenceCommandIdempotencyStatus.COMPLETED);
      const storedResult = unchangedRow?.resultJson as {
        series?: { id?: string };
        initialGeneration?: { seriesId?: string; generatedCount?: number; conflictCount?: number };
      } | null;
      expect(storedResult?.series?.id).toBe(firstRes.body.series.id);
      expect(storedResult?.initialGeneration?.seriesId).toBe(
        firstRes.body.initialGeneration.seriesId,
      );
      expect(storedResult?.initialGeneration?.generatedCount).toBe(
        firstRes.body.initialGeneration.generatedCount,
      );
    });

    it('4.4: concurrent same-key Create requests execute only once and never create duplicate series or idempotency rows', async () => {
      const server = app!.getHttpServer();
      const key = 'pg-http-conc-create-1';
      const payload = buildCreatePayload('44');

      const [resA, resB] = await Promise.all([
        request(server)
          .post('/api/v1/scheduling/recurring-appointments')
          .set('Idempotency-Key', key)
          .send(payload),
        request(server)
          .post('/api/v1/scheduling/recurring-appointments')
          .set('Idempotency-Key', key)
          .send(payload),
      ]);

      const statuses = [resA.status, resB.status];
      expect(statuses).toContain(201);
      for (const s of statuses) {
        expect([201, 409]).toContain(s);
      }

      const seriesCount = await prisma!.recurrenceSeries.count({
        where: { tenantId: TENANT_A, clientId: payload.clientId },
      });
      expect(seriesCount).toBe(1);

      const idemCount = await prisma!.recurrenceCommandIdempotency.count({
        where: {
          tenantId: TENANT_A,
          operationType: RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
          idempotencyKey: key,
        },
      });
      expect(idemCount).toBe(1);
    });

    it('4.5: concurrent same-key EditFuture requests execute only once without duplicate replacement series', async () => {
      const server = app!.getHttpServer();
      const payload = buildCreatePayload('45');

      const createRes = await request(server)
        .post('/api/v1/scheduling/recurring-appointments')
        .set('Idempotency-Key', 'pg-http-seed-45')
        .send(payload)
        .expect(201);

      const seriesId = createRes.body.series.id as string;
      const efKey = 'pg-http-conc-ef-1';
      const efBody = {
        fromOccurrenceIndex: 1,
        fromDate: '2026-08-10T00:00:00.000Z',
        newLocalStartTime: { hour: 15, minute: 0 },
      };

      const [efResA, efResB] = await Promise.all([
        request(server)
          .post(`/api/v1/scheduling/recurring-appointments/${seriesId}/edit-future`)
          .set('Idempotency-Key', efKey)
          .send(efBody),
        request(server)
          .post(`/api/v1/scheduling/recurring-appointments/${seriesId}/edit-future`)
          .set('Idempotency-Key', efKey)
          .send(efBody),
      ]);

      const statuses = [efResA.status, efResB.status];
      expect(statuses).toContain(200);
      for (const s of statuses) {
        expect([200, 409]).toContain(s);
      }

      const seriesRows = await prisma!.recurrenceSeries.findMany({
        where: { tenantId: TENANT_A, clientId: payload.clientId },
      });
      expect(seriesRows).toHaveLength(2);

      const efIdemCount = await prisma!.recurrenceCommandIdempotency.count({
        where: {
          tenantId: TENANT_A,
          operationType: RecurrenceCommandOperationType.EDIT_FUTURE_OCCURRENCES,
          idempotencyKey: efKey,
        },
      });
      expect(efIdemCount).toBe(1);
    });

    it('4.6: isolates idempotency keys by tenantId and operationType in PostgreSQL', async () => {
      const server = app!.getHttpServer();
      const sharedKey = 'pg-http-shared-key';

      // Tenant A Create
      authState.user = makeUser(TENANT_A, 'actor-a');
      const createA = await request(server)
        .post('/api/v1/scheduling/recurring-appointments')
        .set('Idempotency-Key', sharedKey)
        .send(buildCreatePayload('46a'))
        .expect(201);

      // Tenant B Create with same key must not replay Tenant A
      authState.user = makeUser(TENANT_B, 'actor-b');
      const createB = await request(server)
        .post('/api/v1/scheduling/recurring-appointments')
        .set('Idempotency-Key', sharedKey)
        .send(buildCreatePayload('46b'))
        .expect(201);

      expect(createB.body.series.id).not.toBe(createA.body.series.id);

      // Tenant A EditFuture with same key as Tenant A Create succeeds without collision
      authState.user = makeUser(TENANT_A, 'actor-a');
      await request(server)
        .post(`/api/v1/scheduling/recurring-appointments/${createA.body.series.id}/edit-future`)
        .set('Idempotency-Key', sharedKey)
        .send({
          fromOccurrenceIndex: 1,
          fromDate: '2026-08-10T00:00:00.000Z',
          newLocalStartTime: { hour: 14, minute: 0 },
        })
        .expect(200);

      const totalRows = await prisma!.recurrenceCommandIdempotency.count({
        where: { idempotencyKey: sharedKey, tenantId: { in: [TENANT_A, TENANT_B] } },
      });
      expect(totalRows).toBe(3);

      // Direct PostgreSQL composite unique constraint enforcement check
      await expect(
        prisma!.recurrenceCommandIdempotency.create({
          data: {
            tenantId: TENANT_A,
            operationType: RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
            idempotencyKey: sharedKey,
            requestFingerprint: 'duplicate-scope-check',
            status: RecurrenceCommandIdempotencyStatus.IN_PROGRESS,
          },
        }),
      ).rejects.toThrow();
    });

    it('4.7: retries a pre-seeded FAILED idempotency record via retryFromFailed and transitions it to COMPLETED', async () => {
      const server = app!.getHttpServer();
      const key = 'pg-http-failed-retry';
      const payload = buildCreatePayload('47');

      // Compute the exact fingerprint by running the same payload under a temporary key first,
      // or test with a second key: we seed FAILED using the fingerprint from a dry reference row.
      // Note: Runtime failures roll back the transaction; FAILED rows only exist if recorded externally.
      const refRes = await request(server)
        .post('/api/v1/scheduling/recurring-appointments')
        .set('Idempotency-Key', 'pg-http-failed-ref')
        .send(payload)
        .expect(201);

      const refRow = await prisma!.recurrenceCommandIdempotency.findUniqueOrThrow({
        where: {
          uq_recurrence_cmd_idempotency_scope: {
            tenantId: TENANT_A,
            operationType: RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
            idempotencyKey: 'pg-http-failed-ref',
          },
        },
      });
      await cleanupSyntheticData();

      await prisma!.recurrenceCommandIdempotency.create({
        data: {
          tenantId: TENANT_A,
          operationType: RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
          idempotencyKey: key,
          requestFingerprint: refRow.requestFingerprint,
          status: RecurrenceCommandIdempotencyStatus.FAILED,
          errorCode: 'EXTERNAL_FAILURE',
          errorMessage: 'Synthetic pre-seeded failed state',
        },
      });

      const retryRes = await request(server)
        .post('/api/v1/scheduling/recurring-appointments')
        .set('Idempotency-Key', key)
        .send(payload)
        .expect(201);

      expect(retryRes.body.series.clientId).toBe(refRes.body.series.clientId);

      const updatedRow = await prisma!.recurrenceCommandIdempotency.findUnique({
        where: {
          uq_recurrence_cmd_idempotency_scope: {
            tenantId: TENANT_A,
            operationType: RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
            idempotencyKey: key,
          },
        },
      });
      expect(updatedRow?.status).toBe(RecurrenceCommandIdempotencyStatus.COMPLETED);
      expect(updatedRow?.errorCode).toBeNull();
      const updatedResult = updatedRow?.resultJson as {
        series?: { id?: string };
        initialGeneration?: { seriesId?: string; generatedCount?: number };
      } | null;
      expect(updatedResult?.series?.id).toBe(retryRes.body.series.id);
      expect(updatedResult?.initialGeneration?.seriesId).toBe(
        retryRes.body.initialGeneration.seriesId,
      );
      expect(updatedResult?.initialGeneration?.generatedCount).toBe(
        retryRes.body.initialGeneration.generatedCount,
      );
    });

    it('4.8: rejects a pre-seeded OUTCOME_UNKNOWN record with 409 IDEMPOTENCY_RECONCILIATION_REQUIRED without overwriting it', async () => {
      const server = app!.getHttpServer();
      const key = 'pg-http-unknown-1';
      const payload = buildCreatePayload('48');

      await request(server)
        .post('/api/v1/scheduling/recurring-appointments')
        .set('Idempotency-Key', 'pg-http-unknown-ref')
        .send(payload)
        .expect(201);

      const refRow = await prisma!.recurrenceCommandIdempotency.findUniqueOrThrow({
        where: {
          uq_recurrence_cmd_idempotency_scope: {
            tenantId: TENANT_A,
            operationType: RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
            idempotencyKey: 'pg-http-unknown-ref',
          },
        },
      });
      await cleanupSyntheticData();

      await prisma!.recurrenceCommandIdempotency.create({
        data: {
          tenantId: TENANT_A,
          operationType: RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
          idempotencyKey: key,
          requestFingerprint: refRow.requestFingerprint,
          status: RecurrenceCommandIdempotencyStatus.OUTCOME_UNKNOWN,
        },
      });

      const res = await request(server)
        .post('/api/v1/scheduling/recurring-appointments')
        .set('Idempotency-Key', key)
        .send(payload)
        .expect(409);

      expect(res.body.code).toBe('IDEMPOTENCY_RECONCILIATION_REQUIRED');

      const preservedRow = await prisma!.recurrenceCommandIdempotency.findUnique({
        where: {
          uq_recurrence_cmd_idempotency_scope: {
            tenantId: TENANT_A,
            operationType: RecurrenceCommandOperationType.CREATE_RECURRENCE_SERIES,
            idempotencyKey: key,
          },
        },
      });
      expect(preservedRow?.status).toBe(RecurrenceCommandIdempotencyStatus.OUTCOME_UNKNOWN);
      expect(preservedRow?.resultJson).toBeNull();
    });
  },
);
