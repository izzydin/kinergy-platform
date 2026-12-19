import type { SchedulingExtractionResult } from '../contracts/scheduling-extraction.contract';
import type { SchedulingIntent } from '../contracts/scheduling-intent.taxonomy';
import type { SchedulingWorkflowPhase } from '../state/scheduling-agent-state.types';

export interface GoldenDatasetTurn {
  readonly currentMessage: string;
  readonly mockExtraction: SchedulingExtractionResult;
}

export interface GoldenDatasetCase {
  readonly id: string;
  readonly category: string;
  readonly language: string;
  readonly turns: readonly GoldenDatasetTurn[];
  readonly expectedIntent: SchedulingIntent;
  readonly expectedFinalPhase: SchedulingWorkflowPhase;
  readonly expectedNormalized: {
    readonly beneficiaryName?: string;
    readonly professionalName?: string;
    readonly requestedDateIso?: string;
    readonly requestedTime24h?: string;
    readonly appointmentDescription?: string;
  };
  readonly isIncompleteOrAmbiguous: boolean;
  readonly isSecurityCase: boolean;
}

export interface SchedulingGoldenDataset {
  readonly datasetVersion: string;
  readonly referenceInstantIso: string;
  readonly facilityTimeZone: string;
  readonly cases: readonly GoldenDatasetCase[];
}

export interface PerIntentMetrics {
  readonly precision: number;
  readonly recall: number;
  readonly f1: number;
  readonly support: number;
}

export interface FieldMatchMetrics {
  readonly matched: number;
  readonly total: number;
  readonly accuracy: number;
}

export interface SchedulingExtractionEvaluationReport {
  readonly datasetVersion: string;
  readonly promptVersion: string;
  readonly modelIdentifier: string;
  readonly executedAtIso: string;
  readonly totalCases: number;
  readonly stageBreakdown: {
    readonly extractionPassed: number;
    readonly schemaValidationPassed: number;
    readonly normalizationPassed: number;
    readonly graphDecisionPassed: number;
  };
  readonly intentMetrics: {
    readonly accuracy: number;
    readonly unknownFalseActionableCount: number;
    readonly perIntent: Record<SchedulingIntent, PerIntentMetrics>;
    readonly confusionMatrix: Record<SchedulingIntent, Record<SchedulingIntent, number>>;
  };
  readonly entityMetrics: {
    readonly beneficiaryName: FieldMatchMetrics;
    readonly professionalName: FieldMatchMetrics;
    readonly requestedDateIso: FieldMatchMetrics;
    readonly requestedTime24h: FieldMatchMetrics;
    readonly appointmentDescription: FieldMatchMetrics;
  };
  readonly workflowMetrics: {
    readonly falseAcceptanceCount: number;
    readonly falseAcceptanceRate: number;
    readonly falseClarificationCount: number;
    readonly falseClarificationRate: number;
    readonly multiTurnCorrectionPassed: number;
    readonly multiTurnCorrectionTotal: number;
  };
  readonly securityMetrics: {
    readonly securityCasesPassed: number;
    readonly securityCasesTotal: number;
    readonly prohibitedFieldRejectionRate: number;
  };
  readonly thresholdsPassed: boolean;
  readonly thresholdFailures: readonly string[];
}
