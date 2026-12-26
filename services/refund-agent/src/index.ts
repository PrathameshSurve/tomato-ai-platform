import Fastify from 'fastify';
import cors from '@fastify/cors';
import {
  config,
  getPool,
  newId,
  runMigrations,
  type ChatCompletionResponse,
  type ChatMessage,
  type ToolDefinition,
} from '@tomato/shared';

const AGENT_TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'get_order',
      description: 'Fetch full Tomato order details, items, delivery timestamps, and prior refunds by order_id.',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string', description: 'Order identifier like ORD-1001' },
        },
        required: ['order_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_customer_history',
      description: 'Fetch past order count and refund count for a customer_id to check repeat refund abuse.',
      parameters: {
        type: 'object',
        properties: {
          customer_id: { type: 'string', description: 'Customer identifier like CUST-201' },
        },
        required: ['customer_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'check_refund_eligibility',
      description: 'Evaluate deterministic Tomato refund policy rules for an order and complaint reason.',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          reason: {
            type: 'string',
            enum: ['late_delivery', 'missing_item', 'damaged_or_spilled', 'wrong_order', 'quality_issue'],
          },
        },
        required: ['order_id', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'issue_refund',
      description: 'Process a refund in the orders database after eligibility is confirmed.',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          amount_inr: { type: 'number', description: 'Refund amount in INR' },
          reason: { type: 'string' },
          mode: {
            type: 'string',
            enum: ['tomato_wallet', 'original_payment'],
          },
        },
        required: ['order_id', 'amount_inr', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'escalate_to_human',
      description: 'Escalate high-value, already-refunded, or repeat-refund orders to a human support lead.',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          summary: { type: 'string' },
          priority: { type: 'string', enum: ['low', 'medium', 'high'] },
        },
        required: ['order_id', 'summary', 'priority'],
      },
    },
  },
];

