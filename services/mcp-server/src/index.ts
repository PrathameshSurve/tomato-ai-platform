import Fastify from 'fastify';
import cors from '@fastify/cors';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { config, getPool } from '@tomato/shared';

async function executeMcpTool(
  toolName: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const pool = getPool();

  if (toolName === 'top_spending_teams') {
    const days = Math.max(1, Math.min(90, Number(args.days ?? 1)));
    const res = await pool.query(
      `SELECT
         COALESCE(t.name, tr.team_id) AS team_name,
         tr.team_id,
         COUNT(*)::int AS requests,
         COALESCE(SUM(tr.total_tokens), 0)::bigint AS total_tokens,
         ROUND(COALESCE(SUM(tr.cost_inr), 0)::numeric, 4)::float8 AS spend_inr
       FROM traces tr
       LEFT JOIN teams t ON t.id = tr.team_id
       WHERE tr.created_at >= NOW() - ($1::text || ' days')::interval
         AND tr.shadow_of_trace_id IS NULL
       GROUP BY COALESCE(t.name, tr.team_id), tr.team_id
       ORDER BY spend_inr DESC
       LIMIT 10`,
      [days]
    );
    const top = res.rows[0];
    return {
      window_days: days,
      answer: top
        ? `${top.team_name} spent the most in the last ${days} day(s): ₹${top.spend_inr} across ${top.requests} requests (${top.total_tokens} tokens).`
        : `No spend recorded in the last ${days} day(s).`,
      teams: res.rows,
    };
  }

  if (toolName === 'get_team_spend') {
    const teamName = String(args.team_name ?? '');
    const days = Math.max(1, Math.min(90, Number(args.days ?? 7)));
    const res = await pool.query(
      `SELECT
         t.name AS team_name,
         t.budget_inr::float8 AS budget_inr,
         COUNT(tr.id)::int AS requests,
         COALESCE(SUM(tr.cost_inr), 0)::float8 AS spend_inr,
         COALESCE(SUM(tr.total_tokens), 0)::bigint AS total_tokens
       FROM teams t
       LEFT JOIN traces tr ON tr.team_id = t.id AND tr.created_at >= NOW() - ($2::text || ' days')::interval
       WHERE LOWER(t.name) LIKE '%' || LOWER($1) || '%' OR t.slug = LOWER($1)
       GROUP BY t.id, t.name, t.budget_inr
       LIMIT 5`,
      [teamName, days]
    );
    return { window_days: days, matches: res.rows };
  }

  if (toolName === 'get_latency_metrics') {
    const hours = Math.max(1, Math.min(720, Number(args.hours ?? 24)));
    const res = await pool.query(
      `SELECT
         COUNT(*)::int AS total_requests,
         ROUND(COALESCE(percentile_cont(0.50) WITHIN GROUP (ORDER BY total_latency_ms), 0)::numeric, 2)::float8 AS p50_ms,
         ROUND(COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY total_latency_ms), 0)::numeric, 2)::float8 AS p95_ms,
         ROUND(COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY gateway_overhead_ms), 0)::numeric, 2)::float8 AS gateway_overhead_p95_ms,
         ROUND(COALESCE(AVG(CASE WHEN status_code >= 400 THEN 1.0 ELSE 0.0 END) * 100, 0)::numeric, 2)::float8 AS error_rate_pct
       FROM traces
       WHERE created_at >= NOW() - ($1::text || ' hours')::interval
         AND shadow_of_trace_id IS NULL`,
      [hours]
    );
    return { window_hours: hours, metrics: res.rows[0] };
  }

  if (toolName === 'get_provider_health') {
    try {
      const resp = await fetch(`${config.gatewayUrl}/internal/providers/health`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return (await resp.json()) as Record<string, unknown>;
    } catch (err) {
      return { error: `Failed to reach gateway health endpoint: ${(err as Error).message}` };
    }
  }

  if (toolName === 'get_cache_stats') {
    const hours = Math.max(1, Math.min(720, Number(args.hours ?? 24)));
    const res = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE cache_hit = TRUE)::int AS hits,
         COUNT(*) FILTER (WHERE cache_type = 'exact')::int AS exact_hits,
         COUNT(*) FILTER (WHERE cache_type = 'semantic')::int AS semantic_hits,
         COUNT(*)::int AS total_requests
       FROM traces
       WHERE created_at >= NOW() - ($1::text || ' hours')::interval
         AND shadow_of_trace_id IS NULL`,
      [hours]
    );
    const row = res.rows[0];
    return {
      window_hours: hours,
      ...row,
      hit_rate_pct:
        row.total_requests > 0 ? Number(((row.hits / row.total_requests) * 100).toFixed(2)) : 0,
    };
  }

  if (toolName === 'list_prompts') {
    const res = await pool.query(
      `SELECT p.name, p.description, pv.version AS active_version, pv.default_model
       FROM prompts p
       LEFT JOIN prompt_versions pv ON pv.id = p.active_version_id
       ORDER BY p.name ASC`
    );
    return { prompts: res.rows };
  }

  if (toolName === 'get_recent_errors') {
    const limit = Math.max(1, Math.min(50, Number(args.limit ?? 10)));
    const res = await pool.query(
      `SELECT tr.id, COALESCE(t.name, tr.team_id) AS team_name, tr.status_code, tr.error_type, tr.error_message, tr.blocked_topic, tr.created_at
       FROM traces tr
       LEFT JOIN teams t ON t.id = tr.team_id
       WHERE tr.status_code >= 400
       ORDER BY tr.created_at DESC
       LIMIT $1`,
      [limit]
    );
    return { errors: res.rows };
  }

  throw new Error(`Unknown MCP tool: ${toolName}`);
}

const TOOL_CATALOG = [
  { name: 'top_spending_teams', description: 'Find which Tomato teams spent the most in INR over the last N days (e.g. yesterday).' },
  { name: 'get_team_spend', description: 'Inspect spend, budget, and token usage for a specific team.' },
  { name: 'get_latency_metrics', description: 'Get p50/p95 latency, gateway overhead p95, and error rate.' },
  { name: 'get_provider_health', description: 'Inspect live provider circuit breaker states and EWMA latencies.' },
  { name: 'get_cache_stats', description: 'Get L1 exact and L2 semantic cache hit rates.' },
  { name: 'list_prompts', description: 'List all prompts in the registry and their active promoted versions.' },
  { name: 'get_recent_errors', description: 'Fetch recent 4xx/5xx/blocked-topic trace errors.' },
];

function createMcpServer(): McpServer {
  const server = new McpServer({
    name: 'tomato-ai-platform',
    version: '1.0.0',
  });

  server.tool(
    'top_spending_teams',
    'Find which Tomato teams spent the most in INR over the last N days (use days=1 for yesterday/last 24h).',
    { days: z.number().int().min(1).max(90).optional().default(1) },
    async ({ days }) => {
      const data = await executeMcpTool('top_spending_teams', { days });
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.tool(
    'get_team_spend',
    'Inspect INR spend, budget, and token usage for a specific team.',
    {
      team_name: z.string(),
      days: z.number().int().min(1).max(90).optional().default(7),
    },
    async ({ team_name, days }) => {
      const data = await executeMcpTool('get_team_spend', { team_name, days });
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.tool(
    'get_latency_metrics',
    'Get p50/p95 total latency, gateway overhead p95, and error rate across the gateway.',
    { hours: z.number().int().min(1).max(720).optional().default(24) },
    async ({ hours }) => {
      const data = await executeMcpTool('get_latency_metrics', { hours });
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.tool(
    'get_provider_health',
    'Inspect live circuit breaker states and EWMA latency for each LLM provider.',
    {},
    async () => {
      const data = await executeMcpTool('get_provider_health', {});
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.tool(
    'get_cache_stats',
    'Get semantic cache hit rates (L1 exact + L2 pgvector semantic).',
    { hours: z.number().int().min(1).max(720).optional().default(24) },
    async ({ hours }) => {
      const data = await executeMcpTool('get_cache_stats', { hours });
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.tool(
    'list_prompts',
    'List all registered prompts and their currently promoted active version.',
    {},
    async () => {
      const data = await executeMcpTool('list_prompts', {});
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.tool(
    'get_recent_errors',
    'List recent error and policy-blocked requests from gateway traces.',
    { limit: z.number().int().min(1).max(50).optional().default(10) },
    async ({ limit }) => {
      const data = await executeMcpTool('get_recent_errors', { limit });
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
  );

  return server;
}

async function main() {
  const mode = (process.env.MCP_TRANSPORT ?? 'http').toLowerCase();

  if (mode === 'stdio') {
    const server = createMcpServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    return;
  }

  const app = Fastify({ logger: { level: config.logLevel } });
  await app.register(cors, { origin: true });

  app.get('/health', async () => ({
    status: 'ok',
    service: 'tomato-mcp-server',
    transport: 'streamable-http',
    tools: TOOL_CATALOG.length,
  }));

  app.get('/tools', async () => ({ tools: TOOL_CATALOG }));

  app.post('/call', async (req, reply) => {
    const body = (req.body ?? {}) as { name?: string; arguments?: Record<string, unknown> };
    if (!body.name) return reply.code(400).send({ error: 'Tool name is required' });
    try {
      const result = await executeMcpTool(body.name, body.arguments ?? {});
      return { tool: body.name, result };
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  // Standard MCP Streamable HTTP endpoint (stateless per request for clean horizontal scaling)
  app.post('/mcp', async (req, reply) => {
    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
    return reply.hijack();
  });

  await app.listen({ port: config.mcpServerPort, host: '0.0.0.0' });
  app.log.info({ port: config.mcpServerPort }, 'Tomato MCP Server listening');
}

main().catch((err) => {
  console.error('[mcp-server] Fatal error:', err);
  process.exit(1);
});
