import { describe, expect, it } from 'vitest';
import { calculateCostInr, rankRouteCandidates } from '@tomato/shared';

describe('Routing & INR pricing', () => {
  it('ranks cheapest first when model is auto', () => {
    const candidates = rankRouteCandidates({
      requestedModel: 'auto',
      policy: 'cheapest',
      enabledProviders: ['openai', 'gemini'],
    });
    expect(candidates[0].provider).toBe('gemini');
    expect(candidates[0].id).toBe('gemini-flash-latest');
    expect(candidates[1].provider).toBe('openai');
  });

  it('ranks fastest provider first based on EWMA latency map', () => {
    const candidates = rankRouteCandidates({
      requestedModel: 'auto',
      policy: 'fastest',
      enabledProviders: ['openai', 'gemini'],
      latencyByProvider: { openai: 120, gemini: 600 },
    });
    expect(candidates[0].provider).toBe('openai');
  });

  it('ranks best_quality models first', () => {
    const candidates = rankRouteCandidates({
      requestedModel: 'auto',
      policy: 'best_quality',
      enabledProviders: ['openai', 'gemini'],
    });
    expect(candidates[0].qualityTier).toBe(10);
  });

  it('excludes chaos-failed providers cleanly', () => {
    const candidates = rankRouteCandidates({
      requestedModel: 'gpt-4o-mini',
      policy: 'cheapest',
      enabledProviders: ['openai', 'gemini'],
      excludedProviders: new Set(['openai']),
    });
    expect(candidates.every((c) => c.provider !== 'openai')).toBe(true);
    expect(candidates[0].provider).toBe('gemini');
  });

  it('computes INR cost matching token counts', () => {
    // gpt-4o-mini: $0.15/1M in, $0.60/1M out, at ₹84.5/USD
    const cost = calculateCostInr('gpt-4o-mini', 1_000_000, 1_000_000, 84.5);
    expect(cost).toBeCloseTo(0.75 * 84.5, 4);
  });
});
