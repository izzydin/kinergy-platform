import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import { RAGTurnExecutionCommand, RAGTurnExecutionResult } from '@kinergy-platform/core';
import { AppModule } from '../../../app.module';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import {
  PERMISSIONS,
  SYSTEM_ROLE_PERMISSIONS,
} from '../../../platform/identity/authorization/permissions';
import { RAGTurnPipelineAdapter } from '../../adapters/rag/rag-turn-pipeline.adapter';

const describeLive = process.env['RUN_OLLAMA_LIVE_TESTS'] === 'true' ? describe : describe.skip;

describeLive(
  'R3.3 — End-to-End Scheduling Backend Smoke Tests (Real Postgres + Real Ollama)',
  () => {
    let app: INestApplication;
    let prisma: PrismaService;
    let pipeline: RAGTurnPipelineAdapter;

    const tenantId = 'tenant-kinergy-main';
    const actorUserId = 'usr-demo-reception-001';
    const joanClientId = 'ef5c974b-841b-4721-8a16-4487772a0aa9';
    const therapistId = 'usr-demo-therapist-001';

    const createdConversationIds: string[] = [];
    const createdAppointmentIds: string[] = [];
    const createdOperationIds: string[] = [];

    const prevEnv = {
      AI_ENABLED: process.env['AI_ENABLED'],
      AI_LLM_PROVIDER: process.env['AI_LLM_PROVIDER'],
      AI_EMBEDDING_PROVIDER: process.env['AI_EMBEDDING_PROVIDER'],
      AI_LANGGRAPH_ENABLED: process.env['AI_LANGGRAPH_ENABLED'],
      LANGGRAPH_CHECKPOINTER_PROVIDER: process.env['LANGGRAPH_CHECKPOINTER_PROVIDER'],
    };

    function getInteraction(result: RAGTurnExecutionResult):
      | {
          kind?: string;
          status?: string;
          operationId?: string;
          proposalHash?: string;
          appointmentId?: string;
          slots?: Array<{
            slotId: string;
            startTimeIso: string;
            endTimeIso: string;
            roomId: string;
          }>;
          candidateOptions?: Array<{ id?: string; label?: string }>;
          candidates?: Array<{ id?: string; label?: string }>;
        }
      | undefined {
      return result.metadata['schedulingInteraction'] as
        | {
            kind?: string;
            status?: string;
            operationId?: string;
            proposalHash?: string;
            appointmentId?: string;
            slots?: Array<{
              slotId: string;
              startTimeIso: string;
              endTimeIso: string;
              roomId: string;
            }>;
            candidateOptions?: Array<{ id?: string; label?: string }>;
            candidates?: Array<{ id?: string; label?: string }>;
          }
        | undefined;
    }

    async function createSmokeConversation(label: string): Promise<string> {
      const id = `conv-r33-${randomUUID()}`;
      await prisma.aiConversation.create({
        data: {
          id,
          tenantId,
          userId: actorUserId,
          title: `[R3-SMOKE] ${label}`,
        },
      });
      createdConversationIds.push(id);
      return id;
    }

    function makeCommand(
      convId: string,
      userPrompt: string,
      metadata?: Record<string, unknown>,
    ): RAGTurnExecutionCommand {
      const permissions = [...(SYSTEM_ROLE_PERMISSIONS.Receptionist ?? []), PERMISSIONS.USERS.READ];
      return {
        tenantId,
        conversationId: convId,
        turnId: `turn-${randomUUID()}`,
        attemptId: `att-${randomUUID()}`,
        attemptNumber: 1,
        userMessageId: `msg-${randomUUID()}`,
        userPrompt,
        userMessageMetadata: metadata,
        correlationId: `corr-r33-${randomUUID()}`,
        canonicalHistory: [],
        actorContext: {
          userId: actorUserId,
          roles: ['Receptionist'],
          permissions,
        },
      };
    }

    beforeAll(async () => {
      process.env['AI_ENABLED'] = 'true';
      process.env['AI_LLM_PROVIDER'] = 'ollama';
      process.env['AI_EMBEDDING_PROVIDER'] = 'ollama';
      process.env['AI_LANGGRAPH_ENABLED'] = 'true';
      process.env['LANGGRAPH_CHECKPOINTER_PROVIDER'] = 'postgres';

      const moduleRef = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();

      app = moduleRef.createNestApplication();
      await app.init();

      prisma = app.get(PrismaService);
      pipeline = app.get(RAGTurnPipelineAdapter);
    }, 60000);

    afterAll(async () => {
      // Restore env
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }

      if (prisma) {
        if (createdAppointmentIds.length > 0) {
          await prisma.appointmentNote.deleteMany({
            where: { appointmentId: { in: createdAppointmentIds } },
          });
          await prisma.appointment.deleteMany({
            where: { id: { in: createdAppointmentIds } },
          });
        }
        if (createdOperationIds.length > 0) {
          await prisma.aiSchedulingBookingOperation.deleteMany({
            where: { operationId: { in: createdOperationIds } },
          });
        }
        if (createdConversationIds.length > 0) {
          await prisma.aiLanggraphCheckpointWrite.deleteMany({
            where: { tenantId, threadId: { in: createdConversationIds } },
          });
          await prisma.aiLanggraphCheckpoint.deleteMany({
            where: { tenantId, threadId: { in: createdConversationIds } },
          });
          await prisma.aiSchedulingBookingOperation.deleteMany({
            where: { tenantId, conversationId: { in: createdConversationIds } },
          });
          await prisma.aiConversation.deleteMany({
            where: { id: { in: createdConversationIds } },
          });
        }
      }

      if (app) {
        await app.close();
      }
    }, 30000);

    it('validates real NL availability discovery against Postgres & Ollama qwen3:4b', async () => {
      const convId = await createSmokeConversation('availability');
      const cmd = makeCommand(
        convId,
        'Quiero saber qué horarios hay disponibles para Joan Peterson con Therapist Demo el 2026-12-28 para una sesión de kinesiología.',
      );
      const res = await pipeline.executeTurn(cmd);

      if (res.outcome !== 'SUCCESS') {
        console.warn(
          'R33_AVAIL_ERR',
          res.errorCode,
          res.errorMessage,
          JSON.stringify(res.metadata),
        );
      }
      expect(res.outcome).toBe('SUCCESS');
      const interaction = getInteraction(res);
      expect(interaction?.kind).toBe('AVAILABILITY_SLOTS');
      expect((interaction?.slots ?? []).length).toBeGreaterThan(0);

      const cpCount = await prisma.aiLanggraphCheckpoint.count({
        where: { tenantId, threadId: convId },
      });
      expect(cpCount).toBeGreaterThanOrEqual(1);
    }, 45000);

    it('executes complete NL booking, rescheduling, and cancellation lifecycle against real Postgres & Ollama', async () => {
      // 1. Booking
      const bookConv = await createSmokeConversation('booking');
      const b1 = await pipeline.executeTurn(
        makeCommand(
          bookConv,
          'Quiero agendar una cita para Joan Peterson con Therapist Demo el 2026-12-28 a las 10:00 para kinesiología.',
        ),
      );
      expect(b1.outcome).toBe('SUCCESS');
      const b1Int = getInteraction(b1);
      expect(b1Int?.kind).toBe('PROPOSAL_CONFIRMATION');
      if (b1Int?.operationId) createdOperationIds.push(b1Int.operationId);

      const b2 = await pipeline.executeTurn(makeCommand(bookConv, 'Sí, confirmo la reserva.'));
      expect(b2.outcome).toBe('SUCCESS');
      const b2Int = getInteraction(b2);
      expect(b2Int?.kind).toBe('OPERATION_RESULT');
      const apptId = b2Int?.appointmentId;
      expect(apptId).toBeDefined();
      createdAppointmentIds.push(apptId!);

      const persistedBooked = await prisma.appointment.findUnique({ where: { id: apptId! } });
      expect(persistedBooked).not.toBeNull();
      expect(persistedBooked?.clientId).toBe(joanClientId);
      expect(persistedBooked?.therapistId).toBe(therapistId);
      expect(persistedBooked?.status).toBe('SCHEDULED');

      // 2. Rescheduling
      const resConv = await createSmokeConversation('reschedule');
      const r1 = await pipeline.executeTurn(
        makeCommand(
          resConv,
          'Quiero mover la cita de Joan Peterson con Therapist Demo al 2026-12-29 a las 11:00.',
        ),
      );
      expect(r1.outcome).toBe('SUCCESS');
      const r1Int = getInteraction(r1);
      expect(r1Int?.kind).toBe('PROPOSAL_CONFIRMATION');
      if (r1Int?.operationId) createdOperationIds.push(r1Int.operationId);

      // Original appointment must remain on 2026-12-28 before confirmation
      const beforeConfirm = await prisma.appointment.findUnique({ where: { id: apptId! } });
      expect(beforeConfirm?.startTime.toISOString().slice(0, 10)).toBe('2026-12-28');

      const r2 = await pipeline.executeTurn(makeCommand(resConv, 'Sí, confirmo el cambio.'));
      expect(r2.outcome).toBe('SUCCESS');
      expect(getInteraction(r2)?.kind).toBe('OPERATION_RESULT');

      const afterResched = await prisma.appointment.findUnique({ where: { id: apptId! } });
      expect(afterResched?.startTime.toISOString().slice(0, 10)).toBe('2026-12-29');

      // 3. Cancellation (Turn 1 asks for reason or prepares proposal; Turn 2 supplies reason if needed)
      const canConv = await createSmokeConversation('cancel');
      let canTurn = await pipeline.executeTurn(
        makeCommand(canConv, 'Cancela la cita de Joan Peterson con Therapist Demo del 2026-12-29.'),
      );
      expect(canTurn.outcome).toBe('SUCCESS');
      if (getInteraction(canTurn)?.kind === 'SCHEDULING_CLARIFICATION') {
        canTurn = await pipeline.executeTurn(
          makeCommand(canConv, 'El paciente reprograma su sesión.'),
        );
        expect(canTurn.outcome).toBe('SUCCESS');
      }
      const c1Int = getInteraction(canTurn);
      expect(c1Int?.kind).toBe('PROPOSAL_CONFIRMATION');
      if (c1Int?.operationId) createdOperationIds.push(c1Int.operationId);

      const c2 = await pipeline.executeTurn(makeCommand(canConv, 'Sí, confirmo la cancelación.'));
      expect(c2.outcome).toBe('SUCCESS');
      expect(getInteraction(c2)?.kind).toBe('OPERATION_RESULT');

      const afterCancel = await prisma.appointment.findUnique({ where: { id: apptId! } });
      expect(afterCancel?.status).toBe('CANCELLED');
    }, 120000);

    it('validates structured actions (SELECT_CANDIDATE, REJECT_OPERATION) with real disambiguation', async () => {
      const convId = await createSmokeConversation('structured-actions');
      const t1 = await pipeline.executeTurn(
        makeCommand(
          convId,
          'Quiero agendar una cita para Jack con Therapist Demo el 2026-12-30 a las 10:00 para kinesiología.',
        ),
      );
      expect(t1.outcome).toBe('SUCCESS');
      const int1 = getInteraction(t1);
      expect(int1?.kind).toBe('IDENTITY_DISAMBIGUATION');
      expect((int1?.candidates ?? []).length).toBeGreaterThanOrEqual(2);
      const selectedId = int1?.candidates?.[0]?.id;
      expect(selectedId).toBeDefined();

      const t2 = await pipeline.executeTurn(
        makeCommand(convId, 'Selecciono el primero', {
          schedulingAction: {
            actionType: 'SELECT_CANDIDATE',
            entityRole: 'CLIENT',
            candidateId: selectedId,
          },
        }),
      );
      expect(t2.outcome).toBe('SUCCESS');
      const int2 = getInteraction(t2);
      expect(int2?.kind).toBe('PROPOSAL_CONFIRMATION');
      expect(int2?.operationId).toBeDefined();
      expect(int2?.proposalHash).toBeDefined();
      if (int2?.operationId) createdOperationIds.push(int2.operationId);

      const t3 = await pipeline.executeTurn(
        makeCommand(convId, 'Rechazo la operación', {
          schedulingAction: {
            actionType: 'REJECT_OPERATION',
            operationId: int2!.operationId,
            proposalHash: int2!.proposalHash,
          },
        }),
      );
      expect(t3.outcome).toBe('SUCCESS');

      const t3Int = getInteraction(t3);
      expect(t3Int?.status).toBe('REJECTED');
      const createdForDec30 = await prisma.appointment.count({
        where: {
          clientId: selectedId!,
          startTime: {
            gte: new Date('2026-12-30T00:00:00.000Z'),
            lt: new Date('2026-12-31T00:00:00.000Z'),
          },
        },
      });
      expect(createdForDec30).toBe(0);
    }, 60000);

    it('preserves ordinary RAG retrieval & generation against real Ollama + pgvector', async () => {
      const convId = await createSmokeConversation('rag-regression');
      const queries = [
        '¿Qué es una contractura muscular?',
        '¿Qué ejercicios ayudan con la movilidad de la espalda?',
        'Explícame la diferencia entre movilidad y flexibilidad.',
      ];

      for (const q of queries) {
        const res = await pipeline.executeTurn(makeCommand(convId, q));
        if (res.outcome === 'FAILED') {
          console.warn('R33_RAG_FAIL', q, res.errorCode, res.errorMessage);
        }
        expect(['SUCCESS', 'ABSTAINED']).toContain(res.outcome);
        expect(getInteraction(res)).toBeUndefined();
        expect(res.content.trim().length).toBeGreaterThan(0);
      }
    }, 90000);
  },
);
