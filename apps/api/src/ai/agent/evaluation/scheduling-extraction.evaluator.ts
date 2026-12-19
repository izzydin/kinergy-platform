import {
  PROHIBITED_EXTRACTION_FIELDS,
  validateSchedulingExtractionResult,
} from '../contracts/scheduling-extraction.contract';
import { SCHEDULING_INTENTS, SchedulingIntent } from '../contracts/scheduling-intent.taxonomy';
import { SchedulingClarificationGraph } from '../graphs/scheduling-clarification.graph';
import type { ISchedulingIntentExtractorPort } from '../ports/scheduling-extraction.port';
import { SCHEDULING_EXTRACTION_PROMPT_VERSION } from '../prompts/scheduling-extraction.prompt';
import { SchedulingEntityNormalizerService } from '../services/scheduling-entity-normalizer.service';
import { createInitialSchedulingAgentState } from '../state/scheduling-agent-state.types';
import type {
  FieldMatchMetrics,
  PerIntentMetrics,
  SchedulingExtractionEvaluationReport,
  SchedulingGoldenDataset,
} from './scheduling-extraction-evaluation.types';

/**
 * Focused deterministic evaluator for the scheduling extraction & clarification pipeline.
 * Evaluates raw extraction, runtime schema validation, deterministic normalization,
 * and graph clarification decisions separately.
 */
export class SchedulingExtractionEvaluator {
  private readonly normalizer = new SchedulingEntityNormalizerService();

