import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { AI_METRICS_SERVICE, AiMetricsService } from '../../observability/ai-metrics.service';
import {
  AI_RUN_TRACER_PORT,
  type AiRunHandle,
  type AiRunMetadataValue,
  type IAiRunTracerPort,
} from '../../observability/ai-run-tracer.port';
import { AI_TRACING_SERVICE, AiTracingService } from '../../observability/ai-tracing.service';
import { SCHEDULING_TRACE_OPERATIONS } from '../../observability/scheduling-trace-topology';
import {
  APPROVED_CONFIRMATION_GATED_MUTATING_TOOL_NAMES,
  APPROVED_READ_ONLY_TOOL_NAMES,
  DEFERRED_TOOL_NAMES,
  ISchedulingToolHandler,
  PROHIBITED_TOOL_ARG_FIELDS,
  SchedulingToolErrorCode,
  SchedulingToolExecutionResult,
} from '../contracts/scheduling-tool.contract';
import { ForbiddenGraphAccessException } from '../errors/langgraph-runtime.exceptions';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import { TrustedExecutionContextService } from '../security/trusted-execution-context.service';

export const DEFAULT_TOOL_TIMEOUT_MS = 5000 as const;
export const DEFAULT_MAX_TRANSIENT_RETRIES = 1 as const;
export const DEFAULT_MAX_TOOL_CALLS_PER_EXECUTION = 12 as const;
const MAX_TRACKED_EXECUTIONS = 1000 as const;

export interface SchedulingToolGovernanceOptions {
  readonly timeoutMs?: number;
  readonly maxTransientRetries?: number;
  readonly readOnlyOnly?: boolean;
  readonly maxToolCallsPerExecution?: number;
}

class ToolTimeoutError extends Error {
  constructor(toolName: string, timeoutMs: number) {
    super(`Tool '${toolName}' timed out after ${timeoutMs}ms.`);
    this.name = 'ToolTimeoutError';
  }
}

/**
 * Security-hardened tool execution boundary for the scheduling agent (AI-13.4.4).
 *
 * Enforces:
 * - Allowlisted read-only tool registration (blocks deferred & mutating tools in AI-13.4).
 * - Trusted context integrity (actorId, tenantId, conversationId, executionId required).
 * - Rejection of prohibited identity/authorization fields in LLM tool arguments.
 * - Runtime Zod input and output validation.
 * - Server-side permission checks via TrustedExecutionContextService.
 * - Per-tool timeout, bounded transient retries, and non-disclosing error normalization.
 * - AI-11 tracing, metrics, and PII-free structured audit logs.
 */
@Injectable()
export class SchedulingToolBoundaryService {
  private readonly logger = new Logger(SchedulingToolBoundaryService.name);
  private readonly handlers = new Map<string, ISchedulingToolHandler<unknown, unknown>>();
  private readonly executionCallCounts = new Map<string, number>();

  constructor(
    private readonly trustedContextService: TrustedExecutionContextService,
    @Optional()
    @Inject(AI_TRACING_SERVICE)
    private readonly tracingService?: AiTracingService,
    @Optional()
    @Inject(AI_METRICS_SERVICE)
    private readonly metricsService?: AiMetricsService,
    @Optional()
    @Inject(AI_RUN_TRACER_PORT)
    private readonly runTracer?: IAiRunTracerPort,
  ) {}

  public registerTool<TInput, TOutput>(handler: ISchedulingToolHandler<TInput, TOutput>): void {
    const name = handler.definition.name.trim();
    if (!name) {
      throw new Error('Tool registration requires a non-empty tool name.');
    }
    if ((DEFERRED_TOOL_NAMES as readonly string[]).includes(name)) {
      throw new Error(
        `Tool '${name}' is deferred to a later milestone and cannot be registered yet.`,
      );
    }
    if (handler.definition.accessMode === 'READ_ONLY') {
      const isApprovedReadOnly = (APPROVED_READ_ONLY_TOOL_NAMES as readonly string[]).includes(
        name,
      );
      if (!isApprovedReadOnly) {
        throw new Error(
          `Read-only tool '${name}' is not in APPROVED_READ_ONLY_TOOL_NAMES allowlist.`,
        );
      }
    }
    if (handler.definition.accessMode === 'MUTATING') {
      const isApprovedGatedMutating =
        handler.definition.requiresConfirmation === true &&
        (APPROVED_CONFIRMATION_GATED_MUTATING_TOOL_NAMES as readonly string[]).includes(name);
      if (!isApprovedGatedMutating) {
        throw new Error(
          `Mutating tool '${name}' cannot be registered while read-only governance is enforced.`,
        );
      }
    }
    if (this.handlers.has(name)) {
      throw new Error(`Scheduling tool '${name}' is already registered.`);
    }
    this.handlers.set(name, handler as ISchedulingToolHandler<unknown, unknown>);
  }

