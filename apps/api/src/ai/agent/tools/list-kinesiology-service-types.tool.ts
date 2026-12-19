import { Injectable } from '@nestjs/common';
import { AppointmentTypeEnum } from '@kinergy-platform/core';
import { z } from 'zod';
import {
  ISchedulingToolHandler,
  SchedulingToolDefinition,
  listKinesiologyServiceTypesOutputSchema,
} from '../contracts/scheduling-tool.contract';
import type { TrustedGraphExecutionContext } from '../ports/langgraph-execution.port';

@Injectable()
export class ListKinesiologyServiceTypesToolHandler implements ISchedulingToolHandler<
  Record<string, never>,
  { serviceTypes: readonly AppointmentTypeEnum[] }
> {
  public readonly definition: SchedulingToolDefinition<
    Record<string, never>,
    { serviceTypes: readonly AppointmentTypeEnum[] }
  > = {
    name: 'list_kinesiology_service_types',
    description: 'List supported kinesiology appointment service types.',
    accessMode: 'READ_ONLY',
    requiredPermissions: ['appointments.read'],
    requiresConfirmation: false,
    inputSchema: z.object({}).strict(),
    outputSchema: listKinesiologyServiceTypesOutputSchema,
  };

  public async execute(
    _input: Record<string, never>,
    _trustedContext: TrustedGraphExecutionContext,
  ): Promise<{ serviceTypes: readonly AppointmentTypeEnum[] }> {
    return {
      serviceTypes: Object.values(AppointmentTypeEnum),
    };
  }
}