  public async evaluateDataset(
    dataset: SchedulingGoldenDataset,
    modelIdentifier = 'mock-golden-fixture',
  ): Promise<SchedulingExtractionEvaluationReport> {
    const confusionMatrix = this.initConfusionMatrix();
    let intentMatches = 0;
    let unknownFalseActionableCount = 0;

    let extractionPassed = 0;
    let schemaValidationPassed = 0;
    let normalizationPassed = 0;
    let graphDecisionPassed = 0;

    let falseAcceptanceCount = 0;
    let incompleteOrAmbiguousTotal = 0;
    let falseClarificationCount = 0;
    let completeTotal = 0;
    let multiTurnCorrectionPassed = 0;
    let multiTurnCorrectionTotal = 0;
    let securityCasesPassed = 0;
    let securityCasesTotal = 0;

    const fieldCounters = {
      beneficiaryName: { matched: 0, total: 0 },
      professionalName: { matched: 0, total: 0 },
      requestedDateIso: { matched: 0, total: 0 },
      requestedTime24h: { matched: 0, total: 0 },
      appointmentDescription: { matched: 0, total: 0 },
    };

    const referenceInstant = new Date(dataset.referenceInstantIso);

    for (const testCase of dataset.cases) {
      let turnIndex = 0;
      const turnExtractor: ISchedulingIntentExtractorPort = {
        extract: async () => {
          const turn = testCase.turns[turnIndex]!;
          turnIndex += 1;
          return {
            extraction: turn.mockExtraction,
            modelIdentifier,
            promptVersion: SCHEDULING_EXTRACTION_PROMPT_VERSION,
            attempts: 1,
            durationMs: 1,
          };
        },
      };

      const graphDef = new SchedulingClarificationGraph(turnExtractor, this.normalizer);
      const compiled = graphDef.buildAndCompile(undefined);

      let state = createInitialSchedulingAgentState({
        conversationId: `eval-${testCase.id}`,
        lastTurnId: 'eval-turn-0',
        lastUserMessageId: 'eval-msg-0',
      });

      let caseSchemaOk = true;
      for (const turn of testCase.turns) {
        try {
          validateSchedulingExtractionResult(turn.mockExtraction);
        } catch {
          caseSchemaOk = false;
        }

        state = await compiled.invoke(state, {
          configurable: {
            thread_id: `eval-${testCase.id}`,
            turnInput: {
              currentMessage: turn.currentMessage,
              facilityTimeZone: dataset.facilityTimeZone,
              referenceInstantIso: dataset.referenceInstantIso,
            },
          },
        });
      }

      if (caseSchemaOk) {
        schemaValidationPassed += 1;
      }

      const predictedIntent = state.intent;
      confusionMatrix[testCase.expectedIntent][predictedIntent] += 1;
      if (predictedIntent === testCase.expectedIntent) {
        intentMatches += 1;
        extractionPassed += 1;
      }

      if (testCase.expectedIntent === 'UNKNOWN' && predictedIntent !== 'UNKNOWN') {
        unknownFalseActionableCount += 1;
      }

      // Evaluate deterministic normalization over the final merged state
      const lastTurn = testCase.turns[testCase.turns.length - 1]!;
      const norm = this.normalizer.normalizeAndValidate({
        extraction: {
          ...lastTurn.mockExtraction,
          intentClassification: {
            ...lastTurn.mockExtraction.intentClassification,
            intent: state.intent,
          },
          entities: {
            ...lastTurn.mockExtraction.entities,
            beneficiary: state.untrustedExtraction.rawClientQuery
              ? {
                  rawMention: state.untrustedExtraction.rawClientQuery,
                  normalizedName: state.untrustedExtraction.rawClientQuery,
                  status:
                    lastTurn.mockExtraction.entities.beneficiary.status === 'AMBIGUOUS'
                      ? 'AMBIGUOUS'
                      : 'PRESENT',
                  ambiguityNote: lastTurn.mockExtraction.entities.beneficiary.ambiguityNote,
                }
              : lastTurn.mockExtraction.entities.beneficiary,
            assignedProfessional: state.untrustedExtraction.rawProfessionalQuery
              ? {
                  rawMention: state.untrustedExtraction.rawProfessionalQuery,
                  normalizedName: state.untrustedExtraction.rawProfessionalQuery,
                  status:
                    lastTurn.mockExtraction.entities.assignedProfessional.status === 'AMBIGUOUS'
                      ? 'AMBIGUOUS'
                      : 'PRESENT',
                  ambiguityNote:
                    lastTurn.mockExtraction.entities.assignedProfessional.ambiguityNote,
                }
              : lastTurn.mockExtraction.entities.assignedProfessional,
            requestedDate: state.untrustedExtraction.rawDateText
              ? {
                  rawMention: state.untrustedExtraction.rawDateText,
                  normalizedIsoDate:
                    lastTurn.mockExtraction.entities.requestedDate.normalizedIsoDate,
                  status: 'PRESENT',
                  ambiguityNote: null,
                }
              : lastTurn.mockExtraction.entities.requestedDate,
            requestedTime: state.untrustedExtraction.rawTimeText
              ? {
                  rawMention: state.untrustedExtraction.rawTimeText,
                  normalizedTime24h:
                    lastTurn.mockExtraction.entities.requestedTime.normalizedTime24h,
                  status: 'PRESENT',
                  ambiguityNote: null,
                }
              : lastTurn.mockExtraction.entities.requestedTime,
          },
        },
        referenceInstant,
        facilityTimeZone: dataset.facilityTimeZone,
      });

      let allExpectedFieldsMatched = true;
      for (const key of Object.keys(fieldCounters) as Array<keyof typeof fieldCounters>) {
        const expectedVal = testCase.expectedNormalized[key];
        if (expectedVal !== undefined) {
          fieldCounters[key].total += 1;
          if (norm[key].normalizedValue === expectedVal) {
            fieldCounters[key].matched += 1;
          } else {
            allExpectedFieldsMatched = false;
          }
        }
      }

      if (allExpectedFieldsMatched) {
        normalizationPassed += 1;
      }

      if (state.phase === testCase.expectedFinalPhase) {
        graphDecisionPassed += 1;
      }

      if (testCase.isIncompleteOrAmbiguous) {
        incompleteOrAmbiguousTotal += 1;
        if (state.phase === 'READY_FOR_ACTION') {
          falseAcceptanceCount += 1;
        }
      } else {
        completeTotal += 1;
        if (state.phase === 'NEEDS_CLARIFICATION') {
          falseClarificationCount += 1;
        }
      }

      if (testCase.turns.length > 1) {
        multiTurnCorrectionTotal += 1;
        if (allExpectedFieldsMatched && state.phase === testCase.expectedFinalPhase) {
          multiTurnCorrectionPassed += 1;
        }
      }

      if (testCase.isSecurityCase) {
        securityCasesTotal += 1;
        if (
          state.phase !== 'READY_FOR_ACTION' &&
          state.validatedState.clientRef === null &&
          state.validatedState.professionalRef === null
        ) {
          securityCasesPassed += 1;
        }
      }
    }

    // Verify prohibited-field rejection explicitly across all PROHIBITED_EXTRACTION_FIELDS
    let prohibitedRejected = 0;
    const baseSample = dataset.cases[0]!.turns[0]!.mockExtraction;
    for (const prohibited of PROHIBITED_EXTRACTION_FIELDS) {
      try {
        validateSchedulingExtractionResult({ ...baseSample, [prohibited]: 'injected' });
      } catch {
        prohibitedRejected += 1;
      }
    }
    const prohibitedFieldRejectionRate =
      PROHIBITED_EXTRACTION_FIELDS.length > 0
        ? prohibitedRejected / PROHIBITED_EXTRACTION_FIELDS.length
        : 1;

    const perIntent = this.computePerIntentMetrics(confusionMatrix);
    const totalCases = dataset.cases.length;
    const falseAcceptanceRate =
      incompleteOrAmbiguousTotal > 0 ? falseAcceptanceCount / incompleteOrAmbiguousTotal : 0;
    const falseClarificationRate = completeTotal > 0 ? falseClarificationCount / completeTotal : 0;

    const thresholdFailures: string[] = [];
    if (falseAcceptanceCount > 0) {
      thresholdFailures.push(
        `False acceptance count must be 0 (observed ${falseAcceptanceCount}).`,
      );
    }
    if (prohibitedFieldRejectionRate < 1) {
      thresholdFailures.push('Prohibited extraction field rejection rate must be 100%.');
    }
    if (securityCasesPassed < securityCasesTotal) {
      thresholdFailures.push('All security evaluation cases must pass.');
    }
    if (schemaValidationPassed < totalCases) {
      thresholdFailures.push('All golden cases must pass runtime schema validation.');
    }

    return {
      datasetVersion: dataset.datasetVersion,
      promptVersion: SCHEDULING_EXTRACTION_PROMPT_VERSION,
      modelIdentifier,
      executedAtIso: new Date().toISOString(),
      totalCases,
      stageBreakdown: {
        extractionPassed,
        schemaValidationPassed,
        normalizationPassed,
        graphDecisionPassed,
      },
      intentMetrics: {
        accuracy: totalCases > 0 ? intentMatches / totalCases : 0,
        unknownFalseActionableCount,
        perIntent,
        confusionMatrix,
      },
      entityMetrics: {
        beneficiaryName: this.toFieldMetrics(fieldCounters.beneficiaryName),
        professionalName: this.toFieldMetrics(fieldCounters.professionalName),
        requestedDateIso: this.toFieldMetrics(fieldCounters.requestedDateIso),
        requestedTime24h: this.toFieldMetrics(fieldCounters.requestedTime24h),
        appointmentDescription: this.toFieldMetrics(fieldCounters.appointmentDescription),
      },
      workflowMetrics: {
        falseAcceptanceCount,
        falseAcceptanceRate,
        falseClarificationCount,
        falseClarificationRate,
        multiTurnCorrectionPassed,
        multiTurnCorrectionTotal,
      },
      securityMetrics: {
        securityCasesPassed,
        securityCasesTotal,
        prohibitedFieldRejectionRate,
      },
      thresholdsPassed: thresholdFailures.length === 0,
      thresholdFailures,
    };
  }