  public listAllowlistedTools(): readonly string[] {
    return Array.from(this.handlers.keys());
  }

  public async invoke<TOutput = unknown>(params: {
    readonly toolName: string;
    readonly rawArguments: unknown;
    readonly trustedContext: TrustedGraphExecutionContext;
    readonly governance?: SchedulingToolGovernanceOptions;
  }): Promise<SchedulingToolExecutionResult<TOutput>> {
    if (!this.runTracer || !this.runTracer.isEnabled()) {
      return this.invokeInternal<TOutput>(params);
    }

    const { toolName } = params;
    const handler = this.handlers.get(toolName);
    const operation = SCHEDULING_TRACE_OPERATIONS.tool(toolName);
    const startedAt = Date.now();
    const initialMetadata: Record<string, AiRunMetadataValue | undefined> = {
      subsystem: 'scheduling',
      operation,
      tool_name: toolName,
      tool_category: this.classifyToolCategory(toolName),
      operation_category: this.classifyOperationCategory(toolName),
      ...(handler ? { access_mode: handler.definition.accessMode } : {}),
    };

    return this.runTracer.runInSpan(
      {
        name: operation,
        runType: 'tool',
        metadata: initialMetadata,
        tags: ['scheduling', 'tool', toolName],
      },
      async (run) => {
        const execState: { retriesUsed: number } = { retriesUsed: 0 };
        const result = await this.invokeInternal<TOutput>(params, execState);
        const durationMs = Date.now() - startedAt;
        this.recordSafeToolRunOutcome(
          run,
          toolName,
          handler?.definition.accessMode,
          result,
          execState.retriesUsed,
          durationMs,
        );
        return result;
      },
    );
  }

