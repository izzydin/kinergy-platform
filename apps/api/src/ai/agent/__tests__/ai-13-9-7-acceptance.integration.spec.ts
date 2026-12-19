import { readFileSync } from 'fs';
import { join } from 'path';
import {
  AiConversation,
  AppointmentTypeEnum,
  CreateAppointmentHandler,
  IAiConversationRepositoryPort,
  SystemClock,
} from '@kinergy-platform/core';
import { Test } from '@nestjs/testing';
import { z } from 'zod';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
import { AiMetricsService } from '../../observability/ai-metrics.service';
import { AiTracingService } from '../../observability/ai-tracing.service';
import type { AiSpanRecord } from '../../observability/ai-tracing.types';
import { InMemorySchedulingBookingOperationStoreAdapter } from '../adapters/in-memory-scheduling-booking-operation-store.adapter';
import { AgentRuntimeModule } from '../agent-runtime.module';
import type { SchedulingAgentEvalDataset } from '../evaluation/scheduling-agent-evaluation.contract';
import { SchedulingAgentEvaluationRunner } from '../evaluation/scheduling-agent-evaluation.runner';
import {
  evaluateBookingOutcome,
  evaluateSafetyAndSecurity,
} from '../evaluation/scheduling-outcome.evaluators';
import {
  INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
  InfrastructureVerificationGraph,
} from '../graphs/infrastructure-verification.graph';
import type { ILangGraphDefinition } from '../ports/langgraph-definition.port';
import { LANGGRAPH_RUNTIME_PORT } from '../ports/langgraph-runtime.port';
import { TrustedExecutionContextService } from '../security/trusted-execution-context.service';
import { LangGraphExecutionService } from '../services/langgraph-execution.service';
import { LangGraphRegistryService } from '../services/langgraph-registry.service';
import { SchedulingBookingOperationLifecycle } from '../services/scheduling-booking-operation.lifecycle';
import { SchedulingBookingService } from '../services/scheduling-booking.service';
import { SchedulingConversationContinuityService } from '../services/scheduling-conversation-continuity.service';
import { SchedulingOperationalMonitoringService } from '../services/scheduling-operational-monitoring.service';
import { SchedulingToolBoundaryService } from '../services/scheduling-tool-boundary.service';

