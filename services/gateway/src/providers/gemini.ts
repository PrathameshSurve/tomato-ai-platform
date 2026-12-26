import {
  newId,
  type ChatCompletionChunk,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ChatMessage,
  type ToolCall,
} from '@tomato/shared';
import { ProviderError, type ProviderAdapter } from './types.js';

function textOf(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p.type === 'text')
      .map((p) => p.text ?? '')
      .join('\n');
  }
  return '';
}

function sanitizeGeminiSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema);
  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(src)) {
    if (key === 'additionalProperties' || key === '$schema' || key === 'title') continue;
    out[key] = sanitizeGeminiSchema(val);
  }
  return out;
}

interface GeminiCandidatePart {
  text?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
}

interface GeminiResponse {
  candidates?: Array<{
    content?: { parts?: GeminiCandidatePart[] };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
}

export class GeminiAdapter implements ProviderAdapter {
  public readonly name = 'gemini';
  public readonly isMock = false;
  private discoveredFlashModel: string | null = null;
  private readonly modelFallbackMap = new Map<string, string>();

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string
  ) {}

  private async discoverFlashModel(): Promise<string | null> {
    if (this.discoveredFlashModel) return this.discoveredFlashModel;
    try {
      const res = await fetch(
        `${this.baseUrl}/models?key=${encodeURIComponent(this.apiKey)}`,
        { signal: AbortSignal.timeout(5000) }
      );
      if (!res.ok) return null;
      const data = (await res.json()) as {
        models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
      };
      const eligible = (data.models ?? [])
        .filter(
          (m) =>
            m.name &&
            m.supportedGenerationMethods?.includes('generateContent') &&
            !/embedding|imagen|veo|tts|audio|live|aqa|learnlm/i.test(m.name)
        )
        .map((m) => m.name!.replace(/^models\//, ''));

      const preferred =
        eligible.find((n) => n === 'gemini-flash-lite-latest') ??
        eligible.find((n) => /flash-lite/i.test(n)) ??
        eligible.find((n) => n === 'gemini-flash-latest') ??
        eligible.find((n) => /flash/i.test(n) && !/preview|exp|pro/i.test(n)) ??
        eligible.find((n) => /flash/i.test(n)) ??
        eligible[0] ??
        null;

      if (preferred) this.discoveredFlashModel = preferred;
      return preferred;
    } catch {
      return null;
    }
  }

  private buildBody(req: ChatCompletionRequest): Record<string, unknown> {
    const systemParts: Array<{ text: string }> = [];
    const contents: Array<{ role: string; parts: unknown[] }> = [];
    const callIdToName = new Map<string, string>();

    for (const msg of req.messages) {
      if (msg.role === 'system') {
        const t = textOf(msg.content);
        if (t) systemParts.push({ text: t });
        continue;
      }

      if (msg.role === 'user') {
        contents.push({
          role: 'user',
          parts: [{ text: textOf(msg.content) }],
        });
        continue;
      }

      if (msg.role === 'assistant') {
        const parts: unknown[] = [];
        const t = textOf(msg.content);
        if (t) parts.push({ text: t });
        if (msg.tool_calls && msg.tool_calls.length > 0) {
          for (const tc of msg.tool_calls) {
            callIdToName.set(tc.id, tc.function.name);
            let parsedArgs: Record<string, unknown> = {};
            try {
              parsedArgs = JSON.parse(tc.function.arguments || '{}');
            } catch {
              parsedArgs = {};
            }
            parts.push({
              functionCall: {
                name: tc.function.name,
                args: parsedArgs,
              },
            });
          }
        }
        if (parts.length > 0) contents.push({ role: 'model', parts });
        continue;
      }

      if (msg.role === 'tool') {
        const fnName = (msg.tool_call_id && callIdToName.get(msg.tool_call_id)) || msg.name || 'tool';
        let parsedResp: Record<string, unknown>;
        try {
          const parsed = JSON.parse(textOf(msg.content));
          parsedResp =
            parsed && typeof parsed === 'object' && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : { result: parsed };
        } catch {
          parsedResp = { result: textOf(msg.content) };
        }
        contents.push({
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: fnName,
                response: parsedResp,
              },
            },
          ],
        });
      }
    }

