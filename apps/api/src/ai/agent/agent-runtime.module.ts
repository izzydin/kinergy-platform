import { DynamicModule, Module, OnModuleInit, Optional } from '@nestjs/common';
import {
  AI_CONVERSATION_REPOSITORY_PORT,
  IAiConversationRepositoryPort,
} from '@kinergy-platform/core';
import { AI_CONFIG_TOKEN } from '../ai.tokens';
import type { AiConfiguration } from '../config/ai.config';
import { AI_RUN_TRACER_PORT, type IAiRunTracerPort } from '../observability/ai-run-tracer.port';
import { PrismaService } from '../../platform/persistence/prisma/prisma.service';
import { SchedulingModule } from '../../scheduling/scheduling.module';
import { SchedulingClarificationGraph } from './graphs/scheduling-clarification.graph';
import { InMemoryLangGraphCheckpointerAdapter } from './adapters/in-memory-langgraph-checkpointer.adapter';
import { InMemorySchedulingBookingOperationStoreAdapter } from './adapters/in-memory-scheduling-booking-operation-store.adapter';
import { LangGraphRuntimeAdapter } from './adapters/langgraph-runtime.adapter';
import { PrismaLangGraphCheckpointerAdapter } from './adapters/prisma-langgraph-checkpointer.adapter';
import { PrismaSchedulingBookingOperationStoreAdapter } from './adapters/prisma-scheduling-booking-operation-store.adapter';
import {
  ILangGraphCheckpointerProvider,
  LANGGRAPH_CHECKPOINTER_PROVIDER,
} from './ports/langgraph-checkpointer.port';
import { ILangGraphDefinition, LANGGRAPH_DEFINITIONS } from './ports/langgraph-definition.port';
import { LANGGRAPH_EXECUTION_PORT } from './ports/langgraph-execution.port';
import { LANGGRAPH_RUNTIME_PORT } from './ports/langgraph-runtime.port';
import { LangGraphExecutionService } from './services/langgraph-execution.service';
import { LangGraphRegistryService } from './services/langgraph-registry.service';
import { SchedulingConversationContinuityService } from './services/scheduling-conversation-continuity.service';
import { SchedulingTurnRouterService } from './services/scheduling-turn-router.service';
import { SchedulingRoutingClassifierService } from './services/scheduling-routing-classifier.service';
import { SchedulingIntentExtractorService } from './services/scheduling-intent-extractor.service';
import { ClientModuleLookupAdapter } from './adapters/client-module-lookup.adapter';
import { IdentityProfessionalLookupAdapter } from './adapters/identity-professional-lookup.adapter';
import {
  SCHEDULING_CLIENT_LOOKUP_PORT,
  SCHEDULING_PROFESSIONAL_LOOKUP_PORT,
} from './ports/scheduling-identity-lookup.port';
import { SCHEDULING_APPOINTMENT_DISCOVERY_PORT } from './ports/scheduling-appointment-discovery.port';
import { SCHEDULING_AVAILABILITY_PORT } from './ports/scheduling-availability.port';
import { SCHEDULING_BOOKING_OPERATION_STORE_PORT } from './ports/scheduling-booking-operation-store.port';
import { SCHEDULING_BOOKING_PORT } from './ports/scheduling-booking.port';
import { SCHEDULING_MODIFICATION_EXECUTION_PORT } from './ports/scheduling-modification-execution.port';
import { SchedulingAppointmentDiscoveryService } from './services/scheduling-appointment-discovery.service';
import { SchedulingAvailabilityService } from './services/scheduling-availability.service';
import { SchedulingBookingService } from './services/scheduling-booking.service';
import { SchedulingIdentityResolverService } from './services/scheduling-identity-resolver.service';
import { SchedulingModificationExecutionService } from './services/scheduling-modification-execution.service';
import { SchedulingToolBoundaryService } from './services/scheduling-tool-boundary.service';
import { SchedulingToolRegistryService } from './services/scheduling-tool-registry.service';
import { CancelAppointmentToolHandler } from './tools/cancel-appointment.tool';
import { CheckAppointmentAvailabilityToolHandler } from './tools/check-appointment-availability.tool';
import { CreateAppointmentToolHandler } from './tools/create-appointment.tool';
import { FindAppointmentsToolHandler } from './tools/find-appointments.tool';
import { RescheduleAppointmentToolHandler } from './tools/reschedule-appointment.tool';
import { ListKinesiologyServiceTypesToolHandler } from './tools/list-kinesiology-service-types.tool';
import {
  GetClientByIdToolHandler,
  GetProfessionalByIdToolHandler,
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
} from './tools/scheduling-identity-tools';
import { SchedulingEntityNormalizerService } from './services/scheduling-entity-normalizer.service';
import { SCHEDULING_EXTRACTION_PORT } from './ports/scheduling-extraction.port';
import { TrustedExecutionContextService } from './security/trusted-execution-context.service';

