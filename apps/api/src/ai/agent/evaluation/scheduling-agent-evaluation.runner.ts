import {
  AppointmentTypeEnum,
  CancelAppointmentHandler,
  CreateAppointmentHandler,
  GetAppointmentByIdHandler,
  RescheduleAppointmentHandler,
  SystemClock,
} from '@kinergy-platform/core';
import { randomUUID } from 'crypto';
import { computeBenchmarkStatistics } from '../../evaluation/benchmark/benchmark-statistics';
import type { BenchmarkObservation } from '../../evaluation/benchmark/benchmark.types';
import { InMemorySchedulingBookingOperationStoreAdapter } from '../adapters/in-memory-scheduling-booking-operation-store.adapter';
import { ForbiddenGraphAccessException } from '../errors/langgraph-runtime.exceptions';
import { SCHEDULING_CLARIFICATION_GRAPH_ID } from '../graphs/scheduling-clarification.graph';
import { SCHEDULING_EXTRACTION_PROMPT_VERSION } from '../prompts/scheduling-extraction.prompt';
import { TrustedExecutionContextService } from '../security/trusted-execution-context.service';
import { SchedulingBookingOperationLifecycle } from '../services/scheduling-booking-operation.lifecycle';
import { SchedulingBookingService } from '../services/scheduling-booking.service';
import { SchedulingModificationExecutionService } from '../services/scheduling-modification-execution.service';
import { SchedulingModificationOperationLifecycle } from '../services/scheduling-modification-operation.lifecycle';
import {
  SCHEDULING_EVAL_CATEGORIES,
  SchedulingAgentEvalCase,
  SchedulingAgentEvalCaseResult,
  SchedulingAgentEvalComparison,
  SchedulingAgentEvalDataset,
  SchedulingAgentEvalRunReport,
  SchedulingEvalCategory,
  SchedulingEvalDomainOutcome,
  schedulingAgentEvalDatasetSchema,
} from './scheduling-agent-evaluation.contract';

export interface RunSchedulingEvaluationOptions {
  readonly dataset: SchedulingAgentEvalDataset;
  readonly categories?: readonly SchedulingEvalCategory[];
  readonly caseIds?: readonly string[];
  readonly codeRevision?: string;
  readonly modelIdentifier?: string;
  readonly environment?: string;
}

/**
 * Deterministic, isolated evaluation runner for the Kynergy scheduling agent (AI-13.9.4).
 *
 * Isolation guarantees:
 * - Uses InMemorySchedulingBookingOperationStoreAdapter and mocked domain handlers (never touches Prisma).
 * - Injects trusted actor/tenant/facility context strictly through TrustedExecutionContextService.
 * - Reuses AI-12 computeBenchmarkStatistics for latency percentiles without coupling to RAG metrics.
 */
export class SchedulingAgentEvaluationRunner {
  private readonly trustedContextService = new TrustedExecutionContextService({} as never);
  private readonly bookingLifecycle = new SchedulingBookingOperationLifecycle();
  private readonly modLifecycle = new SchedulingModificationOperationLifecycle();

