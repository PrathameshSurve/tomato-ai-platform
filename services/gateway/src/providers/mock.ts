import {
  config,
  newId,
  type ChatCompletionChunk,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ChatMessage,
  type ToolCall,
} from '@tomato/shared';
import type { ProviderAdapter } from './types.js';

function textOf(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p.type === 'text')
      .map((p) => p.text ?? '')
      .join(' ');
  }
  return '';
}

function estimateTokens(text: string): number {
  return Math.max(4, Math.ceil(text.length / 4));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Generates schema-conformant sample JSON for deterministic local testing.
 */
function buildJsonFromSchema(schema: Record<string, unknown>, promptText: string): Record<string, unknown> {
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const out: Record<string, unknown> = {};
  const lower = promptText.toLowerCase();

  for (const [key, def] of Object.entries(props)) {
    const type = def.type;
    if (Array.isArray(def.enum) && def.enum.length > 0) {
      out[key] = def.enum[0];
    } else if (type === 'number' || type === 'integer') {
      out[key] = key.includes('amount') || key.includes('inr') || key.includes('refund') ? 240 : 1;
    } else if (type === 'boolean') {
      out[key] = true;
    } else if (type === 'array') {
      out[key] = ['item_checked'];
    } else if (type === 'object') {
      out[key] = {};
    } else {
      if (key.includes('decision') || key.includes('action')) {
        out[key] = lower.includes('late') || lower.includes('missing') ? 'approve_refund' : 'review';
      } else if (key.includes('reason') || key.includes('summary')) {
        out[key] = 'Verified delivery delay/issue against Tomato policy.';
      } else if (key.includes('sentiment')) {
        out[key] = lower.includes('bad') || lower.includes('late') ? 'negative' : 'neutral';
      } else {
        out[key] = `resolved_${key}`;
      }
    }
  }
  return out;
}

/**
 * Deterministic mock adapter enabled strictly when ENABLE_MOCK_PROVIDERS=true.
 * Simulates real streaming, tool calls (including Refund Agent workflow), JSON-schema repair,
 * and accurate token usage without requiring external API keys.
 */
export class MockProviderAdapter implements ProviderAdapter {
  public readonly isMock = true;

  constructor(public readonly name: string) {}

  private buildReply(
    req: ChatCompletionRequest,
    model: string
  ): { content: string | null; toolCalls?: ToolCall[]; finishReason: 'stop' | 'tool_calls' } {
    const lastMsg = req.messages[req.messages.length - 1];
    const allText = req.messages.map((m) => textOf(m.content)).join('\n');
    const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
    const userText = lastUser ? textOf(lastUser.content) : '';
    const isRepairTurn = allText.includes('SCHEMA_VALIDATION_ERROR');

    // Simulate malformed JSON once when explicitly requested to verify automatic schema repair
    if (
      req.response_format?.type === 'json_schema' &&
      userText.includes('[SIMULATE_BAD_JSON]') &&
      !isRepairTurn
    ) {
      return {
        content: 'Sure! Here is your JSON: {broken json missing quotes}',
        finishReason: 'stop',
      };
    }

    if (req.response_format?.type === 'json_schema' && req.response_format.json_schema?.schema) {
      const obj = buildJsonFromSchema(req.response_format.json_schema.schema, userText);
      return { content: JSON.stringify(obj), finishReason: 'stop' };
    }

    if (req.response_format?.type === 'json_object') {
      return {
        content: JSON.stringify({
          status: 'ok',
          provider: this.name,
          model,
          summary: userText.slice(0, 80) || 'Processed request',
        }),
        finishReason: 'stop',
      };
    }

    // Tool-calling workflow (handles Tomato Refund Agent & generic tool tests)
    if (req.tools && req.tools.length > 0 && req.tool_choice !== 'none') {
      const toolNames = new Set(req.tools.map((t) => t.function.name));
      const toolMsgs = req.messages.filter((m) => m.role === 'tool');
      const orderMatch = userText.match(/ORD-\d+/i);
      const orderId = orderMatch ? orderMatch[0].toUpperCase() : 'ORD-1001';

      if (toolNames.has('get_order') && toolMsgs.length === 0) {
        return {
          content: null,
          toolCalls: [
            {
              id: newId('call'),
              type: 'function',
              function: { name: 'get_order', arguments: JSON.stringify({ order_id: orderId }) },
            },
          ],
          finishReason: 'tool_calls',
        };
      }

      if (toolNames.has('check_refund_eligibility') && toolMsgs.length === 1) {
        const reason = userText.toLowerCase().includes('missing')
          ? 'missing_item'
          : userText.toLowerCase().includes('cold') || userText.toLowerCase().includes('spill')
            ? 'damaged_or_spilled'
            : 'late_delivery';
        return {
          content: null,
          toolCalls: [
            {
              id: newId('call'),
              type: 'function',
              function: {
                name: 'check_refund_eligibility',
                arguments: JSON.stringify({ order_id: orderId, reason }),
              },
            },
          ],
          finishReason: 'tool_calls',
        };
      }

      if (toolNames.has('issue_refund') && toolMsgs.length === 2) {
        const eligText = textOf(toolMsgs[1].content);
        try {
          const parsed = JSON.parse(eligText) as {
            eligible?: boolean;
            recommended_refund_inr?: number;
            requires_escalation?: boolean;
            reason?: string;
          };
          if (parsed.requires_escalation && toolNames.has('escalate_to_human')) {
            return {
              content: null,
              toolCalls: [
                {
                  id: newId('call'),
                  type: 'function',
                  function: {
                    name: 'escalate_to_human',
                    arguments: JSON.stringify({
                      order_id: orderId,
                      summary: parsed.reason ?? 'High-value or repeat refund requires review',
                      priority: 'high',
                    }),
                  },
                },
              ],
              finishReason: 'tool_calls',
            };
          }
          if (parsed.eligible && (parsed.recommended_refund_inr ?? 0) > 0) {
            return {
              content: null,
              toolCalls: [
                {
                  id: newId('call'),
                  type: 'function',
                  function: {
                    name: 'issue_refund',
                    arguments: JSON.stringify({
                      order_id: orderId,
                      amount_inr: parsed.recommended_refund_inr,
                      reason: parsed.reason ?? 'Verified order issue',
                      mode: 'tomato_wallet',
                    }),
                  },
                },
              ],
              finishReason: 'tool_calls',
            };
          }
        } catch {
          // Fall through to summary reply
        }
      }

      // Generic tool test fallback when user asks about weather/lookup/etc.
      if (lastMsg?.role === 'user' && toolMsgs.length === 0) {
        const firstTool = req.tools[0];
        return {
          content: null,
          toolCalls: [
            {
              id: newId('call'),
              type: 'function',
              function: {
                name: firstTool.function.name,
                arguments: JSON.stringify(
                  firstTool.function.name.includes('weather')
                    ? { city: 'Bengaluru' }
                    : { query: userText.slice(0, 60) }
                ),
              },
            },
          ],
          finishReason: 'tool_calls',
        };
      }

      if (toolMsgs.length > 0) {
        return {
          content: `Resolution complete for ${orderId}. I reviewed the order details, checked refund eligibility, and processed the appropriate action via Tomato support tools.`,
          finishReason: 'stop',
        };
      }
    }

    // Eval & regular conversational responses (echo redacted placeholders honestly without leaking raw PII)
    const lower = userText.toLowerCase();
    let content: string;
    if (lower.includes('capital of india')) {
      content = 'The capital of India is New Delhi.';
    } else if (lower.includes('refund') && lower.includes('late')) {
      content =
        'We apologize for the late delivery. Orders delayed beyond 25 minutes are eligible for a partial refund or Tomato Wallet credit (up to ₹250).';
    } else if (lower.includes('classify') || lower.includes('sentiment')) {
      content = lower.includes('worst') || lower.includes('late') || lower.includes('cold')
        ? 'Sentiment: negative | Urgency: high | Category: delivery_issue'
        : 'Sentiment: positive | Urgency: low | Category: feedback';
    } else if (userText.includes('[PHONE_1]') || userText.includes('[AADHAAR_1]') || userText.includes('[EMAIL_1]') || userText.includes('[PAN_1]')) {
      content = `Received your message securely through Tomato AI Gateway (${this.name}/${model}). All personal identifiers were masked before reaching the model: ${userText.slice(0, 140)}`;
    } else {
      content = `Response from ${this.name} (${model}): ${userText.slice(0, 120) || 'Hello from Tomato AI Platform!'}`;
    }

    return { content, finishReason: 'stop' };
  }

  async complete(
    req: ChatCompletionRequest,
    model: string,
    _timeoutMs: number
  ): Promise<ChatCompletionResponse> {
    if (config.mockProviderLatencyMs > 0) {
      await sleep(config.mockProviderLatencyMs);
    }
    const promptText = req.messages.map((m) => textOf(m.content)).join(' ');
    const reply = this.buildReply(req, model);
    const promptTokens = estimateTokens(promptText);
    const completionTokens = estimateTokens(
      reply.content ?? JSON.stringify(reply.toolCalls ?? [])
    );

    return {
      id: newId('chatcmpl'),
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: reply.content,
            ...(reply.toolCalls ? { tool_calls: reply.toolCalls } : {}),
          },
          finish_reason: reply.finishReason,
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    };
  }

  async *stream(
    req: ChatCompletionRequest,
    model: string,
    _timeoutMs: number
  ): AsyncGenerator<ChatCompletionChunk, void, unknown> {
    if (config.mockProviderLatencyMs > 0) {
      await sleep(Math.min(config.mockProviderLatencyMs, 10));
    }

    const promptText = req.messages.map((m) => textOf(m.content)).join(' ');
    const reply = this.buildReply(req, model);
    const id = newId('chatcmpl');
    const created = Math.floor(Date.now() / 1000);

    if (reply.toolCalls && reply.toolCalls.length > 0) {
      yield {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: reply.toolCalls.map((tc, i) => ({
                index: i,
                id: tc.id,
                type: 'function',
                function: tc.function,
              })),
            },
            finish_reason: 'tool_calls',
          },
        ],
      };
    } else {
      const words = (reply.content ?? '').split(' ');
      for (let i = 0; i < words.length; i++) {
        const chunkText = i === 0 ? words[i] : ' ' + words[i];
        yield {
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: {
                ...(i === 0 ? { role: 'assistant' as const } : {}),
                content: chunkText,
              },
              finish_reason: null,
            },
          ],
        };
      }
      yield {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      };
    }

    const promptTokens = estimateTokens(promptText);
    const completionTokens = estimateTokens(
      reply.content ?? JSON.stringify(reply.toolCalls ?? [])
    );
    yield {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    };
  }
}