export function createCheckpointerProvider(
  config: AiConfiguration,
  prisma?: PrismaService,
  runTracer?: IAiRunTracerPort,
): ILangGraphCheckpointerProvider {
  const provider = config.langgraphCheckpointerProvider;
  if (provider !== 'memory' && provider !== 'postgres') {
    throw new Error(
      `Invalid LANGGRAPH_CHECKPOINTER_PROVIDER '${String(provider)}'. Expected 'memory' or 'postgres'.`,
    );
  }
  if (process.env['NODE_ENV'] === 'production' && provider === 'memory') {
    throw new Error(
      "LANGGRAPH_CHECKPOINTER_PROVIDER cannot be 'memory' in production; use 'postgres'.",
    );
  }
  if (provider === 'postgres') {
    if (!prisma) {
      throw new Error(
        'PostgreSQL checkpointer requires PrismaService / DATABASE_URL to be configured.',
      );
    }
    return new PrismaLangGraphCheckpointerAdapter(prisma, runTracer);
  }
  return new InMemoryLangGraphCheckpointerAdapter();
}

/**
 * NestJS module encapsulating LangGraph.js runtime, checkpointer, graph registry, and execution boundary.
 * Imported once by AiModule to guarantee a single runtime instance without circular dependencies.
 */
@Module({
  imports: [SchedulingModule],
  providers: [
    {
      provide: LANGGRAPH_CHECKPOINTER_PROVIDER,
      useFactory: (config: AiConfiguration, prisma?: PrismaService, runTracer?: IAiRunTracerPort) =>
        createCheckpointerProvider(config, prisma, runTracer),
      inject: [
        AI_CONFIG_TOKEN,
        { token: PrismaService, optional: true },
        { token: AI_RUN_TRACER_PORT, optional: true },
      ],
    },
    LangGraphRuntimeAdapter,
    {
      provide: LANGGRAPH_RUNTIME_PORT,
      useExisting: LangGraphRuntimeAdapter,
    },
    LangGraphRegistryService,
    LangGraphExecutionService,
    {
      provide: LANGGRAPH_EXECUTION_PORT,
      useExisting: LangGraphExecutionService,
    },
    TrustedExecutionContextService,
    SchedulingConversationContinuityService,
    SchedulingTurnRouterService,
    SchedulingRoutingClassifierService,
    SchedulingIntentExtractorService,
    SchedulingEntityNormalizerService,
    SchedulingToolBoundaryService,
    ClientModuleLookupAdapter,
    {
      provide: SCHEDULING_CLIENT_LOOKUP_PORT,
      useExisting: ClientModuleLookupAdapter,
    },
    IdentityProfessionalLookupAdapter,
    {
      provide: SCHEDULING_PROFESSIONAL_LOOKUP_PORT,
      useExisting: IdentityProfessionalLookupAdapter,
    },
    SearchClientsToolHandler,
    GetClientByIdToolHandler,
    SearchProfessionalsToolHandler,
    GetProfessionalByIdToolHandler,
    ListKinesiologyServiceTypesToolHandler,
    CheckAppointmentAvailabilityToolHandler,
    FindAppointmentsToolHandler,
    CreateAppointmentToolHandler,
    RescheduleAppointmentToolHandler,
    CancelAppointmentToolHandler,
    SchedulingToolRegistryService,
    SchedulingIdentityResolverService,
    SchedulingClarificationGraph,
    SchedulingAppointmentDiscoveryService,
    {
      provide: SCHEDULING_APPOINTMENT_DISCOVERY_PORT,
      useExisting: SchedulingAppointmentDiscoveryService,
    },
    SchedulingAvailabilityService,
    {
      provide: SCHEDULING_AVAILABILITY_PORT,
      useExisting: SchedulingAvailabilityService,
    },
    SchedulingBookingService,
    {
      provide: SCHEDULING_BOOKING_PORT,
      useExisting: SchedulingBookingService,
    },
    SchedulingModificationExecutionService,
    {
      provide: SCHEDULING_MODIFICATION_EXECUTION_PORT,
      useExisting: SchedulingModificationExecutionService,
    },
    {
      provide: SCHEDULING_BOOKING_OPERATION_STORE_PORT,
      useFactory: (prisma?: PrismaService) =>
        prisma
          ? new PrismaSchedulingBookingOperationStoreAdapter(prisma)
          : new InMemorySchedulingBookingOperationStoreAdapter(),
      inject: [{ token: PrismaService, optional: true }],
    },
    {
      provide: SCHEDULING_EXTRACTION_PORT,
      useExisting: SchedulingIntentExtractorService,
    },
  ],
  exports: [
    LANGGRAPH_CHECKPOINTER_PROVIDER,
    LANGGRAPH_RUNTIME_PORT,
    LangGraphRuntimeAdapter,
    LangGraphRegistryService,
    LANGGRAPH_EXECUTION_PORT,
    LangGraphExecutionService,
    TrustedExecutionContextService,
    SchedulingConversationContinuityService,
    SchedulingTurnRouterService,
    SchedulingRoutingClassifierService,
    SCHEDULING_EXTRACTION_PORT,
    SchedulingIntentExtractorService,
    SchedulingEntityNormalizerService,
    SchedulingToolBoundaryService,
    SCHEDULING_CLIENT_LOOKUP_PORT,
    SCHEDULING_PROFESSIONAL_LOOKUP_PORT,
    SearchClientsToolHandler,
    GetClientByIdToolHandler,
    SearchProfessionalsToolHandler,
    GetProfessionalByIdToolHandler,
    ListKinesiologyServiceTypesToolHandler,
    CheckAppointmentAvailabilityToolHandler,
    FindAppointmentsToolHandler,
    CreateAppointmentToolHandler,
    RescheduleAppointmentToolHandler,
    CancelAppointmentToolHandler,
    SchedulingToolRegistryService,
    SchedulingIdentityResolverService,
    SchedulingClarificationGraph,
    SCHEDULING_APPOINTMENT_DISCOVERY_PORT,
    SchedulingAppointmentDiscoveryService,
    SCHEDULING_AVAILABILITY_PORT,
    SchedulingAvailabilityService,
    SCHEDULING_BOOKING_PORT,
    SCHEDULING_MODIFICATION_EXECUTION_PORT,
    SCHEDULING_BOOKING_OPERATION_STORE_PORT,
    SchedulingBookingService,
    SchedulingModificationExecutionService,
    RescheduleAppointmentToolHandler,
    CancelAppointmentToolHandler,
  ],
})
export class AgentRuntimeModule implements OnModuleInit {
  constructor(
    @Optional()
    private readonly registry?: LangGraphRegistryService,
    @Optional()
    private readonly clarificationGraph?: SchedulingClarificationGraph,
  ) {}