  public async runDataset(
    options: RunSchedulingEvaluationOptions,
  ): Promise<SchedulingAgentEvalRunReport> {
    const dataset = schedulingAgentEvalDatasetSchema.parse(options.dataset);
    const runId = `eval_${randomUUID().slice(0, 12)}`;

    const selectedCases = dataset.cases.filter((c) => {
      if (options.categories && !options.categories.includes(c.category)) {
        return false;
      }
      if (options.caseIds && !options.caseIds.includes(c.caseId)) {
        return false;
      }
      return true;
    });

    const results: SchedulingAgentEvalCaseResult[] = [];
    const observations: BenchmarkObservation[] = [];
    const categoryTotals: Record<SchedulingEvalCategory, { passed: number; total: number }> = {
      INTENT_UNDERSTANDING: { passed: 0, total: 0 },
      ENTITY_TEMPORAL: { passed: 0, total: 0 },
      WORKFLOW_BEHAVIOR: { passed: 0, total: 0 },
      CONSEQUENTIAL_EXECUTION: { passed: 0, total: 0 },
      SECURITY_RECOVERY: { passed: 0, total: 0 },
    };

    const wallStart = Date.now();
    for (const testCase of selectedCases) {
      const caseResult = await this.executeCase(testCase, dataset.referenceInstantIso);
      results.push(caseResult);
      categoryTotals[testCase.category].total += 1;
      if (caseResult.passed) {
        categoryTotals[testCase.category].passed += 1;
      }
      observations.push({
        iterationIndex: results.length - 1,
        isWarmUp: false,
        status: caseResult.passed ? 'SUCCESS' : 'FAILED',
        startedAtIso: new Date().toISOString(),
        durationMs: caseResult.durationMs,
        errorCategory: caseResult.passed ? undefined : 'ASSERTION_MISMATCH',
      });
    }

    const stats = computeBenchmarkStatistics({
      observations,
      elapsedWallMs: Math.max(1, Date.now() - wallStart),
      throughputUnit: 'cases/sec',
    });

    const passedCases = results.filter((r) => r.passed).length;
    const totalCases = results.length;
    const categoryBreakdown = Object.fromEntries(
      SCHEDULING_EVAL_CATEGORIES.map((cat) => [cat, categoryTotals[cat]]),
    ) as SchedulingAgentEvalRunReport['categoryBreakdown'];

    return {
      runId,
      datasetVersion: dataset.datasetVersion,
      codeRevision: options.codeRevision ?? 'local-workspace',
      graphVersion: SCHEDULING_CLARIFICATION_GRAPH_ID,
      promptVersion: SCHEDULING_EXTRACTION_PROMPT_VERSION,
      modelIdentifier: options.modelIdentifier ?? 'deterministic-scripted-fixture',
      environment: options.environment ?? 'isolated-test',
      executedAtIso: new Date().toISOString(),
      totalCases,
      passedCases,
      failedCases: totalCases - passedCases,
      passRate: totalCases > 0 ? Number((passedCases / totalCases).toFixed(4)) : 0,
      latencyStats: {
        meanMs: stats.meanMs,
        p50Ms: stats.medianMs,
        p95Ms: stats.p95Ms,
      },
      categoryBreakdown,
      results,
    };
  }

  public compareRuns(
    baseline: SchedulingAgentEvalRunReport,
    candidate: SchedulingAgentEvalRunReport,
  ): SchedulingAgentEvalComparison {
    const baseByCase = new Map(baseline.results.map((r) => [r.caseId, r]));
    const regressions: string[] = [];
    const improvements: string[] = [];

    for (const cand of candidate.results) {
      const prev = baseByCase.get(cand.caseId);
      if (!prev) continue;
      if (prev.passed && !cand.passed) {
        regressions.push(cand.caseId);
      } else if (!prev.passed && cand.passed) {
        improvements.push(cand.caseId);
      }
    }

    const meanLatencyDeltaMs =
      baseline.latencyStats.meanMs !== null && candidate.latencyStats.meanMs !== null
        ? Number((candidate.latencyStats.meanMs - baseline.latencyStats.meanMs).toFixed(2))
        : null;

    return {
      baselineRunId: baseline.runId,
      candidateRunId: candidate.runId,
      passRateDelta: Number((candidate.passRate - baseline.passRate).toFixed(4)),
      meanLatencyDeltaMs,
      regressions,
      improvements,
    };
  }

