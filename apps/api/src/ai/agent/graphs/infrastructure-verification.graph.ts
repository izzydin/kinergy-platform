import { Injectable } from '@nestjs/common';
import { Annotation, END, START, StateGraph, interrupt } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import type { CompiledGraphHandle, ILangGraphDefinition } from '../ports/langgraph-definition.port';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';

export const INFRASTRUCTURE_VERIFICATION_GRAPH_ID = 'ai.infrastructure.verification';

export interface InfrastructureVerificationInput {
  readonly payload: string;
  readonly simulateInterrupt?: boolean;
}

export interface InfrastructureVerificationOutput {
  readonly payload: string;
  readonly trace: readonly string[];
  readonly observedTenantId: string;
  readonly observedActorId: string;
  readonly observedExecutionId: string;
  readonly resumedValue?: unknown;
}

const VerificationState = Annotation.Root({
  payload: Annotation<string>(),
  simulateInterrupt: Annotation<boolean>({
    reducer: (_prev, next) => next,
    default: () => false,
  }),
  trace: Annotation<string[]>({
    reducer: (prev, next) => [...prev, ...next],
    default: () => [],
  }),
  observedTenantId: Annotation<string>({
    reducer: (_prev, next) => next,
    default: () => '',
  }),
  observedActorId: Annotation<string>({
    reducer: (_prev, next) => next,
    default: () => '',
  }),
  observedExecutionId: Annotation<string>({
    reducer: (_prev, next) => next,
    default: () => '',
  }),
  resumedValue: Annotation<unknown>({
    reducer: (_prev, next) => next,
    default: () => undefined,
  }),
});

/**
 * Minimal synthetic infrastructure verification graph (entry -> process -> exit).
 * Contains zero domain, LLM, or scheduling logic; used solely to verify LangGraph compilation,
 * checkpointing, interrupt/resume, and trusted backend context propagation.
 */
@Injectable()
export class InfrastructureVerificationGraph implements ILangGraphDefinition<
  InfrastructureVerificationInput,
  InfrastructureVerificationOutput
> {
  public readonly graphId = INFRASTRUCTURE_VERIFICATION_GRAPH_ID;
  public readonly description =
    'Synthetic 3-node infrastructure verification graph (no domain or LLM behavior).';
  public readonly requiresCheckpointer = true;

  public buildAndCompile(
    checkpointer?: BaseCheckpointSaver,
  ): CompiledGraphHandle<InfrastructureVerificationInput, InfrastructureVerificationOutput> {
    const graph = new StateGraph(VerificationState)
      .addNode('entry', (_state, config) => {
        const trusted = (
          config?.configurable as { trustedContext?: TrustedGraphExecutionContext } | undefined
        )?.trustedContext;

        return {
          trace: ['entry'],
          observedTenantId: trusted?.tenantId ?? '',
          observedActorId: trusted?.actorId ?? '',
          observedExecutionId: trusted?.executionId ?? '',
        };
      })
      .addNode('process', (state) => {
        let resumedValue = state.resumedValue;
        if (state.simulateInterrupt) {
          resumedValue = interrupt({
            kind: 'INFRASTRUCTURE_CHECK',
            payload: state.payload,
          });
        }
        return {
          payload: `processed:${state.payload}`,
          trace: ['process'],
          resumedValue,
        };
      })
      .addNode('exit', () => ({
        trace: ['exit'],
      }))
      .addEdge(START, 'entry')
      .addEdge('entry', 'process')
      .addEdge('process', 'exit')
      .addEdge('exit', END);

    return graph.compile({ checkpointer }) as unknown as CompiledGraphHandle<
      InfrastructureVerificationInput,
      InfrastructureVerificationOutput
    >;
  }
}
