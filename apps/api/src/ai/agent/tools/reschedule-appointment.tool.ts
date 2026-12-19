import { Inject, Injectable } from '@nestjs/common';
import {
  RescheduleExecutionResult,
  rescheduleAppointmentToolInputSchema,
  rescheduleExecutionResultSchema,
} from '../contracts/scheduling-modification-execution.contract';
import type { PendingRescheduleOperation } from '../contracts/scheduling-modification-operation.contract';
import {
  ISchedulingToolHandler,
  SchedulingToolDefinition,
} from '../contracts/scheduling-tool.contract';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';
import {
  ISchedulingModificationExecutionPort,
  SCHEDULING_MODIFICATION_EXECUTION_PORT,
} from '../ports/scheduling-modification-execution.port';

/**
 * Confirmation-gated appointment rescheduling tool (AI-13.7.5).
 * Accepts only a validated, confirmed PendingRescheduleOperation and delegates
 * to ISchedulingModificationExecutionPort (never exposed to arbitrary LLM tool calls).
 */
@Injectable()
export class RescheduleAppointmentToolHandler implements ISchedulingToolHandler<
  { readonly operation: PendingRescheduleOperation },
  RescheduleExecutionResult
> {
  public readonly definition: SchedulingToolDefinition<
    { readonly operation: PendingRescheduleOperation },
    RescheduleExecutionResult
  > = {
    name: 'reschedule_appointment',
    description:
      'Confirmation-gated tool that executes a confirmed PendingRescheduleOperation through Kynergy RescheduleAppointmentHandler.',
    accessMode: 'MUTATING',
    requiredPermissions: ['appointments.update'],
    requiresConfirmation: true,
    inputSchema: rescheduleAppointmentToolInputSchema,
    outputSchema: rescheduleExecutionResultSchema,
  };

  constructor(
    @Inject(SCHEDULING_MODIFICATION_EXECUTION_PORT)
    private readonly modificationExecutionPort: ISchedulingModificationExecutionPort,
  ) {}

  public async execute(
    input: { readonly operation: PendingRescheduleOperation },
    trustedContext: TrustedGraphExecutionContext,
  ): Promise<RescheduleExecutionResult> {
    return await this.modificationExecutionPort.executeConfirmedReschedule({
      operation: input.operation,
      trustedContext,
    });
  }
}
