import { z } from 'zod';

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().min(1000).max(65535).default(3000),
    API_PREFIX: z.string().default('api/v1'),
    DATABASE_URL: z
      .string()
      .min(1, 'DATABASE_URL is required')
      .default('postgresql://postgres:postgres@localhost:5432/kinergy_db?schema=public'),
    DATABASE_SSL: z.enum(['true', 'false']).optional(),
    CORS_ORIGINS: z.string().default('http://localhost:4200'),
    CORS_ALLOWED_METHODS: z.string().default('GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS'),
    CORS_ALLOWED_HEADERS: z
      .string()
      .default('Content-Type,Authorization,X-Requested-With,Accept,Origin,X-Tenant-ID'),
    CORS_EXPOSED_HEADERS: z
      .string()
      .default('Content-Range,X-Content-Range,X-Total-Count,X-Request-ID'),
    CORS_MAX_AGE: z.coerce.number().positive().default(86400),
    CORS_ALLOW_CREDENTIALS: z
      .union([z.boolean(), z.string()])
      .transform((val) => (typeof val === 'boolean' ? val : val === 'true' || val === '1'))
      .default(true),
    CORS_TENANT_DOMAIN_PATTERN: z.string().optional(),
    SWAGGER_ENABLED: z
      .union([z.boolean(), z.string()])
      .transform((val) => {
        if (typeof val === 'boolean') return val;
        return val === 'true' || val === '1';
      })
      .default(true),
    JWT_ACCESS_SECRET: z
      .string()
      .min(32, 'JWT_ACCESS_SECRET must be at least 32 characters long.')
      .default('kinergy-platform-dev-access-secret-min-32-chars!'),
    JWT_REFRESH_SECRET: z
      .string()
      .min(32, 'JWT_REFRESH_SECRET must be at least 32 characters long.')
      .default('kinergy-platform-dev-refresh-secret-min-32-chars!'),
    JWT_ACCESS_EXPIRES_IN: z.string().default('15m'),
    JWT_REFRESH_EXPIRES_IN: z.string().default('7d'),
    JWT_ISSUER: z.string().default('kinergy-platform'),
    JWT_AUDIENCE: z.string().default('kinergy-api'),
    THROTTLE_LIMIT: z.coerce.number().positive().default(120),
    THROTTLE_TTL: z.coerce.number().positive().default(60),
    TRUST_PROXY: z.union([z.boolean(), z.number(), z.string()]).default(1),
    AUTH_LOGIN_LIMIT: z.coerce.number().positive().default(5),
    AUTH_LOGIN_WINDOW: z.coerce.number().positive().default(60),
    AUTH_REFRESH_LIMIT: z.coerce.number().positive().default(20),
    AUTH_REFRESH_WINDOW: z.coerce.number().positive().default(60),
    AUTH_LOGOUT_LIMIT: z.coerce.number().positive().default(30),
    AUTH_LOGOUT_WINDOW: z.coerce.number().positive().default(60),
    AUTH_ME_LIMIT: z.coerce.number().positive().default(60),
    AUTH_ME_WINDOW: z.coerce.number().positive().default(60),
    // Password Infrastructure & Policy Settings
    ARGON2_MEMORY_COST: z.coerce.number().min(15360).default(65536), // Minimum 15 MB, Default 64 MB
    ARGON2_TIME_COST: z.coerce.number().min(1).default(3),
    ARGON2_PARALLELISM: z.coerce.number().min(1).default(4),
    ARGON2_HASH_LENGTH: z.coerce.number().min(16).default(32),
    PASSWORD_MIN_LENGTH: z.coerce.number().min(8).max(128).default(12),
    PASSWORD_MAX_LENGTH: z.coerce.number().min(32).max(256).default(128),
    PASSWORD_REQUIRE_UPPERCASE: z
      .union([z.boolean(), z.string()])
      .transform((val) => (typeof val === 'boolean' ? val : val === 'true' || val === '1'))
      .default(true),
    PASSWORD_REQUIRE_LOWERCASE: z
      .union([z.boolean(), z.string()])
      .transform((val) => (typeof val === 'boolean' ? val : val === 'true' || val === '1'))
      .default(true),
    PASSWORD_REQUIRE_NUMBER: z
      .union([z.boolean(), z.string()])
      .transform((val) => (typeof val === 'boolean' ? val : val === 'true' || val === '1'))
      .default(true),
    PASSWORD_REQUIRE_SPECIAL_CHAR: z
      .union([z.boolean(), z.string()])
      .transform((val) => (typeof val === 'boolean' ? val : val === 'true' || val === '1'))
      .default(true),
    PASSWORD_HISTORY_LIMIT: z.coerce.number().min(0).max(24).default(5),
    // External Object & Media Storage Settings (Milestone 10.5)
    STORAGE_PROVIDER: z.enum(['local', 's3']).default('local'),
    STORAGE_LOCAL_ROOT: z.string().default('./.storage'),
    STORAGE_S3_ENDPOINT: z.string().optional(),
    STORAGE_S3_REGION: z.string().default('auto'),
    STORAGE_S3_BUCKET: z.string().default('kinergy-staging-media'),
    STORAGE_S3_ACCESS_KEY_ID: z.string().optional(),
    STORAGE_S3_SECRET_ACCESS_KEY: z.string().optional(),
    STORAGE_S3_FORCE_PATH_STYLE: z
      .union([z.boolean(), z.string()])
      .transform((val) => (typeof val === 'boolean' ? val : val === 'true' || val === '1'))
      .default(false),
    STORAGE_MAX_FILE_SIZE_BYTES: z.coerce
      .number()
      .positive()
      .default(10 * 1024 * 1024),
    STORAGE_SIGNED_URL_EXPIRATION_SECONDS: z.coerce.number().positive().default(900),
    STORAGE_TENANT_QUOTA_BYTES: z.coerce
      .number()
      .positive()
      .default(5 * 1024 * 1024 * 1024),
    // Artificial Intelligence & Local Inference Settings (AI-02)
    AI_ENABLED: z
      .union([z.boolean(), z.string()])
      .transform((val) => (typeof val === 'boolean' ? val : val === 'true' || val === '1'))
      .default(false),
    AI_LLM_PROVIDER: z.enum(['mock', 'ollama']).default('mock'),
    AI_EMBEDDING_PROVIDER: z.enum(['mock', 'ollama']).default('mock'),
    AI_LANGGRAPH_ENABLED: z
      .union([z.boolean(), z.string()])
      .transform((val) => (typeof val === 'boolean' ? val : val === 'true' || val === '1'))
      .default(false),
    AI_LANGGRAPH_RECURSION_LIMIT: z.coerce.number().int().positive().max(100).default(10),
    AI_LANGGRAPH_EXECUTION_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .max(120000)
      .default(25000),
    AI_LANGGRAPH_CANARY_TENANT_IDS: z.string().optional(),
    AI_LANGGRAPH_CANARY_USER_IDS: z.string().optional(),
    LANGGRAPH_CHECKPOINTER_PROVIDER: z.enum(['memory', 'postgres']).optional(),
    AI_OLLAMA_BASE_URL: z.string().default('http://127.0.0.1:11434'),
    AI_OLLAMA_REQUEST_TIMEOUT_MS: z.coerce.number().positive().default(30000),
    AI_OLLAMA_HEALTH_TIMEOUT_MS: z.coerce.number().positive().default(3000),
    AI_HEALTH_CACHE_TTL_MS: z.coerce.number().min(0).default(0),
    AI_HEALTH_POLL_INTERVAL_MS: z.coerce.number().min(0).default(0),
    AI_ALERT_DISABLED_RULES: z.string().optional(),
    AI_ALERT_EVALUATOR_ENABLED: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    AI_ALERT_WEBHOOK_URL: z.string().url().optional(),
    AI_ALERT_WEBHOOK_SECRET: z.string().min(16).optional(),
    AI_ALERT_DASHBOARD_PATH: z.string().default('/admin/ai-operations'),
    RECURRENCE_API_ENABLED: z
      .union([z.boolean(), z.enum(['true', 'false'])])
      .default('false')
      .transform((v) => v === true || v === 'true'),
    AI_RESOURCE_TELEMETRY_ENABLED: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    AI_GPU_TELEMETRY_ENABLED: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    AI_CHAT_MODEL: z.string().default('qwen3:4b'),
    AI_CHAT_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.2),
    AI_CHAT_MAX_OUTPUT_TOKENS: z.coerce.number().positive().max(32768).default(512),
    AI_CHAT_CONTEXT_WINDOW: z.coerce.number().positive().max(262144).default(4096),
    AI_CHAT_MAX_CONCURRENT_REQUESTS: z.coerce.number().positive().max(16).default(1),
    AI_EMBEDDING_MODEL: z.string().default('bge-m3:latest'),
    AI_EMBEDDING_DIMENSIONS: z.coerce.number().positive().default(1024),
    AI_EMBEDDING_BATCH_SIZE: z.coerce.number().positive().max(128).default(16),
    AI_EMBEDDING_MAX_CONCURRENT_REQUESTS: z.coerce.number().positive().max(16).default(2),
    AI_HEALTH_CHECK_ENABLED: z
      .union([z.boolean(), z.string()])
      .transform((val) => (typeof val === 'boolean' ? val : val === 'true' || val === '1'))
      .default(true),
    AI_PROVIDER_STARTUP_CHECK: z
      .union([z.boolean(), z.string()])
      .transform((val) => (typeof val === 'boolean' ? val : val === 'true' || val === '1'))
      .default(false),
    AI_PROVIDER_FAILURE_THRESHOLD: z.coerce.number().positive().default(3),
    AI_PREVIEW_TOKEN_SECRET: z
      .string()
      .min(32, 'AI_PREVIEW_TOKEN_SECRET must be at least 32 characters long.')
      .optional(),
    // LangSmith Optional Observability Configuration (AI-15.3)
    AI_LANGSMITH_ENABLED: z
      .union([z.boolean(), z.string()])
      .transform((val) => (typeof val === 'boolean' ? val : val === 'true' || val === '1'))
      .default(false),
    AI_LANGSMITH_API_KEY: z.string().optional(),
    AI_LANGSMITH_ENDPOINT: z.string().url().default('https://api.smith.langchain.com'),
    AI_LANGSMITH_PROJECT: z.string().min(1).max(64).default('kinergy-dev'),
    AI_LANGSMITH_SAMPLE_RATE: z.coerce.number().min(0).max(1).optional(),
    AI_LANGSMITH_INPUTS_ENABLED: z
      .union([z.boolean(), z.string()])
      .transform((val) => (typeof val === 'boolean' ? val : val === 'true' || val === '1'))
      .default(false),
    AI_LANGSMITH_OUTPUTS_ENABLED: z
      .union([z.boolean(), z.string()])
      .transform((val) => (typeof val === 'boolean' ? val : val === 'true' || val === '1'))
      .default(false),
    AI_LANGSMITH_METADATA_ALLOW_HASHED_IDS: z
      .union([z.boolean(), z.string()])
      .transform((val) => (typeof val === 'boolean' ? val : val === 'true' || val === '1'))
      .default(false),
    AI_LANGSMITH_HMAC_SECRET: z.string().min(32).optional(),
    AI_LANGSMITH_TIMEOUT_MS: z.coerce.number().int().min(500).max(15000).default(3000),
    AI_LANGSMITH_FLUSH_TIMEOUT_MS: z.coerce.number().int().min(200).max(10000).default(2000),
    AI_LANGSMITH_MAX_QUEUE_SIZE: z.coerce.number().int().min(50).max(5000).default(500),
    AI_LANGSMITH_MAX_RETRIES: z.coerce.number().int().min(0).max(2).default(1),
    // Aliases for backwards compatibility
    AI_LLM_MODEL: z.string().optional(),
    AI_TIMEOUT_MS: z.coerce.number().positive().optional(),
    AI_MAX_PARALLEL_GENERATION: z.coerce.number().positive().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV === 'production') {
      const forbiddenPlaceholderSecrets = new Set([
        'kinergy-platform-dev-access-secret-min-32-chars!',
        'kinergy-platform-dev-refresh-secret-min-32-chars!',
        'kinergy-staging-access-token-secret-minimum-32-chars!',
        'kinergy-staging-refresh-token-secret-minimum-32-chars!',
        'kinergy-prod-access-token-secret-minimum-32-chars!',
        'kinergy-prod-refresh-token-secret-minimum-32-chars!',
      ]);
      const forbiddenDbPasswordMarkers = [
        'postgres:postgres@',
        'kinergy_secure_pass',
        'kinergy_prod_secure_password',
        'kinergy_staging_admin_password',
        'kinergy_app_secure_password',
        'kinergy_app_prod_secret',
        'kinergy_migrator_prod_secret',
        'kinergy_migrator_secure_password',
      ];
      const ALLOWED_PROD_RUNTIME_DB_USER = 'kinergy_app';
      const defaultDevDatabaseUrl =
        'postgresql://postgres:postgres@localhost:5432/kinergy_db?schema=public';

      let parsedDbUrl: URL | null;
      try {
        parsedDbUrl = new URL(data.DATABASE_URL);
      } catch {
        parsedDbUrl = null;
      }

      let decodedDbUser = '';
      let hasMalformedDbUser = false;
      if (parsedDbUrl) {
        try {
          decodedDbUser = decodeURIComponent(parsedDbUrl.username);
        } catch {
          hasMalformedDbUser = true;
        }
      }

      if (
        !data.DATABASE_URL ||
        data.DATABASE_URL.trim() === '' ||
        !parsedDbUrl ||
        data.DATABASE_URL === defaultDevDatabaseUrl ||
        parsedDbUrl.hostname.toLowerCase() === 'localhost' ||
        parsedDbUrl.hostname === '127.0.0.1' ||
        parsedDbUrl.hostname === '::1' ||
        forbiddenDbPasswordMarkers.some((marker) => data.DATABASE_URL.includes(marker))
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'DATABASE_URL must be explicitly configured with a non-localhost remote database host and non-default credentials when NODE_ENV is "production".',
          path: ['DATABASE_URL'],
        });
      }

      if (parsedDbUrl && hasMalformedDbUser) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'DATABASE_URL contains a malformed percent-encoded database username.',
          path: ['DATABASE_URL'],
        });
      } else if (parsedDbUrl && !decodedDbUser) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'DATABASE_URL must include the restricted kinergy_app runtime database username in production.',
          path: ['DATABASE_URL'],
        });
      } else if (decodedDbUser && decodedDbUser !== ALLOWED_PROD_RUNTIME_DB_USER) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'DATABASE_URL in production must use the restricted kinergy_app runtime identity; privileged or unrecognized identities are prohibited.',
          path: ['DATABASE_URL'],
        });
      }

      if (data.DATABASE_SSL === 'false') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'DATABASE_SSL cannot be disabled when NODE_ENV is "production".',
          path: ['DATABASE_SSL'],
        });
      }

      if (parsedDbUrl) {
        const sslMode = parsedDbUrl.searchParams.get('sslmode')?.toLowerCase();
        if (!sslMode || !['require', 'verify-ca', 'verify-full'].includes(sslMode)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              'DATABASE_URL must enforce TLS via sslmode=require, verify-ca, or verify-full when NODE_ENV is "production".',
            path: ['DATABASE_URL'],
          });
        }
      }

      if (
        !data.JWT_ACCESS_SECRET ||
        data.JWT_ACCESS_SECRET.trim().length < 32 ||
        forbiddenPlaceholderSecrets.has(data.JWT_ACCESS_SECRET)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'JWT_ACCESS_SECRET is required in production environment and must be a custom secret at least 32 characters long.',
          path: ['JWT_ACCESS_SECRET'],
        });
      }
      if (
        !data.JWT_REFRESH_SECRET ||
        data.JWT_REFRESH_SECRET.trim().length < 32 ||
        forbiddenPlaceholderSecrets.has(data.JWT_REFRESH_SECRET)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'JWT_REFRESH_SECRET is required in production environment and must be a custom secret at least 32 characters long.',
          path: ['JWT_REFRESH_SECRET'],
        });
      }
      if (
        data.CORS_ORIGINS.split(',')
          .map((o) => o.trim())
          .includes('*')
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Wildcard CORS_ORIGINS ("*") is strictly prohibited in production environment.',
          path: ['CORS_ORIGINS'],
        });
      }
      if (
        data.AI_ENABLED &&
        (!data.AI_PREVIEW_TOKEN_SECRET ||
          data.AI_PREVIEW_TOKEN_SECRET.trim().length < 32 ||
          forbiddenPlaceholderSecrets.has(data.AI_PREVIEW_TOKEN_SECRET))
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'AI_PREVIEW_TOKEN_SECRET is required in production when AI_ENABLED is true and must be at least 32 characters long.',
          path: ['AI_PREVIEW_TOKEN_SECRET'],
        });
      }
      if (
        data.STORAGE_PROVIDER === 's3' &&
        (!data.STORAGE_S3_BUCKET ||
          !data.STORAGE_S3_ACCESS_KEY_ID ||
          !data.STORAGE_S3_SECRET_ACCESS_KEY)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'STORAGE_S3_BUCKET, STORAGE_S3_ACCESS_KEY_ID, and STORAGE_S3_SECRET_ACCESS_KEY are required in production when STORAGE_PROVIDER is "s3".',
          path: ['STORAGE_PROVIDER'],
        });
      }
    }

    if (data.DATABASE_SSL === 'true' && data.NODE_ENV !== 'production') {
      let nonProdDbUrl: URL | null;
      try {
        nonProdDbUrl = new URL(data.DATABASE_URL);
      } catch {
        nonProdDbUrl = null;
      }
      const sslMode = nonProdDbUrl?.searchParams.get('sslmode')?.toLowerCase();
      if (!nonProdDbUrl || !sslMode || !['require', 'verify-ca', 'verify-full'].includes(sslMode)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'DATABASE_URL must enforce TLS via sslmode=require, verify-ca, or verify-full when DATABASE_SSL is "true".',
          path: ['DATABASE_URL'],
        });
      }
    }

    if (data.AI_ENABLED) {
      let parsedOllamaUrl: URL | null;
      try {
        parsedOllamaUrl = new URL(data.AI_OLLAMA_BASE_URL);
      } catch {
        parsedOllamaUrl = null;
      }

      if (
        !parsedOllamaUrl ||
        (parsedOllamaUrl.protocol !== 'http:' && parsedOllamaUrl.protocol !== 'https:') ||
        Boolean(parsedOllamaUrl.username || parsedOllamaUrl.password)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'AI_OLLAMA_BASE_URL must be a valid HTTP or HTTPS URL without embedded credentials when AI_ENABLED is true.',
          path: ['AI_OLLAMA_BASE_URL'],
        });
      } else if (data.NODE_ENV === 'production') {
        const internalHosts = new Set(['localhost', '127.0.0.1', '::1', 'ollama']);
        if (
          parsedOllamaUrl.protocol !== 'https:' &&
          !internalHosts.has(parsedOllamaUrl.hostname.toLowerCase())
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              'AI_OLLAMA_BASE_URL must use HTTPS for non-loopback remote hosts in production.',
            path: ['AI_OLLAMA_BASE_URL'],
          });
        }
      }
      if (data.AI_EMBEDDING_DIMENSIONS !== 1024) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'AI_EMBEDDING_DIMENSIONS must be strictly 1024 when BGE-M3 is configured (AI-01 requirement).',
          path: ['AI_EMBEDDING_DIMENSIONS'],
        });
      }
      if (data.NODE_ENV === 'production' && data.LANGGRAPH_CHECKPOINTER_PROVIDER === 'memory') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'LANGGRAPH_CHECKPOINTER_PROVIDER cannot be "memory" in production; use "postgres".',
          path: ['LANGGRAPH_CHECKPOINTER_PROVIDER'],
        });
      }
      if (data.AI_LANGGRAPH_CANARY_TENANT_IDS?.includes('*')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Wildcard "*" is prohibited in AI_LANGGRAPH_CANARY_TENANT_IDS.',
          path: ['AI_LANGGRAPH_CANARY_TENANT_IDS'],
        });
      }
      if (data.AI_LANGGRAPH_CANARY_USER_IDS?.includes('*')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Wildcard "*" is prohibited in AI_LANGGRAPH_CANARY_USER_IDS.',
          path: ['AI_LANGGRAPH_CANARY_USER_IDS'],
        });
      }
      if (
        data.AI_LANGSMITH_ENABLED &&
        (!data.AI_LANGSMITH_API_KEY || data.AI_LANGSMITH_API_KEY.trim().length < 16)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'AI_LANGSMITH_API_KEY (min 16 characters) is required when AI_LANGSMITH_ENABLED is true in production.',
          path: ['AI_LANGSMITH_API_KEY'],
        });
      }
    }
  });

export type EnvironmentVariables = z.infer<typeof envSchema>;

export function validateEnv(config: Record<string, unknown>): EnvironmentVariables {
  const result = envSchema.safeParse(config);

  if (!result.success) {
    const safeIssues = result.error.issues.map(
      (issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`,
    );
    throw new Error(`Invalid environment configuration: ${safeIssues.join('; ')}`);
  }

  return result.data;
}