    const generationConfig: Record<string, unknown> = {};
    if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
    if (req.top_p !== undefined) generationConfig.topP = req.top_p;
    if (req.max_tokens !== undefined) generationConfig.maxOutputTokens = req.max_tokens;
    if (req.max_completion_tokens !== undefined) {
      generationConfig.maxOutputTokens = req.max_completion_tokens;
    }
    if (req.stop) {
      generationConfig.stopSequences = Array.isArray(req.stop) ? req.stop : [req.stop];
    }
    if (req.response_format?.type === 'json_object') {
      generationConfig.responseMimeType = 'application/json';
    } else if (req.response_format?.type === 'json_schema' && req.response_format.json_schema) {
      generationConfig.responseMimeType = 'application/json';
      generationConfig.responseSchema = sanitizeGeminiSchema(req.response_format.json_schema.schema);
    }

    const body: Record<string, unknown> = {
      contents: contents.length > 0 ? contents : [{ role: 'user', parts: [{ text: '' }] }],
      generationConfig,
    };

    if (systemParts.length > 0) {
      body.systemInstruction = { parts: systemParts };
    }

    if (req.tools && req.tools.length > 0 && req.tool_choice !== 'none') {
      body.tools = [
        {
          functionDeclarations: req.tools.map((t) => ({
            name: t.function.name,
            description: t.function.description ?? '',
            parameters: t.function.parameters ? sanitizeGeminiSchema(t.function.parameters) : undefined,
          })),
        },
      ];
    }

