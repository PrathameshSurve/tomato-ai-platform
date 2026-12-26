import type {
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ProviderName,
} from '@tomato/shared';

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly provider: string,
    public readonly statusCode: number,
    public readonly retryable: boolean,
    public readonly code = 'provider_error'
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export interface ProviderAdapter {
  readonly name: ProviderName;
  readonly isMock: boolean;
  complete(
    req: ChatCompletionRequest,
    model: string,
    timeoutMs: number
  ): Promise<ChatCompletionResponse>;
  stream(
    req: ChatCompletionRequest,
    model: string,
    timeoutMs: number
  ): AsyncGenerator<ChatCompletionChunk, void, unknown>;
}
