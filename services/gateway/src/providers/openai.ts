import type {
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
} from '@tomato/shared';
import { ProviderError, type ProviderAdapter } from './types.js';

export class OpenAICompatibleAdapter implements ProviderAdapter {
  public readonly isMock = false;

  constructor(
    public readonly name: string,
    private readonly baseUrl: string,
    private readonly apiKey: string
  ) {}

  private buildBody(req: ChatCompletionRequest, model: string, stream: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model,
      messages: req.messages,
      stream,
    };
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.top_p !== undefined) body.top_p = req.top_p;
    if (req.max_tokens !== undefined) body.max_tokens = req.max_tokens;
    if (req.max_completion_tokens !== undefined) body.max_tokens = req.max_completion_tokens;
    if (req.stop !== undefined) body.stop = req.stop;
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools;
      if (req.tool_choice !== undefined) body.tool_choice = req.tool_choice;
    }
    if (req.response_format) {
      body.response_format = req.response_format;
    }
    if (stream) {
      body.stream_options = { include_usage: true };
    }
    return body;
  }

  private async toProviderError(res: Response): Promise<ProviderError> {
    const text = await res.text().catch(() => '');
    let msg = `${this.name} HTTP ${res.status}`;
    try {
      const json = JSON.parse(text) as { error?: { message?: string } };
      if (json.error?.message) msg = json.error.message;
    } catch {
      if (text) msg = text.slice(0, 300);
    }
    const retryable = res.status === 429 || res.status >= 500 || res.status === 408;
    return new ProviderError(msg, this.name, res.status, retryable);
  }

  async complete(
    req: ChatCompletionRequest,
    model: string,
    timeoutMs: number
  ): Promise<ChatCompletionResponse> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(this.buildBody(req, model, false)),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      throw await this.toProviderError(res);
    }

    const data = (await res.json()) as ChatCompletionResponse;
    if (!data.usage) {
      data.usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    }
    return data;
  }

  async *stream(
    req: ChatCompletionRequest,
    model: string,
    timeoutMs: number
  ): AsyncGenerator<ChatCompletionChunk, void, unknown> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(this.buildBody(req, model, true)),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok || !res.body) {
      throw await this.toProviderError(res);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || !line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') return;
          try {
            yield JSON.parse(payload) as ChatCompletionChunk;
          } catch {
            // Skip malformed keep-alive fragments
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}
