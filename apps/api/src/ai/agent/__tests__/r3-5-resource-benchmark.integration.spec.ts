import { execSync } from 'child_process';
import * as os from 'os';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import { Annotation, Command, END, START, StateGraph, interrupt } from '@langchain/langgraph';
import {
  AppointmentTypeEnum,
  LLMProviderUnavailableException,
  ProviderTimeoutException,
  RAGTurnExecutionCommand,
  RAGTurnExecutionResult,
} from '@kinergy-platform/core';
import { AppModule } from '../../../app.module';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import {
  PERMISSIONS,
  SYSTEM_ROLE_PERMISSIONS,
} from '../../../platform/identity/authorization/permissions';
import { RAGTurnPipelineAdapter } from '../../adapters/rag/rag-turn-pipeline.adapter';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { OllamaChatToolLLMAdapter } from '../../adapters/llm/ollama-chat-tool-llm.adapter';
import { PrismaLangGraphCheckpointerAdapter } from '../adapters/prisma-langgraph-checkpointer.adapter';
import { LangGraphRuntimeAdapter } from '../adapters/langgraph-runtime.adapter';
import { SchedulingBookingOperationLifecycle } from '../services/scheduling-booking-operation.lifecycle';
import { SchedulingTurnRouterService } from '../services/scheduling-turn-router.service';

const SmokeState = Annotation.Root({
  step: Annotation<string>(),
  approved: Annotation<boolean>(),
});

interface GpuSample {
  readonly label: string;
  readonly timestampIso: string;
  readonly gpuRaw: string;
  readonly processRssMb: number;
  readonly processHeapUsedMb: number;
  readonly systemFreeMemMb: number;
  readonly systemTotalMemMb: number;
  readonly pgConnections: Array<{ state: string | null; count: number }>;
  readonly ollamaPs: string;
}

interface LatencyStats {
  readonly scenario: string;
  readonly sampleCount: number;
  readonly minMs: number;
  readonly medianMs: number;
  readonly maxMs: number;
  readonly samplesMs: readonly number[];
  readonly p90Note: string;
}

