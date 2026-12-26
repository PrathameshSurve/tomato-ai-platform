import { config } from '@tomato/shared';
import { GeminiAdapter } from './gemini.js';
import { MockProviderAdapter } from './mock.js';
import { OpenAICompatibleAdapter } from './openai.js';
import type { ProviderAdapter } from './types.js';

export class ProviderRegistry {
  private readonly adapters = new Map<string, ProviderAdapter>();

  constructor() {
    if (config.openaiApiKey) {
      this.adapters.set(
        'openai',
        new OpenAICompatibleAdapter('openai', config.openaiBaseUrl, config.openaiApiKey)
      );
    }
    if (config.geminiApiKey) {
      this.adapters.set('gemini', new GeminiAdapter(config.geminiBaseUrl, config.geminiApiKey));
    }
    if (config.groqApiKey) {
      this.adapters.set(
        'groq',
        new OpenAICompatibleAdapter('groq', config.groqBaseUrl, config.groqApiKey)
      );
    }
    if (config.openrouterApiKey) {
      this.adapters.set(
        'openrouter',
        new OpenAICompatibleAdapter('openrouter', config.openrouterBaseUrl, config.openrouterApiKey)
      );
    }

    if (config.enableMockProviders) {
      if (!this.adapters.has('openai')) {
        this.adapters.set('openai', new MockProviderAdapter('openai'));
      }
      if (!this.adapters.has('gemini')) {
        this.adapters.set('gemini', new MockProviderAdapter('gemini'));
      }
    }
  }

  get(name: string): ProviderAdapter | undefined {
    return this.adapters.get(name);
  }

  names(): string[] {
    return Array.from(this.adapters.keys());
  }

  info(): Array<{ name: string; mode: 'live' | 'mock' }> {
    return Array.from(this.adapters.values()).map((a) => ({
      name: a.name,
      mode: a.isMock ? 'mock' : 'live',
    }));
  }
}