  private async invokeInternal<TOutput = unknown>(
    params: {
      readonly toolName: string;
      readonly rawArguments: unknown;
      readonly trustedContext: TrustedGraphExecutionContext;
      readonly governance?: SchedulingToolGovernanceOptions;
    },
    execState?: { retriesUsed: number },
  ): Promise<SchedulingToolExecutionResult<TOutput>> {
    const { toolName, rawArguments, trustedContext, governance } = params;
    const timeoutMs = Math.max(50, governance?.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS);
    const maxTransientRetries = Math.max(
      0,
      Math.min(2, governance?.maxTransientRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES),
    );
    const readOnlyOnly = governance?.readOnlyOnly ?? true;

    if (!this.hasValidTrustedContext(trustedContext)) {
      return {
        ok: false,
        toolName,
        errorCode: 'TOOL_UNAUTHORIZED',
        message: 'Trusted execution context is missing required identity or tenant scope.',
      };
    }

    if ((DEFERRED_TOOL_NAMES as readonly string[]).includes(toolName)) {
      return {
        ok: false,
        toolName,
        errorCode: 'TOOL_DEFERRED',
        message: `Tool '${toolName}' is not enabled in this milestone.`,
      };
    }

    const handler = this.handlers.get(toolName);
    if (!handler) {
      return {
        ok: false,
        toolName,
        errorCode: 'TOOL_NOT_FOUND',
        message: `Tool '${toolName}' is not registered in the allowlist.`,
      };
    }

    if (readOnlyOnly && handler.definition.accessMode !== 'READ_ONLY') {
      return {
        ok: false,
        toolName,
        errorCode: 'TOOL_UNAUTHORIZED',
        message: `Tool '${toolName}' is not permitted in read-only mode.`,
      };
    }

    try {
      this.trustedContextService.assertPermissionsAuthorized(
        trustedContext,
        handler.definition.requiredPermissions,
      );
    } catch (error: unknown) {
      const msg =
        error instanceof ForbiddenGraphAccessException
          ? error.message
          : 'Actor lacks required permissions for this tool.';
      this.auditFailure(toolName, trustedContext, 'TOOL_UNAUTHORIZED', 0);
      return {
        ok: false,
        toolName,
        errorCode: 'TOOL_UNAUTHORIZED',
        message: msg,
      };
    }

    const hasTopLevelProhibited =
      rawArguments !== null &&
      typeof rawArguments === 'object' &&
      !Array.isArray(rawArguments) &&
      Object.keys(rawArguments as Record<string, unknown>).some((k) =>
        (PROHIBITED_TOOL_ARG_FIELDS as readonly string[]).includes(k),
      );
    const hasProhibitedFields =
      handler.definition.accessMode === 'READ_ONLY'
        ? this.containsProhibitedAuthFields(rawArguments)
        : hasTopLevelProhibited;

    if (hasProhibitedFields) {
      this.auditFailure(toolName, trustedContext, 'TOOL_INPUT_INVALID', 0);
      return {
        ok: false,
        toolName,
        errorCode: 'TOOL_INPUT_INVALID',
        message: 'Tool arguments must not supply identity, tenant, facility, or permission fields.',
      };
    }

    const parsedInput = handler.definition.inputSchema.safeParse(rawArguments);
    if (!parsedInput.success) {
      this.auditFailure(toolName, trustedContext, 'TOOL_INPUT_INVALID', 0);
      return {
        ok: false,
        toolName,
        errorCode: 'TOOL_INPUT_INVALID',
        message: `Invalid arguments for tool '${toolName}'.`,
      };
    }

    const maxToolCalls = Math.max(
      1,
      Math.min(25, governance?.maxToolCallsPerExecution ?? DEFAULT_MAX_TOOL_CALLS_PER_EXECUTION),
    );
    const execCountKey = `${trustedContext.tenantId}::${trustedContext.executionId}`;
    const currentCount = this.executionCallCounts.get(execCountKey) ?? 0;
    if (currentCount >= maxToolCalls) {
      this.auditFailure(toolName, trustedContext, 'TOOL_LIMIT_EXCEEDED', 0);
      this.metricsService?.recordSchedulingSecurityEvent({
        boundary: 'tool_boundary',
        reasonCode: 'TOOL_LIMIT_EXCEEDED',
      });
      return {
        ok: false,
        toolName,
        errorCode: 'TOOL_LIMIT_EXCEEDED',
        message: 'Maximum tool invocation limit reached for this execution.',
      };
    }
    if (
      this.executionCallCounts.size >= MAX_TRACKED_EXECUTIONS &&
      !this.executionCallCounts.has(execCountKey)
    ) {
      const oldestKey = this.executionCallCounts.keys().next().value;
      if (oldestKey !== undefined) {
        this.executionCallCounts.delete(oldestKey);
      }
    }
    this.executionCallCounts.set(execCountKey, currentCount + 1);

    const startedAt = Date.now();
    this.metricsService?.recordRequestStarted({
      operation: `scheduling.tool.${toolName}`,
      provider: 'kynergy-app',
    });

    const effectiveMaxRetries =
      handler.definition.accessMode === 'MUTATING' ? 0 : maxTransientRetries;
    const totalAttempts = 1 + effectiveMaxRetries;
    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      if (execState) {
        execState.retriesUsed = attempt - 1;
      }
      try {
        const rawOutput = await this.runWithTracing(
          toolName,
          handler.definition.accessMode,
          attempt,
          trustedContext,
          this.extractOperationId(parsedInput.data),
          () =>
            this.withTimeout(
              toolName,
              timeoutMs,
              handler.execute(parsedInput.data, Object.freeze({ ...trustedContext })),
            ),
        );

        const parsedOutput = handler.definition.outputSchema.safeParse(rawOutput);
        if (!parsedOutput.success) {
          const durationMs = Date.now() - startedAt;
          this.auditFailure(toolName, trustedContext, 'TOOL_OUTPUT_INVALID', durationMs);
          this.metricsService?.recordRequestFailed({
            operation: `scheduling.tool.${toolName}`,
            provider: 'kynergy-app',
            errorCategory: 'TOOL_OUTPUT_INVALID',
            durationMs,
          });
          this.metricsService?.recordSchedulingToolCall({
            toolName,
            accessMode: handler.definition.accessMode,
            outcome: 'TOOL_OUTPUT_INVALID',
            durationMs,
            retries: attempt - 1,
          });
          return {
            ok: false,
            toolName,
            errorCode: 'TOOL_OUTPUT_INVALID',
            message: `Tool '${toolName}' returned an invalid response structure.`,
          };
        }

        const durationMs = Date.now() - startedAt;
        this.metricsService?.recordRequestCompleted({
          operation: `scheduling.tool.${toolName}`,
          provider: 'kynergy-app',
          status: 'SUCCESS',
          durationMs,
        });
        this.metricsService?.recordSchedulingToolCall({
          toolName,
          accessMode: handler.definition.accessMode,
          outcome: 'SUCCESS',
          durationMs,
          retries: attempt - 1,
        });
        this.logger.log(
          `Tool executed: tool=${toolName} outcome=SUCCESS durationMs=${durationMs} actorRef=${this.pseudonymizeActor(trustedContext.actorId)} conversationId=${trustedContext.conversationId} executionId=${trustedContext.executionId} correlationId=${trustedContext.correlationId ?? 'none'}`,
        );

        return {
          ok: true,
          toolName,
          accessMode: handler.definition.accessMode,
          data: parsedOutput.data as TOutput,
        };
      } catch (error: unknown) {
        const isTransient = this.isTransientError(error);
        if (isTransient && attempt < totalAttempts) {
          continue;
        }

        const durationMs = Date.now() - startedAt;
        const { errorCode, safeMessage } = this.classifyAndSanitizeError(toolName, error);
        this.auditFailure(toolName, trustedContext, errorCode, durationMs);
        this.metricsService?.recordRequestFailed({
          operation: `scheduling.tool.${toolName}`,
          provider: 'kynergy-app',
          errorCategory: errorCode,
          durationMs,
        });
        this.metricsService?.recordSchedulingToolCall({
          toolName,
          accessMode: handler.definition.accessMode,
          outcome: errorCode,
          durationMs,
          retries: attempt - 1,
        });
        return {
          ok: false,
          toolName,
          errorCode,
          message: safeMessage,
        };
      }
    }

