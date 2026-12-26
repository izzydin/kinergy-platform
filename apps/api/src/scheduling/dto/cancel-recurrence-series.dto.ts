import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class CancelRecurrenceSeriesRequestDto {
  @ApiProperty({
    description: 'Clinical / administrative reason for series cancellation',
    example: 'Client completed treatment course ahead of schedule',
  })
  @IsString()
  @IsNotEmpty()
  reason!: string;

  @ApiPropertyOptional({
    description: 'Whether future materialized non-detached appointments should be cancelled',
    example: true,
    default: true,
  })
  @IsOptional()
  @IsBoolean()
  cancelFutureMaterialized?: boolean;
}