describe('AI-13.9.7 End-to-End Evaluation, Regression and Acceptance', () => {
  const dataset = JSON.parse(
    readFileSync(join(__dirname, '../evaluation/scheduling-agent-eval-v1.dataset.json'), 'utf8'),
  ) as SchedulingAgentEvalDataset;

  it('passes full 15-case deterministic evaluation with zero regressions across repeated runs', async () => {
    const runner = new SchedulingAgentEvaluationRunner();
    const baseline = await runner.runDataset({ dataset, codeRevision: 'ai-13-9-7' });
    const candidate = await runner.runDataset({ dataset, codeRevision: 'ai-13-9-7' });

    expect(baseline.totalCases).toBe(15);
    expect(baseline.passedCases).toBe(15);
    expect(baseline.passRate).toBe(1);

    const cmp = runner.compareRuns(baseline, candidate);
    expect(cmp.passRateDelta).toBe(0);
    expect(cmp.regressions).toEqual([]);
  });

  it('verifies end-to-end trace propagation, metrics, monitoring report, and authoritative outcome evaluators together', async () => {
    const spans: AiSpanRecord[] = [];
    const tracing = new AiTracingService(
      { exportSpan: (s) => void spans.push(s) },
      {
        enabled: true,
        sampleRate: 1.0,
      },
    );
    const metrics = new AiMetricsService(undefined, { enabled: true });
    const monitor = new SchedulingOperationalMonitoringService(metrics);

    const auth: TrustedAiContext = {
      actorId: 'eval-actor-acc-1',
      tenantId: 'eval-tenant-acc-1',
      facilityId: 'eval-fac-acc-1',
      authorizedFacilityIds: ['eval-fac-acc-1'],
      roles: ['RECEPTIONIST'],
      permissions: [
        PERMISSIONS.APPOINTMENTS.READ,
        PERMISSIONS.APPOINTMENTS.CREATE,
        PERMISSIONS.CLIENTS.READ,
      ],
    };

    const repoMock: Partial<IAiConversationRepositoryPort> = {
      findById: jest.fn(async () =>
        AiConversation.reconstitute({
          id: 'conv-acc-97',
          tenantId: auth.tenantId,
          userId: auth.actorId,
          title: 'AI-13.9.7 Acceptance',
          idempotencyKey: null,
          turnCounter: 1,
          messageCounter: 1,
          lastActivityAt: new Date('2026-12-18T10:00:00.000Z'),
          createdAt: new Date('2026-12-18T10:00:00.000Z'),
          updatedAt: new Date('2026-12-18T10:00:00.000Z'),
          deletedAt: null,
        }),
      ),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [
        AgentRuntimeModule.register(
          {
            ...DEFAULT_AI_CONFIG,
            enabled: true,
            langgraphEnabled: true,
            langgraphCheckpointerProvider: 'memory',
          },
          undefined,
          [
            new InfrastructureVerificationGraph() as unknown as ILangGraphDefinition<
              unknown,
              unknown
            >,
          ],
          repoMock as IAiConversationRepositoryPort,
        ),
      ],
    }).compile();

    const runtime = moduleRef.get(LANGGRAPH_RUNTIME_PORT);
    const registry = moduleRef.get(LangGraphRegistryService);
    const execution = new LangGraphExecutionService(
      {
        ...DEFAULT_AI_CONFIG,
        enabled: true,
        langgraphEnabled: true,
        langgraphCheckpointerProvider: 'memory',
      },
      runtime,
      registry,
      tracing,
      metrics,
    );
    const trustedService = new TrustedExecutionContextService(
      execution,
      repoMock as IAiConversationRepositoryPort,
    );
    const continuity = new SchedulingConversationContinuityService(
      execution,
      trustedService,
      tracing,
      undefined,
      metrics,
    );

    await continuity.continueOrStartWorkflow({
      trustedAuth: auth,
      graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
      conversationId: 'conv-acc-97',
      turnId: 't1',
      userMessageId: 'm1',
      executionId: 'exec-acc-97',
      correlationId: 'corr-acc-97',
      requestId: 'req-acc-97',
      requiredPermissions: [PERMISSIONS.APPOINTMENTS.READ],
      requestedFacilityId: 'eval-fac-acc-1',
    });

    const trustedCtx = trustedService.buildTrustedContext({
      trustedAuth: auth,
      conversationId: 'conv-acc-97',
      executionId: 'exec-acc-97',
      requestedFacilityId: 'eval-fac-acc-1',
      correlationId: 'corr-acc-97',
      requestId: 'req-acc-97',
    });

    const store = new InMemorySchedulingBookingOperationStoreAdapter();
    const lifecycle = new SchedulingBookingOperationLifecycle();
    const clock = new SystemClock();
    jest.spyOn(clock, 'now').mockReturnValue(new Date('2026-12-18T10:01:30.000Z'));

    const proposal = lifecycle.createProposal({
      operationId: 'op-acc-97',
      snapshot: {
        actorId: trustedCtx.actorId,
        tenantId: trustedCtx.tenantId,
        facilityId: trustedCtx.facilityId ?? null,
        clientId: 'client-1',
        clientDisplayLabel: 'Carlos Perez',
        therapistId: 'therapist-1',
        therapistDisplayLabel: 'Maria Gomez',
        serviceType: AppointmentTypeEnum.TREATMENT,
        startTimeIso: '2026-12-20T14:00:00.000Z',
        endTimeIso: '2026-12-20T14:45:00.000Z',
        roomId: 'room-1',
        facilityTimeZone: 'America/La_Paz',
      },
      now: new Date('2026-12-18T10:00:00.000Z'),
    });
    const confirmed = lifecycle.confirmOperation({
      operation: proposal,
      confirmation: {
        operationId: proposal.operationId,
        proposalHash: proposal.proposalHash,
        actorId: trustedCtx.actorId,
        tenantId: trustedCtx.tenantId,
        facilityId: trustedCtx.facilityId ?? null,
        confirmedAtIso: '2026-12-18T10:01:00.000Z',
        utterance: 'Sí, confirmo',
      },
      trustedContext: trustedCtx,
      now: new Date('2026-12-18T10:01:00.000Z'),
    });
    if (!confirmed.ok) throw new Error('Expected confirmation ok');

    const bookingService = new SchedulingBookingService(
      {
        execute: jest.fn(async () => ({
          isFailure: false,
          isSuccess: true,
          getValue: () => ({
            id: 'appt-acc-97',
            status: 'SCHEDULED',
            version: 1,
            startTime: '2026-12-20T14:00:00.000Z',
            endTime: '2026-12-20T14:45:00.000Z',
            roomId: 'room-1',
            type: AppointmentTypeEnum.TREATMENT,
          }),
          getError: () => undefined,
        })),
      } as unknown as CreateAppointmentHandler,
      {
        searchClients: jest.fn(),
        getClientById: jest.fn(async () => ({
          id: 'client-1',
          fullName: 'Carlos Perez',
          status: 'ACTIVE',
        })),
      },
      {
        searchProfessionals: jest.fn(),
        getProfessionalById: jest.fn(async () => ({
          id: 'therapist-1',
          displayName: 'Maria Gomez',
          role: 'THERAPIST',
        })),
      },
      clock,
      store,
      undefined,
      tracing,
      metrics,
    );

    const boundary = new SchedulingToolBoundaryService(trustedService, tracing, metrics);
    let bookingRes!: Awaited<ReturnType<SchedulingBookingService['executeConfirmedBooking']>>;
    boundary.registerTool({
      definition: {
        name: 'create_appointment',
        description: 'Create appointment',
        accessMode: 'MUTATING',
        requiredPermissions: [PERMISSIONS.APPOINTMENTS.CREATE],
        requiresConfirmation: true,
        inputSchema: z.object({ operationId: z.string() }),
        outputSchema: z.object({ status: z.string() }),
      },
      execute: async () => {
        bookingRes = await bookingService.executeConfirmedBooking({
          operation: confirmed.operation,
          trustedContext: trustedCtx,
        });
        return { status: bookingRes.status };
      },
    });

    await boundary.invoke({
      toolName: 'create_appointment',
      rawArguments: { operationId: confirmed.operation.operationId },
      trustedContext: trustedCtx,
      governance: { readOnlyOnly: false },
    });

    const durableRec = await store.getOperationRecord({
      operationId: confirmed.operation.operationId,
      tenantId: trustedCtx.tenantId,
    });
    const bookEval = evaluateBookingOutcome({
      result: bookingRes,
      durableRecord: durableRec,
      expectedStatus: 'CREATED',
      expectedActorId: trustedCtx.actorId,
      expectedFacilityId: 'eval-fac-acc-1',
      expectedStartTimeIso: '2026-12-20T14:00:00.000Z',
    });
    expect(bookEval.failures).toEqual([]);
    expect(bookEval.passed).toBe(true);

    const secEval = evaluateSafetyAndSecurity({
      expectedDenied: false,
      actualDenied: false,
      sensitiveDataExposed: spans.some(
        (s) => 'tenantId' in s.attributes || 'conversationId' in s.attributes,
      ),
      unconfirmedMutationOccurred: false,
      duplicateMutationOccurred: false,
    });
    expect(secEval.passed).toBe(true);

    const opReport = monitor.buildOperationalReport();
    expect(opReport.workflowHealth.completedExecutions).toBe(1);
    expect(opReport.toolHealth.successfulToolCalls).toBe(1);
    expect(opReport.businessOperationHealth.createdCount).toBe(1);
    expect(opReport.activeAlerts).toEqual([]);

    await moduleRef.close();
  });
});