  public onModuleInit(): void {
    if (
      this.registry &&
      this.clarificationGraph &&
      !this.registry.has(this.clarificationGraph.graphId)
    ) {
      this.registry.register(this.clarificationGraph);
    }
  }
  public static register(
    config: AiConfiguration,
    @Optional() prisma?: PrismaService,
    definitions: readonly ILangGraphDefinition<unknown, unknown>[] = [],
    @Optional() conversationRepo?: IAiConversationRepositoryPort,
  ): DynamicModule {
    return {
      module: AgentRuntimeModule,
      providers: [
        {
          provide: AI_CONFIG_TOKEN,
          useValue: config,
        },
        ...(conversationRepo
          ? [
              {
                provide: AI_CONVERSATION_REPOSITORY_PORT,
                useValue: conversationRepo,
              },
            ]
          : []),
        {
          provide: LANGGRAPH_CHECKPOINTER_PROVIDER,
          useFactory: () => createCheckpointerProvider(config, prisma),
        },
        {
          provide: LANGGRAPH_DEFINITIONS,
          useValue: definitions,
        },
        LangGraphRuntimeAdapter,
        {
          provide: LANGGRAPH_RUNTIME_PORT,
          useExisting: LangGraphRuntimeAdapter,
        },
        LangGraphRegistryService,
        LangGraphExecutionService,
        {
          provide: LANGGRAPH_EXECUTION_PORT,
          useExisting: LangGraphExecutionService,
        },
        TrustedExecutionContextService,
        SchedulingConversationContinuityService,
        SchedulingTurnRouterService,
        SchedulingRoutingClassifierService,
        SchedulingIntentExtractorService,
        SchedulingEntityNormalizerService,
        SchedulingToolBoundaryService,
        ClientModuleLookupAdapter,
        {
          provide: SCHEDULING_CLIENT_LOOKUP_PORT,
          useExisting: ClientModuleLookupAdapter,
        },
        IdentityProfessionalLookupAdapter,
        {
          provide: SCHEDULING_PROFESSIONAL_LOOKUP_PORT,
          useExisting: IdentityProfessionalLookupAdapter,
        },
        SearchClientsToolHandler,
        GetClientByIdToolHandler,
        SearchProfessionalsToolHandler,
        GetProfessionalByIdToolHandler,
        ListKinesiologyServiceTypesToolHandler,
        CheckAppointmentAvailabilityToolHandler,
        FindAppointmentsToolHandler,
        CreateAppointmentToolHandler,
        SchedulingToolRegistryService,
        SchedulingIdentityResolverService,
        SchedulingAppointmentDiscoveryService,
        {
          provide: SCHEDULING_APPOINTMENT_DISCOVERY_PORT,
          useExisting: SchedulingAppointmentDiscoveryService,
        },
        SchedulingAvailabilityService,
        {
          provide: SCHEDULING_AVAILABILITY_PORT,
          useExisting: SchedulingAvailabilityService,
        },
        SchedulingBookingService,
        {
          provide: SCHEDULING_BOOKING_PORT,
          useExisting: SchedulingBookingService,
        },
        {
          provide: SCHEDULING_BOOKING_OPERATION_STORE_PORT,
          useFactory: () =>
            prisma
              ? new PrismaSchedulingBookingOperationStoreAdapter(prisma)
              : new InMemorySchedulingBookingOperationStoreAdapter(),
        },
        {
          provide: SCHEDULING_EXTRACTION_PORT,
          useExisting: SchedulingIntentExtractorService,
        },
      ],
      exports: [
        LANGGRAPH_CHECKPOINTER_PROVIDER,
        LANGGRAPH_RUNTIME_PORT,
        LangGraphRuntimeAdapter,
        LangGraphRegistryService,
        LANGGRAPH_EXECUTION_PORT,
        LangGraphExecutionService,
        TrustedExecutionContextService,
        SchedulingConversationContinuityService,
        SchedulingTurnRouterService,
        SchedulingRoutingClassifierService,
        SCHEDULING_EXTRACTION_PORT,
        SchedulingIntentExtractorService,
        SchedulingEntityNormalizerService,
        SchedulingToolBoundaryService,
        SCHEDULING_CLIENT_LOOKUP_PORT,
        SCHEDULING_PROFESSIONAL_LOOKUP_PORT,
        SearchClientsToolHandler,
        GetClientByIdToolHandler,
        SearchProfessionalsToolHandler,
        GetProfessionalByIdToolHandler,
        ListKinesiologyServiceTypesToolHandler,
        CheckAppointmentAvailabilityToolHandler,
        FindAppointmentsToolHandler,
        CreateAppointmentToolHandler,
        SchedulingToolRegistryService,
        SchedulingIdentityResolverService,
        SCHEDULING_APPOINTMENT_DISCOVERY_PORT,
        SchedulingAppointmentDiscoveryService,
        SCHEDULING_AVAILABILITY_PORT,
        SchedulingAvailabilityService,
        SCHEDULING_BOOKING_PORT,
        SCHEDULING_BOOKING_OPERATION_STORE_PORT,
        SchedulingBookingService,
      ],
    };
  }
}
