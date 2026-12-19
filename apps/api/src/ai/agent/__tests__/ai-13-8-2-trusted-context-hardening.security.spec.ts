import { END, START, StateGraph } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import {
  AiConversation,
  AppointmentTypeEnum,
  IAiConversationRepositoryPort,
} from '@kinergy-platform/core';
import { Test } from '@nestjs/testing';
import { PERMISSIONS } from '../../../platform/identity/authorization/permissions';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import type { TrustedAiContext } from '../../conversation/decorators/trusted-ai-context.decorator';
import { InMemorySchedulingBookingOperationStoreAdapter } from '../adapters/in-memory-scheduling-booking-operation-store.adapter';
import { AgentRuntimeModule } from '../agent-runtime.module';
import { ForbiddenGraphAccessException } from '../errors/langgraph-runtime.exceptions';
import type { CompiledGraphHandle, ILangGraphDefinition } from '../ports/langgraph-definition.port';
import { SCHEDULING_BOOKING_OPERATION_STORE_PORT } from '../ports/scheduling-booking-operation-store.port';
import { TrustedExecutionContextService } from '../security/trusted-execution-context.service';
import { LangGraphExecutionService } from '../services/langgraph-execution.service';
import { SchedulingBookingOperationLifecycle } from '../services/scheduling-booking-operation.lifecycle';
import { SchedulingBookingService } from '../services/scheduling-booking.service';
import { SchedulingConversationContinuityService } from '../services/scheduling-conversation-continuity.service';
import { SchedulingModificationExecutionService } from '../services/scheduling-modification-execution.service';
import { SchedulingModificationOperationLifecycle } from '../services/scheduling-modification-operation.lifecycle';
import { SchedulingAgentAnnotation } from '../state/scheduling-agent.state';
import {
  type SchedulingAgentState,
  createInitialSchedulingAgentState,
} from '../state/scheduling-agent-state.types';

const TEST_SCHEDULING_GRAPH_ID = 'test.scheduling.security' as const;

class MinimalSchedulingStateGraph implements ILangGraphDefinition<
  SchedulingAgentState,
  SchedulingAgentState
> {
  public readonly graphId = TEST_SCHEDULING_GRAPH_ID;
  public readonly description = 'Minimal scheduling state graph for security tests';
  public readonly requiresCheckpointer = true;

  public buildAndCompile(
    checkpointer?: BaseCheckpointSaver,
  ): CompiledGraphHandle<SchedulingAgentState, SchedulingAgentState> {
    const graph = new StateGraph(SchedulingAgentAnnotation)
      .addNode('step', () => ({ phase: 'GATHERING_INFO' as const }))
      .addEdge(START, 'step')
      .addEdge('step', END);

    return graph.compile({ checkpointer }) as unknown as CompiledGraphHandle<
      SchedulingAgentState,
      SchedulingAgentState
    >;
  }
}