    return body;
  }

  private mapFinishReason(reason?: string, hasToolCalls = false): 'stop' | 'length' | 'tool_calls' | 'content_filter' {
    if (hasToolCalls) return 'tool_calls';
    if (!reason) return 'stop';
    if (reason === 'MAX_TOKENS') return 'length';
    if (reason === 'SAFETY' || reason === 'RECITATION') return 'content_filter';
    return 'stop';
  }

  private async toProviderError(res: Response): Promise<ProviderError> {
    const text = await res.text().catch(() => '');
    let msg = `gemini HTTP ${res.status}`;
    try {
      const json = JSON.parse(text) as { error?: { message?: string } };
      if (json.error?.message) msg = json.error.message;
    } catch {
      if (text) msg = text.slice(0, 300);
    }
    const retryable = res.status === 429 || res.status >= 500 || res.status === 408;
    return new ProviderError(msg, 'gemini', res.status, retryable);
  }

  async complete(
    req: ChatCompletionRequest,
    model: string,
    timeoutMs: number
  ): Promise<ChatCompletionResponse> {
    let targetModel = this.modelFallbackMap.get(model) ?? model;
    let url = `${this.baseUrl}/models/${encodeURIComponent(targetModel)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
    const bodyJson = JSON.stringify(this.buildBody(req));
    let res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bodyJson,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status === 404 || res.status === 503 || res.status === 429) {
      const altModel =
        targetModel === 'gemini-flash-lite-latest'
          ? await this.discoverFlashModel()
          : 'gemini-flash-lite-latest';
      if (altModel && altModel !== targetModel) {
        if (res.status === 404) this.modelFallbackMap.set(model, altModel);
        targetModel = altModel;
        url = `${this.baseUrl}/models/${encodeURIComponent(targetModel)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: bodyJson,
          signal: AbortSignal.timeout(Math.min(timeoutMs, 12_000)),
        });
      }
    }

    if (!res.ok) throw await this.toProviderError(res);

    const data = (await res.json()) as GeminiResponse;
    const candidate = data.candidates?.[0];
    const parts = candidate?.content?.parts ?? [];

    let textContent = '';
    const toolCalls: ToolCall[] = [];
    for (const part of parts) {
      if (part.text) textContent += part.text;
      if (part.functionCall) {
        toolCalls.push({
          id: newId('call'),
          type: 'function',
          function: {
            name: part.functionCall.name,
            arguments: JSON.stringify(part.functionCall.args ?? {}),
          },
        });
      }
    }

    const promptTokens = data.usageMetadata?.promptTokenCount ?? 0;
    const completionTokens = data.usageMetadata?.candidatesTokenCount ?? 0;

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
            content: textContent || (toolCalls.length > 0 ? null : ''),
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: this.mapFinishReason(candidate?.finishReason, toolCalls.length > 0),
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: data.usageMetadata?.totalTokenCount ?? promptTokens + completionTokens,
      },
    };
  }

  async *stream(
    req: ChatCompletionRequest,
    model: string,
    timeoutMs: number
  ): AsyncGenerator<ChatCompletionChunk, void, unknown> {
    let targetModel = this.modelFallbackMap.get(model) ?? model;
    let url = `${this.baseUrl}/models/${encodeURIComponent(targetModel)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(this.apiKey)}`;
    const bodyJson = JSON.stringify(this.buildBody(req));
    let res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: bodyJson,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status === 404 || res.status === 503 || res.status === 429) {
      const altModel =
        targetModel === 'gemini-flash-lite-latest'
          ? await this.discoverFlashModel()
          : 'gemini-flash-lite-latest';
      if (altModel && altModel !== targetModel) {
        if (res.status === 404) this.modelFallbackMap.set(model, altModel);
        targetModel = altModel;
        url = `${this.baseUrl}/models/${encodeURIComponent(targetModel)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(this.apiKey)}`;
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
          body: bodyJson,
          signal: AbortSignal.timeout(Math.min(timeoutMs, 12_000)),
        });
      }
    }

    if (!res.ok || !res.body) throw await this.toProviderError(res);

    const completionId = newId('chatcmpl');
    const created = Math.floor(Date.now() / 1000);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let sentRole = false;
    let toolIndex = 0;
    let promptTokens = 0;
    let completionTokens = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;

          let data: GeminiResponse;
          try {
            data = JSON.parse(payload) as GeminiResponse;
          } catch {
            continue;
          }

          if (data.usageMetadata) {
            promptTokens = data.usageMetadata.promptTokenCount ?? promptTokens;
            completionTokens = data.usageMetadata.candidatesTokenCount ?? completionTokens;
          }

          const candidate = data.candidates?.[0];
          const parts = candidate?.content?.parts ?? [];
          for (const part of parts) {
            if (part.text) {
              yield {
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model,
                choices: [
                  {
                    index: 0,
                    delta: {
                      ...(!sentRole ? { role: 'assistant' as const } : {}),
                      content: part.text,
                    },
                    finish_reason: null,
                  },
                ],
              };
              sentRole = true;
            }
            if (part.functionCall) {
              yield {
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model,
                choices: [
                  {
                    index: 0,
                    delta: {
                      ...(!sentRole ? { role: 'assistant' as const } : {}),
                      tool_calls: [
                        {
                          index: toolIndex++,
                          id: newId('call'),
                          type: 'function',
                          function: {
                            name: part.functionCall.name,
                            arguments: JSON.stringify(part.functionCall.args ?? {}),
                          },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              };
              sentRole = true;
            }
          }

          if (candidate?.finishReason) {
            yield {
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model,
              choices: [
                {
                  index: 0,
                  delta: {},
                  finish_reason: this.mapFinishReason(candidate.finishReason, toolIndex > 0),
                },
              ],
            };
          }
        }
      }

      if (req.stream_options?.include_usage || promptTokens > 0 || completionTokens > 0) {
        yield {
          id: completionId,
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
    } finally {
      reader.releaseLock();
    }
  }
}
