import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import {
  MODEL_CATALOG,
  apiKeyCacheKey,
  config,
  currentMonthKey,
  extractTemplateVariables,
  generateApiKey,
  getPool,
  getRedis,
  hashPassword,
  newId,
  promptCacheKey,
  runMigrations,
  signJwt,
  verifyJwt,
  verifyPassword,
  type JwtPayload,
} from '@tomato/shared';

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') +
    '-' +
    Math.random().toString(36).slice(2, 6)
  );
}

async function main() {
  const pool = getPool();
  await runMigrations(pool);
  const redis = getRedis();

  // Ensure default admin & viewer accounts exist so incognito demo always works
  const ensureUser = async (email: string, name: string, password: string, role: 'admin' | 'viewer') => {
    const existing = await pool.query(`SELECT id FROM users WHERE email = $1`, [email]);
    if (existing.rows.length === 0) {
      await pool.query(
        `INSERT INTO users (id, email, name, password_hash, role) VALUES ($1, $2, $3, $4, $5)`,
        [newId('usr'), email, name, hashPassword(password), role]
      );
    }
  };
  await ensureUser(config.adminEmail, 'Tomato Admin', config.adminPassword, 'admin');
  await ensureUser(config.viewerEmail, 'Demo Viewer', config.viewerPassword, 'viewer');

  const app = Fastify({ logger: { level: config.logLevel } });
  await app.register(cors, {
    origin: config.corsOrigin === '*' ? true : config.corsOrigin.split(','),
    credentials: true,
  });

  async function invalidateTeamKeysCache(teamId: string): Promise<void> {
    const res = await pool.query(`SELECT key_hash FROM api_keys WHERE team_id = $1`, [teamId]);
    if (res.rows.length > 0) {
      const keys = res.rows.map((r) => apiKeyCacheKey(r.key_hash));
      await redis.del(...keys).catch(() => {});
    }
  }

  function extractUser(req: FastifyRequest): JwtPayload | null {
    const auth = req.headers.authorization;
    if (!auth?.startsWith('Bearer ')) return null;
    return verifyJwt(auth.slice(7).trim());
  }

  function requireAuth(req: FastifyRequest, reply: FastifyReply): JwtPayload | null {
    const user = extractUser(req);
    if (!user) {
      void reply.code(401).send({ error: 'Authentication required' });
      return null;
    }
    return user;
  }

  function requireAdmin(req: FastifyRequest, reply: FastifyReply): JwtPayload | null {
    const user = requireAuth(req, reply);
    if (!user) return null;
    if (user.role !== 'admin') {
      void reply.code(403).send({ error: 'Admin role required for write operations' });
      return null;
    }
    return user;
  }

  app.get('/health', async () => ({
    status: 'ok',
    service: 'tomato-control-plane',
  }));

  // --- Auth ---
  app.post('/api/auth/login', async (req, reply) => {
    const body = (req.body ?? {}) as { email?: string; password?: string };
    if (!body.email || !body.password) {
      return reply.code(400).send({ error: 'email and password are required' });
    }
    const res = await pool.query(
      `SELECT id, email, name, password_hash, role FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
      [body.email.trim()]
    );
    const user = res.rows[0];
    if (!user || !verifyPassword(body.password, user.password_hash)) {
      return reply.code(401).send({ error: 'Invalid email or password' });
    }
    const token = signJwt({ sub: user.id, email: user.email, name: user.name, role: user.role });
    return {
      token,
      user: { id: user.id, email: user.email, name: user.name, role: user.role },
    };
  });

  app.get('/api/auth/me', async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;
    return { user };
  });

  // --- Model Catalog ---
  app.get('/api/models', async () => ({
    usd_to_inr: config.usdToInr,
    models: MODEL_CATALOG.map((m) => ({
      ...m,
      input_cost_inr_per_1m: Number((m.inputCostUsdPer1M * config.usdToInr).toFixed(2)),
      output_cost_inr_per_1m: Number((m.outputCostUsdPer1M * config.usdToInr).toFixed(2)),
    })),
  }));

  // --- Teams & Budgets ---
  app.get('/api/teams', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const month = currentMonthKey();
    const res = await pool.query(
      `SELECT
         t.*,
         t.budget_inr::float8 AS budget_inr,
         t.token_budget::bigint AS token_budget,
         COALESCE(u.spend_inr, 0)::float8 AS month_spend_inr,
         COALESCE(u.total_tokens, 0)::bigint AS month_tokens,
         COALESCE(u.request_count, 0)::int AS month_requests,
         (SELECT COUNT(*)::int FROM api_keys k WHERE k.team_id = t.id AND k.revoked_at IS NULL) AS active_keys
       FROM teams t
       LEFT JOIN team_usage_monthly u ON u.team_id = t.id AND u.period_month = $1
       ORDER BY t.created_at DESC`,
      [month]
    );
    return {
      period_month: month,
      teams: res.rows.map((r) => ({
        ...r,
        budget_inr: Number(r.budget_inr),
        token_budget: Number(r.token_budget),
        month_spend_inr: Number(r.month_spend_inr),
        month_tokens: Number(r.month_tokens),
      })),
    };
  });

  app.post('/api/teams', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = String(body.name ?? '').trim();
    if (!name) return reply.code(400).send({ error: 'Team name is required' });

    const teamId = newId('team');
    const slug = slugify(name);
    const rpm = Number(body.rpm_limit ?? config.defaultTeamRpm);
    const budgetInr = Number(body.budget_inr ?? config.defaultTeamBudgetInr);
    const tokenBudget = Number(body.token_budget ?? config.defaultTeamTokenBudget);
    const policy = ['cheapest', 'fastest', 'best_quality'].includes(String(body.routing_policy))
      ? String(body.routing_policy)
      : 'cheapest';
    const blockedTopics = Array.isArray(body.blocked_topics)
      ? body.blocked_topics.map(String)
      : [];

    await pool.query(
      `INSERT INTO teams (id, name, slug, description, rpm_limit, budget_inr, token_budget, routing_policy, blocked_topics, cache_enabled, cache_threshold, cache_ttl_seconds)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12)`,
      [
        teamId,
        name,
        slug,
        String(body.description ?? ''),
        rpm,
        budgetInr,
        tokenBudget,
        policy,
        JSON.stringify(blockedTopics),
        body.cache_enabled !== undefined ? Boolean(body.cache_enabled) : true,
        Number(body.cache_threshold ?? config.semanticCacheThreshold),
        Number(body.cache_ttl_seconds ?? config.semanticCacheTtlSeconds),
      ]
    );

    const { plaintext, keyHash, keyPrefix } = generateApiKey('tmt_live');
    await pool.query(
      `INSERT INTO api_keys (id, team_id, name, key_prefix, key_hash) VALUES ($1,$2,$3,$4,$5)`,
      [newId('key'), teamId, 'Default Key', keyPrefix, keyHash]
    );

    return reply.code(201).send({
      team_id: teamId,
      name,
      slug,
      api_key: plaintext,
      key_prefix: keyPrefix,
    });
  });

  app.patch('/api/teams/:id', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as Record<string, unknown>;

    const allowed: Array<[string, string]> = [
      ['name', 'text'],
      ['description', 'text'],
      ['rpm_limit', 'int'],
      ['budget_inr', 'num'],
      ['token_budget', 'int'],
      ['routing_policy', 'text'],
      ['blocked_topics', 'json'],
      ['cache_enabled', 'bool'],
      ['cache_threshold', 'num'],
      ['cache_ttl_seconds', 'int'],
      ['shadow_enabled', 'bool'],
      ['shadow_model', 'nullable_text'],
      ['shadow_sample_rate', 'num'],
      ['ab_enabled', 'bool'],
      ['ab_split_pct', 'int'],
      ['ab_model_a', 'nullable_text'],
      ['ab_model_b', 'nullable_text'],
      ['ab_prompt_name', 'nullable_text'],
      ['ab_prompt_version_a', 'nullable_int'],
      ['ab_prompt_version_b', 'nullable_int'],
      ['is_active', 'bool'],
    ];

    const sets: string[] = [];
    const params: unknown[] = [];
    let p = 1;

    for (const [field, kind] of allowed) {
      if (!(field in body)) continue;
      if (kind === 'json') {
        sets.push(`${field} = $${p++}::jsonb`);
        params.push(JSON.stringify(body[field] ?? []));
      } else if (kind === 'nullable_text') {
        sets.push(`${field} = $${p++}`);
        params.push(body[field] ? String(body[field]) : null);
      } else if (kind === 'nullable_int') {
        sets.push(`${field} = $${p++}`);
        params.push(body[field] === null || body[field] === '' ? null : Number(body[field]));
      } else if (kind === 'bool') {
        sets.push(`${field} = $${p++}`);
        params.push(Boolean(body[field]));
      } else if (kind === 'int' || kind === 'num') {
        sets.push(`${field} = $${p++}`);
        params.push(Number(body[field]));
      } else {
        sets.push(`${field} = $${p++}`);
        params.push(String(body[field]));
      }
    }

    if (sets.length === 0) return reply.code(400).send({ error: 'No fields to update' });
    sets.push(`updated_at = NOW()`);
    params.push(id);

    const res = await pool.query(
      `UPDATE teams SET ${sets.join(', ')} WHERE id = $${p} RETURNING *`,
      params
    );
    if (res.rows.length === 0) return reply.code(404).send({ error: 'Team not found' });

    await invalidateTeamKeysCache(id);
    return { team: res.rows[0] };
  });

  app.get('/api/teams/:id/keys', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const { id } = req.params as { id: string };
    const res = await pool.query(
      `SELECT id, team_id, name, key_prefix, rpm_override, revoked_at, last_used_at, created_at
       FROM api_keys WHERE team_id = $1 ORDER BY created_at DESC`,
      [id]
    );
    return { keys: res.rows };
  });

  app.post('/api/teams/:id/keys', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { name?: string; rpm_override?: number | null };
    const { plaintext, keyHash, keyPrefix } = generateApiKey('tmt_live');
    const keyId = newId('key');
    await pool.query(
      `INSERT INTO api_keys (id, team_id, name, key_prefix, key_hash, rpm_override)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [keyId, id, body.name?.trim() || 'API Key', keyPrefix, keyHash, body.rpm_override ?? null]
    );
    return reply.code(201).send({ id: keyId, name: body.name || 'API Key', api_key: plaintext, key_prefix: keyPrefix });
  });

  app.delete('/api/keys/:keyId', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { keyId } = req.params as { keyId: string };
    const res = await pool.query(
      `UPDATE api_keys SET revoked_at = NOW() WHERE id = $1 RETURNING key_hash`,
      [keyId]
    );
    if (res.rows.length === 0) return reply.code(404).send({ error: 'Key not found' });
    await redis.del(apiKeyCacheKey(res.rows[0].key_hash)).catch(() => {});
    return { revoked: true, id: keyId };
  });

  // --- Prompt Registry (M6) ---
  app.get('/api/prompts', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const promptsRes = await pool.query(
      `SELECT p.*, pv.version AS active_version, pv.default_model AS active_model
       FROM prompts p
       LEFT JOIN prompt_versions pv ON pv.id = p.active_version_id
       ORDER BY p.name ASC`
    );
    const versionsRes = await pool.query(
      `SELECT * FROM prompt_versions ORDER BY version DESC`
    );
    const byPrompt = new Map<string, unknown[]>();
    for (const v of versionsRes.rows) {
      const list = byPrompt.get(v.prompt_id) ?? [];
      list.push(v);
      byPrompt.set(v.prompt_id, list);
    }
    return {
      prompts: promptsRes.rows.map((p) => ({
        ...p,
        versions: byPrompt.get(p.id) ?? [],
      })),
    };
  });

  app.post('/api/prompts', async (req, reply) => {
    const user = requireAdmin(req, reply);
    if (!user) return;
    const body = (req.body ?? {}) as {
      name?: string;
      description?: string;
      system_prompt?: string;
      user_template?: string;
      default_model?: string;
      changelog?: string;
    };
    const name = body.name?.trim();
    if (!name || !body.system_prompt || !body.user_template) {
      return reply.code(400).send({ error: 'name, system_prompt, and user_template are required' });
    }
    const promptId = newId('prm');
    const verId = newId('pv');
    const vars = Array.from(
      new Set([
        ...extractTemplateVariables(body.system_prompt),
        ...extractTemplateVariables(body.user_template),
      ])
    );

    await pool.query(
      `INSERT INTO prompts (id, name, description, active_version_id) VALUES ($1,$2,$3,$4)`,
      [promptId, name, body.description ?? '', verId]
    );
    await pool.query(
      `INSERT INTO prompt_versions (id, prompt_id, version, system_prompt, user_template, variables, default_model, changelog, created_by)
       VALUES ($1,$2,1,$3,$4,$5::jsonb,$6,$7,$8)`,
      [
        verId,
        promptId,
        body.system_prompt,
        body.user_template,
        JSON.stringify(vars),
        body.default_model ?? 'auto',
        body.changelog ?? 'Initial version v1',
        user.email,
      ]
    );
    await redis.del(promptCacheKey(name)).catch(() => {});
    return reply.code(201).send({ id: promptId, name, active_version: 1, variables: vars });
  });

  app.post('/api/prompts/:id/versions', async (req, reply) => {
    const user = requireAdmin(req, reply);
    if (!user) return;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as {
      system_prompt?: string;
      user_template?: string;
      default_model?: string;
      changelog?: string;
      promote?: boolean;
    };
    if (!body.system_prompt || !body.user_template) {
      return reply.code(400).send({ error: 'system_prompt and user_template are required' });
    }
    const pRes = await pool.query(`SELECT id, name FROM prompts WHERE id = $1`, [id]);
    if (pRes.rows.length === 0) return reply.code(404).send({ error: 'Prompt not found' });

    const maxRes = await pool.query(
      `SELECT COALESCE(MAX(version), 0)::int AS max_ver FROM prompt_versions WHERE prompt_id = $1`,
      [id]
    );
    const nextVer = (maxRes.rows[0]?.max_ver ?? 0) + 1;
    const verId = newId('pv');
    const vars = Array.from(
      new Set([
        ...extractTemplateVariables(body.system_prompt),
        ...extractTemplateVariables(body.user_template),
      ])
    );

    await pool.query(
      `INSERT INTO prompt_versions (id, prompt_id, version, system_prompt, user_template, variables, default_model, changelog, created_by)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)`,
      [
        verId,
        id,
        nextVer,
        body.system_prompt,
        body.user_template,
        JSON.stringify(vars),
        body.default_model ?? 'auto',
        body.changelog ?? `Version ${nextVer}`,
        user.email,
      ]
    );

    if (body.promote) {
      await pool.query(`UPDATE prompts SET active_version_id = $2, updated_at = NOW() WHERE id = $1`, [
        id,
        verId,
      ]);
      await redis.del(promptCacheKey(pRes.rows[0].name)).catch(() => {});
    }

    return reply.code(201).send({ id: verId, version: nextVer, variables: vars });
  });

  app.post('/api/prompts/:id/promote', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { version?: number; version_id?: string };

    const pRes = await pool.query(`SELECT id, name FROM prompts WHERE id = $1`, [id]);
    if (pRes.rows.length === 0) return reply.code(404).send({ error: 'Prompt not found' });

    const vRes = body.version_id
      ? await pool.query(`SELECT id, version FROM prompt_versions WHERE prompt_id = $1 AND id = $2`, [
          id,
          body.version_id,
        ])
      : await pool.query(`SELECT id, version FROM prompt_versions WHERE prompt_id = $1 AND version = $2`, [
          id,
          Number(body.version),
        ]);
    if (vRes.rows.length === 0) return reply.code(404).send({ error: 'Prompt version not found' });

    const ver = vRes.rows[0];
    await pool.query(`UPDATE prompts SET active_version_id = $2, updated_at = NOW() WHERE id = $1`, [
      id,
      ver.id,
    ]);
    await redis
      .del(promptCacheKey(pRes.rows[0].name), promptCacheKey(pRes.rows[0].name, Number(ver.version)))
      .catch(() => {});

    return {
      promoted: true,
      prompt: pRes.rows[0].name,
      active_version: Number(ver.version),
    };
  });

  // --- Evals (M6) ---
  app.get('/api/evals/datasets', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const res = await pool.query(
      `SELECT d.*,
         (SELECT COUNT(*)::int FROM eval_dataset_items i WHERE i.dataset_id = d.id) AS item_count
       FROM eval_datasets d ORDER BY d.created_at DESC`
    );
    return { datasets: res.rows };
  });

  app.get('/api/evals/datasets/:id/items', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const { id } = req.params as { id: string };
    const res = await pool.query(
      `SELECT * FROM eval_dataset_items WHERE dataset_id = $1 ORDER BY created_at ASC`,
      [id]
    );
    return { items: res.rows };
  });

  app.post('/api/evals/datasets', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = (req.body ?? {}) as {
      name?: string;
      description?: string;
      items?: Array<{
        variables: Record<string, unknown>;
        expected_contains?: string[];
        expected_json_keys?: string[];
        reference_answer?: string;
      }>;
    };
    if (!body.name?.trim()) return reply.code(400).send({ error: 'Dataset name is required' });
    const id = newId('ds');
    await pool.query(`INSERT INTO eval_datasets (id, name, description) VALUES ($1,$2,$3)`, [
      id,
      body.name.trim(),
      body.description ?? '',
    ]);
    for (const item of body.items ?? []) {
      await pool.query(
        `INSERT INTO eval_dataset_items (id, dataset_id, variables, expected_contains, expected_json_keys, reference_answer)
         VALUES ($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6)`,
        [
          newId('dsi'),
          id,
          JSON.stringify(item.variables ?? {}),
          JSON.stringify(item.expected_contains ?? []),
          JSON.stringify(item.expected_json_keys ?? []),
          item.reference_answer ?? '',
        ]
      );
    }
    return reply.code(201).send({ id, name: body.name.trim() });
  });

  app.get('/api/evals/runs', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const res = await pool.query(
      `SELECT r.*, d.name AS dataset_name
       FROM eval_runs r
       LEFT JOIN eval_datasets d ON d.id = r.dataset_id
       ORDER BY r.created_at DESC
       LIMIT 50`
    );
    return { runs: res.rows };
  });

  app.get('/api/evals/runs/:id', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const { id } = req.params as { id: string };
    const runRes = await pool.query(
      `SELECT r.*, d.name AS dataset_name FROM eval_runs r LEFT JOIN eval_datasets d ON d.id = r.dataset_id WHERE r.id = $1`,
      [id]
    );
    if (runRes.rows.length === 0) return reply.code(404).send({ error: 'Eval run not found' });
    const resultsRes = await pool.query(
      `SELECT er.*, i.variables, i.expected_contains, i.reference_answer
       FROM eval_results er
       JOIN eval_dataset_items i ON i.id = er.item_id
       WHERE er.run_id = $1
       ORDER BY er.prompt_version ASC, er.model ASC, er.created_at ASC`,
      [id]
    );
    return {
      run: runRes.rows[0],
      results: resultsRes.rows.map((r) => ({ ...r, cost_inr: Number(r.cost_inr) })),
    };
  });

  app.post('/api/evals/runs', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = (req.body ?? {}) as {
      name?: string;
      dataset_id?: string;
      prompt_name?: string;
      versions?: number[];
      models?: string[];
    };
    if (!body.dataset_id || !body.prompt_name) {
      return reply.code(400).send({ error: 'dataset_id and prompt_name are required' });
    }
    const versions = Array.isArray(body.versions) && body.versions.length > 0 ? body.versions.map(Number) : [1, 2];
    const models =
      Array.isArray(body.models) && body.models.length > 0
        ? body.models.map(String)
        : ['gemini-2.0-flash', 'gpt-4o-mini'];

    const runId = newId('run');
    const name = body.name?.trim() || `${body.prompt_name} (${versions.map((v) => `v${v}`).join(' vs ')})`;
    await pool.query(
      `INSERT INTO eval_runs (id, name, dataset_id, prompt_name, versions, models, status)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,'queued')`,
      [runId, name, body.dataset_id, body.prompt_name, JSON.stringify(versions), JSON.stringify(models)]
    );

    await redis
      .xadd(
        config.evalStreamKey,
        'MAXLEN',
        '~',
        '1000',
        '*',
        'payload',
        JSON.stringify({ run_id: runId, triggered_at: new Date().toISOString() })
      )
      .catch(() => {});

    return reply.code(202).send({ id: runId, name, status: 'queued' });
  });

  // --- Analytics & Observability (M7) ---
  app.get('/api/analytics/overview', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const hours = Math.max(1, Math.min(720, Number((req.query as { hours?: string }).hours ?? 24)));

    const [summaryRes, byTeamRes, byProviderRes, timeseriesRes] = await Promise.all([
      pool.query(
        `SELECT
           COUNT(*)::int AS total_requests,
           COUNT(*) FILTER (WHERE status_code >= 400)::int AS error_count,
           COUNT(*) FILTER (WHERE cache_hit = TRUE)::int AS cache_hits,
           COUNT(*) FILTER (WHERE fallback_used = TRUE)::int AS fallbacks,
           COUNT(*) FILTER (WHERE pii_redacted_count > 0)::int AS pii_requests,
           COALESCE(SUM(pii_redacted_count), 0)::int AS pii_redacted_total,
           COUNT(*) FILTER (WHERE blocked_topic IS NOT NULL)::int AS blocked_count,
           COUNT(*) FILTER (WHERE schema_repaired = TRUE)::int AS schema_repairs,
           COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
           COALESCE(SUM(cost_inr), 0)::float8 AS total_spend_inr,
           ROUND(COALESCE(percentile_cont(0.50) WITHIN GROUP (ORDER BY total_latency_ms), 0)::numeric, 2)::float8 AS p50_latency_ms,
           ROUND(COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY total_latency_ms), 0)::numeric, 2)::float8 AS p95_latency_ms,
           ROUND(COALESCE(percentile_cont(0.50) WITHIN GROUP (ORDER BY gateway_overhead_ms), 0)::numeric, 2)::float8 AS p50_overhead_ms,
           ROUND(COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY gateway_overhead_ms), 0)::numeric, 2)::float8 AS p95_overhead_ms
         FROM traces
         WHERE created_at >= NOW() - ($1::text || ' hours')::interval
           AND shadow_of_trace_id IS NULL`,
        [hours]
      ),
      pool.query(
        `SELECT
           tr.team_id,
           COALESCE(t.name, tr.team_id) AS team_name,
           COUNT(*)::int AS requests,
           COALESCE(SUM(tr.total_tokens), 0)::bigint AS total_tokens,
           ROUND(COALESCE(SUM(tr.cost_inr), 0)::numeric, 4)::float8 AS spend_inr,
           COUNT(*) FILTER (WHERE tr.cache_hit = TRUE)::int AS cache_hits,
           COUNT(*) FILTER (WHERE tr.status_code >= 400)::int AS errors
         FROM traces tr
         LEFT JOIN teams t ON t.id = tr.team_id
         WHERE tr.created_at >= NOW() - ($1::text || ' hours')::interval
           AND tr.shadow_of_trace_id IS NULL
         GROUP BY tr.team_id, COALESCE(t.name, tr.team_id)
         ORDER BY spend_inr DESC
         LIMIT 12`,
        [hours]
      ),
      pool.query(
        `SELECT
           COALESCE(resolved_provider, 'none') AS provider,
           COUNT(*)::int AS requests,
           ROUND(COALESCE(SUM(cost_inr), 0)::numeric, 4)::float8 AS spend_inr,
           ROUND(COALESCE(AVG(provider_latency_ms), 0)::numeric, 1)::float8 AS avg_latency_ms,
           COUNT(*) FILTER (WHERE status_code >= 400)::int AS errors
         FROM traces
         WHERE created_at >= NOW() - ($1::text || ' hours')::interval
           AND shadow_of_trace_id IS NULL
         GROUP BY COALESCE(resolved_provider, 'none')
         ORDER BY requests DESC`,
        [hours]
      ),
      pool.query(
        `SELECT
           date_trunc('hour', created_at) AS bucket,
           COUNT(*)::int AS requests,
           COUNT(*) FILTER (WHERE status_code >= 400)::int AS errors,
           COUNT(*) FILTER (WHERE cache_hit = TRUE)::int AS cache_hits,
           ROUND(COALESCE(SUM(cost_inr), 0)::numeric, 4)::float8 AS spend_inr,
           ROUND(COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY total_latency_ms), 0)::numeric, 1)::float8 AS p95_ms
         FROM traces
         WHERE created_at >= NOW() - ($1::text || ' hours')::interval
           AND shadow_of_trace_id IS NULL
         GROUP BY date_trunc('hour', created_at)
         ORDER BY bucket ASC`,
        [hours]
      ),
    ]);

    let gatewayHealth: unknown = null;
    try {
      const resp = await fetch(`${config.gatewayUrl}/internal/providers/health`, {
        signal: AbortSignal.timeout(2500),
      });
      if (resp.ok) gatewayHealth = await resp.json();
    } catch {
      gatewayHealth = { providers: [], breakers: [] };
    }

    const s = summaryRes.rows[0];
    const total = Number(s.total_requests || 0);
    return {
      window_hours: hours,
      summary: {
        ...s,
        total_tokens: Number(s.total_tokens),
        total_spend_inr: Number(Number(s.total_spend_inr).toFixed(4)),
        error_rate_pct: total > 0 ? Number(((Number(s.error_count) / total) * 100).toFixed(2)) : 0,
        cache_hit_rate_pct: total > 0 ? Number(((Number(s.cache_hits) / total) * 100).toFixed(2)) : 0,
      },
      spend_by_team: byTeamRes.rows.map((r) => ({ ...r, total_tokens: Number(r.total_tokens) })),
      by_provider: byProviderRes.rows,
      timeseries: timeseriesRes.rows,
      gateway_health: gatewayHealth,
    };
  });

  // --- A/B Routing Online Metrics (Bonus) ---
  app.get('/api/analytics/ab', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const res = await pool.query(
      `SELECT
         tr.team_id,
         COALESCE(t.name, tr.team_id) AS team_name,
         tr.ab_variant,
         COALESCE(tr.resolved_model, tr.requested_model) AS model,
         COUNT(*)::int AS requests,
         COUNT(*) FILTER (WHERE tr.status_code >= 400)::int AS errors,
         COUNT(*) FILTER (WHERE tr.fallback_used = TRUE)::int AS fallbacks,
         ROUND(COALESCE(percentile_cont(0.50) WITHIN GROUP (ORDER BY tr.total_latency_ms), 0)::numeric, 1)::float8 AS p50_ms,
         ROUND(COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY tr.total_latency_ms), 0)::numeric, 1)::float8 AS p95_ms,
         ROUND(COALESCE(AVG(tr.cost_inr), 0)::numeric, 6)::float8 AS avg_cost_inr,
         ROUND(COALESCE(AVG(tr.total_tokens), 0)::numeric, 1)::float8 AS avg_tokens
       FROM traces tr
       LEFT JOIN teams t ON t.id = tr.team_id
       WHERE tr.ab_variant IS NOT NULL
         AND tr.shadow_of_trace_id IS NULL
       GROUP BY tr.team_id, COALESCE(t.name, tr.team_id), tr.ab_variant, COALESCE(tr.resolved_model, tr.requested_model)
       ORDER BY team_name ASC, tr.ab_variant ASC`
    );
    return { variants: res.rows };
  });

  // --- Shadow Traffic Comparisons (G3) ---
  app.get('/api/shadow/comparisons', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const [summaryRes, listRes] = await Promise.all([
      pool.query(
        `SELECT
           COUNT(*)::int AS total_comparisons,
           ROUND(COALESCE(AVG(agreement_score), 0)::numeric, 3)::float8 AS avg_agreement,
           ROUND(COALESCE(AVG(primary_latency_ms), 0)::numeric, 1)::float8 AS avg_primary_latency_ms,
           ROUND(COALESCE(AVG(shadow_latency_ms), 0)::numeric, 1)::float8 AS avg_shadow_latency_ms,
           ROUND(COALESCE(AVG(primary_cost_inr), 0)::numeric, 6)::float8 AS avg_primary_cost_inr,
           ROUND(COALESCE(AVG(shadow_cost_inr), 0)::numeric, 6)::float8 AS avg_shadow_cost_inr,
           COUNT(*) FILTER (WHERE shadow_error IS NOT NULL)::int AS shadow_errors
         FROM shadow_comparisons`
      ),
      pool.query(
        `SELECT sc.*, COALESCE(t.name, sc.team_id) AS team_name
         FROM shadow_comparisons sc
         LEFT JOIN teams t ON t.id = sc.team_id
         ORDER BY sc.created_at DESC
         LIMIT 50`
      ),
    ]);
    return {
      summary: summaryRes.rows[0],
      comparisons: listRes.rows.map((r) => ({
        ...r,
        primary_cost_inr: Number(r.primary_cost_inr),
        shadow_cost_inr: Number(r.shadow_cost_inr),
      })),
    };
  });

  // --- Traces Explorer ---
  app.get('/api/traces', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const q = req.query as Record<string, string | undefined>;
    const limit = Math.max(1, Math.min(200, Number(q.limit ?? 50)));
    const conditions: string[] = [];
    const params: unknown[] = [];
    let p = 1;

    if (q.team_id) {
      conditions.push(`tr.team_id = $${p++}`);
      params.push(q.team_id);
    }
    if (q.provider) {
      conditions.push(`tr.resolved_provider = $${p++}`);
      params.push(q.provider);
    }
    if (q.cache_hit === 'true') conditions.push(`tr.cache_hit = TRUE`);
    if (q.fallback_used === 'true') conditions.push(`tr.fallback_used = TRUE`);
    if (q.pii_only === 'true') conditions.push(`tr.pii_redacted_count > 0`);
    if (q.blocked_only === 'true') conditions.push(`tr.blocked_topic IS NOT NULL`);
    if (q.errors_only === 'true') conditions.push(`tr.status_code >= 400`);
    if (q.agent) {
      conditions.push(`tr.metadata->>'agent' = $${p++}`);
      params.push(q.agent);
    }
    if (q.search?.trim()) {
      conditions.push(`(tr.id = $${p} OR tr.request_preview ILIKE $${p + 1} OR tr.resolved_model ILIKE $${p + 1})`);
      params.push(q.search.trim(), `%${q.search.trim()}%`);
      p += 2;
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit);

    const res = await pool.query(
      `SELECT tr.*, COALESCE(t.name, tr.team_id) AS team_name
       FROM traces tr
       LEFT JOIN teams t ON t.id = tr.team_id
       ${where}
       ORDER BY tr.created_at DESC
       LIMIT $${p}`,
      params
    );

    return {
      traces: res.rows.map((r) => ({ ...r, cost_inr: Number(r.cost_inr) })),
    };
  });

  app.get('/api/traces/:id', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const { id } = req.params as { id: string };
    const res = await pool.query(
      `SELECT tr.*, COALESCE(t.name, tr.team_id) AS team_name
       FROM traces tr
       LEFT JOIN teams t ON t.id = tr.team_id
       WHERE tr.id = $1 LIMIT 1`,
      [id]
    );
    if (res.rows.length === 0) return reply.code(404).send({ error: 'Trace not found' });
    return { trace: { ...res.rows[0], cost_inr: Number(res.rows[0].cost_inr) } };
  });

  // --- Convenience Proxies for Admin UI ---
  app.get('/api/agent/orders', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    try {
      const resp = await fetch(`${config.refundAgentUrl}/orders`, { signal: AbortSignal.timeout(8000) });
      return reply.code(resp.status).send(await resp.json());
    } catch (err) {
      return reply.code(502).send({ error: `Refund agent unreachable: ${(err as Error).message}` });
    }
  });

  app.post('/api/agent/resolve', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    try {
      const resp = await fetch(`${config.refundAgentUrl}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req.body ?? {}),
        signal: AbortSignal.timeout(45_000),
      });
      return reply.code(resp.status).send(await resp.json());
    } catch (err) {
      return reply.code(502).send({ error: `Refund agent error: ${(err as Error).message}` });
    }
  });

  app.get('/api/mcp/tools', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    try {
      const resp = await fetch(`${config.mcpServerUrl}/tools`, { signal: AbortSignal.timeout(5000) });
      return reply.code(resp.status).send(await resp.json());
    } catch (err) {
      return reply.code(502).send({ error: `MCP server unreachable: ${(err as Error).message}` });
    }
  });

  app.post('/api/mcp/call', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    try {
      const resp = await fetch(`${config.mcpServerUrl}/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req.body ?? {}),
        signal: AbortSignal.timeout(10_000),
      });
      return reply.code(resp.status).send(await resp.json());
    } catch (err) {
      return reply.code(502).send({ error: `MCP call error: ${(err as Error).message}` });
    }
  });

  // --- Chaos / Playground Proxy (uses caller-supplied or demo team key) ---
  app.post('/api/lab/chat', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const body = (req.body ?? {}) as {
      api_key?: string;
      chaos_header?: string;
      bypass_cache?: boolean;
      payload: Record<string, unknown>;
    };
    const headers: Record<string, string> = {
      Authorization: `Bearer ${body.api_key || config.refundAgentApiKey}`,
      'Content-Type': 'application/json',
    };
    if (body.chaos_header) headers['X-Tomato-Chaos'] = body.chaos_header;
    if (body.bypass_cache) headers['X-Tomato-Cache'] = 'bypass';

    const resp = await fetch(`${config.gatewayUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...body.payload, stream: false }),
      signal: AbortSignal.timeout(30_000),
    });
    const data = await resp.json();
    return reply.code(resp.status).send({
      status: resp.status,
      headers: {
        'x-tomato-trace-id': resp.headers.get('x-tomato-trace-id'),
        'x-tomato-provider': resp.headers.get('x-tomato-provider'),
        'x-tomato-model': resp.headers.get('x-tomato-model'),
        'x-tomato-cache': resp.headers.get('x-tomato-cache'),
        'x-tomato-fallback': resp.headers.get('x-tomato-fallback'),
        'x-tomato-pii-redacted': resp.headers.get('x-tomato-pii-redacted'),
        'x-tomato-schema-repaired': resp.headers.get('x-tomato-schema-repaired'),
        'x-tomato-gateway-overhead-ms': resp.headers.get('x-tomato-gateway-overhead-ms'),
      },
      data,
    });
  });

  await app.listen({ port: config.controlPlanePort, host: '0.0.0.0' });
  app.log.info({ port: config.controlPlanePort }, 'Tomato Control Plane listening');
}

main().catch((err) => {
  console.error('[control-plane] Fatal error:', err);
  process.exit(1);
});
