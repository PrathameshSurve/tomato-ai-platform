import dotenv from 'dotenv';
import path from 'node:path';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });
dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });

function intEnv(key: string, fallback: number): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function floatEnv(key: string, fallback: number): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function boolEnv(key: string, fallback: boolean): boolean {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

export const config = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  logLevel: process.env.LOG_LEVEL ?? 'info',

  databaseUrl:
    process.env.DATABASE_URL ?? 'postgresql://tomato:tomato_dev_pass@localhost:5432/tomato',
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',

  gatewayPort: intEnv('GATEWAY_PORT', 3003),
  controlPlanePort: intEnv('CONTROL_PLANE_PORT', 3012),
  refundAgentPort: intEnv('REFUND_AGENT_PORT', 3015),
  mcpServerPort: intEnv('MCP_SERVER_PORT', 3014),

  gatewayUrl: process.env.GATEWAY_URL ?? 'http://localhost:3003',
  controlPlaneUrl: process.env.CONTROL_PLANE_URL ?? 'http://localhost:3012',
  refundAgentUrl: process.env.REFUND_AGENT_URL ?? 'http://localhost:3015',
  mcpServerUrl: process.env.MCP_SERVER_URL ?? 'http://localhost:3014',

  jwtSecret: process.env.JWT_SECRET ?? 'tomato-dev-insecure-secret-change-in-prod',
  adminEmail: process.env.ADMIN_EMAIL ?? 'admin@tomato.ai',
  adminPassword: process.env.ADMIN_PASSWORD ?? 'tomato-admin-demo',
  viewerEmail: process.env.VIEWER_EMAIL ?? 'viewer@tomato.ai',
  viewerPassword: process.env.VIEWER_PASSWORD ?? 'tomato-viewer-demo',
  corsOrigin: process.env.CORS_ORIGIN ?? '*',

  enableEvalHooks: boolEnv('ENABLE_EVAL_HOOKS', true),

  openaiApiKey: process.env.OPENAI_API_KEY ?? '',
  openaiBaseUrl: (process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/$/, ''),

  geminiApiKey: process.env.GEMINI_API_KEY ?? '',
  geminiBaseUrl: (
    process.env.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com/v1beta'
  ).replace(/\/$/, ''),

  groqApiKey: process.env.GROQ_API_KEY ?? '',
  groqBaseUrl: (process.env.GROQ_BASE_URL ?? 'https://api.groq.com/openai/v1').replace(/\/$/, ''),

  openrouterApiKey: process.env.OPENROUTER_API_KEY ?? '',
  openrouterBaseUrl: (process.env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1').replace(
    /\/$/,
    ''
  ),

  enableMockProviders: boolEnv('ENABLE_MOCK_PROVIDERS', false),
  mockProviderLatencyMs: intEnv('MOCK_PROVIDER_LATENCY_MS', 15),

  usdToInr: floatEnv('USD_TO_INR', 84.5),
  defaultTeamRpm: intEnv('DEFAULT_TEAM_RPM', 60),
  defaultTeamBudgetInr: floatEnv('DEFAULT_TEAM_BUDGET_INR', 5000),
  defaultTeamTokenBudget: intEnv('DEFAULT_TEAM_TOKEN_BUDGET', 2_000_000),

  semanticCacheEnabled: boolEnv('SEMANTIC_CACHE_ENABLED', true),
  semanticCacheThreshold: floatEnv('SEMANTIC_CACHE_THRESHOLD', 0.92),
  semanticCacheTtlSeconds: intEnv('SEMANTIC_CACHE_TTL_SECONDS', 3600),
  embeddingDimension: intEnv('EMBEDDING_DIMENSION', 384),

  providerTimeoutMs: intEnv('PROVIDER_TIMEOUT_MS', 25_000),
  providerMaxRetries: intEnv('PROVIDER_MAX_RETRIES', 2),
  cbFailureThreshold: intEnv('CB_FAILURE_THRESHOLD', 5),
  cbWindowMs: intEnv('CB_WINDOW_MS', 30_000),
  cbResetTimeoutMs: intEnv('CB_RESET_TIMEOUT_MS', 30_000),
  cbHalfOpenProbes: intEnv('CB_HALF_OPEN_PROBES', 2),

  traceStreamKey: process.env.TRACE_STREAM_KEY ?? 'tomato:traces',
  traceConsumerGroup: process.env.TRACE_CONSUMER_GROUP ?? 'trace-workers',
  traceBatchSize: intEnv('TRACE_BATCH_SIZE', 100),
  traceFlushIntervalMs: intEnv('TRACE_FLUSH_INTERVAL_MS', 500),

  evalStreamKey: process.env.EVAL_STREAM_KEY ?? 'tomato:evals',
  evalConsumerGroup: process.env.EVAL_CONSUMER_GROUP ?? 'eval-workers',

  refundAgentApiKey: process.env.REFUND_AGENT_API_KEY ?? 'tmt_live_refund_agent_demo_key_001',
  refundAgentModel: process.env.REFUND_AGENT_MODEL ?? 'auto',
};
