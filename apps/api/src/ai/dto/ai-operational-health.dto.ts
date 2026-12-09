import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class OperationalFreshnessDto {
  @ApiPropertyOptional({ type: String, nullable: true, example: '2026-12-09T14:00:00.000Z' })
  lastCheckedAt!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, example: '2026-12-09T14:00:00.000Z' })
  lastSuccessfulCheckAt!: string | null;

  @ApiProperty({ example: false })
  isStale!: boolean;

  @ApiProperty({ example: 60000 })
  staleAfterMs!: number;

  @ApiPropertyOptional({ type: Number, nullable: true, example: 1200 })
  ageMs!: number | null;

  @ApiProperty({ example: true })
  cached!: boolean;
}

export class OperationalProviderDto {
  @ApiProperty({ example: 'ollama-primary' })
  providerId!: string;

  @ApiProperty({ enum: ['ollama', 'mock'], example: 'ollama' })
  providerType!: 'ollama' | 'mock';

  @ApiProperty({ enum: ['UNKNOWN', 'AVAILABLE', 'UNAVAILABLE', 'DEGRADED'], example: 'AVAILABLE' })
  connectivity!: string;

  @ApiPropertyOptional({ type: String, nullable: true, example: '0.5.7' })
  version!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, example: '2026-12-09T14:00:00.000Z' })
  lastSuccessfulCheckAt!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, example: '2026-12-09T14:00:00.000Z' })
  lastCheckedAt!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, example: null })
  lastFailureCategory!: string | null;

  @ApiProperty({ example: 14 })
  checkDurationMs!: number;
}

export class OperationalModelDto {
  @ApiProperty({ example: 'llama3.1:8b' })
  configuredIdentifier!: string;

  @ApiPropertyOptional({ type: String, nullable: true, example: 'llama3.1:8b' })
  actualProviderIdentifier!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, example: '8b' })
  versionOrRevision!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, example: 'sha256:abc123' })
  digest!: string | null;

  @ApiProperty({
    enum: ['UNKNOWN', 'AVAILABLE', 'MISSING', 'UNAVAILABLE', 'DEGRADED'],
    example: 'AVAILABLE',
  })
  availability!: string;

  @ApiProperty({ enum: ['LOADED', 'NOT_LOADED', 'UNKNOWN', 'UNSUPPORTED'], example: 'LOADED' })
  loadedState!: string;

  @ApiPropertyOptional({ type: String, nullable: true, example: '2026-12-09T14:00:00.000Z' })
  lastSuccessfulVerificationAt!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, example: null })
  lastFailureCategory!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, example: '2026-12-09T14:00:00.000Z' })
  verifiedAt!: string | null;
}

export class OperationalModelsDto {
  @ApiProperty({ type: OperationalModelDto })
  llm!: OperationalModelDto;

  @ApiProperty({ type: OperationalModelDto })
  embedding!: OperationalModelDto;
}

export class OperationalInferenceEntryDto {
  @ApiProperty({
    enum: ['UNKNOWN', 'SUCCESS', 'FAILURE', 'TIMEOUT'],
    example: 'SUCCESS',
  })
  status!: string;

  @ApiProperty({ example: 0 })
  consecutiveFailures!: number;

  @ApiProperty({ example: 12 })
  totalExecutions!: number;

  @ApiProperty({ example: 0 })
  totalFailures!: number;

  @ApiPropertyOptional({ type: Number, nullable: true, example: 245 })
  lastDurationMs!: number | null;

  @ApiPropertyOptional({ type: String, nullable: true, example: '2026-12-09T14:00:00.000Z' })
  lastOutcomeAt!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, example: null })
  lastErrorCategory!: string | null;
}

export class OperationalInferenceDto {
  @ApiProperty({ type: OperationalInferenceEntryDto })
  llm!: OperationalInferenceEntryDto;

  @ApiProperty({ type: OperationalInferenceEntryDto })
  embedding!: OperationalInferenceEntryDto;
}

export class GpuDeviceDto {
  @ApiProperty({ example: 'NVIDIA RTX 4090' })
  deviceName!: string;

  @ApiPropertyOptional({ type: Number, nullable: true, example: 22 })
  utilizationPercent!: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true, example: 4294967296 })
  memoryUsedBytes!: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true, example: 25769803776 })
  memoryTotalBytes!: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true, example: 16.67 })
  memoryUtilizationPercent!: number | null;
}

