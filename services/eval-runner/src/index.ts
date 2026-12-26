import {
  config,
  createRedisClient,
  generateApiKey,
  getPool,
  newId,
  renderPromptTemplate,
  runMigrations,
  type ChatCompletionResponse,
  type EvalJobPayload,
} from '@tomato/shared';

const CONSUMER_NAME = `eval-worker-${process.pid}`;

function scoreOutput(
  outputText: string,
  expectedContains: string[],
  expectedJsonKeys: string[],
  referenceAnswer: string
): { passed: boolean; score: number } {
  const lower = outputText.toLowerCase();
  const checks: number[] = [];

  if (expectedContains.length > 0) {
    for (const kw of expectedContains) {
      checks.push(lower.includes(kw.toLowerCase()) ? 1 : 0);
    }
  }

  if (expectedJsonKeys.length > 0) {
    try {
      const cleaned = outputText.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '');
      const parsed = JSON.parse(cleaned) as Record<string, unknown>;
      for (const k of expectedJsonKeys) {
        checks.push(Object.prototype.hasOwnProperty.call(parsed, k) ? 1 : 0);
      }
    } catch {
      checks.push(0);
    }
  }

  if (checks.length === 0 && referenceAnswer.trim()) {
    const refWords = new Set(
      referenceAnswer
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter((w) => w.length > 2)
    );
    const outWords = new Set(
      lower
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter((w) => w.length > 2)
    );
    if (refWords.size > 0) {
      let overlap = 0;
      for (const w of refWords) {
        if (outWords.has(w)) overlap += 1;
      }
      checks.push(overlap / refWords.size);
    }
  }

  if (checks.length === 0) {
    const nonEmpty = outputText.trim().length > 0 ? 1 : 0;
    return { passed: nonEmpty === 1, score: nonEmpty };
  }

  const avg = checks.reduce((a, b) => a + b, 0) / checks.length;
  return { passed: avg >= 0.7, score: Number(avg.toFixed(4)) };
}

async function getOrCreateEvalRunnerApiKey(pool: ReturnType<typeof getPool>): Promise<string> {
  // Always ensure a dedicated system team for eval runs exists
  const slug = 'tomato-eval-runner-internal';
  const existing = await pool.query(`SELECT id FROM teams WHERE slug = $1 LIMIT 1`, [slug]);
  let teamId: string;
  if (existing.rows.length === 0) {
    teamId = newId('team');
    await pool.query(
      `INSERT INTO teams (id, name, slug, description, rpm_limit, budget_inr, token_budget, routing_policy, cache_enabled)
       VALUES ($1, 'Eval Runner', $2, 'Internal automated prompt evaluation runner', 600, 50000, 50000000, 'cheapest', FALSE)`,
      [teamId, slug]
    );
  } else {
    teamId = existing.rows[0].id;
  }

  const { plaintext, keyHash, keyPrefix } = generateApiKey('tmt_evr');
  await pool.query(
    `INSERT INTO api_keys (id, team_id, name, key_prefix, key_hash) VALUES ($1, $2, 'Eval Worker Ephemeral', $3, $4)`,
    [newId('key'), teamId, keyPrefix, keyHash]
  );
  return plaintext;
}

