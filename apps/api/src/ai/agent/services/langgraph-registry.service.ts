import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  GraphCompilationException,
  GraphConstructionException,
  GraphDuplicateRegistrationException,
  GraphNotFoundException,
  InvalidGraphExecutionConfigException,
} from '../errors/langgraph-runtime.exceptions';
import {
  ILangGraphCheckpointerProvider,
  LANGGRAPH_CHECKPOINTER_PROVIDER,
} from '../ports/langgraph-checkpointer.port';
import {
  CompiledGraphHandle,
  ILangGraphDefinition,
  LANGGRAPH_DEFINITIONS,
} from '../ports/langgraph-definition.port';

interface RegisteredGraphEntry {
  readonly definition: ILangGraphDefinition<unknown, unknown>;
  readonly compiled: CompiledGraphHandle<unknown, unknown>;
}

/**
 * Controlled registry and compiler for LangGraph workflows.
 * Compiles each registered graph once using the configured checkpointer and caches it for reuse.
 */
@Injectable()
export class LangGraphRegistryService {
  private readonly logger = new Logger(LangGraphRegistryService.name);
  private readonly entries = new Map<string, RegisteredGraphEntry>();

  constructor(
    @Inject(LANGGRAPH_CHECKPOINTER_PROVIDER)
    private readonly checkpointerProvider: ILangGraphCheckpointerProvider,
    @Optional()
    @Inject(LANGGRAPH_DEFINITIONS)
    definitions?: readonly ILangGraphDefinition<unknown, unknown>[],
  ) {
    if (definitions && definitions.length > 0) {
      for (const definition of definitions) {
        this.register(definition);
      }
    }
  }

  public register<TInput, TOutput>(definition: ILangGraphDefinition<TInput, TOutput>): void {
    const graphId = typeof definition?.graphId === 'string' ? definition.graphId.trim() : '';
    if (!graphId) {
      throw new InvalidGraphExecutionConfigException(
        'Graph registration requires a non-empty graphId.',
      );
    }

    if (this.entries.has(graphId)) {
      throw new GraphDuplicateRegistrationException(graphId);
    }

    const useCheckpointer = definition.requiresCheckpointer !== false;
    const checkpointer = useCheckpointer ? this.checkpointerProvider.getCheckpointer() : undefined;

    let compiled: CompiledGraphHandle<TInput, TOutput>;
    try {
      compiled = definition.buildAndCompile(checkpointer);
    } catch (error: unknown) {
      const details = error instanceof Error ? error.message : 'Unknown error';
      if (details.toLowerCase().includes('compile')) {
        throw new GraphCompilationException(graphId, details);
      }
      throw new GraphConstructionException(graphId, details);
    }

    if (!compiled || typeof compiled.invoke !== 'function') {
      throw new GraphCompilationException(
        graphId,
        'Compiled graph handle is missing invoke() method.',
      );
    }

    this.entries.set(graphId, {
      definition: definition as ILangGraphDefinition<unknown, unknown>,
      compiled: compiled as CompiledGraphHandle<unknown, unknown>,
    });

    this.logger.log(
      `Registered and compiled LangGraph '${graphId}' (checkpointer=${useCheckpointer ? this.checkpointerProvider.getBackendType() : 'none'}).`,
    );
  }

  public getCompiled<TInput = Record<string, unknown>, TOutput = Record<string, unknown>>(
    graphId: string,
  ): CompiledGraphHandle<TInput, TOutput> {
    const normalized = graphId.trim();
    const entry = this.entries.get(normalized);
    if (!entry) {
      throw new GraphNotFoundException(normalized);
    }
    return entry.compiled as CompiledGraphHandle<TInput, TOutput>;
  }

  public has(graphId: string): boolean {
    return this.entries.has(graphId.trim());
  }

  public listGraphIds(): readonly string[] {
    return Array.from(this.entries.keys());
  }
}
