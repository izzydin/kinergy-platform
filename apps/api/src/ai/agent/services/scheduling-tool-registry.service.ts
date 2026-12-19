import { Injectable, Optional } from '@nestjs/common';
import type { ChatToolCall, ChatToolDefinition } from '@kinergy-platform/core';
import {
  APPROVED_CONFIRMATION_GATED_MUTATING_TOOL_NAMES,
  ISchedulingToolHandler,
  SchedulingToolExecutionResult,
} from '../contracts/scheduling-tool.contract';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import { CancelAppointmentToolHandler } from '../tools/cancel-appointment.tool';
import { CheckAppointmentAvailabilityToolHandler } from '../tools/check-appointment-availability.tool';
import { CreateAppointmentToolHandler } from '../tools/create-appointment.tool';
import { FindAppointmentsToolHandler } from '../tools/find-appointments.tool';
import { ListKinesiologyServiceTypesToolHandler } from '../tools/list-kinesiology-service-types.tool';
import { RescheduleAppointmentToolHandler } from '../tools/reschedule-appointment.tool';
import {
  GetClientByIdToolHandler,
  GetProfessionalByIdToolHandler,
  SearchClientsToolHandler,
  SearchProfessionalsToolHandler,
} from '../tools/scheduling-identity-tools';
import { SchedulingToolBoundaryService } from './scheduling-tool-boundary.service';

export const DEFAULT_MAX_TOOL_CALLS_PER_TURN = 4 as const;

export interface BoundedToolBatchResult {
  readonly results: readonly SchedulingToolExecutionResult[];
  readonly executedCount: number;
  readonly deduplicatedCount: number;
  readonly limitReached: boolean;
}

/**
 * Explicit allowlist registry & bounded execution coordinator for approved
 * read-only scheduling tools (AI-13.4.3).
 */
@Injectable()
export class SchedulingToolRegistryService {
  constructor(
    private readonly boundary: SchedulingToolBoundaryService,
    @Optional() searchClients?: SearchClientsToolHandler,
    @Optional() getClientById?: GetClientByIdToolHandler,
    @Optional() searchProfessionals?: SearchProfessionalsToolHandler,
    @Optional() getProfessionalById?: GetProfessionalByIdToolHandler,
    @Optional() listServiceTypes?: ListKinesiologyServiceTypesToolHandler,
    @Optional() checkAvailability?: CheckAppointmentAvailabilityToolHandler,
    @Optional() createAppointment?: CreateAppointmentToolHandler,
    @Optional() findAppointments?: FindAppointmentsToolHandler,
    @Optional() rescheduleAppointment?: RescheduleAppointmentToolHandler,
    @Optional() cancelAppointment?: CancelAppointmentToolHandler,
  ) {
    const candidates: ReadonlyArray<ISchedulingToolHandler<unknown, unknown> | undefined> = [
      searchClients as ISchedulingToolHandler<unknown, unknown> | undefined,
      getClientById as ISchedulingToolHandler<unknown, unknown> | undefined,
      searchProfessionals as ISchedulingToolHandler<unknown, unknown> | undefined,
      getProfessionalById as ISchedulingToolHandler<unknown, unknown> | undefined,
      listServiceTypes as ISchedulingToolHandler<unknown, unknown> | undefined,
      checkAvailability as ISchedulingToolHandler<unknown, unknown> | undefined,
      findAppointments as ISchedulingToolHandler<unknown, unknown> | undefined,
      createAppointment as ISchedulingToolHandler<unknown, unknown> | undefined,
      rescheduleAppointment as ISchedulingToolHandler<unknown, unknown> | undefined,
      cancelAppointment as ISchedulingToolHandler<unknown, unknown> | undefined,
    ];

    for (const handler of candidates) {
      if (handler && !this.boundary.listAllowlistedTools().includes(handler.definition.name)) {
        this.boundary.registerTool(handler);
      }
    }
  }

  public listAllowlistedToolNames(): readonly string[] {
    return this.boundary.listAllowlistedTools();
  }

  public getChatToolDefinitions(): readonly ChatToolDefinition[] {
    return this.boundary
      .listAllowlistedTools()
      .filter(
        (name) =>
          !(APPROVED_CONFIRMATION_GATED_MUTATING_TOOL_NAMES as readonly string[]).includes(name),
      )
      .map((name) => ({
        name,
        description: `Approved read-only Kynergy scheduling tool: ${name}`,
        parameters: {
          type: 'object',
          additionalProperties: false,
        },
      }));
  }

  /**
   * Executes a bounded batch of model-requested tool calls within a single turn,
   * deduplicating identical calls and rejecting excess calls beyond maxToolCalls.
   */
  public async executeBoundedToolCalls(params: {
    readonly toolCalls: readonly ChatToolCall[];
    readonly trustedContext: TrustedGraphExecutionContext;
    readonly maxToolCalls?: number;
  }): Promise<BoundedToolBatchResult> {
    const maxCalls = Math.max(1, params.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS_PER_TURN);
    const cache = new Map<string, SchedulingToolExecutionResult>();
    const results: SchedulingToolExecutionResult[] = [];
    let executedCount = 0;
    let deduplicatedCount = 0;
    let limitReached = false;

    for (const call of params.toolCalls) {
      const dedupeKey = `${call.name}::${JSON.stringify(call.arguments ?? {})}`;
      const cached = cache.get(dedupeKey);
      if (cached) {
        deduplicatedCount += 1;
        results.push(cached);
        continue;
      }

      if (executedCount >= maxCalls) {
        limitReached = true;
        results.push({
          ok: false,
          toolName: call.name,
          errorCode: 'TOOL_EXECUTION_FAILED',
          message: `Tool execution limit of ${maxCalls} calls per turn exceeded.`,
        });
        continue;
      }

      executedCount += 1;
      const result = await this.boundary.invoke({
        toolName: call.name,
        rawArguments: call.arguments,
        trustedContext: params.trustedContext,
      });
      cache.set(dedupeKey, result);
      results.push(result);
    }

    return {
      results,
      executedCount,
      deduplicatedCount,
      limitReached,
    };
  }
}
