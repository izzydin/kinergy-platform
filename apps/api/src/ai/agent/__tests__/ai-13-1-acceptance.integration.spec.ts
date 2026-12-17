import { Test } from '@nestjs/testing';
import { DEFAULT_AI_CONFIG } from '../../config/ai.config';
import { PrismaService } from '../../../platform/persistence/prisma/prisma.service';
import {
  AgentRuntimeModule,
  ILangGraphDefinition,
  ILangGraphExecutionPort,
  INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
  InfrastructureVerificationGraph,
  InfrastructureVerificationInput,
  InfrastructureVerificationOutput,
  LANGGRAPH_CHECKPOINTER_PROVIDER,
  LANGGRAPH_EXECUTION_PORT,
  PrismaLangGraphCheckpointerAdapter,
  TrustedGraphExecutionContext,
} from '../index';

describe('AI-13.1.5 Complete Infrastructure Acceptance (NestJS + PostgreSQL)', () => {
  let prisma: PrismaService;
  const tenantId = `accept-tenant-${Date.now()}`;
  const otherTenantId = `accept-other-${Date.now()}`;
  const threadId = `accept-thread-${Date.now()}`;

  const trustedContext: TrustedGraphExecutionContext = {
    actorId: 'staff-receptionist-accept',
    tenantId,
    facilityId: null,
    roles: ['Receptionist'],
    permissions: ['appointments.create', 'appointments.read'],
    conversationId: threadId,
    executionId: 'exec-accept-1',
    correlationId: 'corr-accept-1',
  };

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.aiLanggraphCheckpointWrite.deleteMany({
      where: { tenantId: { in: [tenantId, otherTenantId] } },
    });
    await prisma.aiLanggraphCheckpoint.deleteMany({
      where: { tenantId: { in: [tenantId, otherTenantId] } },
    });
    await prisma.$disconnect();
  });

  it('executes full 12-step lifecycle: boot -> compile -> interrupt -> persist -> restart -> resume -> complete -> isolate -> cleanup', async () => {
    const pgConfig = {
      ...DEFAULT_AI_CONFIG,
      enabled: true,
      langgraphEnabled: true,
      langgraphCheckpointerProvider: 'postgres' as const,
      langgraphRecursionLimit: 10,
      langgraphExecutionTimeoutMs: 5000,
    };

    // 1-5: Boot NestJS runtime #1 with PostgreSQL checkpointer & verification graph
    const module1 = await Test.createTestingModule({
      imports: [
        AgentRuntimeModule.register(pgConfig, prisma, [
          new InfrastructureVerificationGraph() as unknown as ILangGraphDefinition<
            unknown,
            unknown
          >,
        ]),
      ],
    }).compile();

    const checkpointer1 = module1.get(LANGGRAPH_CHECKPOINTER_PROVIDER);
    expect(checkpointer1).toBeInstanceOf(PrismaLangGraphCheckpointerAdapter);
    expect(await checkpointer1.checkHealth()).toEqual({ isHealthy: true, backend: 'postgres' });

    const exec1 = module1.get<ILangGraphExecutionPort>(LANGGRAPH_EXECUTION_PORT);

    // 6-7: Execute graph and trigger interrupt() -> checkpoint persisted to PostgreSQL
    const interrupted = await exec1.execute<
      InfrastructureVerificationInput,
      InfrastructureVerificationOutput
    >({
      graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
      threadId,
      trustedContext,
      input: { payload: 'accept-payload', simulateInterrupt: true },
    });

    expect(interrupted.status).toBe('INTERRUPTED');
    expect(interrupted.lifecycleStatus).toBe('INTERRUPTED');
    expect(interrupted.interrupts).toEqual([
      { kind: 'INFRASTRUCTURE_CHECK', payload: 'accept-payload' },
    ]);

    // 8: Retrieve checkpoint state
    const snapshot1 = await exec1.getState<InfrastructureVerificationOutput>({
      graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
      threadId,
      trustedContext,
    });
    expect(snapshot1?.isInterrupted).toBe(true);
    expect(snapshot1?.values.observedTenantId).toBe(tenantId);

    // 9: Simulate application restart (shutdown runtime #1, boot runtime #2)
    await module1.close();

    const module2 = await Test.createTestingModule({
      imports: [
        AgentRuntimeModule.register(pgConfig, prisma, [
          new InfrastructureVerificationGraph() as unknown as ILangGraphDefinition<
            unknown,
            unknown
          >,
        ]),
      ],
    }).compile();

    const exec2 = module2.get<ILangGraphExecutionPort>(LANGGRAPH_EXECUTION_PORT);

    // Cross-tenant getState must return null (cannot read tenant1's thread)
    const crossTenantSnapshot = await exec2.getState<InfrastructureVerificationOutput>({
      graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
      threadId,
      trustedContext: { ...trustedContext, tenantId: otherTenantId },
    });
    expect(crossTenantSnapshot).toBeNull();

    // 10-11: Resume execution on runtime #2 and complete
    const resumed = await exec2.execute<
      InfrastructureVerificationInput,
      InfrastructureVerificationOutput
    >({
      graphId: INFRASTRUCTURE_VERIFICATION_GRAPH_ID,
      threadId,
      trustedContext: { ...trustedContext, executionId: 'exec-accept-resume-2' },
      resumePayload: { approvedBy: 'staff-receptionist-accept' },
    });

    expect(resumed.status).toBe('COMPLETED');
    expect(resumed.lifecycleStatus).toBe('COMPLETED');
    expect(resumed.output).toMatchObject({
      payload: 'processed:accept-payload',
      observedTenantId: tenantId,
      observedActorId: 'staff-receptionist-accept',
      resumedValue: { approvedBy: 'staff-receptionist-accept' },
    });

    // 12: Clean shutdown
    await module2.close();
  });
});