describe('AI-13.8.2 Trusted Context & Authorization Hardening', () => {
  const receptionistAuth: TrustedAiContext = {
    actorId: 'user-receptionist-1',
    tenantId: 'tenant-clinic-a',
    facilityId: 'facility-main-1',
    authorizedFacilityIds: ['facility-main-1', 'facility-branch-2'],
    email: 'receptionist@clinic.test',
    roles: ['RECEPTIONIST'],
    permissions: [
      PERMISSIONS.APPOINTMENTS.READ,
      PERMISSIONS.APPOINTMENTS.CREATE,
      PERMISSIONS.APPOINTMENTS.UPDATE,
      PERMISSIONS.APPOINTMENTS.DELETE,
      PERMISSIONS.CLIENTS.READ,
    ],
  };

  const adminSameTenantAuth: TrustedAiContext = {
    actorId: 'user-admin-99',
    tenantId: 'tenant-clinic-a',
    facilityId: 'facility-main-1',
    authorizedFacilityIds: ['facility-main-1'],
    roles: ['ADMIN'],
    permissions: ['*'],
  };

  function makeConv(id: string, tenantId: string, userId: string): AiConversation {
    return AiConversation.reconstitute({
      id,
      tenantId,
      userId,
      title: 'Scheduling Security Test',
      idempotencyKey: null,
      turnCounter: 1,
      messageCounter: 2,
      lastActivityAt: new Date('2026-12-18T10:00:00.000Z'),
      createdAt: new Date('2026-12-18T10:00:00.000Z'),
      updatedAt: new Date('2026-12-18T10:00:00.000Z'),
      deletedAt: null,
    });
  }

  async function buildTestHarness(conversations: Map<string, AiConversation>) {
    const repoMock: Partial<IAiConversationRepositoryPort> = {
      findById: jest.fn(async (tenantId: string, id: string) => {
        const conv = conversations.get(id);
        return conv && conv.tenantId === tenantId ? conv : null;
      }),
    };

    const pgConfig = {
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      langgraphEnabled: true,
      langgraphCheckpointerProvider: 'memory' as const,
    };

    const moduleRef = await Test.createTestingModule({
      imports: [
        AgentRuntimeModule.register(
          pgConfig,
          undefined,
          [new MinimalSchedulingStateGraph() as unknown as ILangGraphDefinition<unknown, unknown>],
          repoMock as IAiConversationRepositoryPort,
        ),
      ],
      providers: [
        {
          provide: SCHEDULING_BOOKING_OPERATION_STORE_PORT,
          useClass: InMemorySchedulingBookingOperationStoreAdapter,
        },
        SchedulingBookingService,
        SchedulingModificationExecutionService,
      ],
    }).compile();

    return {
      moduleRef,
      trustedContextService: moduleRef.get(TrustedExecutionContextService),
      continuityService: moduleRef.get(SchedulingConversationContinuityService),
      executionService: moduleRef.get(LangGraphExecutionService),
      bookingService: moduleRef.get(SchedulingBookingService),
      modificationService: moduleRef.get(SchedulingModificationExecutionService),
    };
  }

  describe('1. Trusted facilityId propagation & scope enforcement (SEC-01)', () => {
    it('propagates authorized facilityId instead of hardcoding null', async () => {
      const conversations = new Map<string, AiConversation>();
      const { moduleRef, trustedContextService } = await buildTestHarness(conversations);

      const ctx = trustedContextService.buildTrustedContext({
        trustedAuth: receptionistAuth,
        conversationId: 'conv-fac-ok',
        executionId: 'exec-fac-ok',
        requestedFacilityId: 'facility-branch-2',
      });

      expect(ctx.facilityId).toBe('facility-branch-2');
      expect(ctx.authorizedFacilityIds).toEqual(['facility-main-1', 'facility-branch-2']);

      await moduleRef.close();
    });

    it('rejects requestedFacilityId when outside authorizedFacilityIds or when authorizedFacilityIds is empty', async () => {
      const conversations = new Map<string, AiConversation>();
      const { moduleRef, trustedContextService } = await buildTestHarness(conversations);

      expect(() =>
        trustedContextService.buildTrustedContext({
          trustedAuth: receptionistAuth,
          conversationId: 'conv-fac-deny',
          executionId: 'exec-fac-deny-1',
          requestedFacilityId: 'facility-unauthorized-99',
        }),
      ).toThrow(ForbiddenGraphAccessException);

      expect(() =>
        trustedContextService.buildTrustedContext({
          trustedAuth: { ...receptionistAuth, authorizedFacilityIds: [] },
          conversationId: 'conv-fac-deny',
          executionId: 'exec-fac-deny-2',
          requestedFacilityId: 'facility-main-1',
        }),
      ).toThrow(ForbiddenGraphAccessException);

      await moduleRef.close();
    });
  });

  describe('2. Cross-actor checkpoint resume protection (SEC-03)', () => {
    it('rejects another actor attempting to continue an active checkpoint (both ownership and checkpoint actor guard)', async () => {
      const conversations = new Map<string, AiConversation>([
        ['conv-actor-1', makeConv('conv-actor-1', 'tenant-clinic-a', 'user-receptionist-1')],
        ['conv-actor-shared', makeConv('conv-actor-shared', 'tenant-clinic-a', 'user-admin-99')],
      ]);
      const { moduleRef, continuityService, executionService } =
        await buildTestHarness(conversations);

      const actorAContext = {
        actorId: receptionistAuth.actorId,
        tenantId: receptionistAuth.tenantId,
        facilityId: 'facility-main-1',
        roles: receptionistAuth.roles,
        permissions: receptionistAuth.permissions,
        conversationId: 'conv-actor-1',
        executionId: 'exec-seed-1',
      };

      const seedState = createInitialSchedulingAgentState({
        conversationId: 'conv-actor-1',
        lastTurnId: 'turn-1',
        lastUserMessageId: 'msg-1',
        lastActorId: receptionistAuth.actorId,
      });

      await executionService.execute({
        graphId: TEST_SCHEDULING_GRAPH_ID,
        threadId: 'conv-actor-1',
        trustedContext: actorAContext,
        input: { ...seedState, phase: 'GATHERING_INFO' },
      });

      // 1. Conversation ownership check rejects cross-actor access without leaking existence
      await expect(
        continuityService.continueOrStartWorkflow({
          trustedAuth: adminSameTenantAuth,
          graphId: TEST_SCHEDULING_GRAPH_ID,
          conversationId: 'conv-actor-1',
          turnId: 'turn-2',
          userMessageId: 'msg-2',
          executionId: 'exec-hijack-1',
          requiredPermissions: [PERMISSIONS.APPOINTMENTS.READ],
          requestedFacilityId: 'facility-main-1',
        }),
      ).rejects.toThrow('not found');

      // 2. Even if conversation ownership matches, checkpoint lastActorId mismatch throws ForbiddenGraphAccessException
      await executionService.execute({
        graphId: TEST_SCHEDULING_GRAPH_ID,
        threadId: 'conv-actor-shared',
        trustedContext: { ...actorAContext, conversationId: 'conv-actor-shared' },
        input: {
          ...createInitialSchedulingAgentState({
            conversationId: 'conv-actor-shared',
            lastTurnId: 'turn-1',
            lastUserMessageId: 'msg-1',
            lastActorId: receptionistAuth.actorId,
          }),
          phase: 'GATHERING_INFO',
        },
      });

      await expect(
        continuityService.continueOrStartWorkflow({
          trustedAuth: adminSameTenantAuth,
          graphId: TEST_SCHEDULING_GRAPH_ID,
          conversationId: 'conv-actor-shared',
          turnId: 'turn-2',
          userMessageId: 'msg-2',
          executionId: 'exec-hijack-2',
          requiredPermissions: [PERMISSIONS.APPOINTMENTS.READ],
          requestedFacilityId: 'facility-main-1',
        }),
      ).rejects.toThrow(ForbiddenGraphAccessException);

      await moduleRef.close();
    });
  });

  describe('3. Authorization revalidation before SUCCEEDED / OUTCOME_UNKNOWN execution', () => {
    const bookingLifecycle = new SchedulingBookingOperationLifecycle();
    const modLifecycle = new SchedulingModificationOperationLifecycle();

    const ownerCtx = {
      actorId: 'user-receptionist-1',
      tenantId: 'tenant-clinic-a',
      facilityId: 'facility-main-1',
      roles: ['RECEPTIONIST'],
      permissions: [
        PERMISSIONS.APPOINTMENTS.CREATE,
        PERMISSIONS.APPOINTMENTS.UPDATE,
        PERMISSIONS.APPOINTMENTS.DELETE,
      ],
      conversationId: 'conv-op-1',
      executionId: 'exec-op-1',
    } as const;

    it('rejects unauthorized or cross-actor access to SUCCEEDED / OUTCOME_UNKNOWN booking operations', async () => {
      const conversations = new Map<string, AiConversation>();
      const { moduleRef, bookingService } = await buildTestHarness(conversations);

      const prepared = bookingLifecycle.createProposal({
        operationId: 'op-book-sec-1',
        snapshot: {
          actorId: ownerCtx.actorId,
          tenantId: ownerCtx.tenantId,
          facilityId: ownerCtx.facilityId,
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

      const succeededOp = {
        ...prepared,
        status: 'SUCCEEDED' as const,
        executionResult: {
          status: 'SUCCEEDED' as const,
          appointmentId: 'appt-secret-1',
          appointmentStatus: 'SCHEDULED',
          errorCode: null,
          message: 'Created',
          recordedAtIso: '2026-12-18T10:01:00.000Z',
        },
      };

      const crossActorRes = await bookingService.executeConfirmedBooking({
        operation: succeededOp,
        trustedContext: { ...ownerCtx, actorId: 'user-other-2' },
      });
      expect(crossActorRes.status).toBe('UNAUTHORIZED');
      expect(crossActorRes.appointmentId).toBeNull();

      const revokedRes = await bookingService.executeConfirmedBooking({
        operation: succeededOp,
        trustedContext: { ...ownerCtx, permissions: [PERMISSIONS.APPOINTMENTS.READ] },
      });
      expect(revokedRes.status).toBe('UNAUTHORIZED');
      expect(revokedRes.appointmentId).toBeNull();

      const wrongFacilityRes = await bookingService.executeConfirmedBooking({
        operation: succeededOp,
        trustedContext: { ...ownerCtx, facilityId: 'facility-other-9' },
      });
      expect(wrongFacilityRes.status).toBe('UNAUTHORIZED');

      await moduleRef.close();
    });

    it('rejects unauthorized or cross-actor access to SUCCEEDED reschedule and cancel operations', async () => {
      const conversations = new Map<string, AiConversation>();
      const { moduleRef, modificationService } = await buildTestHarness(conversations);

      const rescheduleOp = {
        ...modLifecycle.createRescheduleProposal({
          operationId: 'op-rs-sec-1',
          trustedContext: ownerCtx,
          originalAppointment: {
            appointmentId: 'appt-1',
            expectedVersion: 1,
            status: 'SCHEDULED',
            clientId: 'client-1',
            clientDisplayLabel: 'Carlos Perez',
            therapistId: 'therapist-1',
            therapistDisplayLabel: 'Maria Gomez',
            roomId: 'room-1',
            serviceType: AppointmentTypeEnum.TREATMENT,
            facilityId: ownerCtx.facilityId,
            facilityTimeZone: 'America/La_Paz',
            startTimeIso: '2026-12-20T14:00:00.000Z',
            endTimeIso: '2026-12-20T14:45:00.000Z',
            durationMinutes: 45,
          },
          proposedChanges: {
            newStartTimeIso: '2026-12-21T15:00:00.000Z',
            newEndTimeIso: '2026-12-21T15:45:00.000Z',
            newRoomId: 'room-1',
          },
          now: new Date('2026-12-18T10:00:00.000Z'),
        }),
        status: 'SUCCEEDED' as const,
        executionResult: {
          status: 'SUCCEEDED' as const,
          appointmentId: 'appt-1',
          appointmentVersion: 2,
          appointmentStatus: 'RESCHEDULED' as const,
          errorCode: null,
          message: 'Rescheduled',
          recordedAtIso: '2026-12-18T10:02:00.000Z',
        },
      };

      const rsDenied = await modificationService.executeConfirmedReschedule({
        operation: rescheduleOp,
        trustedContext: { ...ownerCtx, actorId: 'user-other-2' },
      });
      expect(rsDenied.status).toBe('UNAUTHORIZED');

      const cancelOp = {
        ...modLifecycle.createCancelProposal({
          operationId: 'op-cn-sec-1',
          trustedContext: ownerCtx,
          originalAppointment: {
            appointmentId: 'appt-1',
            expectedVersion: 1,
            status: 'SCHEDULED',
            clientId: 'client-1',
            clientDisplayLabel: 'Carlos Perez',
            therapistId: 'therapist-1',
            therapistDisplayLabel: 'Maria Gomez',
            roomId: 'room-1',
            serviceType: AppointmentTypeEnum.TREATMENT,
            facilityId: ownerCtx.facilityId,
            facilityTimeZone: 'America/La_Paz',
            startTimeIso: '2026-12-20T14:00:00.000Z',
            endTimeIso: '2026-12-20T14:45:00.000Z',
            durationMinutes: 45,
          },
          reason: 'No podra asistir',
          now: new Date('2026-12-18T10:00:00.000Z'),
        }),
        status: 'SUCCEEDED' as const,
        executionResult: {
          status: 'SUCCEEDED' as const,
          appointmentId: 'appt-1',
          appointmentVersion: 2,
          appointmentStatus: 'CANCELLED' as const,
          errorCode: null,
          message: 'Cancelled',
          recordedAtIso: '2026-12-18T10:03:00.000Z',
        },
      };

      const cnRevoked = await modificationService.executeConfirmedCancel({
        operation: cancelOp,
        trustedContext: { ...ownerCtx, permissions: [PERMISSIONS.APPOINTMENTS.UPDATE] },
      });
      expect(cnRevoked.status).toBe('UNAUTHORIZED');

      await moduleRef.close();
    });
  });
});
