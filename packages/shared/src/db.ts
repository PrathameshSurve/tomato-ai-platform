import { Pool } from 'pg';
import { config } from './config.js';

let _pool: Pool | null = null;
let _pgvectorAvailable: boolean | null = null;

export function getPool(): Pool {
  if (!_pool) {
    const needsSsl =
      process.env.DATABASE_SSL === 'true' ||
      /sslmode=require|neon\.tech|supabase\.co|render\.com/i.test(config.databaseUrl);
    _pool = new Pool({
      connectionString: config.databaseUrl,
      max: 15,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 15_000,
      ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
    });
  }
  return _pool;
}

export async function isPgVectorAvailable(pool = getPool()): Promise<boolean> {
  if (_pgvectorAvailable !== null) return _pgvectorAvailable;
  try {
    const res = await pool.query(
      `SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') AS has_vec`
    );
    _pgvectorAvailable = Boolean(res.rows[0]?.has_vec);
  } catch {
    _pgvectorAvailable = false;
  }
  return _pgvectorAvailable;
}

export async function runMigrations(pool = getPool()): Promise<{ pgvector: boolean }> {
  let pgvector = false;
  try {
    await pool.query('CREATE EXTENSION IF NOT EXISTS vector;');
    pgvector = true;
    _pgvectorAvailable = true;
  } catch {
    pgvector = false;
    _pgvectorAvailable = false;
  }

  await pool.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto;`).catch(() => {});

  const dim = config.embeddingDimension;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('admin', 'viewer')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS teams (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      description TEXT DEFAULT '',
      rpm_limit INTEGER NOT NULL DEFAULT 60,
      budget_inr NUMERIC(14, 4) NOT NULL DEFAULT 5000,
      token_budget BIGINT NOT NULL DEFAULT 2000000,
      routing_policy TEXT NOT NULL DEFAULT 'cheapest' CHECK (routing_policy IN ('cheapest', 'fastest', 'best_quality')),
      blocked_topics JSONB NOT NULL DEFAULT '[]'::jsonb,
      cache_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      cache_threshold DOUBLE PRECISION NOT NULL DEFAULT 0.92,
      cache_ttl_seconds INTEGER NOT NULL DEFAULT 3600,
      shadow_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      shadow_model TEXT,
      shadow_sample_rate DOUBLE PRECISION NOT NULL DEFAULT 1.0,
      ab_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      ab_split_pct INTEGER NOT NULL DEFAULT 50,
      ab_model_a TEXT,
      ab_model_b TEXT,
      ab_prompt_name TEXT,
      ab_prompt_version_a INTEGER,
      ab_prompt_version_b INTEGER,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT UNIQUE NOT NULL,
      rpm_override INTEGER,
      revoked_at TIMESTAMPTZ,
      last_used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash) WHERE revoked_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_api_keys_team ON api_keys(team_id);

    CREATE TABLE IF NOT EXISTS team_usage_monthly (
      team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      period_month TEXT NOT NULL,
      spend_inr NUMERIC(14, 6) NOT NULL DEFAULT 0,
      prompt_tokens BIGINT NOT NULL DEFAULT 0,
      completion_tokens BIGINT NOT NULL DEFAULT 0,
      total_tokens BIGINT NOT NULL DEFAULT 0,
      request_count BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (team_id, period_month)
    );

    CREATE TABLE IF NOT EXISTS prompts (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      description TEXT DEFAULT '',
      team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
      active_version_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS prompt_versions (
      id TEXT PRIMARY KEY,
      prompt_id TEXT NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      system_prompt TEXT NOT NULL,
      user_template TEXT NOT NULL,
      variables JSONB NOT NULL DEFAULT '[]'::jsonb,
      default_model TEXT NOT NULL DEFAULT 'auto',
      changelog TEXT DEFAULT '',
      created_by TEXT DEFAULT 'admin',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (prompt_id, version)
    );

    CREATE TABLE IF NOT EXISTS eval_datasets (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      description TEXT DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS eval_dataset_items (
      id TEXT PRIMARY KEY,
      dataset_id TEXT NOT NULL REFERENCES eval_datasets(id) ON DELETE CASCADE,
      variables JSONB NOT NULL DEFAULT '{}'::jsonb,
      expected_contains JSONB NOT NULL DEFAULT '[]'::jsonb,
      expected_json_keys JSONB NOT NULL DEFAULT '[]'::jsonb,
      reference_answer TEXT DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS eval_runs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      dataset_id TEXT NOT NULL REFERENCES eval_datasets(id) ON DELETE CASCADE,
      prompt_name TEXT NOT NULL,
      versions JSONB NOT NULL DEFAULT '[]'::jsonb,
      models JSONB NOT NULL DEFAULT '[]'::jsonb,
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed')),
      summary JSONB NOT NULL DEFAULT '{}'::jsonb,
      error_message TEXT,
      total_cases INTEGER NOT NULL DEFAULT 0,
      completed_cases INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      started_at TIMESTAMPTZ,
      completed_at TIMESTAMPTZ
    );

    CREATE TABLE IF NOT EXISTS eval_results (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
      item_id TEXT NOT NULL REFERENCES eval_dataset_items(id) ON DELETE CASCADE,
      prompt_version INTEGER NOT NULL,
      model TEXT NOT NULL,
      provider TEXT,
      output_text TEXT,
      passed BOOLEAN NOT NULL DEFAULT FALSE,
      score DOUBLE PRECISION NOT NULL DEFAULT 0,
      latency_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
      cost_inr NUMERIC(14, 6) NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      trace_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_eval_results_run ON eval_results(run_id);

    CREATE TABLE IF NOT EXISTS traces (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      team_id TEXT NOT NULL,
      api_key_id TEXT,
      route_policy TEXT NOT NULL,
      requested_model TEXT NOT NULL,
      resolved_provider TEXT,
      resolved_model TEXT,
      prompt_name TEXT,
      prompt_version INTEGER,
      ab_variant TEXT,
      shadow_of_trace_id TEXT,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      cost_inr NUMERIC(14, 6) NOT NULL DEFAULT 0,
      total_latency_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
      provider_latency_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
      gateway_overhead_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
      cache_hit BOOLEAN NOT NULL DEFAULT FALSE,
      cache_type TEXT NOT NULL DEFAULT 'none',
      cache_similarity DOUBLE PRECISION,
      fallback_used BOOLEAN NOT NULL DEFAULT FALSE,
      fallback_from JSONB NOT NULL DEFAULT '[]'::jsonb,
      retry_count INTEGER NOT NULL DEFAULT 0,
      chaos_triggered BOOLEAN NOT NULL DEFAULT FALSE,
      pii_redacted_count INTEGER NOT NULL DEFAULT 0,
      pii_types JSONB NOT NULL DEFAULT '[]'::jsonb,
      blocked_topic TEXT,
      schema_validated BOOLEAN NOT NULL DEFAULT FALSE,
      schema_repaired BOOLEAN NOT NULL DEFAULT FALSE,
      status_code INTEGER NOT NULL DEFAULT 200,
      error_type TEXT,
      error_message TEXT,
      request_preview TEXT DEFAULT '',
      response_preview TEXT DEFAULT '',
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_traces_created_at ON traces(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_traces_team_created ON traces(team_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_traces_provider ON traces(resolved_provider, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_traces_ab ON traces(team_id, ab_variant) WHERE ab_variant IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_traces_shadow ON traces(shadow_of_trace_id) WHERE shadow_of_trace_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS shadow_comparisons (
      id TEXT PRIMARY KEY,
      primary_trace_id TEXT NOT NULL,
      shadow_trace_id TEXT NOT NULL,
      team_id TEXT NOT NULL,
      primary_model TEXT NOT NULL,
      shadow_model TEXT NOT NULL,
      primary_latency_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
      shadow_latency_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
      primary_cost_inr NUMERIC(14, 6) NOT NULL DEFAULT 0,
      shadow_cost_inr NUMERIC(14, 6) NOT NULL DEFAULT 0,
      primary_tokens INTEGER NOT NULL DEFAULT 0,
      shadow_tokens INTEGER NOT NULL DEFAULT 0,
      agreement_score DOUBLE PRECISION NOT NULL DEFAULT 0,
      shadow_error TEXT,
      primary_preview TEXT DEFAULT '',
      shadow_preview TEXT DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_shadow_created ON shadow_comparisons(created_at DESC);

    -- Mock Orders Database for M8 Refund-Resolution Agent
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      restaurant_name TEXT NOT NULL,
      city TEXT NOT NULL DEFAULT 'Bengaluru',
      status TEXT NOT NULL,
      total_inr NUMERIC(10, 2) NOT NULL,
      delivery_fee_inr NUMERIC(10, 2) NOT NULL DEFAULT 35,
      ordered_at TIMESTAMPTZ NOT NULL,
      promised_delivery_at TIMESTAMPTZ NOT NULL,
      delivered_at TIMESTAMPTZ,
      payment_mode TEXT NOT NULL DEFAULT 'UPI',
      notes TEXT DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      item_name TEXT NOT NULL,
      qty INTEGER NOT NULL DEFAULT 1,
      price_inr NUMERIC(10, 2) NOT NULL,
      category TEXT DEFAULT 'Main'
    );

    CREATE TABLE IF NOT EXISTS refunds (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      customer_id TEXT NOT NULL,
      amount_inr NUMERIC(10, 2) NOT NULL,
      reason TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'original_payment',
      status TEXT NOT NULL DEFAULT 'processed',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  // Semantic cache table (native pgvector when available, float8[] fallback otherwise)
  if (pgvector) {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS semantic_cache (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        scope_hash TEXT NOT NULL,
        exact_key_hash TEXT NOT NULL,
        query_text_redacted TEXT NOT NULL,
        embedding vector(${dim}) NOT NULL,
        response_json JSONB NOT NULL,
        resolved_model TEXT NOT NULL,
        resolved_provider TEXT NOT NULL,
        cost_inr_saved NUMERIC(14, 6) NOT NULL DEFAULT 0,
        hit_count INTEGER NOT NULL DEFAULT 0,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_semcache_team_scope ON semantic_cache(team_id, scope_hash, expires_at);
      CREATE INDEX IF NOT EXISTS idx_semcache_exact ON semantic_cache(exact_key_hash);
      CREATE INDEX IF NOT EXISTS idx_semcache_vec ON semantic_cache USING hnsw (embedding vector_cosine_ops);
    `);
  } else {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS semantic_cache (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        scope_hash TEXT NOT NULL,
        exact_key_hash TEXT NOT NULL,
        query_text_redacted TEXT NOT NULL,
        embedding DOUBLE PRECISION[] NOT NULL,
        response_json JSONB NOT NULL,
        resolved_model TEXT NOT NULL,
        resolved_provider TEXT NOT NULL,
        cost_inr_saved NUMERIC(14, 6) NOT NULL DEFAULT 0,
        hit_count INTEGER NOT NULL DEFAULT 0,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_semcache_team_scope ON semantic_cache(team_id, scope_hash, expires_at);
      CREATE INDEX IF NOT EXISTS idx_semcache_exact ON semantic_cache(exact_key_hash);
    `);
  }

  return { pgvector };
}
