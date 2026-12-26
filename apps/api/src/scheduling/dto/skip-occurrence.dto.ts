import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsISO8601, IsInt, IsOptional, IsString, Min } from 'class-validator';

export class SkipOccurrenceRequestDto {
  @ApiProperty({
    description: 'Zero-based occurrence index within the series to skip',
    example: 2,
    minimum: 0,
  })
  @IsInt()
  @Min(0)
  occurrenceIndex!: number;

  @ApiPropertyOptional({
    description: 'Optional ISO 8601 target occurrence date',
    example: '2026-09-15T09:30:00.000Z',
  })
  @IsOptional()
  @IsISO8601()
  date?: string;

  @ApiPropertyOptional({
    description: 'Optional clinical or administrative reason for skipping the slot',
    example: 'Client traveling out of town',
  })
  @IsOptional()
  @IsString()
  reason?: string;
}