function summarizeLatencies(scenario: string, samplesMs: number[]): LatencyStats {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianMs =
    sorted.length % 2 === 1
      ? (sorted[mid] ?? 0)
      : Math.round((((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2) * 100) / 100;
  return {
    scenario,
    sampleCount: sorted.length,
    minMs: sorted[0] ?? 0,
    medianMs,
    maxMs: sorted[sorted.length - 1] ?? 0,
    samplesMs,
    p90Note:
      sorted.length < 20
        ? `N=${sorted.length} < 20; P90/P95 omitted as statistically unreliable`
        : 'N>=20',
  };
}

const describeLive = process.env['RUN_OLLAMA_LIVE_TESTS'] === 'true' ? describe : describe.skip;

describeLive('R3.5 — Resource Benchmarking & Failure-Recovery Validation (Real Infra)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let pipeline: RAGTurnPipelineAdapter;
  let aiMetrics: AiMetricsService;
  let bookingLifecycle: SchedulingBookingOperationLifecycle;

  const tenantId = 'tenant-kinergy-main';
  const actorUserId = 'usr-demo-reception-001';
  const joanClientId = 'ef5c974b-841b-4721-8a16-4487772a0aa9';
  const therapistId = 'usr-demo-therapist-001';

  const createdConversationIds: string[] = [];
  const createdAppointmentIds: string[] = [];
  const createdOperationIds: string[] = [];
  const createdThreadIds: string[] = [];
  const resourceSamples: GpuSample[] = [];
  const latencyReport: LatencyStats[] = [];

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
        errorCode?: string;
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
          errorCode?: string;
          candidateOptions?: Array<{ id?: string; label?: string }>;
          candidates?: Array<{ id?: string; label?: string }>;
        }
      | undefined;
  }

  async function sampleResources(label: string): Promise<GpuSample> {
    let gpuRaw: string;
    try {
      gpuRaw = execSync(
        'nvidia-smi --query-gpu=memory.total,memory.used,memory.free,utilization.gpu --format=csv,noheader',
        { encoding: 'utf8', timeout: 5000 },
      ).trim();
    } catch {
      gpuRaw = 'nvidia-smi-error';
    }

    let ollamaPs = 'unavailable';
    try {
      const resp = await fetch('http://127.0.0.1:11434/api/ps');
      if (resp.ok) {
        const json = (await resp.json()) as { models?: Array<{ name: string; size_vram: number }> };
        ollamaPs = JSON.stringify(
          (json.models ?? []).map((m) => ({
            name: m.name,
            vramMb: Math.round(m.size_vram / (1024 * 1024)),
          })),
        );
      }
    } catch {
      ollamaPs = 'fetch-error';
    }

    const pgRows = await prisma.$queryRawUnsafe<Array<{ state: string | null; count: bigint }>>(
      `SELECT state, count(*) FROM pg_stat_activity WHERE datname = 'kinergy_dev' GROUP BY state`,
    );

    const mem = process.memoryUsage();
    const sample: GpuSample = {
      label,
      timestampIso: new Date().toISOString(),
      gpuRaw,
      processRssMb: Math.round(mem.rss / (1024 * 1024)),
      processHeapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
      systemFreeMemMb: Math.round(os.freemem() / (1024 * 1024)),
      systemTotalMemMb: Math.round(os.totalmem() / (1024 * 1024)),
      pgConnections: pgRows.map((r) => ({ state: r.state, count: Number(r.count) })),
      ollamaPs,
    };
    resourceSamples.push(sample);
    return sample;
  }

  async function createBenchConversation(label: string): Promise<string> {
    const id = `conv-r35-${randomUUID()}`;
    await prisma.aiConversation.create({
      data: {
        id,
        tenantId,
        userId: actorUserId,
        title: `[R3-BENCH] ${label}`,
      },
    });
    createdConversationIds.push(id);
    createdThreadIds.push(id);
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
      correlationId: `corr-r35-${randomUUID()}`,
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
    aiMetrics = app.get(AiMetricsService);
    bookingLifecycle = new SchedulingBookingOperationLifecycle();
  }, 60000);

  afterAll(async () => {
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
      if (createdThreadIds.length > 0) {
        await prisma.aiLanggraphCheckpointWrite.deleteMany({
          where: { tenantId, threadId: { in: createdThreadIds } },
        });
        await prisma.aiLanggraphCheckpoint.deleteMany({
          where: { tenantId, threadId: { in: createdThreadIds } },
        });
      }
      if (createdConversationIds.length > 0) {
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

    // Emit structured benchmark summary for R3.5 report reproducibility
    console.warn('R35_LATENCY_REPORT=' + JSON.stringify(latencyReport));
    console.warn('R35_RESOURCE_SAMPLES=' + JSON.stringify(resourceSamples));
    if (aiMetrics) {
      const promLines = aiMetrics
        .renderPrometheusMetrics()
        .split('\n')
        .filter((l) => l.startsWith('ai_scheduling_') || l.startsWith('scheduling_'));
      console.warn('R35_PROM_SCHEDULING_LINES=' + JSON.stringify(promLines.slice(0, 40)));
    }
  }, 60000);

  it('1. benchmarks all 7 scenarios (warm-up + sequential) with GPU/VRAM and pool sampling', async () => {
    await sampleResources('before_warmup');

    // Warm-up (excluded from aggregation)
    const warmConv = await createBenchConversation('warmup');
    const warmStart = Date.now();
    const warmRes = await pipeline.executeTurn(
      makeCommand(warmConv, '¿Qué horarios hay disponibles con Therapist Demo el 2026-12-28?'),
    );
    if (warmRes.outcome !== 'SUCCESS') {
      console.warn('R35_WARM_FAIL=', warmRes.errorCode, warmRes.errorMessage);
    }
    expect(warmRes.outcome).toBe('SUCCESS');
    const warmMs = Date.now() - warmStart;
    latencyReport.push(summarizeLatencies('0_warmup_availability', [warmMs]));
    await sampleResources('after_warmup_loaded');

    // Scenario 1: Initial availability (N=3 sequential, single-turn with explicit service)
    const s1Times: number[] = [];
    for (let i = 0; i < 3; i++) {
      const cId = await createBenchConversation(`avail-${i}`);
      const t0 = Date.now();
      const res = await pipeline.executeTurn(
        makeCommand(cId, '¿Qué horarios hay disponibles con Therapist Demo el 2026-12-28?'),
      );
      s1Times.push(Date.now() - t0);
      expect(['SUCCESS', 'ABSTAINED']).toContain(res.outcome);
      expect(['SCHEDULING_CLARIFICATION', 'AVAILABILITY_SLOTS']).toContain(
        getInteraction(res)?.kind,
      );
    }
    latencyReport.push(summarizeLatencies('1_initial_availability', s1Times));

    // Scenario 2: Availability with entity clarification (N=3)
    const s2Times: number[] = [];
    for (let i = 0; i < 3; i++) {
      const cId = await createBenchConversation(`avail-clarify-${i}`);
      const t0 = Date.now();
      const r1 = await pipeline.executeTurn(
        makeCommand(cId, '¿Qué horarios hay disponibles con Therapist Demo el 2026-12-28?'),
      );
      expect(r1.outcome).toBe('SUCCESS');
      expect(getInteraction(r1)?.kind).toBe('SCHEDULING_CLARIFICATION');
      const r2 = await pipeline.executeTurn(makeCommand(cId, 'Evaluación de kinesiología'));
      s2Times.push(Date.now() - t0);
      expect(r2.outcome).toBe('SUCCESS');
      expect(['AVAILABILITY_SLOTS', 'SCHEDULING_CLARIFICATION']).toContain(
        getInteraction(r2)?.kind,
      );
    }
    latencyReport.push(summarizeLatencies('2_availability_with_clarification', s2Times));
    await sampleResources('mid_benchmark_sequential');

    // Scenarios 3, 4, 5: Booking, Rescheduling, Cancellation (N=2 full lifecycles on isolated dates)
    const s3Times: number[] = [];
    const s4Times: number[] = [];
    const s5Times: number[] = [];
    const dates = ['2026-12-28', '2026-12-29'];
    const targetDates = ['2026-12-29', '2026-12-30'];

    for (let i = 0; i < 2; i++) {
      // Booking
      const bConv = await createBenchConversation(`book-${i}`);
      const b0 = Date.now();
      const b1 = await pipeline.executeTurn(
        makeCommand(
          bConv,
          `Quiero agendar una evaluación para Joan Peterson con Therapist Demo el ${dates[i]} a las 15:00.`,
        ),
      );
      expect(getInteraction(b1)?.kind).toBe('PROPOSAL_CONFIRMATION');
      const bOpId = getInteraction(b1)?.operationId;
      if (bOpId) createdOperationIds.push(bOpId);
      const b2 = await pipeline.executeTurn(makeCommand(bConv, 'Sí, confirmo la reserva.'));
      s3Times.push(Date.now() - b0);
      expect(getInteraction(b2)?.kind).toBe('OPERATION_RESULT');
      const apptId = getInteraction(b2)?.appointmentId;
      expect(apptId).toBeDefined();
      if (apptId) createdAppointmentIds.push(apptId);

      // Rescheduling
      const rConv = await createBenchConversation(`resched-${i}`);
      const r0 = Date.now();
      const r1 = await pipeline.executeTurn(
        makeCommand(
          rConv,
          `Reprograma la cita de evaluación de Joan Peterson con Therapist Demo del ${dates[i]} para el ${targetDates[i]} a las 10:00.`,
        ),
      );
      expect(getInteraction(r1)?.kind).toBe('PROPOSAL_CONFIRMATION');
      const rOpId = getInteraction(r1)?.operationId;
      if (rOpId) createdOperationIds.push(rOpId);
      const r2 = await pipeline.executeTurn(makeCommand(rConv, 'Sí, confirmo el cambio.'));
      s4Times.push(Date.now() - r0);
      expect(getInteraction(r2)?.kind).toBe('OPERATION_RESULT');

      // Cancellation
      const cConv = await createBenchConversation(`cancel-${i}`);
      const c0 = Date.now();
      let c1 = await pipeline.executeTurn(
        makeCommand(
          cConv,
          `Cancela la cita de Joan Peterson con Therapist Demo del ${targetDates[i]} porque el paciente reprograma su sesión.`,
        ),
      );
      if (getInteraction(c1)?.kind === 'SCHEDULING_CLARIFICATION') {
        c1 = await pipeline.executeTurn(makeCommand(cConv, 'El paciente reprograma su sesión.'));
      }
      expect(c1.outcome).toBe('SUCCESS');
      expect(getInteraction(c1)?.kind).toBe('PROPOSAL_CONFIRMATION');
      const cOpId = getInteraction(c1)?.operationId;
      if (cOpId) createdOperationIds.push(cOpId);
      const c2 = await pipeline.executeTurn(makeCommand(cConv, 'Sí, confirmo la cancelación.'));
      s5Times.push(Date.now() - c0);
      expect(getInteraction(c2)?.kind).toBe('OPERATION_RESULT');
    }
    latencyReport.push(summarizeLatencies('3_booking_lifecycle', s3Times));
    latencyReport.push(summarizeLatencies('4_rescheduling_lifecycle', s4Times));
    latencyReport.push(summarizeLatencies('5_cancellation_lifecycle', s5Times));

    // Scenario 6: Multi-turn disambiguation + SELECT_CANDIDATE + REJECT_OPERATION (N=2)
    const s6Times: number[] = [];
    for (let i = 0; i < 2; i++) {
      const mConv = await createBenchConversation(`multiturn-${i}`);
      const m0 = Date.now();
      const m1 = await pipeline.executeTurn(
        makeCommand(
          mConv,
          'Quiero agendar una evaluación de kinesiología para Jack con Therapist Demo el 2026-12-28 a las 09:00.',
        ),
      );
      const m1Int = getInteraction(m1);
      expect(m1Int?.kind).toBe('IDENTITY_DISAMBIGUATION');
      const jackId = (m1Int?.candidates ?? []).find((c) => c.label?.includes('Jack Spades ('))?.id;
      expect(jackId).toBe('63c2e065-83da-4f37-a132-471cf8dddc1f');
      const m2 = await pipeline.executeTurn(
        makeCommand(mConv, 'Jack Spades', {
          schedulingAction: {
            actionType: 'SELECT_CANDIDATE',
            entityRole: 'CLIENT',
            candidateId: jackId,
          },
        }),
      );
      const m2Int = getInteraction(m2);
      expect(m2Int?.kind).toBe('PROPOSAL_CONFIRMATION');
      const m3 = await pipeline.executeTurn(
        makeCommand(mConv, 'Rechazar operación', {
          schedulingAction: {
            actionType: 'REJECT_OPERATION',
            operationId: m2Int!.operationId,
            proposalHash: m2Int!.proposalHash,
          },
        }),
      );
      s6Times.push(Date.now() - m0);
      expect(getInteraction(m3)?.status).toBe('REJECTED');
    }
    latencyReport.push(summarizeLatencies('6_multiturn_disambig_reject', s6Times));

    // Scenario 7: Ordinary RAG informational question (N=3)
    const s7Times: number[] = [];
    const ragQueries = [
      '¿Qué ejercicios ayudan con la movilidad de la espalda?',
      'Explícame la diferencia entre movilidad y flexibilidad.',
      '¿Cuáles son los beneficios de la kinesiología preventiva?',
    ];
    for (let i = 0; i < ragQueries.length; i++) {
      const rConv = await createBenchConversation(`rag-${i}`);
      const r0 = Date.now();
      const res = await pipeline.executeTurn(makeCommand(rConv, ragQueries[i]!));
      s7Times.push(Date.now() - r0);
      expect(['SUCCESS', 'ABSTAINED']).toContain(res.outcome);
      expect(res.metadata['schedulingInteraction']).toBeUndefined();
    }
    latencyReport.push(summarizeLatencies('7_ordinary_rag', s7Times));
    await sampleResources('after_sequential_scenarios');
  }, 300000);

  it('2. executes controlled concurrency (concurrency=2) without duplicate bookings or pool leaks', async () => {
    // 2a. Two concurrent requests on the SAME conversation (single-flight protection)
    const sameConv = await createBenchConversation('conc-same');
    const c0 = Date.now();
    const [rA, rB] = await Promise.all([
      pipeline.executeTurn(
        makeCommand(sameConv, '¿Qué horarios hay disponibles con Therapist Demo el 2026-12-28?'),
      ),
      pipeline.executeTurn(
        makeCommand(sameConv, '¿Qué horarios hay disponibles con Therapist Demo el 2026-12-28?'),
      ),
    ]);
    latencyReport.push(summarizeLatencies('8_concurrent_same_conv_2', [Date.now() - c0]));
    const outcomes = [rA, rB].map((r) => getInteraction(r)?.kind ?? r.outcome);
    if (
      !outcomes.includes('AVAILABILITY_SLOTS') &&
      !outcomes.includes('SCHEDULING_CLARIFICATION')
    ) {
      console.warn(
        'R35_CONC_FAIL=',
        [rA, rB].map((r) => ({ outcome: r.outcome, code: r.errorCode, msg: r.errorMessage })),
      );
    }
    // At least one succeeds; the second either succeeds sequentially or rejects cleanly with GRAPH_THREAD_BUSY
    expect(
      outcomes.includes('AVAILABILITY_SLOTS') || outcomes.includes('SCHEDULING_CLARIFICATION'),
    ).toBe(true);

    // 2b. Two concurrent bookings on DIFFERENT conversations targeting the SAME slot
    const c1 = await createBenchConversation('conc-slot-1');
    const c2 = await createBenchConversation('conc-slot-2');
    const p1 = await pipeline.executeTurn(
      makeCommand(
        c1,
        'Quiero agendar una evaluación para Joan Peterson con Therapist Demo el 2026-12-28 a las 16:00.',
      ),
    );
    const p2 = await pipeline.executeTurn(
      makeCommand(
        c2,
        'Quiero agendar una evaluación para Joan Peterson con Therapist Demo el 2026-12-28 a las 16:00.',
      ),
    );
    const op1 = getInteraction(p1);
    const op2 = getInteraction(p2);
    expect(op1?.kind).toBe('PROPOSAL_CONFIRMATION');
    expect(op2?.kind).toBe('PROPOSAL_CONFIRMATION');
    if (op1?.operationId) createdOperationIds.push(op1.operationId);
    if (op2?.operationId) createdOperationIds.push(op2.operationId);

    const conf0 = Date.now();
    const [res1, res2] = await Promise.all([
      pipeline.executeTurn(
        makeCommand(c1, 'Sí, confirmo la reserva.', {
          schedulingAction: {
            actionType: 'CONFIRM_OPERATION',
            operationId: op1!.operationId,
            proposalHash: op1!.proposalHash,
          },
        }),
      ),
      pipeline.executeTurn(
        makeCommand(c2, 'Sí, confirmo la reserva.', {
          schedulingAction: {
            actionType: 'CONFIRM_OPERATION',
            operationId: op2!.operationId,
            proposalHash: op2!.proposalHash,
          },
        }),
      ),
    ]);
    latencyReport.push(summarizeLatencies('9_concurrent_double_book_2', [Date.now() - conf0]));

    const createdIds = [
      getInteraction(res1)?.appointmentId,
      getInteraction(res2)?.appointmentId,
    ].filter((id): id is string => Boolean(id));
    createdAppointmentIds.push(...createdIds);
    // Exactly 1 booking must succeed; the second must fail/reject due to slot conflict
    expect(createdIds.length).toBe(1);

    await sampleResources('after_concurrency');
  }, 180000);

  it('3. validates failure & recovery (idempotency, stale op, restart resume, Ollama/Postgres faults)', async () => {
    // 3a. Duplicate CONFIRM_OPERATION idempotency
    const dupConv = await createBenchConversation('dup-idemp');
    const d1 = await pipeline.executeTurn(
      makeCommand(
        dupConv,
        'Quiero agendar una evaluación para Joan Peterson con Therapist Demo el 2026-12-28 a las 17:00.',
      ),
    );
    const d1Int = getInteraction(d1);
    expect(d1Int?.kind).toBe('PROPOSAL_CONFIRMATION');
    if (d1Int?.operationId) createdOperationIds.push(d1Int.operationId);

    const cFirst = await pipeline.executeTurn(
      makeCommand(dupConv, 'Sí, confirmo la reserva.', {
        schedulingAction: {
          actionType: 'CONFIRM_OPERATION',
          operationId: d1Int!.operationId,
          proposalHash: d1Int!.proposalHash,
        },
      }),
    );
    const firstApptId = getInteraction(cFirst)?.appointmentId;
    expect(firstApptId).toBeDefined();
    if (firstApptId) createdAppointmentIds.push(firstApptId);

    // Replay identical confirmation -> must NOT create a second appointment
    const cReplay = await pipeline.executeTurn(
      makeCommand(dupConv, 'Sí, confirmo la reserva.', {
        schedulingAction: {
          actionType: 'CONFIRM_OPERATION',
          operationId: d1Int!.operationId,
          proposalHash: d1Int!.proposalHash,
        },
      }),
    );
    const replayApptId = getInteraction(cReplay)?.appointmentId;
    if (replayApptId && replayApptId !== firstApptId) {
      createdAppointmentIds.push(replayApptId);
    }
    expect(createdAppointmentIds.filter((id) => id === firstApptId).length).toBe(1);
    expect(!replayApptId || replayApptId === firstApptId).toBe(true);

    // 3b. Stale / expired pending operation rejection
    const expiredProposal = bookingLifecycle.createProposal({
      snapshot: {
        tenantId,
        facilityId: 'facility-main',
        actorId: actorUserId,
        clientId: joanClientId,
        clientDisplayLabel: 'Joan Peterson',
        therapistId,
        therapistDisplayLabel: 'Therapist Demo',
        serviceType: AppointmentTypeEnum.EVALUATION,
        roomId: 'room-seed-kinesio-01',
        facilityTimeZone: 'America/La_Paz',
        startTimeIso: '2026-12-28T18:00:00.000Z',
        endTimeIso: '2026-12-28T19:30:00.000Z',
      },
      now: new Date(Date.now() - 60 * 60 * 1000), // created 1 hour ago -> expired
    });
    const expiredConfirm = bookingLifecycle.confirmOperation({
      operation: expiredProposal,
      confirmation: {
        operationId: expiredProposal.operationId,
        proposalHash: expiredProposal.proposalHash,
        actorId: actorUserId,
        tenantId,
        facilityId: 'facility-main',
        confirmedAtIso: new Date().toISOString(),
        utterance: 'Sí, confirmo la reserva.',
      },
      trustedContext: {
        actorId: actorUserId,
        tenantId,
        facilityId: 'facility-main',
        roles: ['Receptionist'],
        permissions: [...(SYSTEM_ROLE_PERMISSIONS.Receptionist ?? [])],
        conversationId: 'conv-stale',
        correlationId: 'corr-stale',
        executionId: 'exec-stale',
      },
      now: new Date(),
    });
    expect(expiredConfirm.ok).toBe(false);
    expect(expiredConfirm.operation.status).toBe('EXPIRED');

    // 3c. Simulated backend restart mid-workflow (real Postgres checkpointer resume)
    const threadId = `r35-restart-${randomUUID()}`;
    createdThreadIds.push(threadId);
    const aiConfig = {
      enabled: true,
      langgraphEnabled: true,
      langgraphRecursionLimit: 10,
      langgraphExecutionTimeoutMs: 25000,
      langgraphCheckpointerProvider: 'postgres',
    } as never;
    const buildRestartGraph = (rt: LangGraphRuntimeAdapter) =>
      rt.compile((cp) =>
        new StateGraph(SmokeState)
          .addNode('prepare', () => ({ step: 'PREPARED', approved: false }))
          .addNode('ask', () => {
            const decision = interrupt({ prompt: 'Confirmar' }) as { approved?: boolean };
            return { step: 'RESUMED_AND_COMPLETED', approved: Boolean(decision?.approved) };
          })
          .addEdge(START, 'prepare')
          .addEdge('prepare', 'ask')
          .addEdge('ask', END)
          .compile({ checkpointer: cp }),
      );

    const checkpointer1 = new PrismaLangGraphCheckpointerAdapter(prisma);
    const runtime1 = new LangGraphRuntimeAdapter(aiConfig, checkpointer1);
    const g1 = buildRestartGraph(runtime1);
    await runtime1.invoke(g1, { step: 'INIT', approved: false }, { threadId, tenantId });

    const checkpointer2 = new PrismaLangGraphCheckpointerAdapter(prisma);
    const runtime2 = new LangGraphRuntimeAdapter(aiConfig, checkpointer2);
    const g2 = buildRestartGraph(runtime2);
    const resumed = await runtime2.invoke(
      g2,
      new Command({ resume: { approved: true } }) as never,
      { threadId, tenantId },
    );
    expect(resumed).toEqual({ step: 'RESUMED_AND_COMPLETED', approved: true });

    // 3d. Ollama unavailable & timeout fail-closed verification
    const unavailableOllama = new OllamaChatToolLLMAdapter({
      enabled: true,
      llmProvider: 'ollama',
      ollamaBaseUrl: 'http://127.0.0.1:19999',
      chatModel: 'qwen3:4b',
      requestTimeoutMs: 1000,
    });
    await expect(
      unavailableOllama.generateChatWithTools([{ role: 'user', content: 'Hola' }], []),
    ).rejects.toThrow(LLMProviderUnavailableException);

    const timeoutOllama = new OllamaChatToolLLMAdapter({
      enabled: true,
      llmProvider: 'ollama',
      ollamaBaseUrl: 'http://127.0.0.1:11434',
      chatModel: 'qwen3:4b',
      generationTimeoutMs: 1,
      requestTimeoutMs: 1,
    });
    await expect(
      timeoutOllama.generateChatWithTools([{ role: 'user', content: 'Hola' }], []),
    ).rejects.toThrow(ProviderTimeoutException);

    // Verify router fails closed when continuity/graph throws
    const failingRouter = new SchedulingTurnRouterService({
      continueTurn: jest.fn().mockRejectedValue(new Error('Simulated Ollama outage')),
    } as never);
    const outageRoute = await failingRouter.executeSchedulingTurn(
      makeCommand('conv-outage', 'Quiero agendar una cita mañana'),
    );
    expect(outageRoute.outcome).toBe('FAILED');

    // 3e. PostgreSQL checkpointer unavailable probe
    const brokenCheckpointer = new PrismaLangGraphCheckpointerAdapter({
      $queryRawUnsafe: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    } as unknown as PrismaService);
    const health = await brokenCheckpointer.checkHealth();
    expect(health.isHealthy).toBe(false);

    await sampleResources('after_all_tests');
  }, 120000);
});
