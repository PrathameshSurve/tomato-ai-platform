import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import {
  CircuitBreakerRegistry,
  MODEL_CATALOG,
  RPM_LUA_SCRIPT,
  apiKeyCacheKey,
  calculateCostInr,
  checkBlockedTopics,
  config,
  currentMonthKey,
  generateApiKey,
  getPool,
  getRedis,
  newId,
  promptCacheKey,
  publishTraceNonBlocking,
  rankRouteCandidates,
  redactMessagesPii,
  renderPromptTemplate,
  sha256Hex,
  spendRedisKey,
  tokensRedisKey,
  type ChatCompletionChunk,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ChatMessage,
  type RoutingPolicy,
  type ShadowComparisonEvent,
  type TeamAuthContext,
  type TraceEvent,
  type Usage,
} from '@tomato/shared';
import { SemanticCacheService } from './cache.js';
import { ProviderRegistry } from './providers/registry.js';
import { ProviderError } from './providers/types.js';
import { buildSchemaRepairMessages, validateResponseFormat } from './schema-validator.js';

function textPreview(messages: ChatMessage[] | string, max = 500): string {
  const raw =
    typeof messages === 'string'
      ? messages
      : messages
          .map((m) => {
            const c =
              typeof m.content === 'string'
                ? m.content
                : Array.isArray(m.content)
                  ? m.content.map((p) => (p.type === 'text' ? p.text ?? '' : '')).join(' ')
                  : '';
            return `${m.role}: ${c}`;
          })
          .join(' | ');
  return raw.slice(0, max);
}

function parseChaosHeader(rawHeader: string | string[] | undefined): Set<string> {
  const failed = new Set<string>();
  if (!rawHeader) return failed;
  const raw = Array.isArray(rawHeader) ? rawHeader.join(',') : rawHeader;
  for (const part of raw.split(/[;,]/)) {
    const trimmed = part.trim();
    const match = trimmed.match(/^fail-provider\s*=\s*(.+)$/i);
    if (match) {
      failed.add(match[1].trim().toLowerCase());
    } else if (trimmed.includes('=')) {
      const [k, v] = trimmed.split('=');
      if (k.trim().toLowerCase() === 'fail-provider' && v) {
        failed.add(v.trim().toLowerCase());
      }
    }
  }
  return failed;
}

function computeAgreementScore(a: string, b: string): number {
  const tokenize = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter((w) => w.length > 2)
    );
  const setA = tokenize(a);
  const setB = tokenize(b);
  if (setA.size === 0 && setB.size === 0) return 1;
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return Number((inter / union).toFixed(4));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function sendOpenAIError(
  reply: FastifyReply,
  statusCode: number,
  message: string,
  type: string,
  code: string,
  extra?: Record<string, unknown>
) {
  return reply.code(statusCode).send({
    error: {
      message,
      type,
      code,
      ...(extra ?? {}),
    },
  });
}

