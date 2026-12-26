import {
  config,
  createRedisClient,
  currentMonthKey,
  getPool,
  runMigrations,
  type TraceEvent,
} from '@tomato/shared';

const CONSUMER_NAME = `trace-worker-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;

async function ensureConsumerGroup(redis: ReturnType<typeof createRedisClient>) {
  try {
    await redis.xgroup(
      'CREATE',
      config.traceStreamKey,
      config.traceConsumerGroup,
      '0',
      'MKSTREAM'
    );
  } catch (err) {
    const msg = (err as Error).message ?? '';
    if (!msg.includes('BUSYGROUP')) {
      throw err;
    }
  }
}

async function flushBatch(
  pool: ReturnType<typeof getPool>,
  redis: ReturnType<typeof createRedisClient>,
  entries: Array<{ id: string; trace: TraceEvent }>
): Promise<void> {
  if (entries.length === 0) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Insert traces idempotently (ON CONFLICT DO NOTHING)
    const valuesSql: string[] = [];
    const params: unknown[] = [];
    let p = 1;

    // Aggregate usage updates per (team_id, period_month)
    const usageAgg = new Map<
      string,
      { teamId: string; month: string; spend: number; prompt: number; completion: number; total: number; count: number }
    >();

    for (const { trace } of entries) {
      valuesSql.push(
        `($${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++})`
      );
      params.push(
        trace.id,
        trace.request_id,
        trace.team_id,
        trace.api_key_id,
        trace.route_policy,
        trace.requested_model,
        trace.resolved_provider,
        trace.resolved_model,
        trace.prompt_name,
        trace.prompt_version,
        trace.ab_variant,
        trace.shadow_of_trace_id,
        trace.prompt_tokens,
        trace.completion_tokens,
        trace.total_tokens,
        trace.cost_inr,
        trace.total_latency_ms,
        trace.provider_latency_ms,
        trace.gateway_overhead_ms,
        trace.cache_hit,
        trace.cache_type,
        trace.cache_similarity,
        trace.fallback_used,
        JSON.stringify(trace.fallback_from ?? []),
        trace.retry_count,
        trace.chaos_triggered,
        trace.pii_redacted_count,
        JSON.stringify(trace.pii_types ?? []),
        trace.blocked_topic,
        trace.schema_validated,
        trace.schema_repaired,
        trace.status_code,
        trace.error_type,
        trace.error_message,
        trace.request_preview,
        trace.response_preview,
        JSON.stringify(trace.metadata ?? {}),
        trace.created_at
      );

      if (trace.status_code < 400 && !trace.cache_hit) {
        const month = currentMonthKey(new Date(trace.created_at));
        const key = `${trace.team_id}|${month}`;
        const prev = usageAgg.get(key) ?? {
          teamId: trace.team_id,
          month,
          spend: 0,
          prompt: 0,
          completion: 0,
          total: 0,
          count: 0,
        };
        prev.spend += trace.cost_inr;
        prev.prompt += trace.prompt_tokens;
        prev.completion += trace.completion_tokens;
        prev.total += trace.total_tokens;
        prev.count += 1;
        usageAgg.set(key, prev);
      }
    }

    await client.query(
      `INSERT INTO traces (
        id, request_id, team_id, api_key_id, route_policy, requested_model,
        resolved_provider, resolved_model, prompt_name, prompt_version,
        ab_variant, shadow_of_trace_id, prompt_tokens, completion_tokens,
        total_tokens, cost_inr, total_latency_ms, provider_latency_ms,
        gateway_overhead_ms, cache_hit, cache_type, cache_similarity,
        fallback_used, fallback_from, retry_count, chaos_triggered,
        pii_redacted_count, pii_types, blocked_topic, schema_validated,
        schema_repaired, status_code, error_type, error_message,
        request_preview, response_preview, metadata, created_at
      ) VALUES ${valuesSql.join(',')}
      ON CONFLICT (id) DO NOTHING`,
      params
    );

    // Persist monthly team usage ledger atomically (only for existing teams)
    for (const u of usageAgg.values()) {
      await client.query(
        `INSERT INTO team_usage_monthly (team_id, period_month, spend_inr, prompt_tokens, completion_tokens, total_tokens, request_count, updated_at)
         SELECT $1, $2, $3, $4, $5, $6, $7, NOW()
         WHERE EXISTS (SELECT 1 FROM teams WHERE id = $1)
         ON CONFLICT (team_id, period_month) DO UPDATE SET
           spend_inr = team_usage_monthly.spend_inr + EXCLUDED.spend_inr,
           prompt_tokens = team_usage_monthly.prompt_tokens + EXCLUDED.prompt_tokens,
           completion_tokens = team_usage_monthly.completion_tokens + EXCLUDED.completion_tokens,
           total_tokens = team_usage_monthly.total_tokens + EXCLUDED.total_tokens,
           request_count = team_usage_monthly.request_count + EXCLUDED.request_count,
           updated_at = NOW()`,
        [u.teamId, u.month, u.spend, u.prompt, u.completion, u.total, u.count]
      );
    }

    await client.query('COMMIT');
    await redis.xack(
      config.traceStreamKey,
      config.traceConsumerGroup,
      ...entries.map((e) => e.id)
    );
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[trace-worker] Batch flush failed:', (err as Error).message);
  } finally {
    client.release();
  }
}

async function main() {
  const pool = getPool();
  await runMigrations(pool);
  const redis = createRedisClient('tomato-trace-worker');
  await ensureConsumerGroup(redis);

  let running = true;
  process.on('SIGTERM', () => {
    running = false;
  });
  process.on('SIGINT', () => {
    running = false;
  });

  console.log(
    `[trace-worker] Listening on stream '${config.traceStreamKey}' group '${config.traceConsumerGroup}' as '${CONSUMER_NAME}'`
  );

  while (running) {
    try {
      const response = (await redis.xreadgroup(
        'GROUP',
        config.traceConsumerGroup,
        CONSUMER_NAME,
        'COUNT',
        String(config.traceBatchSize),
        'BLOCK',
        String(config.traceFlushIntervalMs),
        'STREAMS',
        config.traceStreamKey,
        '>'
      )) as Array<[string, Array<[string, string[]]>]> | null;

      if (!response || response.length === 0) continue;

      const messages = response[0]?.[1] ?? [];
      const entries: Array<{ id: string; trace: TraceEvent }> = [];
      const malformedIds: string[] = [];

      for (const [id, fields] of messages) {
        const idx = fields.indexOf('payload');
        if (idx === -1 || !fields[idx + 1]) {
          malformedIds.push(id);
          continue;
        }
        try {
          const trace = JSON.parse(fields[idx + 1]) as TraceEvent;
          entries.push({ id, trace });
        } catch {
          malformedIds.push(id);
        }
      }

      if (malformedIds.length > 0) {
        await redis.xack(config.traceStreamKey, config.traceConsumerGroup, ...malformedIds);
      }
      if (entries.length > 0) {
        await flushBatch(pool, redis, entries);
      }
    } catch (err) {
      console.error('[trace-worker] Read loop error:', (err as Error).message);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  await redis.quit();
  await pool.end();
}

main().catch((err) => {
  console.error('[trace-worker] Fatal startup error:', err);
  process.exit(1);
});
