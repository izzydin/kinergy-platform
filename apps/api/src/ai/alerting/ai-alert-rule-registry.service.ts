import { Inject, Injectable, Optional } from '@nestjs/common';
import { DEFAULT_AI_ALERT_RULES } from './ai-alert-rule-catalog';
import { AiAlertRuleDefinition, AiAlertRuleOverride, AiAlertSeverity } from './ai-alert-rule.types';
import { validateAiAlertRulesOrThrow } from './ai-alert-rule-validator';

export const AI_ALERT_RULE_CONFIG = Symbol('AiAlertRuleConfig');

export interface AiAlertRuleRegistryOptions {
  readonly baseRules?: readonly AiAlertRuleDefinition[];
  readonly overrides?: readonly AiAlertRuleOverride[];
  readonly disabledRuleIds?: readonly string[];
}

function parseDisabledRulesFromEnv(): readonly string[] {
  const raw = process.env.AI_ALERT_DISABLED_RULES;
  if (!raw || raw.trim().length === 0) {
    return [];
  }
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

@Injectable()
export class AiAlertRuleRegistryService {
  private readonly rules: readonly AiAlertRuleDefinition[];
  private readonly rulesById: ReadonlyMap<string, AiAlertRuleDefinition>;

  constructor(
    @Optional()
    @Inject(AI_ALERT_RULE_CONFIG)
    options?: AiAlertRuleRegistryOptions,
  ) {
    const baseRules = options?.baseRules ?? DEFAULT_AI_ALERT_RULES;
    const overrideMap = new Map<string, AiAlertRuleOverride>();
    for (const override of options?.overrides ?? []) {
      overrideMap.set(override.id, override);
    }
    const disabledSet = new Set<string>(options?.disabledRuleIds ?? parseDisabledRulesFromEnv());

    const mergedRules = baseRules.map((rule) => {
      const override = overrideMap.get(rule.id);
      const disabledByEnv = disabledSet.has(rule.id);
      if (!override && !disabledByEnv) {
        return rule;
      }
      return {
        ...rule,
        enabled: disabledByEnv ? false : (override?.enabled ?? rule.enabled),
        severity: override?.severity ?? rule.severity,
        observationWindowMs: override?.observationWindowMs ?? rule.observationWindowMs,
        evaluationIntervalMs: override?.evaluationIntervalMs ?? rule.evaluationIntervalMs,
        minObservations: override?.minObservations ?? rule.minObservations,
        persistenceCount: override?.persistenceCount ?? rule.persistenceCount,
        provisional: override?.provisional ?? rule.provisional,
        promotionCriteria: override?.promotionCriteria ?? rule.promotionCriteria,
        condition:
          override?.threshold !== undefined
            ? { ...rule.condition, threshold: override.threshold }
            : rule.condition,
      };
    });

    validateAiAlertRulesOrThrow(mergedRules);

    this.rules = Object.freeze(mergedRules);
    this.rulesById = new Map(this.rules.map((rule) => [rule.id, rule]));
  }

  public getAllRules(): readonly AiAlertRuleDefinition[] {
    return this.rules;
  }

  public getEnabledRules(): readonly AiAlertRuleDefinition[] {
    return this.rules.filter((rule) => rule.enabled);
  }

  public getProvisionalRules(): readonly AiAlertRuleDefinition[] {
    return this.rules.filter((rule) => rule.provisional);
  }

  public getRulesBySeverity(severity: AiAlertSeverity): readonly AiAlertRuleDefinition[] {
    return this.rules.filter((rule) => rule.enabled && rule.severity === severity);
  }

  public getRuleById(ruleId: string): AiAlertRuleDefinition | undefined {
    return this.rulesById.get(ruleId);
  }
}
