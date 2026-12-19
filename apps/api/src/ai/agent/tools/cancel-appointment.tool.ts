import { Inject, Injectable } from '@nestjs/common';
import {
  CancelExecutionResult,
  cancelAppointmentToolInputSchema,
  cancelExecutionResultSchema,
} from '../contracts/scheduling-modification-execution.contract';
import type { PendingCancelOperation } from '../contracts/scheduling-modification-operation.contract';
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
 * Confirmation-gated appointment cancellation tool (AI-13.7.5).
 * Accepts only a validated, confirmed PendingCancelOperation and delegates
 * to ISchedulingModificationExecutionPort (never exposed to arbitrary LLM tool calls).
 */
@Injectable()
export class CancelAppointmentToolHandler implements ISchedulingToolHandler<
  { readonly operation: PendingCancelOperation },
  CancelExecutionResult
> {
  public readonly definition: SchedulingToolDefinition<
    { readonly operation: PendingCancelOperation },
    CancelExecutionResult
  > = {
    name: 'cancel_appointment',
    description:
      'Confirmation-gated tool that executes a confirmed PendingCancelOperation through Kynergy CancelAppointmentHandler.',
    accessMode: 'MUTATING',
    requiredPermissions: ['appointments.delete'],
    requiresConfirmation: true,
    inputSchema: cancelAppointmentToolInputSchema,
    outputSchema: cancelExecutionResultSchema,
  };

  constructor(
    @Inject(SCHEDULING_MODIFICATION_EXECUTION_PORT)
    private readonly modificationExecutionPort: ISchedulingModificationExecutionPort,
  ) {}

  public async execute(
    input: { readonly operation: PendingCancelOperation },
    trustedContext: TrustedGraphExecutionContext,
  ): Promise<CancelExecutionResult> {
    return await this.modificationExecutionPort.executeConfirmedCancel({
      operation: input.operation,
      trustedContext,
    });
  }
}
