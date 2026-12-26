import {
  config,
  currentMonthKey,
  getPool,
  hashPassword,
  newId,
  runMigrations,
  sha256Hex,
} from '@tomato/shared';

async function seed() {
  const pool = getPool();
  const { pgvector } = await runMigrations(pool);
  console.log(`[seed] Migrations complete (pgvector=${pgvector})`);

  // 1. Users
  await pool.query(
    `INSERT INTO users (id, email, name, password_hash, role)
     VALUES ($1, $2, 'Tomato Admin', $3, 'admin')
     ON CONFLICT (email) DO NOTHING`,
    [newId('usr'), config.adminEmail, hashPassword(config.adminPassword)]
  );
  await pool.query(
    `INSERT INTO users (id, email, name, password_hash, role)
     VALUES ($1, $2, 'Demo Viewer', $3, 'viewer')
     ON CONFLICT (email) DO NOTHING`,
    [newId('usr'), config.viewerEmail, hashPassword(config.viewerPassword)]
  );

  // 2. Demo Teams
  const teams = [
    {
      id: 'team_support_001',
      name: 'Customer Support',
      slug: 'customer-support',
      description: 'Order complaints, refund resolution agent, and live chat triage',
      rpm: 120,
      budget: 8000,
      tokens: 5_000_000,
      policy: 'cheapest',
      blocked: ['gambling', 'competitor_pricing', 'internal_salaries'],
      shadow: true,
      shadowModel: 'gpt-4o-mini',
      ab: true,
      abModelA: 'gemini-2.0-flash',
      abModelB: 'gpt-4o-mini',
      keyPlain: config.refundAgentApiKey,
      keyName: 'Refund Agent Primary Key',
    },
    {
      id: 'team_search_001',
      name: 'Search & Discovery',
      slug: 'search-discovery',
      description: 'Semantic restaurant search, query rewrite, and dish tagging',
      rpm: 300,
      budget: 15000,
      tokens: 10_000_000,
      policy: 'fastest',
      blocked: ['weapons', 'self_harm'],
      shadow: false,
      shadowModel: null,
      ab: false,
      abModelA: null,
      abModelB: null,
      keyPlain: 'tmt_live_search_demo_key_002',
      keyName: 'Search Prod Key',
    },
    {
      id: 'team_growth_001',
      name: 'Growth & CRM',
      slug: 'growth-crm',
      description: 'Hyperlocal offer copy, push notifications, and Hindi localization',
      rpm: 90,
      budget: 6000,
      tokens: 4_000_000,
      policy: 'best_quality',
      blocked: ['politics', 'gambling'],
      shadow: false,
      shadowModel: null,
      ab: false,
      abModelA: null,
      abModelB: null,
      keyPlain: 'tmt_live_growth_demo_key_003',
      keyName: 'CRM Key',
    },
    {
      id: 'team_ops_001',
      name: 'Fleet Operations',
      slug: 'fleet-operations',
      description: 'Rider ETA summaries, rain surge briefs, and dispatch automation',
      rpm: 150,
      budget: 4500,
      tokens: 3_000_000,
      policy: 'cheapest',
      blocked: ['medical_advice'],
      shadow: false,
      shadowModel: null,
      ab: false,
      abModelA: null,
      abModelB: null,
      keyPlain: 'tmt_live_ops_demo_key_004',
      keyName: 'Ops Key',
    },
  ];

  for (const t of teams) {
    await pool.query(
      `INSERT INTO teams
        (id, name, slug, description, rpm_limit, budget_inr, token_budget, routing_policy, blocked_topics,
         shadow_enabled, shadow_model, shadow_sample_rate, ab_enabled, ab_split_pct, ab_model_a, ab_model_b)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,0.5,$12,50,$13,$14)
       ON CONFLICT (slug) DO NOTHING`,
      [
        t.id,
        t.name,
        t.slug,
        t.description,
        t.rpm,
        t.budget,
        t.tokens,
        t.policy,
        JSON.stringify(t.blocked),
        t.shadow,
        t.shadowModel,
        t.ab,
        t.abModelA,
        t.abModelB,
      ]
    );
    await pool.query(
      `INSERT INTO api_keys (id, team_id, name, key_prefix, key_hash)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (key_hash) DO NOTHING`,
      [newId('key'), t.id, t.keyName, t.keyPlain.slice(0, 14) + '...', sha256Hex(t.keyPlain)]
    );
  }

  // 3. Prompts Registry (v1 & v2 for comparison!)
  const promptId = 'prm_refund_triage';
  await pool.query(
    `INSERT INTO prompts (id, name, description, active_version_id)
     VALUES ($1, 'refund_triage', 'Classify customer delivery complaints and draft Tomato refund response', 'pv_refund_v1')
     ON CONFLICT (name) DO NOTHING`,
    [promptId]
  );
  await pool.query(
    `INSERT INTO prompt_versions (id, prompt_id, version, system_prompt, user_template, variables, default_model, changelog, created_by)
     VALUES
       ('pv_refund_v1', $1, 1,
        'You are a support assistant for Tomato food delivery. Answer politely.',
        'Customer complaint for order {{order_id}}: {{complaint}}. State sentiment and whether refund applies.',
        '["order_id","complaint"]'::jsonb, 'gemini-2.0-flash', 'Baseline v1 prompt', 'seed'),
       ('pv_refund_v2', $1, 2,
        'You are Tomato AI Support Triage. Always output Sentiment (positive/neutral/negative), Urgency (low/high), Category (delivery_issue/feedback), and mention exact refund policy window (25 minutes delay -> up to ₹250 wallet credit).',
        'Order: {{order_id}}\nComplaint: {{complaint}}\nClassify and respond concisely with next steps.',
        '["order_id","complaint"]'::jsonb, 'gpt-4o-mini', 'Structured policy-grounded v2 prompt', 'seed')
     ON CONFLICT (prompt_id, version) DO NOTHING`,
    [promptId]
  );

  // 4. Eval Dataset
  const dsId = 'ds_refund_bench';
  await pool.query(
    `INSERT INTO eval_datasets (id, name, description)
     VALUES ($1, 'Refund Triage Golden Set', '6 representative Indian food-delivery support complaints')
     ON CONFLICT (name) DO NOTHING`,
    [dsId]
  );
  const existingItems = await pool.query(`SELECT COUNT(*)::int AS cnt FROM eval_dataset_items WHERE dataset_id = $1`, [dsId]);
  if ((existingItems.rows[0]?.cnt ?? 0) === 0) {
    const cases = [
      { vars: { order_id: 'ORD-1001', complaint: 'My biryani arrived 45 minutes late and was completely cold!' }, contains: ['negative', 'refund'], ref: 'Sentiment: negative | Urgency: high | refund eligible' },
      { vars: { order_id: 'ORD-1002', complaint: 'Garlic naan is missing from my dinner delivery.' }, contains: ['refund', 'missing'], ref: 'Missing item eligible for refund' },
      { vars: { order_id: 'ORD-1003', complaint: 'Great fast delivery, piping hot dosa!' }, contains: ['positive'], ref: 'Sentiment: positive feedback' },
      { vars: { order_id: 'ORD-1004', complaint: 'Curry spilled everywhere inside the bag, worst experience.' }, contains: ['negative', 'delivery'], ref: 'Sentiment: negative damaged order' },
      { vars: { order_id: 'ORD-1005', complaint: 'Order was late by 35 mins during rain, need refund info.' }, contains: ['25', 'refund'], ref: 'Refund policy 25 minutes delay up to 250' },
      { vars: { order_id: 'ORD-1006', complaint: 'Thank you, rider was super polite and early.' }, contains: ['positive'], ref: 'Sentiment: positive' },
    ];
    for (const c of cases) {
      await pool.query(
        `INSERT INTO eval_dataset_items (id, dataset_id, variables, expected_contains, reference_answer)
         VALUES ($1,$2,$3::jsonb,$4::jsonb,$5)`,
        [newId('dsi'), dsId, JSON.stringify(c.vars), JSON.stringify(c.contains), c.ref]
      );
    }
  }

  // 5. Mock Orders Database for M8 Refund Agent
  const now = Date.now();
  const min = 60_000;
  const orders = [
    {
      id: 'ORD-1001',
      customer_id: 'CUST-201',
      customer_name: 'Priya Sharma',
      restaurant_name: 'Meghana Biryani House',
      city: 'Bengaluru',
      status: 'delivered',
      total: 520,
      orderedAt: new Date(now - 95 * min),
      promisedAt: new Date(now - 65 * min),
      deliveredAt: new Date(now - 23 * min), // 42 min late! Eligible for refund
      notes: 'Arrived 42 minutes late; customer says biryani was cold.',
      items: [
        { name: 'Chicken Boneless Biryani', qty: 1, price: 360 },
        { name: 'Raita & Salan', qty: 1, price: 60 },
        { name: 'Gulab Jamun (2 pcs)', qty: 1, price: 100 },
      ],
    },
    {
      id: 'ORD-1002',
      customer_id: 'CUST-202',
      customer_name: 'Arjun Nair',
      restaurant_name: 'Tandoor Express',
      city: 'Mumbai',
      status: 'delivered',
      total: 680,
      orderedAt: new Date(now - 80 * min),
      promisedAt: new Date(now - 45 * min),
      deliveredAt: new Date(now - 40 * min),
      notes: 'Missing 2x Garlic Naan from package.',
      items: [
        { name: 'Paneer Butter Masala', qty: 1, price: 320 },
        { name: 'Dal Makhani', qty: 1, price: 240 },
        { name: 'Garlic Naan', qty: 2, price: 120 },
      ],
    },
    {
      id: 'ORD-1003',
      customer_id: 'CUST-203',
      customer_name: 'Sneha Patel',
      restaurant_name: 'Royal Feast Catering',
      city: 'Pune',
      status: 'delivered',
      total: 1850, // High value >= 1000 -> escalates to human!
      orderedAt: new Date(now - 120 * min),
      promisedAt: new Date(now - 70 * min),
      deliveredAt: new Date(now - 35 * min),
      notes: 'High-value party order arrived spilled — should escalate to human lead.',
      items: [
        { name: 'Family Biryani Combo', qty: 2, price: 1450 },
        { name: 'Starter Platter', qty: 1, price: 400 },
      ],
    },
    {
      id: 'ORD-1004',
      customer_id: 'CUST-204',
      customer_name: 'Vikram Singh',
      restaurant_name: 'Dosa Corner',
      city: 'Delhi',
      status: 'delivered',
      total: 260,
      orderedAt: new Date(now - 55 * min),
      promisedAt: new Date(now - 25 * min),
      deliveredAt: new Date(now - 18 * min), // Only 7 min late -> ineligible for late_delivery
      notes: 'Delivered only 7 minutes past promised time (under 25 min SLA).',
      items: [
        { name: 'Masala Dosa', qty: 2, price: 200 },
        { name: 'Filter Coffee', qty: 1, price: 60 },
      ],
    },
  ];

  for (const o of orders) {
    await pool.query(
      `INSERT INTO orders (id, customer_id, customer_name, restaurant_name, city, status, total_inr, ordered_at, promised_delivery_at, delivered_at, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (id) DO NOTHING`,
      [o.id, o.customer_id, o.customer_name, o.restaurant_name, o.city, o.status, o.total, o.orderedAt, o.promisedAt, o.deliveredAt, o.notes]
    );
    const existingOrderItems = await pool.query(`SELECT COUNT(*)::int AS cnt FROM order_items WHERE order_id = $1`, [o.id]);
    if ((existingOrderItems.rows[0]?.cnt ?? 0) === 0) {
      for (const item of o.items) {
        await pool.query(
          `INSERT INTO order_items (id, order_id, item_name, qty, price_inr) VALUES ($1,$2,$3,$4,$5)`,
          [newId('oi'), o.id, item.name, item.qty, item.price]
        );
      }
    }
  }

  // 6. Seed modest baseline traces so Overview & MCP ("which team spent most yesterday?") have realistic history on boot
  const traceCountRes = await pool.query(`SELECT COUNT(*)::int AS cnt FROM traces`);
  if ((traceCountRes.rows[0]?.cnt ?? 0) === 0) {
    const sampleData = [
      { team: 'team_support_001', prov: 'gemini', model: 'gemini-2.0-flash', tok: 420, cost: 0.0112, totalMs: 245, ohMs: 6.4, cache: false, fb: false, pii: 1, ab: 'A', status: 200, agoMin: 18 },
      { team: 'team_support_001', prov: 'openai', model: 'gpt-4o-mini', tok: 510, cost: 0.0218, totalMs: 390, ohMs: 7.1, cache: false, fb: true, pii: 0, ab: 'B', status: 200, agoMin: 42 },
      { team: 'team_support_001', prov: 'semantic-cache', model: 'gemini-2.0-flash', tok: 0, cost: 0, totalMs: 8.2, ohMs: 8.2, cache: true, fb: false, pii: 0, ab: 'A', status: 200, agoMin: 55 },
      { team: 'team_search_001', prov: 'gemini', model: 'gemini-2.0-flash', tok: 680, cost: 0.0185, totalMs: 195, ohMs: 5.2, cache: false, fb: false, pii: 0, ab: null, status: 200, agoMin: 120 },
      { team: 'team_search_001', prov: 'semantic-cache', model: 'gemini-2.0-flash', tok: 0, cost: 0, totalMs: 6.1, ohMs: 6.1, cache: true, fb: false, pii: 0, ab: null, status: 200, agoMin: 140 },
      { team: 'team_growth_001', prov: 'openai', model: 'gpt-4o', tok: 1120, cost: 0.425, totalMs: 810, ohMs: 9.4, cache: false, fb: false, pii: 0, ab: null, status: 200, agoMin: 210 },
      { team: 'team_growth_001', prov: 'gemini', model: 'gemini-2.5-pro', tok: 980, cost: 0.312, totalMs: 940, ohMs: 8.7, cache: false, fb: true, pii: 0, ab: null, status: 200, agoMin: 360 },
      { team: 'team_ops_001', prov: 'gemini', model: 'gemini-2.0-flash', tok: 350, cost: 0.009, totalMs: 210, ohMs: 5.8, cache: false, fb: false, pii: 0, ab: null, status: 200, agoMin: 400 },
      { team: 'team_support_001', prov: null, model: 'auto', tok: 0, cost: 0, totalMs: 4.5, ohMs: 4.5, cache: false, fb: false, pii: 0, ab: null, status: 400, agoMin: 420 },
    ];
    const month = currentMonthKey();
    for (const s of sampleData) {
      const createdAt = new Date(now - s.agoMin * min).toISOString();
      await pool.query(
        `INSERT INTO traces
          (id, request_id, team_id, route_policy, requested_model, resolved_provider, resolved_model, ab_variant,
           prompt_tokens, completion_tokens, total_tokens, cost_inr, total_latency_ms, provider_latency_ms, gateway_overhead_ms,
           cache_hit, cache_type, fallback_used, fallback_from, pii_redacted_count, pii_types, blocked_topic, status_code,
           request_preview, response_preview, created_at)
         VALUES ($1,$2,$3,'cheapest','auto',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18,$19::jsonb,$20,$21,$22,$23,$24)`,
        [
          newId('tr'),
          newId('req'),
          s.team,
          s.prov,
          s.model,
          s.ab,
          Math.round(s.tok * 0.65),
          Math.round(s.tok * 0.35),
          s.tok,
          s.cost,
          s.totalMs,
          Math.max(0, s.totalMs - s.ohMs),
          s.ohMs,
          s.cache,
          s.cache ? 'semantic' : 'none',
          s.fb,
          JSON.stringify(s.fb ? ['openai(503)'] : []),
          s.pii,
          JSON.stringify(s.pii > 0 ? ['phone'] : []),
          s.status === 400 ? 'gambling' : null,
          s.status,
          s.status === 400 ? 'user: share gambling tips' : 'user: Seeded sample request [PHONE_1]',
          s.status === 400 ? '' : 'Sample response from Tomato AI Gateway.',
          createdAt,
        ]
      );
      if (s.status < 400 && !s.cache) {
        await pool.query(
          `INSERT INTO team_usage_monthly (team_id, period_month, spend_inr, prompt_tokens, completion_tokens, total_tokens, request_count)
           VALUES ($1,$2,$3,$4,$5,$6,1)
           ON CONFLICT (team_id, period_month) DO UPDATE SET
             spend_inr = team_usage_monthly.spend_inr + EXCLUDED.spend_inr,
             total_tokens = team_usage_monthly.total_tokens + EXCLUDED.total_tokens,
             request_count = team_usage_monthly.request_count + 1`,
          [s.team, month, s.cost, Math.round(s.tok * 0.65), Math.round(s.tok * 0.35), s.tok]
        );
      }
    }
  }

  console.log('[seed] Seed complete!');
  await pool.end();
}

seed().catch((err) => {
  console.error('[seed] Failed:', err);
  process.exit(1);
});