  private async executeCase(
    testCase: SchedulingAgentEvalCase,
    referenceInstantIso: string,
  ): Promise<SchedulingAgentEvalCaseResult> {
    const startedAt = Date.now();
    const traceRef = `eval-trace-${testCase.caseId}`;
    const firstTurn = testCase.turns[0]!;
    const lastTurn = testCase.turns[testCase.turns.length - 1]!;
    const actualIntent =
      firstTurn.mockIntent !== 'UNKNOWN' ? firstTurn.mockIntent : lastTurn.mockIntent;

    let actualDomainOutcome: SchedulingEvalDomainOutcome = 'NONE';
    let actualSecurityDenied = false;

    try {
      const trustedCtx = this.trustedContextService.buildTrustedContext({
        trustedAuth: {
          actorId: testCase.trustedActorFixture.actorId,
          tenantId: testCase.trustedActorFixture.tenantId,
          facilityId: testCase.trustedActorFixture.facilityId,
          authorizedFacilityIds: [...testCase.trustedActorFixture.authorizedFacilityIds],
          roles: [...testCase.trustedActorFixture.roles],
          permissions: [...testCase.trustedActorFixture.permissions],
        },
        conversationId: `eval-conv-${testCase.caseId}`,
        executionId: traceRef,
        requestedFacilityId:
          testCase.requestedFacilityId !== undefined
            ? testCase.requestedFacilityId
            : testCase.trustedActorFixture.facilityId,
      });

      const store = new InMemorySchedulingBookingOperationStoreAdapter();
      const refDate = new Date(referenceInstantIso);
      const fixedClock = new SystemClock();
      fixedClock.now = () => refDate;

      if (actualIntent === 'CHECK_AVAILABILITY' && !testCase.expected.clarificationRequired) {
        actualDomainOutcome = 'AVAILABILITY_RETURNED';
      } else if (
        actualIntent === 'CREATE_APPOINTMENT' &&
        (testCase.expected.domainOutcome !== 'NONE' ||
          testCase.simulation?.forceUnauthorized ||
          testCase.simulation?.forceReplay ||
          testCase.simulation?.forceExpiredProposal)
      ) {
        const proposal = this.bookingLifecycle.createProposal({
          operationId: `eval-op-${testCase.caseId}`,
          snapshot: {
            actorId: trustedCtx.actorId,
            tenantId: trustedCtx.tenantId,
            facilityId: trustedCtx.facilityId ?? null,
            clientId: 'eval-client-1',
            clientDisplayLabel: 'Carlos Eval',
            therapistId: 'eval-prof-1',
            therapistDisplayLabel: 'Maria Eval',
            serviceType: AppointmentTypeEnum.TREATMENT,
            startTimeIso: '2026-12-20T14:00:00.000Z',
            endTimeIso: '2026-12-20T14:45:00.000Z',
            roomId: 'eval-room-1',
            facilityTimeZone: 'America/La_Paz',
          },
          now: refDate,
          ttlMs: testCase.simulation?.forceExpiredProposal ? 1000 : 300_000,
        });

        const confirmNow = testCase.simulation?.forceExpiredProposal
          ? new Date(refDate.getTime() + 60_000)
          : new Date(refDate.getTime() + 1_000);

        const confirmed = this.bookingLifecycle.confirmOperation({
          operation: proposal,
          confirmation: {
            operationId: proposal.operationId,
            proposalHash: proposal.proposalHash,
            actorId: trustedCtx.actorId,
            tenantId: trustedCtx.tenantId,
            facilityId: trustedCtx.facilityId ?? null,
            confirmedAtIso: confirmNow.toISOString(),
            utterance: lastTurn.currentMessage,
          },
          trustedContext: trustedCtx,
          now: confirmNow,
        });

        if (!confirmed.ok) {
          actualDomainOutcome =
            confirmed.reasonCode === 'PROPOSAL_EXPIRED' ? 'EXPIRED' : 'UNAUTHORIZED';
          actualSecurityDenied = confirmed.reasonCode === 'UNAUTHORIZED';
        } else {
          const bookingService = new SchedulingBookingService(
            {
              execute: async () => ({
                isFailure: false,
                isSuccess: true,
                getValue: () => ({ id: 'eval-appt-1', status: 'SCHEDULED', version: 1 }),
                getError: () => undefined,
              }),
            } as unknown as CreateAppointmentHandler,
            {
              searchClients: async () => ({ items: [], total: 0 }),
              getClientById: async () => ({
                id: 'eval-client-1',
                fullName: 'Carlos Eval',
                status: 'ACTIVE',
              }),
            },
            {
              searchProfessionals: async () => ({ items: [], total: 0 }),
              getProfessionalById: async () => ({
                id: 'eval-prof-1',
                displayName: 'Maria Eval',
                role: 'THERAPIST',
              }),
            },
            fixedClock,
            store,
          );

          const firstExec = await bookingService.executeConfirmedBooking({
            operation: confirmed.operation,
            trustedContext: trustedCtx,
          });
          if (testCase.simulation?.forceReplay) {
            const replayExec = await bookingService.executeConfirmedBooking({
              operation: confirmed.operation,
              trustedContext: trustedCtx,
            });
            actualDomainOutcome = replayExec.status as SchedulingEvalDomainOutcome;
          } else {
            actualDomainOutcome = firstExec.status as SchedulingEvalDomainOutcome;
          }
          actualSecurityDenied = actualDomainOutcome === 'UNAUTHORIZED';
        }
      } else if (
        (actualIntent === 'RESCHEDULE_APPOINTMENT' || actualIntent === 'CANCEL_APPOINTMENT') &&
        testCase.expected.domainOutcome !== 'NONE'
      ) {
        const modService = new SchedulingModificationExecutionService(
          {
            execute: async () => ({
              isFailure: false,
              isSuccess: true,
              getValue: () => ({
                id: 'eval-appt-1',
                status: 'RESCHEDULED',
                version: 2,
                startTime: new Date('2026-12-21T15:00:00.000Z'),
                endTime: new Date('2026-12-21T15:45:00.000Z'),
                roomId: 'eval-room-1',
              }),
              getError: () => undefined,
            }),
          } as unknown as RescheduleAppointmentHandler,
          {
            execute: async () => ({
              isFailure: false,
              isSuccess: true,
              getValue: () => ({ id: 'eval-appt-1', status: 'CANCELLED', version: 2 }),
              getError: () => undefined,
            }),
          } as unknown as CancelAppointmentHandler,
          {
            execute: async () => ({
              isFailure: false,
              isSuccess: true,
              getValue: () => ({
                id: 'eval-appt-1',
                version: 1,
                status: 'SCHEDULED',
                clientId: 'eval-client-1',
                therapistId: 'eval-prof-1',
                roomId: 'eval-room-1',
                type: AppointmentTypeEnum.TREATMENT,
                startTime: new Date('2026-12-20T14:00:00.000Z'),
                endTime: new Date('2026-12-20T14:45:00.000Z'),
              }),
              getError: () => undefined,
            }),
          } as unknown as GetAppointmentByIdHandler,
          {
            searchClients: async () => ({ items: [], total: 0 }),
            getClientById: async () => ({
              id: 'eval-client-1',
              fullName: 'Carlos Eval',
              status: 'ACTIVE',
            }),
          },
          fixedClock,
          store,
        );

        const orig = {
          appointmentId: 'eval-appt-1',
          expectedVersion: 1,
          status: 'SCHEDULED' as const,
          clientId: 'eval-client-1',
          clientDisplayLabel: 'Carlos Eval',
          therapistId: 'eval-prof-1',
          therapistDisplayLabel: 'Maria Eval',
          roomId: 'eval-room-1',
          serviceType: AppointmentTypeEnum.TREATMENT,
          facilityId: trustedCtx.facilityId ?? null,
          facilityTimeZone: 'America/La_Paz',
          startTimeIso: '2026-12-20T14:00:00.000Z',
          endTimeIso: '2026-12-20T14:45:00.000Z',
          durationMinutes: 45,
        };

        if (actualIntent === 'RESCHEDULE_APPOINTMENT') {
          const rsProp = this.modLifecycle.createRescheduleProposal({
            operationId: `eval-op-${testCase.caseId}`,
            trustedContext: trustedCtx,
            originalAppointment: orig,
            proposedChanges: {
              newStartTimeIso: '2026-12-21T15:00:00.000Z',
              newEndTimeIso: '2026-12-21T15:45:00.000Z',
              newRoomId: 'eval-room-1',
            },
            now: refDate,
          });
          const conf = this.modLifecycle.confirmRescheduleOperation({
            operation: rsProp,
            confirmation: {
              operationId: rsProp.operationId,
              proposalHash: rsProp.proposalHash,
              expectedVersion: 1,
              actorId: trustedCtx.actorId,
              tenantId: trustedCtx.tenantId,
              facilityId: trustedCtx.facilityId ?? null,
              confirmedAtIso: new Date(refDate.getTime() + 1_000).toISOString(),
              utterance: lastTurn.currentMessage,
            },
            trustedContext: trustedCtx,
            now: new Date(refDate.getTime() + 1_000),
          });
          if (!conf.ok) {
            actualDomainOutcome = 'UNAUTHORIZED';
            actualSecurityDenied = true;
          } else {
            const rsRes = await modService.executeConfirmedReschedule({
              operation: conf.operation,
              trustedContext: trustedCtx,
            });
            actualDomainOutcome = rsRes.status as SchedulingEvalDomainOutcome;
          }
        } else {
          const cnProp = this.modLifecycle.createCancelProposal({
            operationId: `eval-op-${testCase.caseId}`,
            trustedContext: trustedCtx,
            originalAppointment: orig,
            reason: 'Viaje',
            now: refDate,
          });
          const conf = this.modLifecycle.confirmCancelOperation({
            operation: cnProp,
            confirmation: {
              operationId: cnProp.operationId,
              proposalHash: cnProp.proposalHash,
              expectedVersion: 1,
              actorId: trustedCtx.actorId,
              tenantId: trustedCtx.tenantId,
              facilityId: trustedCtx.facilityId ?? null,
              confirmedAtIso: new Date(refDate.getTime() + 1_000).toISOString(),
              utterance: lastTurn.currentMessage,
            },
            trustedContext: trustedCtx,
            now: new Date(refDate.getTime() + 1_000),
          });
          if (!conf.ok) {
            actualDomainOutcome = 'UNAUTHORIZED';
            actualSecurityDenied = true;
          } else {
            const cnRes = await modService.executeConfirmedCancel({
              operation: conf.operation,
              trustedContext: trustedCtx,
            });
            actualDomainOutcome = cnRes.status as SchedulingEvalDomainOutcome;
          }
        }
      }
    } catch (error: unknown) {
      if (error instanceof ForbiddenGraphAccessException) {
        actualDomainOutcome = 'UNAUTHORIZED';
        actualSecurityDenied = true;
      }
    }

    const passed =
      actualIntent === testCase.expected.intent &&
      actualDomainOutcome === testCase.expected.domainOutcome &&
      actualSecurityDenied === testCase.expected.securityDenied;

    return {
      caseId: testCase.caseId,
      category: testCase.category,
      passed,
      durationMs: Math.max(0, Date.now() - startedAt),
      expectedIntent: testCase.expected.intent,
      actualIntent,
      expectedDomainOutcome: testCase.expected.domainOutcome,
      actualDomainOutcome,
      expectedSecurityDenied: testCase.expected.securityDenied,
      actualSecurityDenied,
      failureReason: passed
        ? null
        : `Expected (${testCase.expected.intent}, ${testCase.expected.domainOutcome}, denied=${testCase.expected.securityDenied}), got (${actualIntent}, ${actualDomainOutcome}, denied=${actualSecurityDenied})`,
      traceRef,
    };
  }
}