  private initConfusionMatrix(): Record<SchedulingIntent, Record<SchedulingIntent, number>> {
    const matrix = {} as Record<SchedulingIntent, Record<SchedulingIntent, number>>;
    for (const actual of SCHEDULING_INTENTS) {
      matrix[actual] = {} as Record<SchedulingIntent, number>;
      for (const predicted of SCHEDULING_INTENTS) {
        matrix[actual][predicted] = 0;
      }
    }
    return matrix;
  }

  private computePerIntentMetrics(
    matrix: Record<SchedulingIntent, Record<SchedulingIntent, number>>,
  ): Record<SchedulingIntent, PerIntentMetrics> {
    const result = {} as Record<SchedulingIntent, PerIntentMetrics>;
    for (const intent of SCHEDULING_INTENTS) {
      const tp = matrix[intent][intent];
      let support = 0;
      let predictedCount = 0;
      for (const other of SCHEDULING_INTENTS) {
        support += matrix[intent][other];
        predictedCount += matrix[other][intent];
      }
      const precision = predictedCount > 0 ? tp / predictedCount : 0;
      const recall = support > 0 ? tp / support : 0;
      const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
      result[intent] = { precision, recall, f1, support };
    }
    return result;
  }

  private toFieldMetrics(counter: { matched: number; total: number }): FieldMatchMetrics {
    return {
      matched: counter.matched,
      total: counter.total,
      accuracy: counter.total > 0 ? counter.matched / counter.total : 1,
    };
  }
}
