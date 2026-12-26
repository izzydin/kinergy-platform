import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsISO8601, IsInt, IsOptional, Max, Min } from 'class-validator';
import { IsDateAfter } from './date-order.validator';

export class GenerateRecurringOccurrencesRequestDto {
  @ApiPropertyOptional({
    description: 'Rolling horizon in days to generate occurrences for (default: 60, max: 90)',
    example: 60,
    minimum: 1,
    maximum: 90,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(90)
  horizonDays?: number;

  @ApiPropertyOptional({
    description: 'Optional ISO 8601 window start timestamp',
    example: '2026-09-01T00:00:00.000Z',
  })
  @IsOptional()
  @IsISO8601()
  windowStart?: string;

  @ApiPropertyOptional({
    description: 'Optional ISO 8601 window end timestamp',
    example: '2026-10-31T23:59:59.999Z',
  })
  @IsOptional()
  @IsISO8601()
  @IsDateAfter('windowStart', { message: 'windowEnd must be strictly after windowStart.' })
  windowEnd?: string;
}