async function executeEvalRun(pool: ReturnType<typeof getPool>, runId: string): Promise<void> {
  const claimRes = await pool.query(
    `UPDATE eval_runs SET status = 'running', started_at = NOW(), error_message = NULL
     WHERE id = $1 AND status IN ('queued', 'running')
     RETURNING *`,
    [runId]
  );
  if (claimRes.rows.length === 0) return;
  const run = claimRes.rows[0];

  const promptName = run.prompt_name as string;
  const versions = (run.versions as number[]) ?? [1];
  const models = (run.models as string[]) ?? ['gemini-2.0-flash', 'gpt-4o-mini'];

  try {
    const itemsRes = await pool.query(
      `SELECT * FROM eval_dataset_items WHERE dataset_id = $1 ORDER BY created_at ASC`,
      [run.dataset_id]
    );
    const items = itemsRes.rows;

    const pvRes = await pool.query(
      `SELECT pv.version, pv.system_prompt, pv.user_template
       FROM prompts p
       JOIN prompt_versions pv ON pv.prompt_id = p.id
       WHERE p.name = $1 AND pv.version = ANY($2::int[])`,
      [promptName, versions]
    );
    const promptByVer = new Map<number, { system_prompt: string; user_template: string }>();
    for (const row of pvRes.rows) {
      promptByVer.set(Number(row.version), {
        system_prompt: row.system_prompt,
        user_template: row.user_template,
      });
    }

    const totalCases = items.length * versions.length * models.length;
    await pool.query(`UPDATE eval_runs SET total_cases = $2, completed_cases = 0 WHERE id = $1`, [
      runId,
      totalCases,
    ]);
    await pool.query(`DELETE FROM eval_results WHERE run_id = $1`, [runId]);

    const evalApiKey = await getOrCreateEvalRunnerApiKey(pool);
    const matrix: Record<
      string,
      {
        version: number;
        model: string;
        count: number;
        passed: number;
        scoreSum: number;
        latencies: number[];
        costInr: number;
        tokens: number;
        errors: number;
      }
    > = {};

    let completed = 0;

    for (const version of versions) {
      const pDef = promptByVer.get(Number(version));
      if (!pDef) continue;

      for (const model of models) {
        const key = `v${version}::${model}`;
        matrix[key] = {
          version: Number(version),
          model,
          count: 0,
          passed: 0,
          scoreSum: 0,
          latencies: [],
          costInr: 0,
          tokens: 0,
          errors: 0,
        };

        for (const item of items) {
          const vars = (item.variables ?? {}) as Record<string, string | number | boolean>;
          const sysText = renderPromptTemplate(pDef.system_prompt, vars);
          const userText = renderPromptTemplate(pDef.user_template, vars);
          const expectedContains = Array.isArray(item.expected_contains) ? item.expected_contains : [];
          const expectedJsonKeys = Array.isArray(item.expected_json_keys) ? item.expected_json_keys : [];
          const refAnswer = String(item.reference_answer ?? '');

          const start = performance.now();
          let outputText = '';
          let provider: string | null = null;
          let traceId: string | null = null;
          let costInr = 0;
          let totalTokens = 0;
          let errorMessage: string | null = null;
          let passed = false;
          let score = 0;

          try {
            const res = await fetch(`${config.gatewayUrl}/v1/chat/completions`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${evalApiKey}`,
                'Content-Type': 'application/json',
                'X-Tomato-Cache': 'bypass',
              },
              body: JSON.stringify({
                model,
                temperature: 0,
                messages: [
                  { role: 'system', content: sysText },
                  { role: 'user', content: userText },
                ],
                metadata: {
                  eval_run_id: runId,
                  prompt_name: promptName,
                  prompt_version: Number(version),
                  item_id: item.id,
                },
              }),
              signal: AbortSignal.timeout(30_000),
            });

            if (!res.ok) {
              const errText = await res.text();
              throw new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
            }

            const data = (await res.json()) as ChatCompletionResponse;
            outputText =
              typeof data.choices[0]?.message?.content === 'string'
                ? data.choices[0].message.content
                : '';
            provider = data.tomato?.provider ?? null;
            traceId = data.tomato?.trace_id ?? null;
            costInr = data.tomato?.cost_inr ?? 0;
            totalTokens = data.usage?.total_tokens ?? 0;

            const scored = scoreOutput(outputText, expectedContains, expectedJsonKeys, refAnswer);
            passed = scored.passed;
            score = scored.score;
          } catch (err) {
            errorMessage = (err as Error).message;
            matrix[key].errors += 1;
          }

          const latencyMs = Number((performance.now() - start).toFixed(2));
          matrix[key].count += 1;
          if (passed) matrix[key].passed += 1;
          matrix[key].scoreSum += score;
          matrix[key].latencies.push(latencyMs);
          matrix[key].costInr += costInr;
          matrix[key].tokens += totalTokens;

          await pool.query(
            `INSERT INTO eval_results
              (id, run_id, item_id, prompt_version, model, provider, output_text, passed, score, latency_ms, cost_inr, total_tokens, error_message, trace_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
            [
              newId('er'),
              runId,
              item.id,
              Number(version),
              model,
              provider,
              outputText.slice(0, 2000),
              passed,
              score,
              latencyMs,
              costInr,
              totalTokens,
              errorMessage,
              traceId,
            ]
          );

          completed += 1;
          await pool.query(`UPDATE eval_runs SET completed_cases = $2 WHERE id = $1`, [
            runId,
            completed,
          ]);
        }
      }
    }

    const summaryRows = Object.values(matrix).map((m) => {
      const sortedLat = [...m.latencies].sort((a, b) => a - b);
      const avgLat =
        sortedLat.length > 0
          ? sortedLat.reduce((a, b) => a + b, 0) / sortedLat.length
          : 0;
      const p95Idx = Math.min(sortedLat.length - 1, Math.floor(sortedLat.length * 0.95));
      return {
        prompt_version: m.version,
        model: m.model,
        cases: m.count,
        pass_rate: m.count > 0 ? Number((m.passed / m.count).toFixed(4)) : 0,
        avg_score: m.count > 0 ? Number((m.scoreSum / m.count).toFixed(4)) : 0,
        avg_latency_ms: Number(avgLat.toFixed(1)),
        p95_latency_ms: Number((sortedLat[p95Idx] ?? 0).toFixed(1)),
        total_cost_inr: Number(m.costInr.toFixed(6)),
        avg_cost_inr: m.count > 0 ? Number((m.costInr / m.count).toFixed(6)) : 0,
        total_tokens: m.tokens,
        errors: m.errors,
      };
    });

    // Determine best candidate by accuracy, breaking ties by lower cost
    const winner = [...summaryRows].sort((a, b) => {
      if (b.avg_score !== a.avg_score) return b.avg_score - a.avg_score;
      return a.avg_cost_inr - b.avg_cost_inr;
    })[0];

    await pool.query(
      `UPDATE eval_runs
       SET status = 'completed', completed_at = NOW(), completed_cases = $2, summary = $3::jsonb
       WHERE id = $1`,
      [runId, completed, JSON.stringify({ rows: summaryRows, winner: winner ?? null })]
    );
    console.log(`[eval-runner] Completed run ${runId} (${completed} cases)`);
  } catch (err) {
    await pool.query(
      `UPDATE eval_runs SET status = 'failed', error_message = $2, completed_at = NOW() WHERE id = $1`,
      [runId, (err as Error).message]
    );
    console.error(`[eval-runner] Run ${runId} failed:`, (err as Error).message);
  }
}

async function ensureConsumerGroup(redis: ReturnType<typeof createRedisClient>) {
  try {
    await redis.xgroup('CREATE', config.evalStreamKey, config.evalConsumerGroup, '0', 'MKSTREAM');
  } catch (err) {
    if (!String((err as Error).message).includes('BUSYGROUP')) throw err;
  }
}

async function main() {
  const pool = getPool();
  await runMigrations(pool);
  const redis = createRedisClient('tomato-eval-runner');
  await ensureConsumerGroup(redis);

  let running = true;
  process.on('SIGTERM', () => {
    running = false;
  });
  process.on('SIGINT', () => {
    running = false;
  });

  console.log(`[eval-runner] Ready on stream '${config.evalStreamKey}' -> gateway ${config.gatewayUrl}`);

  while (running) {
    try {
      const resp = (await redis.xreadgroup(
        'GROUP',
        config.evalConsumerGroup,
        CONSUMER_NAME,
        'COUNT',
        '1',
        'BLOCK',
        '2000',
        'STREAMS',
        config.evalStreamKey,
        '>'
      )) as Array<[string, Array<[string, string[]]>]> | null;

      if (resp && resp.length > 0 && resp[0][1].length > 0) {
        const [id, fields] = resp[0][1][0];
        const idx = fields.indexOf('payload');
        if (idx !== -1 && fields[idx + 1]) {
          const payload = JSON.parse(fields[idx + 1]) as EvalJobPayload;
          await executeEvalRun(pool, payload.run_id);
        }
        await redis.xack(config.evalStreamKey, config.evalConsumerGroup, id);
      } else {
        // Poll DB for any queued runs missed during restart
        const qRes = await pool.query(
          `SELECT id FROM eval_runs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1`
        );
        if (qRes.rows.length > 0) {
          await executeEvalRun(pool, qRes.rows[0].id);
        }
      }
    } catch (err) {
      console.error('[eval-runner] Loop error:', (err as Error).message);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  await redis.quit();
  await pool.end();
}

main().catch((err) => {
  console.error('[eval-runner] Fatal error:', err);
  process.exit(1);
});
