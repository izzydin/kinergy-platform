export type InjectableFailureKind =
  | 'EMBEDDING_FAILURE'
  | 'VECTOR_RETRIEVAL_FAILURE'
  | 'FULLTEXT_RETRIEVAL_FAILURE'
  | 'RERANKER_FAILURE'
  | 'LLM_TIMEOUT'
  | 'TOOL_EXECUTION_FAILURE'
  | 'DATABASE_FAILURE'
  | 'CHECKPOINT_FAILURE'
  | 'LANGSMITH_DELIVERY_FAILURE'
  | 'INVALID_LANGSMITH_CREDENTIALS';

interface FailureRule {
  remainingCalls: number | 'ALWAYS';
  errorMessage: string;
}

export class ControlledFailureInjector {
  private readonly rules = new Map<InjectableFailureKind, FailureRule>();

  public inject(
    kind: InjectableFailureKind,
    options?: { once?: boolean; errorMessage?: string },
  ): void {
    this.rules.set(kind, {
      remainingCalls: options?.once === false ? 'ALWAYS' : 1,
      errorMessage: options?.errorMessage ?? `Injected test failure: ${kind}`,
    });
  }

  public maybeThrow(kind: InjectableFailureKind): void {
    const rule = this.rules.get(kind);
    if (!rule) return;
    if (rule.remainingCalls !== 'ALWAYS') {
      if (rule.remainingCalls <= 1) {
        this.rules.delete(kind);
      } else {
        this.rules.set(kind, { ...rule, remainingCalls: rule.remainingCalls - 1 });
      }
    }
    throw new Error(rule.errorMessage);
  }

  public hasActiveRule(kind: InjectableFailureKind): boolean {
    return this.rules.has(kind);
  }

  public clear(): void {
    this.rules.clear();
  }
}