export async function buildGatewayServer() {
  const pool = getPool();
  const redis = getRedis();
  const providers = new ProviderRegistry();
  const cache = new SemanticCacheService(pool, redis);

  const breakers = new CircuitBreakerRegistry({
    failureThreshold: config.cbFailureThreshold,
    windowMs: config.cbWindowMs,
    resetTimeoutMs: config.cbResetTimeoutMs,
    halfOpenProbes: config.cbHalfOpenProbes,
  });

  // Prime circuit breaker latency baselines
  for (const name of providers.names()) {
    const spec = MODEL_CATALOG.find((m) => m.provider === name);
    breakers.get(name, spec?.baselineLatencyMs ?? 400);
  }

  // Hot-path in-process counters for /metrics
  const metrics = {
    requestsTotal: 0,
    errorsTotal: 0,
    cacheHits: 0,
    fallbacksTotal: 0,
    blockedTotal: 0,
    piiRedactedTotal: 0,
    schemaRepairsTotal: 0,
    shadowDispatchedTotal: 0,
    startedAt: Date.now(),
  };

  const app = Fastify({
    logger: config.nodeEnv === 'test' ? false : { level: config.logLevel },
    bodyLimit: 10 * 1024 * 1024,
  });

  await app.register(cors, {
    origin: config.corsOrigin === '*' ? true : config.corsOrigin.split(','),
    credentials: true,
  });

  async function resolveApiKey(rawKey: string): Promise<TeamAuthContext | null> {
    const keyHash = sha256Hex(rawKey);
    const cacheKey = apiKeyCacheKey(keyHash);

    try {
      const cached = await redis.get(cacheKey);
      if (cached) {
        return cached === 'NULL' ? null : (JSON.parse(cached) as TeamAuthContext);
      }
    } catch {
      // Fall through to DB
    }

    const res = await pool.query(
      `SELECT
         t.id AS team_id,
         t.name AS team_name,
         k.id AS api_key_id,
         k.key_prefix AS api_key_prefix,
         COALESCE(k.rpm_override, t.rpm_limit) AS rpm_limit,
         t.budget_inr::float8 AS budget_inr,
         t.token_budget::bigint AS token_budget,
         t.routing_policy,
         t.blocked_topics,
         t.cache_enabled,
         t.cache_threshold,
         t.cache_ttl_seconds,
         t.shadow_enabled,
         t.shadow_model,
         t.shadow_sample_rate,
         t.ab_enabled,
         t.ab_split_pct,
         t.ab_model_a,
         t.ab_model_b,
         t.ab_prompt_name,
         t.ab_prompt_version_a,
         t.ab_prompt_version_b
       FROM api_keys k
       JOIN teams t ON t.id = k.team_id
       WHERE k.key_hash = $1
         AND k.revoked_at IS NULL
         AND t.is_active = TRUE
       LIMIT 1`,
      [keyHash]
    );

    if (res.rows.length === 0) {
      void redis.set(cacheKey, 'NULL', 'EX', 30).catch(() => {});
      return null;
    }

    const r = res.rows[0];
    const ctx: TeamAuthContext = {
      team_id: r.team_id,
      team_name: r.team_name,
      api_key_id: r.api_key_id,
      api_key_prefix: r.api_key_prefix,
      rpm_limit: Number(r.rpm_limit),
      budget_inr: Number(r.budget_inr),
      token_budget: Number(r.token_budget),
      routing_policy: (r.routing_policy as RoutingPolicy) || 'cheapest',
      blocked_topics: Array.isArray(r.blocked_topics) ? r.blocked_topics : [],
      cache_enabled: Boolean(r.cache_enabled),
      cache_threshold: Number(r.cache_threshold ?? config.semanticCacheThreshold),
      cache_ttl_seconds: Number(r.cache_ttl_seconds ?? config.semanticCacheTtlSeconds),
      shadow_enabled: Boolean(r.shadow_enabled),
      shadow_model: r.shadow_model ?? null,
      shadow_sample_rate: Number(r.shadow_sample_rate ?? 1),
      ab_enabled: Boolean(r.ab_enabled),
      ab_split_pct: Number(r.ab_split_pct ?? 50),
      ab_model_a: r.ab_model_a ?? null,
      ab_model_b: r.ab_model_b ?? null,
      ab_prompt_name: r.ab_prompt_name ?? null,
      ab_prompt_version_a: r.ab_prompt_version_a ?? null,
      ab_prompt_version_b: r.ab_prompt_version_b ?? null,
    };

    void redis.set(cacheKey, JSON.stringify(ctx), 'EX', 60).catch(() => {});
    return ctx;
  }

  async function resolvePromptFromRegistry(
    promptName: string,
    requestedVersion?: number
  ): Promise<{ name: string; version: number; system_prompt: string; user_template: string; default_model: string } | null> {
    const ck = promptCacheKey(promptName, requestedVersion);
    try {
      const cached = await redis.get(ck);
      if (cached) return cached === 'NULL' ? null : JSON.parse(cached);
    } catch {
      // Ignore cache failure
    }

    const res =
      requestedVersion !== undefined
        ? await pool.query(
            `SELECT p.name, pv.version, pv.system_prompt, pv.user_template, pv.default_model
             FROM prompts p
             JOIN prompt_versions pv ON pv.prompt_id = p.id
             WHERE p.name = $1 AND pv.version = $2
             LIMIT 1`,
            [promptName, requestedVersion]
          )
        : await pool.query(
            `SELECT p.name, pv.version, pv.system_prompt, pv.user_template, pv.default_model
             FROM prompts p
             JOIN prompt_versions pv ON pv.id = p.active_version_id
             WHERE p.name = $1
             LIMIT 1`,
            [promptName]
          );

    if (res.rows.length === 0) {
      void redis.set(ck, 'NULL', 'EX', 30).catch(() => {});
      return null;
    }

    const val = res.rows[0];
    void redis.set(ck, JSON.stringify(val), 'EX', 120).catch(() => {});
    return val;
  }

  async function checkBudget(auth: TeamAuthContext): Promise<{ ok: boolean; reason?: string; currentSpend: number; currentTokens: number }> {
    const month = currentMonthKey();
    const sKey = spendRedisKey(auth.team_id, month);
    const tKey = tokensRedisKey(auth.team_id, month);
    try {
      const [spendStr, tokStr] = await redis.mget(sKey, tKey);
      let currentSpend = spendStr !== null ? Number.parseFloat(spendStr) : Number.NaN;
      let currentTokens = tokStr !== null ? Number.parseInt(tokStr, 10) : Number.NaN;

      if (!Number.isFinite(currentSpend) || !Number.isFinite(currentTokens)) {
        const dbRes = await pool.query(
          `SELECT spend_inr::float8 AS spend_inr, total_tokens::bigint AS total_tokens
           FROM team_usage_monthly
           WHERE team_id = $1 AND period_month = $2`,
          [auth.team_id, month]
        );
        currentSpend = Number(dbRes.rows[0]?.spend_inr ?? 0);
        currentTokens = Number(dbRes.rows[0]?.total_tokens ?? 0);
        void redis.set(sKey, String(currentSpend), 'EX', 3600 * 24 * 35).catch(() => {});
        void redis.set(tKey, String(currentTokens), 'EX', 3600 * 24 * 35).catch(() => {});
      }

      if (auth.budget_inr >= 0 && currentSpend >= auth.budget_inr) {
        return {
          ok: false,
          reason: `Monthly budget exceeded (spent ₹${currentSpend.toFixed(4)} of ₹${auth.budget_inr.toFixed(2)})`,
          currentSpend,
          currentTokens,
        };
      }
      if (auth.token_budget > 0 && currentTokens >= auth.token_budget) {
        return {
          ok: false,
          reason: `Monthly token budget exceeded (${currentTokens} of ${auth.token_budget} tokens)`,
          currentSpend,
          currentTokens,
        };
      }
      return { ok: true, currentSpend, currentTokens };
    } catch {
      return { ok: true, currentSpend: 0, currentTokens: 0 };
    }
  }

  function recordSpendNonBlocking(teamId: string, costInr: number, totalTokens: number): void {
    const month = currentMonthKey();
    const sKey = spendRedisKey(teamId, month);
    const tKey = tokensRedisKey(teamId, month);
    const pipeline = redis.pipeline();
    pipeline.incrbyfloat(sKey, costInr);
    pipeline.expire(sKey, 3600 * 24 * 35);
    pipeline.incrby(tKey, Math.max(0, Math.round(totalTokens)));
    pipeline.expire(tKey, 3600 * 24 * 35);
    void pipeline.exec().catch(() => {});
  }

  function dispatchShadowTraffic(
    auth: TeamAuthContext,
    primaryTraceId: string,
    primaryModel: string,
    primaryResponseText: string,
    primaryLatencyMs: number,
    primaryCostInr: number,
    primaryTokens: number,
    redactedReq: ChatCompletionRequest
  ): void {
    if (!auth.shadow_enabled || !auth.shadow_model) return;
    if (auth.shadow_model === primaryModel) return;
    if (Math.random() > Math.min(1, Math.max(0, auth.shadow_sample_rate))) return;

    metrics.shadowDispatchedTotal += 1;
    const shadowModel = auth.shadow_model;

    void (async () => {
      const start = performance.now();
      const shadowTraceId = newId('tr');
      const candidates = rankRouteCandidates({
        requestedModel: shadowModel,
        policy: auth.routing_policy,
        enabledProviders: providers.names(),
      });
      const candidate = candidates[0];
      if (!candidate) return;
      const adapter = providers.get(candidate.provider);
      if (!adapter) return;

      let shadowText = '';
      let shadowError: string | null = null;
      let shadowUsage: Usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      let shadowCost = 0;
      let statusCode = 200;

      try {
        const resp = await adapter.complete(
          { ...redactedReq, model: candidate.id, stream: false },
          candidate.id,
          config.providerTimeoutMs
        );
        shadowText =
          typeof resp.choices[0]?.message?.content === 'string'
            ? resp.choices[0].message.content
            : JSON.stringify(resp.choices[0]?.message?.tool_calls ?? '');
        shadowUsage = resp.usage;
        shadowCost = calculateCostInr(candidate.id, shadowUsage.prompt_tokens, shadowUsage.completion_tokens);
        recordSpendNonBlocking(auth.team_id, shadowCost, shadowUsage.total_tokens);
      } catch (err) {
        shadowError = (err as Error).message;
        statusCode = 502;
      }

      const shadowLatencyMs = Number((performance.now() - start).toFixed(2));
      const agreement = shadowError ? 0 : computeAgreementScore(primaryResponseText, shadowText);

      const shadowTrace: TraceEvent = {
        id: shadowTraceId,
        request_id: `shadow_${primaryTraceId}`,
        team_id: auth.team_id,
        api_key_id: auth.api_key_id,
        route_policy: auth.routing_policy,
        requested_model: shadowModel,
        resolved_provider: candidate.provider,
        resolved_model: candidate.id,
        prompt_name: redactedReq.metadata?.prompt_name ?? null,
        prompt_version: redactedReq.metadata?.prompt_version ?? null,
        ab_variant: null,
        shadow_of_trace_id: primaryTraceId,
        prompt_tokens: shadowUsage.prompt_tokens,
        completion_tokens: shadowUsage.completion_tokens,
        total_tokens: shadowUsage.total_tokens,
        cost_inr: shadowCost,
        total_latency_ms: shadowLatencyMs,
        provider_latency_ms: shadowLatencyMs,
        gateway_overhead_ms: 0,
        cache_hit: false,
        cache_type: 'none',
        cache_similarity: null,
        fallback_used: false,
        fallback_from: [],
        retry_count: 0,
        chaos_triggered: false,
        pii_redacted_count: 0,
        pii_types: [],
        blocked_topic: null,
        schema_validated: false,
        schema_repaired: false,
        status_code: statusCode,
        error_type: shadowError ? 'shadow_error' : null,
        error_message: shadowError,
        request_preview: textPreview(redactedReq.messages, 300),
        response_preview: shadowText.slice(0, 300),
        metadata: { shadow: true },
        created_at: new Date().toISOString(),
      };
      publishTraceNonBlocking(redis, shadowTrace);

      const comp: ShadowComparisonEvent = {
        primary_trace_id: primaryTraceId,
        shadow_trace_id: shadowTraceId,
        team_id: auth.team_id,
        primary_model: primaryModel,
        shadow_model: candidate.id,
        primary_latency_ms: primaryLatencyMs,
        shadow_latency_ms: shadowLatencyMs,
        primary_cost_inr: primaryCostInr,
        shadow_cost_inr: shadowCost,
        primary_tokens: primaryTokens,
        shadow_tokens: shadowUsage.total_tokens,
        agreement_score: agreement,
        shadow_error: shadowError,
        primary_preview: primaryResponseText.slice(0, 400),
        shadow_preview: shadowText.slice(0, 400),
        created_at: new Date().toISOString(),
      };
      await pool
        .query(
          `INSERT INTO shadow_comparisons
            (id, primary_trace_id, shadow_trace_id, team_id, primary_model, shadow_model,
             primary_latency_ms, shadow_latency_ms, primary_cost_inr, shadow_cost_inr,
             primary_tokens, shadow_tokens, agreement_score, shadow_error, primary_preview, shadow_preview)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
          [
            newId('shd'),
            comp.primary_trace_id,
            comp.shadow_trace_id,
            comp.team_id,
            comp.primary_model,
            comp.shadow_model,
            comp.primary_latency_ms,
            comp.shadow_latency_ms,
            comp.primary_cost_inr,
            comp.shadow_cost_inr,
            comp.primary_tokens,
            comp.shadow_tokens,
            comp.agreement_score,
            comp.shadow_error,
            comp.primary_preview,
            comp.shadow_preview,
          ]
        )
        .catch(() => {});
    })();
  }

  // --- Health & Metrics ---
  app.get('/health', async () => ({
    status: 'ok',
    service: 'tomato-gateway',
    providers: providers.info(),
    uptime_s: Math.floor((Date.now() - metrics.startedAt) / 1000),
  }));

  app.get('/internal/providers/health', async () => ({
    providers: providers.info(),
    breakers: breakers.snapshots(),
  }));

  app.get('/metrics', async () => {
    const cacheGlobal = await redis.hgetall('tomato:cache:stats:global').catch(() => ({} as Record<string, string>));
    const exact = Number(cacheGlobal.exact_hits ?? 0);
    const semantic = Number(cacheGlobal.semantic_hits ?? 0);
    const misses = Number(cacheGlobal.misses ?? 0);
    const totalCacheLookups = exact + semantic + misses;
    return {
      ...metrics,
      cache: {
        exact_hits: exact,
        semantic_hits: semantic,
        misses,
        hit_rate: totalCacheLookups > 0 ? Number(((exact + semantic) / totalCacheLookups).toFixed(4)) : 0,
      },
      breakers: breakers.snapshots(),
    };
  });

  // --- Required OpenAI Models Endpoint ---
  app.get('/v1/models', async () => {
    const activeProviders = new Set(providers.names());
    const models = MODEL_CATALOG.filter((m) => activeProviders.has(m.provider)).map((m) => ({
      id: m.id,
      object: 'model',
      created: 1735000000,
      owned_by: m.provider,
      context_window: m.contextWindow,
      quality_tier: m.qualityTier,
    }));
    models.unshift({
      id: 'auto',
      object: 'model',
      created: 1735000000,
      owned_by: 'tomato-router',
      context_window: 128000,
      quality_tier: 9,
    });
    return { object: 'list', data: models };
  });

  // --- Required Eval Test Hooks (gated by ENABLE_EVAL_HOOKS) ---
  app.get('/api/eval/providers', async (_req, reply) => {
    if (!config.enableEvalHooks) {
      return reply.code(404).send({ error: 'Eval hooks are disabled' });
    }
    return { providers: providers.names() };
  });

  app.post('/api/eval/team', async (req, reply) => {
    if (!config.enableEvalHooks) {
      return reply.code(404).send({ error: 'Eval hooks are disabled' });
    }
    const body = (req.body ?? {}) as {
      name?: string;
      rpm?: number;
      budget_inr?: number;
      token_budget?: number;
      blocked_topics?: string[];
      routing_policy?: RoutingPolicy;
    };

    const teamId = newId('team');
    const slug = `eval-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const teamName = body.name ?? `Eval Team ${slug.slice(-5)}`;
    const rpm = Number.isFinite(body.rpm) ? Math.max(1, Number(body.rpm)) : config.defaultTeamRpm;
    const budgetInr =
      body.budget_inr !== undefined && Number.isFinite(Number(body.budget_inr))
        ? Math.max(0, Number(body.budget_inr))
        : config.defaultTeamBudgetInr;
    const tokenBudget =
      body.token_budget !== undefined && Number.isFinite(Number(body.token_budget))
        ? Math.max(0, Number(body.token_budget))
        : config.defaultTeamTokenBudget;
    const blockedTopics = Array.isArray(body.blocked_topics)
      ? body.blocked_topics.map(String)
      : [];
    const policy: RoutingPolicy =
      body.routing_policy && ['cheapest', 'fastest', 'best_quality'].includes(body.routing_policy)
        ? body.routing_policy
        : 'cheapest';

    const { plaintext, keyHash, keyPrefix } = generateApiKey('tmt_eval');
    const apiKeyId = newId('key');

    await pool.query(
      `INSERT INTO teams (id, name, slug, rpm_limit, budget_inr, token_budget, routing_policy, blocked_topics)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [teamId, teamName, slug, rpm, budgetInr, tokenBudget, policy, JSON.stringify(blockedTopics)]
    );
    await pool.query(
      `INSERT INTO api_keys (id, team_id, name, key_prefix, key_hash)
       VALUES ($1, $2, $3, $4, $5)`,
      [apiKeyId, teamId, 'Eval Key', keyPrefix, keyHash]
    );

    // Pre-warm Redis auth cache so the key works instantaneously
    const ctx: TeamAuthContext = {
      team_id: teamId,
      team_name: teamName,
      api_key_id: apiKeyId,
      api_key_prefix: keyPrefix,
      rpm_limit: rpm,
      budget_inr: budgetInr,
      token_budget: tokenBudget,
      routing_policy: policy,
      blocked_topics: blockedTopics,
      cache_enabled: true,
      cache_threshold: config.semanticCacheThreshold,
      cache_ttl_seconds: config.semanticCacheTtlSeconds,
      shadow_enabled: false,
      shadow_model: null,
      shadow_sample_rate: 1,
      ab_enabled: false,
      ab_split_pct: 50,
      ab_model_a: null,
      ab_model_b: null,
      ab_prompt_name: null,
      ab_prompt_version_a: null,
      ab_prompt_version_b: null,
    };
    await redis.set(apiKeyCacheKey(keyHash), JSON.stringify(ctx), 'EX', 60);
    await redis.set(spendRedisKey(teamId), '0', 'EX', 3600 * 24 * 35);
    await redis.set(tokensRedisKey(teamId), '0', 'EX', 3600 * 24 * 35);

    return reply.code(201).send({
      api_key: plaintext,
      team_id: teamId,
      name: teamName,
      rpm,
      budget_inr: budgetInr,
      token_budget: tokenBudget,
      routing_policy: policy,
      blocked_topics: blockedTopics,
    });
  });

  // --- HOT PATH: POST /v1/chat/completions ---
  app.post('/v1/chat/completions', async (req: FastifyRequest, reply: FastifyReply) => {
    const reqStart = performance.now();
    const traceId = newId('tr');
    const requestId = (req.headers['x-request-id'] as string) || newId('req');
    metrics.requestsTotal += 1;

    // 1. Auth
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      metrics.errorsTotal += 1;
      return sendOpenAIError(
        reply,
        401,
        'Missing or malformed Authorization: Bearer <api_key> header',
        'authentication_error',
        'invalid_api_key'
      );
    }
    const rawKey = authHeader.slice(7).trim();
    const auth = await resolveApiKey(rawKey);
    if (!auth) {
      metrics.errorsTotal += 1;
      return sendOpenAIError(reply, 401, 'Invalid or revoked API key', 'authentication_error', 'invalid_api_key');
    }

    // 2. Per-key RPM Rate Limiting (atomic Redis Lua)
    const nowMs = Date.now();
    const minuteBucket = Math.floor(nowMs / 60_000);
    const rpmKey = `tomato:rpm:${auth.api_key_id}:${minuteBucket}`;
    try {
      const rpmRes = (await redis.eval(
        RPM_LUA_SCRIPT,
        1,
        rpmKey,
        auth.rpm_limit,
        60_000,
        nowMs
      )) as [number, number, number, number, number];
      const [allowed, , remaining, resetSec, retryAfter] = rpmRes;
      reply.header('X-RateLimit-Limit', String(auth.rpm_limit));
      reply.header('X-RateLimit-Remaining', String(remaining));
      reply.header('X-RateLimit-Reset', String(resetSec));

      if (!allowed) {
        metrics.errorsTotal += 1;
        reply.header('Retry-After', String(Math.max(1, retryAfter)));
        const trace: TraceEvent = {
          id: traceId,
          request_id: requestId,
          team_id: auth.team_id,
          api_key_id: auth.api_key_id,
          route_policy: auth.routing_policy,
          requested_model: (req.body as ChatCompletionRequest)?.model ?? 'unknown',
          resolved_provider: null,
          resolved_model: null,
          prompt_name: null,
          prompt_version: null,
          ab_variant: null,
          shadow_of_trace_id: null,
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
          cost_inr: 0,
          total_latency_ms: Number((performance.now() - reqStart).toFixed(2)),
          provider_latency_ms: 0,
          gateway_overhead_ms: Number((performance.now() - reqStart).toFixed(2)),
          cache_hit: false,
          cache_type: 'none',
          cache_similarity: null,
          fallback_used: false,
          fallback_from: [],
          retry_count: 0,
          chaos_triggered: false,
          pii_redacted_count: 0,
          pii_types: [],
          blocked_topic: null,
          schema_validated: false,
          schema_repaired: false,
          status_code: 429,
          error_type: 'rate_limit_error',
          error_message: `Rate limit exceeded (${auth.rpm_limit} RPM)`,
          request_preview: '',
          response_preview: '',
          metadata: {},
          created_at: new Date().toISOString(),
        };
        publishTraceNonBlocking(redis, trace);
        return sendOpenAIError(
          reply,
          429,
          `Rate limit exceeded: ${auth.rpm_limit} requests per minute allowed for this key.`,
          'rate_limit_error',
          'rate_limit_exceeded'
        );
      }
    } catch {
      // Fail open on transient Redis hiccup rather than causing total outage
    }

    // 3. Budget Enforcement (₹ & tokens)
    const budgetCheck = await checkBudget(auth);
    if (!budgetCheck.ok) {
      metrics.errorsTotal += 1;
      const trace: TraceEvent = {
        id: traceId,
        request_id: requestId,
        team_id: auth.team_id,
        api_key_id: auth.api_key_id,
        route_policy: auth.routing_policy,
        requested_model: (req.body as ChatCompletionRequest)?.model ?? 'unknown',
        resolved_provider: null,
        resolved_model: null,
        prompt_name: null,
        prompt_version: null,
        ab_variant: null,
        shadow_of_trace_id: null,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        cost_inr: 0,
        total_latency_ms: Number((performance.now() - reqStart).toFixed(2)),
        provider_latency_ms: 0,
        gateway_overhead_ms: Number((performance.now() - reqStart).toFixed(2)),
        cache_hit: false,
        cache_type: 'none',
        cache_similarity: null,
        fallback_used: false,
        fallback_from: [],
        retry_count: 0,
        chaos_triggered: false,
        pii_redacted_count: 0,
        pii_types: [],
        blocked_topic: null,
        schema_validated: false,
        schema_repaired: false,
        status_code: 429,
        error_type: 'insufficient_quota',
        error_message: budgetCheck.reason ?? 'Budget exceeded',
        request_preview: '',
        response_preview: '',
        metadata: {},
        created_at: new Date().toISOString(),
      };
      publishTraceNonBlocking(redis, trace);
      return sendOpenAIError(
        reply,
        429,
        budgetCheck.reason ?? 'Team budget exceeded',
        'insufficient_quota',
        'budget_exceeded'
      );
    }

    // 4. Validate Request Body
    const body = req.body as ChatCompletionRequest;
    if (!body || !Array.isArray(body.messages)) {
      metrics.errorsTotal += 1;
      return sendOpenAIError(
        reply,
        400,
        'Request body must include a messages array',
        'invalid_request_error',
        'invalid_payload'
      );
    }

    const requestedModel = (body.model || 'auto').trim();
    const policyOverrideHeader = req.headers['x-tomato-policy'] as string | undefined;
    const effectivePolicy: RoutingPolicy =
      policyOverrideHeader && ['cheapest', 'fastest', 'best_quality'].includes(policyOverrideHeader)
        ? (policyOverrideHeader as RoutingPolicy)
        : auth.routing_policy;

    // 5. A/B Routing Assignment (Bonus)
    let abVariant: 'A' | 'B' | null = null;
    let abPreferredModel: string | null = null;
    let abPromptVersion: number | undefined;
    if (auth.ab_enabled) {
      const bucket = Math.random() * 100;
      abVariant = bucket < auth.ab_split_pct ? 'A' : 'B';
      abPreferredModel = abVariant === 'A' ? auth.ab_model_a : auth.ab_model_b;
      abPromptVersion =
        abVariant === 'A'
          ? (auth.ab_prompt_version_a ?? undefined)
          : (auth.ab_prompt_version_b ?? undefined);
      reply.header('X-Tomato-Variant', abVariant);
    }

    // 6. Prompt Registry Resolution (optional via header or metadata)
    let workingMessages: ChatMessage[] = body.messages;
    let promptName: string | null = null;
    let promptVersion: number | null = null;
    const promptHeader = req.headers['x-tomato-prompt'] as string | undefined;
    if (promptHeader) {
      const [namePart, verPart] = promptHeader.split('@');
      promptName = namePart.trim();
      if (verPart) promptVersion = Number.parseInt(verPart.trim(), 10);
    } else if (body.metadata?.prompt_name) {
      promptName = String(body.metadata.prompt_name);
      if (body.metadata.prompt_version !== undefined) {
        promptVersion = Number(body.metadata.prompt_version);
      }
    } else if (auth.ab_enabled && auth.ab_prompt_name) {
      promptName = auth.ab_prompt_name;
      promptVersion = abPromptVersion ?? null;
    }

    if (promptName) {
      const regPrompt = await resolvePromptFromRegistry(promptName, promptVersion ?? undefined);
      if (regPrompt) {
        promptVersion = regPrompt.version;
        const vars = (body.metadata?.variables ?? {}) as Record<string, string | number | boolean>;
        const sysMsg: ChatMessage = {
          role: 'system',
          content: renderPromptTemplate(regPrompt.system_prompt, vars),
        };
        const renderedUser = renderPromptTemplate(regPrompt.user_template, vars);
        if (workingMessages.length === 0) {
          workingMessages = [sysMsg, { role: 'user', content: renderedUser }];
        } else {
          const hasSys = workingMessages.some((m) => m.role === 'system');
          workingMessages = hasSys ? workingMessages : [sysMsg, ...workingMessages];
        }
      }
    }

    // 7. Guardrails: PII Redaction (English + Hindi) BEFORE provider & logs
    const piiResult = redactMessagesPii(workingMessages);
    const redactedMessages = piiResult.messages;
    if (piiResult.count > 0) {
      metrics.piiRedactedTotal += piiResult.count;
    }
    reply.header('X-Tomato-PII-Redacted', String(piiResult.count));
    reply.header('X-Tomato-Trace-Id', traceId);

    // 8. Guardrails: Blocked Topics Policy
    const topicCheck = checkBlockedTopics(redactedMessages, auth.blocked_topics);
    if (topicCheck.blocked) {
      metrics.blockedTotal += 1;
      metrics.errorsTotal += 1;
      const totalMs = Number((performance.now() - reqStart).toFixed(2));
      const trace: TraceEvent = {
        id: traceId,
        request_id: requestId,
        team_id: auth.team_id,
        api_key_id: auth.api_key_id,
        route_policy: effectivePolicy,
        requested_model: requestedModel,
        resolved_provider: null,
        resolved_model: null,
        prompt_name: promptName,
        prompt_version: promptVersion,
        ab_variant: abVariant,
        shadow_of_trace_id: null,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        cost_inr: 0,
        total_latency_ms: totalMs,
        provider_latency_ms: 0,
        gateway_overhead_ms: totalMs,
        cache_hit: false,
        cache_type: 'none',
        cache_similarity: null,
        fallback_used: false,
        fallback_from: [],
        retry_count: 0,
        chaos_triggered: false,
        pii_redacted_count: piiResult.count,
        pii_types: piiResult.types,
        blocked_topic: topicCheck.topic,
        schema_validated: false,
        schema_repaired: false,
        status_code: 400,
        error_type: 'policy_violation',
        error_message: `Blocked topic detected: ${topicCheck.topic}`,
        request_preview: textPreview(redactedMessages),
        response_preview: '',
        metadata: { ...(body.metadata ?? {}), hindi_detected: piiResult.hindiDetected },
        created_at: new Date().toISOString(),
      };
      publishTraceNonBlocking(redis, trace);
      return sendOpenAIError(
        reply,
        400,
        `Request blocked by team content policy: topic '${topicCheck.topic}' is not allowed.`,
        'policy_violation',
        'blocked_topic',
        { topic: topicCheck.topic }
      );
    }

    const sanitizedReq: ChatCompletionRequest = {
      ...body,
      messages: redactedMessages,
    };

    // 9. Chaos Header Parsing
    const chaosFailedProviders = parseChaosHeader(req.headers['x-tomato-chaos']);
    const chaosTriggered = chaosFailedProviders.size > 0;

    // 10. Semantic Cache Lookup (isolated per team; bypassed on chaos header or explicit bypass)
    const bypassCache =
      chaosTriggered ||
      !auth.cache_enabled ||
      String(req.headers['x-tomato-cache'] ?? '').toLowerCase() === 'bypass';
    const promptKey = promptName ? `${promptName}:v${promptVersion ?? 'active'}` : 'raw';
    const cacheLookup = await cache.lookup(
      sanitizedReq,
      auth.team_id,
      effectivePolicy,
      promptKey,
      auth.cache_threshold,
      bypassCache
    );

    if (cacheLookup.hit && cacheLookup.response) {
      metrics.cacheHits += 1;
      const totalMs = Number((performance.now() - reqStart).toFixed(2));
      const cached = cacheLookup.response;
      reply.header('X-Tomato-Cache', 'HIT');
      reply.header('X-Tomato-Cache-Type', cacheLookup.type);
      reply.header('X-Tomato-Provider', 'semantic-cache');
      reply.header('X-Tomato-Model', cached.model);
      reply.header('X-Tomato-Fallback', 'false');
      reply.header('X-Tomato-Gateway-Overhead-Ms', String(totalMs));

      const trace: TraceEvent = {
        id: traceId,
        request_id: requestId,
        team_id: auth.team_id,
        api_key_id: auth.api_key_id,
        route_policy: effectivePolicy,
        requested_model: requestedModel,
        resolved_provider: 'semantic-cache',
        resolved_model: cached.model,
        prompt_name: promptName,
        prompt_version: promptVersion,
        ab_variant: abVariant,
        shadow_of_trace_id: null,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        cost_inr: 0,
        total_latency_ms: totalMs,
        provider_latency_ms: 0,
        gateway_overhead_ms: totalMs,
        cache_hit: true,
        cache_type: cacheLookup.type,
        cache_similarity: cacheLookup.similarity ?? 1,
        fallback_used: false,
        fallback_from: [],
        retry_count: 0,
        chaos_triggered: false,
        pii_redacted_count: piiResult.count,
        pii_types: piiResult.types,
        blocked_topic: null,
        schema_validated: false,
        schema_repaired: false,
        status_code: 200,
        error_type: null,
        error_message: null,
        request_preview: textPreview(redactedMessages),
        response_preview: textPreview(
          typeof cached.choices[0]?.message?.content === 'string'
            ? cached.choices[0].message.content
            : ''
        ),
        metadata: { ...(body.metadata ?? {}), hindi_detected: piiResult.hindiDetected },
        created_at: new Date().toISOString(),
      };
      publishTraceNonBlocking(redis, trace);

      if (body.stream) {
        reply.raw.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Tomato-Cache': 'HIT',
          'X-Tomato-Trace-Id': traceId,
          'X-Tomato-Gateway-Overhead-Ms': String(totalMs),
        });
        const content =
          typeof cached.choices[0]?.message?.content === 'string'
            ? cached.choices[0].message.content
            : '';
        const chunk: ChatCompletionChunk = {
          id: cached.id,
          object: 'chat.completion.chunk',
          created: cached.created,
          model: cached.model,
          choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        };
        reply.raw.write(`data: ${JSON.stringify(chunk)}\n\n`);
        reply.raw.write('data: [DONE]\n\n');
        reply.raw.end();
        return reply;
      }

      return reply.send({
        ...cached,
        tomato: {
          trace_id: traceId,
          provider: 'semantic-cache',
          model: cached.model,
          route_policy: effectivePolicy,
          cache_hit: true,
          cache_type: cacheLookup.type,
          cache_similarity: cacheLookup.similarity,
          fallback_used: false,
          pii_redacted_count: piiResult.count,
          pii_types: piiResult.types,
          schema_repaired: false,
          cost_inr: 0,
          ab_variant: abVariant,
          gateway_overhead_ms: totalMs,
        },
      });
    }

    reply.header('X-Tomato-Cache', bypassCache ? 'BYPASS' : 'MISS');

    // 11. Routing Policy & Circuit Breaker Selection
    const enabledProviders = providers.names();
    const candidates = rankRouteCandidates({
      requestedModel,
      policy: effectivePolicy,
      enabledProviders,
      requiresTools: Boolean(body.tools && body.tools.length > 0),
      requiresJsonSchema: body.response_format?.type === 'json_schema',
      latencyByProvider: breakers.latencyMap(),
      preferredFirstModel: abPreferredModel,
    });

    if (candidates.length === 0) {
      metrics.errorsTotal += 1;
      return sendOpenAIError(
        reply,
        503,
        'No LLM providers are configured on this gateway',
        'server_error',
        'no_providers_available'
      );
    }

    const fallbackFrom: string[] = [];
    let retryCount = 0;
    let lastError: Error | null = null;
    let providerLatencyMs = 0;

    // 12A. Streaming SSE Execution with pre-first-byte fallback
    if (body.stream) {
      let headersSent = false;
      for (const candidate of candidates) {
        const adapter = providers.get(candidate.provider);
        if (!adapter) continue;

        // Chaos header forces immediate simulated failure for THAT request without poisoning global breaker
        if (chaosFailedProviders.has(candidate.provider.toLowerCase())) {
          fallbackFrom.push(`${candidate.provider}(chaos)`);
          lastError = new ProviderError(
            `Simulated chaos failure for provider '${candidate.provider}'`,
            candidate.provider,
            503,
            true,
            'chaos_failure'
          );
          continue;
        }

        const cb = breakers.get(candidate.provider, candidate.baselineLatencyMs);
        if (!cb.canExecute()) {
          fallbackFrom.push(`${candidate.provider}(circuit_open)`);
          continue;
        }

        for (let attempt = 0; attempt <= config.providerMaxRetries; attempt++) {
          if (attempt > 0) {
            retryCount += 1;
            const backoff = Math.min(800, 80 * 2 ** (attempt - 1)) + Math.random() * 40;
            await sleep(backoff);
          }

          const pStart = performance.now();
          try {
            const gen = adapter.stream(sanitizedReq, candidate.id, config.providerTimeoutMs);
            const first = await gen.next();
            const ttfbMs = Number((performance.now() - pStart).toFixed(2));
            const overheadMs = Number(Math.max(0.1, performance.now() - reqStart - ttfbMs).toFixed(2));
            const fallbackUsed = fallbackFrom.length > 0;
            if (fallbackUsed) metrics.fallbacksTotal += 1;

            headersSent = true;
            reply.raw.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
              'X-Accel-Buffering': 'no',
              'X-Tomato-Trace-Id': traceId,
              'X-Tomato-Provider': candidate.provider,
              'X-Tomato-Model': candidate.id,
              'X-Tomato-Cache': bypassCache ? 'BYPASS' : 'MISS',
              'X-Tomato-Fallback': fallbackUsed ? 'true' : 'false',
              'X-Tomato-PII-Redacted': String(piiResult.count),
              'X-Tomato-Gateway-Overhead-Ms': String(overheadMs),
              ...(abVariant ? { 'X-Tomato-Variant': abVariant } : {}),
            });

            let streamedText = '';
            let usage: Usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

            const emitChunk = (chunk: ChatCompletionChunk) => {
              const deltaContent = chunk.choices?.[0]?.delta?.content;
              if (deltaContent) streamedText += deltaContent;
              if (chunk.usage) usage = chunk.usage;
              reply.raw.write(`data: ${JSON.stringify(chunk)}\n\n`);
            };

            if (!first.done && first.value) emitChunk(first.value);
            for await (const chunk of gen) {
              emitChunk(chunk);
            }

            reply.raw.write('data: [DONE]\n\n');
            reply.raw.end();

            providerLatencyMs = Number((performance.now() - pStart).toFixed(2));
            const totalLatencyMs = Number((performance.now() - reqStart).toFixed(2));
            const finalOverheadMs = Number(Math.max(0.1, totalLatencyMs - providerLatencyMs).toFixed(2));
            cb.recordSuccess(providerLatencyMs);

            const costInr = calculateCostInr(candidate.id, usage.prompt_tokens, usage.completion_tokens);
            recordSpendNonBlocking(auth.team_id, costInr, usage.total_tokens);

            const trace: TraceEvent = {
              id: traceId,
              request_id: requestId,
              team_id: auth.team_id,
              api_key_id: auth.api_key_id,
              route_policy: effectivePolicy,
              requested_model: requestedModel,
              resolved_provider: candidate.provider,
              resolved_model: candidate.id,
              prompt_name: promptName,
              prompt_version: promptVersion,
              ab_variant: abVariant,
              shadow_of_trace_id: null,
              prompt_tokens: usage.prompt_tokens,
              completion_tokens: usage.completion_tokens,
              total_tokens: usage.total_tokens,
              cost_inr: costInr,
              total_latency_ms: totalLatencyMs,
              provider_latency_ms: providerLatencyMs,
              gateway_overhead_ms: finalOverheadMs,
              cache_hit: false,
              cache_type: 'none',
              cache_similarity: null,
              fallback_used: fallbackUsed,
              fallback_from: fallbackFrom,
              retry_count: retryCount,
              chaos_triggered: chaosTriggered,
              pii_redacted_count: piiResult.count,
              pii_types: piiResult.types,
              blocked_topic: null,
              schema_validated: false,
              schema_repaired: false,
              status_code: 200,
              error_type: null,
              error_message: null,
              request_preview: textPreview(redactedMessages),
              response_preview: streamedText.slice(0, 500),
              metadata: {
                ...(body.metadata ?? {}),
                stream: true,
                hindi_detected: piiResult.hindiDetected,
              },
              created_at: new Date().toISOString(),
            };
            publishTraceNonBlocking(redis, trace);

            dispatchShadowTraffic(
              auth,
              traceId,
              candidate.id,
              streamedText,
              totalLatencyMs,
              costInr,
              usage.total_tokens,
              sanitizedReq
            );
            return reply;
          } catch (err) {
            lastError = err as Error;
            if (headersSent) {
              reply.raw.write(`data: ${JSON.stringify({ error: { message: lastError.message } })}\n\n`);
              reply.raw.write('data: [DONE]\n\n');
              reply.raw.end();
              return reply;
            }
            const isRetryable = err instanceof ProviderError ? err.retryable : true;
            if (!isRetryable || attempt >= config.providerMaxRetries) {
              if (isRetryable) cb.recordFailure();
              fallbackFrom.push(`${candidate.provider}(${err instanceof ProviderError ? err.statusCode : 'err'})`);
              break;
            }
          }
        }
      }

      metrics.errorsTotal += 1;
      return sendOpenAIError(
        reply,
        502,
        `All LLM providers failed: ${lastError?.message ?? 'unknown error'}`,
        'provider_error',
        'all_providers_failed',
        { attempted: fallbackFrom }
      );
    }

    // 12B. Non-Streaming Execution with Retries, Fallback & JSON-Schema Validation + 1 Repair Retry
    let winnerResponse: ChatCompletionResponse | null = null;
    let winnerProvider = '';
    let winnerModel = '';
    const failedProvidersThisReq = new Set<string>();

    for (const candidate of candidates) {
      if (failedProvidersThisReq.has(candidate.provider)) continue;
      const adapter = providers.get(candidate.provider);
      if (!adapter) continue;

      if (chaosFailedProviders.has(candidate.provider.toLowerCase())) {
        fallbackFrom.push(`${candidate.provider}(chaos)`);
        failedProvidersThisReq.add(candidate.provider);
        lastError = new ProviderError(
          `Simulated chaos failure for provider '${candidate.provider}'`,
          candidate.provider,
          503,
          true,
          'chaos_failure'
        );
        continue;
      }

      const cb = breakers.get(candidate.provider, candidate.baselineLatencyMs);
      if (!cb.canExecute()) {
        fallbackFrom.push(`${candidate.provider}(circuit_open)`);
        failedProvidersThisReq.add(candidate.provider);
        continue;
      }

      const maxAttempts = candidates.some((c) => c.provider !== candidate.provider && !chaosFailedProviders.has(c.provider.toLowerCase()))
        ? Math.min(1, config.providerMaxRetries)
        : config.providerMaxRetries;

      for (let attempt = 0; attempt <= maxAttempts; attempt++) {
        if (attempt > 0) {
          retryCount += 1;
          const backoff = Math.min(800, 80 * 2 ** (attempt - 1)) + Math.random() * 40;
          await sleep(backoff);
        }

        const pStart = performance.now();
        try {
          const resp = await adapter.complete(sanitizedReq, candidate.id, config.providerTimeoutMs);
          providerLatencyMs = Number((performance.now() - pStart).toFixed(2));
          cb.recordSuccess(providerLatencyMs);
          winnerResponse = resp;
          winnerProvider = candidate.provider;
          winnerModel = candidate.id;
          break;
        } catch (err) {
          lastError = err as Error;
          const isRetryable = err instanceof ProviderError ? err.retryable : true;
          if (!isRetryable || attempt >= maxAttempts) {
            if (isRetryable) {
              cb.recordFailure();
              failedProvidersThisReq.add(candidate.provider);
            }
            fallbackFrom.push(`${candidate.provider}(${err instanceof ProviderError ? err.statusCode : 'err'})`);
            break;
          }
        }
      }

      if (winnerResponse) break;
    }

    if (!winnerResponse) {
      metrics.errorsTotal += 1;
      const totalMs = Number((performance.now() - reqStart).toFixed(2));
      const trace: TraceEvent = {
        id: traceId,
        request_id: requestId,
        team_id: auth.team_id,
        api_key_id: auth.api_key_id,
        route_policy: effectivePolicy,
        requested_model: requestedModel,
        resolved_provider: null,
        resolved_model: null,
        prompt_name: promptName,
        prompt_version: promptVersion,
        ab_variant: abVariant,
        shadow_of_trace_id: null,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        cost_inr: 0,
        total_latency_ms: totalMs,
        provider_latency_ms: 0,
        gateway_overhead_ms: totalMs,
        cache_hit: false,
        cache_type: 'none',
        cache_similarity: null,
        fallback_used: fallbackFrom.length > 0,
        fallback_from: fallbackFrom,
        retry_count: retryCount,
        chaos_triggered: chaosTriggered,
        pii_redacted_count: piiResult.count,
        pii_types: piiResult.types,
        blocked_topic: null,
        schema_validated: false,
        schema_repaired: false,
        status_code: 502,
        error_type: 'all_providers_failed',
        error_message: lastError?.message ?? 'All providers failed',
        request_preview: textPreview(redactedMessages),
        response_preview: '',
        metadata: { ...(body.metadata ?? {}), hindi_detected: piiResult.hindiDetected },
        created_at: new Date().toISOString(),
      };
      publishTraceNonBlocking(redis, trace);
      return sendOpenAIError(
        reply,
        502,
        `All LLM providers failed: ${lastError?.message ?? 'unknown error'}`,
        'provider_error',
        'all_providers_failed',
        { attempted: fallbackFrom }
      );
    }

    // 13. JSON Schema Output Validation + 1 Automatic Repair Retry
    let schemaValidated = false;
    let schemaRepaired = false;
    let usage: Usage = {
      prompt_tokens: winnerResponse.usage?.prompt_tokens ?? 0,
      completion_tokens: winnerResponse.usage?.completion_tokens ?? 0,
      total_tokens: winnerResponse.usage?.total_tokens ?? 0,
    };

    if (
      body.response_format &&
      body.response_format.type !== 'text' &&
      !winnerResponse.choices[0]?.message?.tool_calls?.length
    ) {
      schemaValidated = true;
      const rawOut =
        typeof winnerResponse.choices[0]?.message?.content === 'string'
          ? winnerResponse.choices[0].message.content
          : '';
      const check = validateResponseFormat(rawOut, body.response_format);
      if (!check.valid) {
        const adapter = providers.get(winnerProvider);
        if (adapter) {
          const repairStart = performance.now();
          try {
            const repairMessages = buildSchemaRepairMessages(
              redactedMessages,
              rawOut,
              check.errors,
              body.response_format
            );
            const repairResp = await adapter.complete(
              { ...sanitizedReq, messages: repairMessages, temperature: 0 },
              winnerModel,
              config.providerTimeoutMs
            );
            providerLatencyMs += Number((performance.now() - repairStart).toFixed(2));
            schemaRepaired = true;
            metrics.schemaRepairsTotal += 1;
            usage = {
              prompt_tokens: usage.prompt_tokens + (repairResp.usage?.prompt_tokens ?? 0),
              completion_tokens: usage.completion_tokens + (repairResp.usage?.completion_tokens ?? 0),
              total_tokens: usage.total_tokens + (repairResp.usage?.total_tokens ?? 0),
            };
            const repairedOut =
              typeof repairResp.choices[0]?.message?.content === 'string'
                ? repairResp.choices[0].message.content
                : '';
            const recheck = validateResponseFormat(repairedOut, body.response_format);
            winnerResponse = {
              ...repairResp,
              choices: [
                {
                  ...repairResp.choices[0],
                  message: {
                    ...repairResp.choices[0].message,
                    content: recheck.cleanedText,
                  },
                },
              ],
              usage,
            };
          } catch {
            // Keep original output if repair retry fails
          }
        }
      } else {
        winnerResponse = {
          ...winnerResponse,
          choices: [
            {
              ...winnerResponse.choices[0],
              message: {
                ...winnerResponse.choices[0].message,
                content: check.cleanedText,
              },
            },
          ],
        };
      }
    }

    const fallbackUsed = fallbackFrom.length > 0;
    if (fallbackUsed) metrics.fallbacksTotal += 1;

    const totalLatencyMs = Number((performance.now() - reqStart).toFixed(2));
    const gatewayOverheadMs = Number(Math.max(0.1, totalLatencyMs - providerLatencyMs).toFixed(2));
    const costInr = calculateCostInr(winnerModel, usage.prompt_tokens, usage.completion_tokens);

    // Atomic budget accounting using exact provider token counts
    recordSpendNonBlocking(auth.team_id, costInr, usage.total_tokens);

    // Store in L1 + L2 semantic cache (never blocks hot path)
    if (!chaosTriggered && cacheLookup.eligible) {
      cache.storeNonBlocking(
        auth.team_id,
        cacheLookup,
        winnerResponse,
        winnerProvider,
        winnerModel,
        costInr,
        auth.cache_ttl_seconds
      );
    }

    const responseText =
      typeof winnerResponse.choices[0]?.message?.content === 'string'
        ? winnerResponse.choices[0].message.content
        : JSON.stringify(winnerResponse.choices[0]?.message?.tool_calls ?? '');

    // Async trace publish (NEVER blocks response)
    const trace: TraceEvent = {
      id: traceId,
      request_id: requestId,
      team_id: auth.team_id,
      api_key_id: auth.api_key_id,
      route_policy: effectivePolicy,
      requested_model: requestedModel,
      resolved_provider: winnerProvider,
      resolved_model: winnerModel,
      prompt_name: promptName,
      prompt_version: promptVersion,
      ab_variant: abVariant,
      shadow_of_trace_id: null,
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: usage.completion_tokens,
      total_tokens: usage.total_tokens,
      cost_inr: costInr,
      total_latency_ms: totalLatencyMs,
      provider_latency_ms: providerLatencyMs,
      gateway_overhead_ms: gatewayOverheadMs,
      cache_hit: false,
      cache_type: 'none',
      cache_similarity: null,
      fallback_used: fallbackUsed,
      fallback_from: fallbackFrom,
      retry_count: retryCount,
      chaos_triggered: chaosTriggered,
      pii_redacted_count: piiResult.count,
      pii_types: piiResult.types,
      blocked_topic: null,
      schema_validated: schemaValidated,
      schema_repaired: schemaRepaired,
      status_code: 200,
      error_type: null,
      error_message: null,
      request_preview: textPreview(redactedMessages),
      response_preview: responseText.slice(0, 500),
      metadata: {
        ...(body.metadata ?? {}),
        hindi_detected: piiResult.hindiDetected,
      },
      created_at: new Date().toISOString(),
    };
    publishTraceNonBlocking(redis, trace);

    // Fire-and-forget shadow traffic (G3)
    dispatchShadowTraffic(
      auth,
      traceId,
      winnerModel,
      responseText,
      totalLatencyMs,
      costInr,
      usage.total_tokens,
      sanitizedReq
    );

    reply.header('X-Tomato-Provider', winnerProvider);
    reply.header('X-Tomato-Model', winnerModel);
    reply.header('X-Tomato-Fallback', fallbackUsed ? 'true' : 'false');
    reply.header('X-Tomato-Schema-Repaired', schemaRepaired ? 'true' : 'false');
    reply.header('X-Tomato-Gateway-Overhead-Ms', String(gatewayOverheadMs));

    return reply.send({
      ...winnerResponse,
      model: winnerModel,
      usage,
      tomato: {
        trace_id: traceId,
        provider: winnerProvider,
        model: winnerModel,
        route_policy: effectivePolicy,
        cache_hit: false,
        cache_type: 'none',
        fallback_used: fallbackUsed,
        fallback_from: fallbackFrom,
        pii_redacted_count: piiResult.count,
        pii_types: piiResult.types,
        schema_repaired: schemaRepaired,
        cost_inr: costInr,
        ab_variant: abVariant,
        gateway_overhead_ms: gatewayOverheadMs,
      },
    });
  });

  return app;
}