export class SystemResourceDto {
  @ApiProperty({ enum: ['HOST', 'CONTAINER'], example: 'CONTAINER' })
  scope!: 'HOST' | 'CONTAINER';

  @ApiPropertyOptional({ type: Number, nullable: true, example: 34359738368 })
  hostMemoryTotalBytes!: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true, example: 17179869184 })
  hostMemoryAvailableBytes!: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true, example: 17179869184 })
  hostMemoryUsedBytes!: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true, example: 536870912 })
  containerMemoryUsedBytes!: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true, example: 8589934592 })
  containerMemoryLimitBytes!: number | null;

  @ApiProperty({ example: 167772160 })
  processRssBytes!: number;

  @ApiPropertyOptional({ type: Number, nullable: true, example: 0.42 })
  cpuLoadAverage1m!: number | null;

  @ApiProperty({ example: '2026-12-09T14:00:00.000Z' })
  collectedAt!: string;
}

export class ResourceFreshnessDto {
  @ApiProperty({ example: false })
  isStale!: boolean;

  @ApiProperty({ example: 60000 })
  staleAfterMs!: number;

  @ApiPropertyOptional({ type: Number, nullable: true, example: 500 })
  ageMs!: number | null;

  @ApiProperty({ example: true })
  cached!: boolean;
}

export class OperationalResourcesDto {
  @ApiProperty({ enum: ['AVAILABLE', 'UNAVAILABLE', 'DEGRADED', 'UNKNOWN'], example: 'AVAILABLE' })
  status!: string;

  @ApiProperty({
    enum: ['AVAILABLE', 'UNAVAILABLE', 'UNKNOWN', 'UNSUPPORTED'],
    example: 'UNSUPPORTED',
  })
  gpuStatus!: string;

  @ApiPropertyOptional({ type: String, nullable: true, example: 'GPU_TELEMETRY_DISABLED' })
  gpuReason!: string | null;

  @ApiProperty({ type: [GpuDeviceDto] })
  gpus!: GpuDeviceDto[];

  @ApiPropertyOptional({ type: Number, nullable: true, example: 4800000000 })
  ollamaVramUsedBytes!: number | null;

  @ApiPropertyOptional({ type: SystemResourceDto, nullable: true })
  system!: SystemResourceDto | null;

  @ApiPropertyOptional({ type: String, nullable: true, example: '2026-12-09T14:00:00.000Z' })
  collectedAt!: string | null;

  @ApiProperty({ type: ResourceFreshnessDto })
  freshness!: ResourceFreshnessDto;
}

export class OperationalCapabilitiesDto {
  @ApiProperty({
    enum: ['AVAILABLE', 'DEGRADED', 'UNAVAILABLE', 'DISABLED', 'UNKNOWN'],
    example: 'AVAILABLE',
  })
  generation!: string;

  @ApiProperty({
    enum: ['AVAILABLE', 'DEGRADED', 'UNAVAILABLE', 'DISABLED', 'UNKNOWN'],
    example: 'AVAILABLE',
  })
  embedding!: string;
}

export class AiOperationalHealthReportDto {
  @ApiProperty({ example: true })
  enabled!: boolean;

  @ApiProperty({
    enum: ['HEALTHY', 'DEGRADED', 'UNAVAILABLE', 'DISABLED', 'UNKNOWN'],
    example: 'HEALTHY',
  })
  overallStatus!: string;

  @ApiProperty({ type: OperationalCapabilitiesDto })
  capabilities!: OperationalCapabilitiesDto;

  @ApiProperty({ type: OperationalProviderDto })
  provider!: OperationalProviderDto;

  @ApiProperty({ type: OperationalModelsDto })
  models!: OperationalModelsDto;

  @ApiProperty({ type: OperationalInferenceDto })
  inference!: OperationalInferenceDto;

  @ApiProperty({ type: OperationalResourcesDto })
  resources!: OperationalResourcesDto;

  @ApiProperty({ type: OperationalFreshnessDto })
  freshness!: OperationalFreshnessDto;

  @ApiProperty({ example: '2026-12-09T14:00:00.000Z' })
  timestamp!: string;
}
