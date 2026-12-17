import { DynamicModule, Module, Optional } from '@nestjs/common';
import {
  AI_CONVERSATION_REPOSITORY_PORT,
  IAiConversationRepositoryPort,
} from '@kinergy-platform/core';
import { AI_CONFIG_TOKEN } from '../ai.tokens';
import type { AiConfiguration } from '../config/ai.config';
import { PrismaService } from '../../platform/persistence/prisma/prisma.service';
import { InMemoryLangGraphCheckpointerAdapter } from './adapters/in-memory-langgraph-checkpointer.adapter';
import { LangGraphRuntimeAdapter } from './adapters/langgraph-runtime.adapter';
import { PrismaLangGraphCheckpointerAdapter } from './adapters/prisma-langgraph-checkpointer.adapter';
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
import { TrustedExecutionContextService } from './security/trusted-execution-context.service';

export function createCheckpointerProvider(
  config: AiConfiguration,
  prisma?: PrismaService,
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
    return new PrismaLangGraphCheckpointerAdapter(prisma);
  }
  return new InMemoryLangGraphCheckpointerAdapter();
}

/**
 * NestJS module encapsulating LangGraph.js runtime, checkpointer, graph registry, and execution boundary.
 * Imported once by AiModule to guarantee a single runtime instance without circular dependencies.
 */
@Module({
  providers: [
    {
      provide: LANGGRAPH_CHECKPOINTER_PROVIDER,
      useFactory: (config: AiConfiguration, prisma?: PrismaService) =>
        createCheckpointerProvider(config, prisma),
      inject: [AI_CONFIG_TOKEN, { token: PrismaService, optional: true }],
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
  ],
})
export class AgentRuntimeModule {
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
      ],
    };
  }
}