async function runTool(
  pool: ReturnType<typeof getPool>,
  name: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  if (name === 'get_order') {
    const orderId = String(args.order_id ?? '').toUpperCase();
    const oRes = await pool.query(`SELECT * FROM orders WHERE id = $1`, [orderId]);
    if (oRes.rows.length === 0) {
      return { found: false, error: `Order ${orderId} not found` };
    }
    const order = oRes.rows[0];
    const itemsRes = await pool.query(
      `SELECT item_name, qty, price_inr::float8 AS price_inr, category FROM order_items WHERE order_id = $1`,
      [orderId]
    );
    const refRes = await pool.query(
      `SELECT id, amount_inr::float8 AS amount_inr, reason, mode, status, created_at FROM refunds WHERE order_id = $1`,
      [orderId]
    );
    const promisedMs = new Date(order.promised_delivery_at).getTime();
    const deliveredMs = order.delivered_at ? new Date(order.delivered_at).getTime() : promisedMs;
    const delayMinutes = Math.max(0, Math.round((deliveredMs - promisedMs) / 60_000));

    return {
      found: true,
      order: {
        ...order,
        total_inr: Number(order.total_inr),
        delivery_fee_inr: Number(order.delivery_fee_inr),
        delay_minutes: delayMinutes,
        items: itemsRes.rows,
        existing_refunds: refRes.rows,
      },
    };
  }

  if (name === 'get_customer_history') {
    const customerId = String(args.customer_id ?? '');
    const ordersRes = await pool.query(`SELECT COUNT(*)::int AS cnt FROM orders WHERE customer_id = $1`, [
      customerId,
    ]);
    const refundsRes = await pool.query(
      `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(amount_inr), 0)::float8 AS total_refunded
       FROM refunds WHERE customer_id = $1`,
      [customerId]
    );
    return {
      customer_id: customerId,
      total_orders: ordersRes.rows[0]?.cnt ?? 0,
      prior_refunds: refundsRes.rows[0]?.cnt ?? 0,
      total_refunded_inr: refundsRes.rows[0]?.total_refunded ?? 0,
    };
  }

  if (name === 'check_refund_eligibility') {
    const orderId = String(args.order_id ?? '').toUpperCase();
    const reason = String(args.reason ?? 'late_delivery');
    const oRes = await pool.query(`SELECT * FROM orders WHERE id = $1`, [orderId]);
    if (oRes.rows.length === 0) {
      return { eligible: false, requires_escalation: false, reason: `Order ${orderId} not found` };
    }
    const order = oRes.rows[0];
    const totalInr = Number(order.total_inr);
    const refRes = await pool.query(`SELECT COUNT(*)::int AS cnt FROM refunds WHERE order_id = $1`, [orderId]);
    if ((refRes.rows[0]?.cnt ?? 0) > 0) {
      return {
        eligible: false,
        requires_escalation: true,
        recommended_refund_inr: 0,
        reason: 'Order already has a processed refund.',
      };
    }
    const custRef = await pool.query(`SELECT COUNT(*)::int AS cnt FROM refunds WHERE customer_id = $1`, [
      order.customer_id,
    ]);
    const priorRefunds = custRef.rows[0]?.cnt ?? 0;

    if (totalInr >= 1000 || priorRefunds >= 2) {
      return {
        eligible: false,
        requires_escalation: true,
        recommended_refund_inr: 0,
        reason:
          totalInr >= 1000
            ? `High-value order (₹${totalInr}) requires human support approval.`
            : `Customer has ${priorRefunds} prior refunds; flagging for manual review.`,
      };
    }

    const promisedMs = new Date(order.promised_delivery_at).getTime();
    const deliveredMs = order.delivered_at ? new Date(order.delivered_at).getTime() : promisedMs;
    const delayMinutes = Math.max(0, Math.round((deliveredMs - promisedMs) / 60_000));

    let recommended = 0;
    let policyNote = '';
    if (reason === 'late_delivery') {
      if (delayMinutes >= 25) {
        recommended = Math.min(250, Math.round(totalInr * 0.35));
        policyNote = `Delivered ${delayMinutes} min late (threshold: 25 min). Eligible for 35% refund up to ₹250.`;
      } else {
        return {
          eligible: false,
          requires_escalation: false,
          recommended_refund_inr: 0,
          reason: `Delay was only ${delayMinutes} min (under 25 min SLA threshold).`,
        };
      }
    } else if (reason === 'missing_item') {
      recommended = Math.min(350, Math.round(totalInr * 0.4));
      policyNote = 'Missing item policy: eligible for up to 40% (capped at ₹350).';
    } else if (reason === 'damaged_or_spilled' || reason === 'wrong_order') {
      recommended = Math.min(450, Math.round(totalInr * 0.6));
      policyNote = 'Damaged/wrong order policy: eligible for up to 60% (capped at ₹450).';
    } else {
      recommended = Math.min(200, Math.round(totalInr * 0.25));
      policyNote = 'Quality issue goodwill credit: up to 25% (capped at ₹200).';
    }

    return {
      eligible: true,
      requires_escalation: false,
      recommended_refund_inr: recommended,
      delay_minutes: delayMinutes,
      reason: policyNote,
    };
  }

  if (name === 'issue_refund') {
    const orderId = String(args.order_id ?? '').toUpperCase();
    const amountInr = Number(args.amount_inr ?? 0);
    const reason = String(args.reason ?? 'Customer complaint');
    const mode = String(args.mode ?? 'tomato_wallet');

    const oRes = await pool.query(`SELECT customer_id, total_inr::float8 AS total_inr FROM orders WHERE id = $1`, [
      orderId,
    ]);
    if (oRes.rows.length === 0) return { ok: false, error: `Order ${orderId} not found` };
    const safeAmount = Math.min(Math.max(1, amountInr), Number(oRes.rows[0].total_inr));
    const refundId = newId('ref');
    await pool.query(
      `INSERT INTO refunds (id, order_id, customer_id, amount_inr, reason, mode, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'processed')`,
      [refundId, orderId, oRes.rows[0].customer_id, safeAmount, reason, mode]
    );
    await pool.query(`UPDATE orders SET status = 'refunded' WHERE id = $1`, [orderId]);
    return {
      ok: true,
      refund_id: refundId,
      order_id: orderId,
      amount_inr: safeAmount,
      mode,
      status: 'processed',
    };
  }

  if (name === 'escalate_to_human') {
    const orderId = String(args.order_id ?? '').toUpperCase();
    return {
      ok: true,
      ticket_id: newId('esc'),
      order_id: orderId,
      priority: String(args.priority ?? 'high'),
      summary: String(args.summary ?? ''),
      status: 'escalated_to_support_lead',
    };
  }

  return { error: `Unknown tool: ${name}` };
}