    return {
      ok: false,
      toolName,
      errorCode: 'TOOL_EXECUTION_FAILED',
      message: 'Tool execution failed due to a temporary service error.',
    };
  }

  private hasValidTrustedContext(ctx: TrustedGraphExecutionContext): boolean {
    return Boolean(
      ctx &&
      typeof ctx.actorId === 'string' &&
      ctx.actorId.trim().length > 0 &&
      typeof ctx.tenantId === 'string' &&
      ctx.tenantId.trim().length > 0 &&
      typeof ctx.conversationId === 'string' &&
      ctx.conversationId.trim().length > 0 &&
      typeof ctx.executionId === 'string' &&
      ctx.executionId.trim().length > 0,
    );
  }

  private async withTimeout<T>(
    toolName: string,
    timeoutMs: number,
    promise: Promise<T>,
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new ToolTimeoutError(toolName, timeoutMs)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private isTransientError(error: unknown): boolean {
    if (error instanceof ToolTimeoutError) {
      return false;
    }
    const msg = error instanceof Error ? error.message : '';
    return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|temporar|timeout|unavailable/i.test(msg);
  }

  private classifyAndSanitizeError(
    toolName: string,
    error: unknown,
  ): { errorCode: SchedulingToolErrorCode; safeMessage: string } {
    if (error instanceof ToolTimeoutError) {
      return {
        errorCode: 'TOOL_TIMEOUT',
        safeMessage: `Tool '${toolName}' timed out before completing.`,
      };
    }

    const msg = error instanceof Error ? error.message : '';
    if (/was not found within authorized/i.test(msg)) {
      return {
        errorCode: 'TOOL_ENTITY_NOT_FOUND',
        safeMessage: `Requested entity for '${toolName}' was not found within authorized scope.`,
      };
    }

    // Never leak internal exception messages, SQL statements, or stack traces
    return {
      errorCode: 'TOOL_EXECUTION_FAILED',
      safeMessage: `Tool '${toolName}' could not be completed due to an internal service error.`,
    };
  }

  private auditFailure(
    toolName: string,
    ctx: TrustedGraphExecutionContext,
    errorCode: SchedulingToolErrorCode,
    durationMs: number,
  ): void {
    this.logger.warn(
      `Tool failed: tool=${toolName} errorCode=${errorCode} durationMs=${durationMs} actorRef=${this.pseudonymizeActor(ctx.actorId)} conversationId=${ctx.conversationId} executionId=${ctx.executionId} correlationId=${ctx.correlationId ?? 'none'}`,
    );
  }

  private pseudonymizeActor(actorId: string): string {
    return createHash('sha256').update(actorId).digest('hex').slice(0, 12);
  }

  private containsProhibitedAuthFields(value: unknown): boolean {
    if (!value || typeof value !== 'object') {
      return false;
    }
    if (Array.isArray(value)) {
      return value.some((item) => this.containsProhibitedAuthFields(item));
    }
    const record = value as Record<string, unknown>;
    for (const field of PROHIBITED_TOOL_ARG_FIELDS) {
      if (field in record) {
        return true;
      }
    }
    return Object.values(record).some((nested) => this.containsProhibitedAuthFields(nested));
  }

  private extractOperationId(data: unknown): string | undefined {
    if (!data || typeof data !== 'object') {
      return undefined;
    }
    const record = data as Record<string, unknown>;
    if (typeof record['operationId'] === 'string' && record['operationId'].trim().length > 0) {
      return record['operationId'].trim();
    }
    const op = record['operation'];
    if (
      op &&
      typeof op === 'object' &&
      typeof (op as Record<string, unknown>)['operationId'] === 'string'
    ) {
      return String((op as Record<string, unknown>)['operationId']).trim();
    }
    return undefined;
  }

  private async runWithTracing<T>(
    toolName: string,
    accessMode: 'READ_ONLY' | 'MUTATING',
    attempt: number,
    ctx: TrustedGraphExecutionContext,
    operationId: string | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (!this.tracingService) {
      return fn();
    }
    const toolCallId = `tc_${randomUUID().slice(0, 12)}`;
    return this.tracingService.startSpan(
      {
        name: `scheduling.tool.${toolName}`,
        kind: 'INTERNAL',
        attributes: {
          'ai.operation': `scheduling.tool.${toolName}`,
          'ai.tool_name': toolName,
          'ai.tool_call_id': toolCallId,
          'ai.tool_access_mode': accessMode,
          'ai.retry.attempt': attempt,
          'ai.execution_id': ctx.executionId,
          ...(ctx.correlationId ? { 'ai.correlation_id': ctx.correlationId } : {}),
          ...(ctx.requestId ? { 'ai.request_id': ctx.requestId } : {}),
          ...(operationId ? { 'ai.operation_id': operationId } : {}),
        },
      },
      async (span) => {
        try {
          const out = await fn();
          span.setOutcome('SUCCESS');
          return out;
        } catch (err) {
          span.recordSafeException(err);
          throw err;
        }
      },
    );
  }

  private classifyToolCategory(toolName: string): string {
    if (toolName === 'check_appointment_availability') {
      return 'availability';
    }
    if (
      toolName === 'create_appointment' ||
      toolName === 'reschedule_appointment' ||
      toolName === 'cancel_appointment'
    ) {
      return 'appointment_mutation';
    }
    if (toolName === 'find_appointments') {
      return 'appointment_lookup';
    }
    if (
      toolName === 'search_clients' ||
      toolName === 'get_client_by_id' ||
      toolName === 'search_professionals' ||
      toolName === 'get_professional_by_id'
    ) {
      return 'identity_lookup';
    }
    if (toolName === 'list_kinesiology_service_types') {
      return 'service_catalog';
    }
    return 'other';
  }

  private classifyOperationCategory(toolName: string): string {
    switch (toolName) {
      case 'create_appointment':
        return 'CREATE';
      case 'reschedule_appointment':
        return 'RESCHEDULE';
      case 'cancel_appointment':
        return 'CANCEL';
      case 'check_appointment_availability':
        return 'CHECK_AVAILABILITY';
      case 'find_appointments':
        return 'FIND';
      default:
        return 'LOOKUP';
    }
  }

  private recordSafeToolRunOutcome<TOutput>(
    run: AiRunHandle,
    toolName: string,
    accessMode: 'READ_ONLY' | 'MUTATING' | undefined,
    result: SchedulingToolExecutionResult<TOutput>,
    retriesUsed: number,
    durationMs: number,
  ): void {
    try {
      const meta: Record<string, AiRunMetadataValue | undefined> = {
        tool_name: toolName,
        ...(accessMode ? { access_mode: accessMode } : {}),
        retry_count: retriesUsed,
        duration_ms: durationMs,
      };
      const outputs: Record<string, unknown> = {
        tool_name: toolName,
        ...(accessMode ? { access_mode: accessMode } : {}),
        retry_count: retriesUsed,
        duration_ms: durationMs,
      };

      if (!result.ok) {
        const permissionOutcome =
          result.errorCode === 'TOOL_UNAUTHORIZED'
            ? 'DENIED'
            : result.errorCode === 'TOOL_NOT_FOUND' || result.errorCode === 'TOOL_DEFERRED'
              ? 'UNKNOWN'
              : 'ALLOWED';
        meta['permission_outcome'] = permissionOutcome;
        meta['error_code'] = result.errorCode;
        meta['error_category'] = result.errorCode;
        outputs['outcome'] = result.errorCode === 'TOOL_TIMEOUT' ? 'TIMEOUT' : 'FAILED';
        outputs['permission_outcome'] = permissionOutcome;
        outputs['error_code'] = result.errorCode;
        outputs['error_category'] = result.errorCode;

        run.setMetadata(meta);
        run.setOutputs(outputs);
        run.setOutcome(result.errorCode === 'TOOL_TIMEOUT' ? 'TIMEOUT' : 'FAILED');
        return;
      }

      meta['permission_outcome'] = 'ALLOWED';
      outputs['permission_outcome'] = 'ALLOWED';
      let runOutcome: 'SUCCESS' | 'EMPTY' | 'FAILED' = 'SUCCESS';

      const data = result.data as unknown;
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        const record = data as Record<string, unknown>;
        if (toolName === 'check_appointment_availability') {
          const candidateCount = Array.isArray(record['slots'])
            ? record['slots'].length
            : Array.isArray(record['availableSlots'])
              ? record['availableSlots'].length
              : typeof record['candidateCount'] === 'number'
                ? record['candidateCount']
                : undefined;
          if (candidateCount !== undefined) {
            const availabilityOutcome = candidateCount > 0 ? 'AVAILABLE' : 'NO_AVAILABILITY';
            meta['candidate_count'] = candidateCount;
            meta['availability_outcome'] = availabilityOutcome;
            outputs['candidate_count'] = candidateCount;
            outputs['availability_outcome'] = availabilityOutcome;
            if (candidateCount === 0) {
              runOutcome = 'EMPTY';
            }
          }
        } else if (
          toolName === 'create_appointment' ||
          toolName === 'reschedule_appointment' ||
          toolName === 'cancel_appointment'
        ) {
          const status = typeof record['status'] === 'string' ? record['status'] : undefined;
          if (status) {
            const idempotencyOutcome =
              status === 'ALREADY_COMPLETED' ? 'ALREADY_COMPLETED' : 'EXECUTED';
            meta['idempotency_outcome'] = idempotencyOutcome;
            outputs['status'] = status;
            outputs['idempotency_outcome'] = idempotencyOutcome;
            if (status === 'CONFLICT' || status === 'FAILED') {
              runOutcome = 'FAILED';
            }
          }
          const appointmentType =
            typeof record['appointmentType'] === 'string' ? record['appointmentType'] : undefined;
          if (appointmentType) {
            meta['appointment_type'] = appointmentType;
            outputs['appointment_type'] = appointmentType;
          }
        } else {
          const resultCount = Array.isArray(record['items'])
            ? record['items'].length
            : Array.isArray(record['appointments'])
              ? record['appointments'].length
              : Array.isArray(record['results'])
                ? record['results'].length
                : undefined;
          if (resultCount !== undefined) {
            meta['result_count'] = resultCount;
            outputs['result_count'] = resultCount;
            if (resultCount === 0) {
              runOutcome = 'EMPTY';
            }
          }
        }
      } else if (Array.isArray(data)) {
        meta['result_count'] = data.length;
        outputs['result_count'] = data.length;
        if (data.length === 0) {
          runOutcome = 'EMPTY';
        }
      }

      outputs['outcome'] = runOutcome;
      run.setMetadata(meta);
      run.setOutputs(outputs);
      run.setOutcome(runOutcome);
    } catch {
      // Telemetry failures must never impact tool execution or cause retries.
    }
  }
}