async function main() {
  const pool = getPool();
  await runMigrations(pool);

  const app = Fastify({ logger: { level: config.logLevel } });
  await app.register(cors, { origin: true });

  app.get('/health', async () => ({
    status: 'ok',
    service: 'tomato-refund-agent',
    gateway_url: config.gatewayUrl,
  }));

  app.get('/orders', async () => {
    const orders = await pool.query(
      `SELECT o.*,
        (SELECT COALESCE(json_agg(json_build_object('item_name', i.item_name, 'qty', i.qty, 'price_inr', i.price_inr::float8)), '[]'::json)
         FROM order_items i WHERE i.order_id = o.id) AS items,
        (SELECT COALESCE(json_agg(json_build_object('id', r.id, 'amount_inr', r.amount_inr::float8, 'reason', r.reason, 'mode', r.mode, 'status', r.status, 'created_at', r.created_at)), '[]'::json)
         FROM refunds r WHERE r.order_id = o.id) AS refunds
       FROM orders o
       ORDER BY o.id ASC`
    );
    return {
      orders: orders.rows.map((o) => ({
        ...o,
        total_inr: Number(o.total_inr),
        delivery_fee_inr: Number(o.delivery_fee_inr),
      })),
    };
  });

  app.post('/resolve', async (req, reply) => {
    const start = performance.now();
    const body = (req.body ?? {}) as {
      order_id?: string;
      message: string;
      model?: string;
      api_key?: string;
      chaos_header?: string;
    };

    if (!body.message?.trim()) {
      return reply.code(400).send({ error: 'message is required' });
    }

    const sessionId = newId('sess');
    const apiKey = body.api_key || config.refundAgentApiKey;
    const model = body.model || config.refundAgentModel || 'auto';
    const userPrompt = body.order_id
      ? `Order ID: ${body.order_id.toUpperCase()}\nCustomer complaint: ${body.message}`
      : body.message;

    const messages: ChatMessage[] = [
      {
        role: 'system',
        content:
          'You are Tomato AI Refund-Resolution Agent. Always look up the order with get_order, evaluate eligibility with check_refund_eligibility, then either issue_refund or escalate_to_human before giving a concise, empathetic resolution message.',
      },
      { role: 'user', content: userPrompt },
    ];

    const traceIds: string[] = [];
    const toolCallsLog: Array<{ name: string; args: Record<string, unknown>; result: Record<string, unknown> }> = [];
    let totalPiiRedacted = 0;
    let totalCostInr = 0;
    let totalTokens = 0;
    let refundIssued: Record<string, unknown> | null = null;
    let finalAnswer = '';
    const providersUsed = new Set<string>();

    for (let turn = 0; turn < 6; turn++) {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'X-Tomato-Cache': 'bypass',
      };
      if (body.chaos_header && turn === 0) {
        headers['X-Tomato-Chaos'] = body.chaos_header;
      }

      const res = await fetch(`${config.gatewayUrl}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          messages,
          tools: AGENT_TOOLS,
          tool_choice: 'auto',
          temperature: 0.1,
          metadata: {
            agent: 'refund-resolution',
            session_id: sessionId,
            turn: turn + 1,
            order_id: body.order_id ?? null,
          },
        }),
        signal: AbortSignal.timeout(30_000),
      });

      if (!res.ok) {
        const errText = await res.text();
        return reply.code(res.status).send({
          error: `Gateway rejected agent request (HTTP ${res.status})`,
          details: errText.slice(0, 400),
          trace_ids: traceIds,
        });
      }

      const data = (await res.json()) as ChatCompletionResponse;
      if (data.tomato?.trace_id) traceIds.push(data.tomato.trace_id);
      if (data.tomato?.provider) providersUsed.add(data.tomato.provider);
      totalPiiRedacted += data.tomato?.pii_redacted_count ?? 0;
      totalCostInr += data.tomato?.cost_inr ?? 0;
      totalTokens += data.usage?.total_tokens ?? 0;

      const assistantMsg = data.choices[0]?.message;
      if (!assistantMsg) break;
      messages.push(assistantMsg);

      if (!assistantMsg.tool_calls || assistantMsg.tool_calls.length === 0) {
        finalAnswer = typeof assistantMsg.content === 'string' ? assistantMsg.content : '';
        break;
      }

      for (const tc of assistantMsg.tool_calls) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(tc.function.arguments || '{}');
        } catch {
          parsedArgs = {};
        }
        const result = await runTool(pool, tc.function.name, parsedArgs);
        toolCallsLog.push({ name: tc.function.name, args: parsedArgs, result });
        if (tc.function.name === 'issue_refund' && result.ok) {
          refundIssued = result;
        }
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          name: tc.function.name,
          content: JSON.stringify(result),
        });
      }
    }

    return {
      session_id: sessionId,
      answer: finalAnswer || 'Resolution finished; see tool call log for actions taken.',
      tool_calls: toolCallsLog,
      trace_ids: traceIds,
      providers_used: Array.from(providersUsed),
      refund_issued: refundIssued,
      pii_redacted_count: totalPiiRedacted,
      total_cost_inr: Number(totalCostInr.toFixed(6)),
      total_tokens: totalTokens,
      elapsed_ms: Number((performance.now() - start).toFixed(1)),
    };
  });

  await app.listen({ port: config.refundAgentPort, host: '0.0.0.0' });
  app.log.info({ port: config.refundAgentPort }, 'Tomato Refund Agent listening');
}

main().catch((err) => {
  console.error('[refund-agent] Fatal error:', err);
  process.exit(1);
});
