import { config } from './config.js';
import type { ModelSpec, RoutingPolicy } from './types.js';

export const MODEL_CATALOG: ModelSpec[] = [
  {
    id: 'gemini-2.5-flash',
    provider: 'gemini',
    inputCostUsdPer1M: 0.15,
    outputCostUsdPer1M: 0.6,
    qualityTier: 8,
    baselineLatencyMs: 360,
    contextWindow: 1_000_000,
    supportsTools: true,
    supportsJsonSchema: true,
    supportsStreaming: true,
    aliases: ['gemini-flash', 'gemini-2.0-flash-exp'],
  },
  {
    id: 'gemini-2.0-flash',
    provider: 'gemini',
    inputCostUsdPer1M: 0.1,
    outputCostUsdPer1M: 0.4,
    qualityTier: 7,
    baselineLatencyMs: 380,
    contextWindow: 1_000_000,
    supportsTools: true,
    supportsJsonSchema: true,
    supportsStreaming: true,
  },
  {
    id: 'openai/gpt-oss-20b',
    provider: 'groq',
    inputCostUsdPer1M: 0.1,
    outputCostUsdPer1M: 0.3,
    qualityTier: 8,
    baselineLatencyMs: 180,
    contextWindow: 128_000,
    supportsTools: true,
    supportsJsonSchema: true,
    supportsStreaming: true,
    aliases: ['gpt-oss-20b', 'groq-fast'],
  },
  {
    id: 'gpt-4o-mini',
    provider: 'openai',
    inputCostUsdPer1M: 0.15,
    outputCostUsdPer1M: 0.6,
    qualityTier: 8,
    baselineLatencyMs: 480,
    contextWindow: 128_000,
    supportsTools: true,
    supportsJsonSchema: true,
    supportsStreaming: true,
    aliases: ['gpt-4.1-mini'],
  },
  {
    id: 'gemini-2.5-pro',
    provider: 'gemini',
    inputCostUsdPer1M: 1.25,
    outputCostUsdPer1M: 10.0,
    qualityTier: 10,
    baselineLatencyMs: 1100,
    contextWindow: 1_000_000,
    supportsTools: true,
    supportsJsonSchema: true,
    supportsStreaming: true,
    aliases: ['gemini-1.5-pro', 'gemini-pro'],
  },
  {
    id: 'gpt-4o',
    provider: 'openai',
    inputCostUsdPer1M: 2.5,
    outputCostUsdPer1M: 10.0,
    qualityTier: 10,
    baselineLatencyMs: 920,
    contextWindow: 128_000,
    supportsTools: true,
    supportsJsonSchema: true,
    supportsStreaming: true,
    aliases: ['gpt-4.1'],
  },
  {
    id: 'llama-3.3-70b-versatile',
    provider: 'groq',
    inputCostUsdPer1M: 0.59,
    outputCostUsdPer1M: 0.79,
    qualityTier: 8,
    baselineLatencyMs: 220,
    contextWindow: 128_000,
    supportsTools: true,
    supportsJsonSchema: true,
    supportsStreaming: true,
    aliases: ['groq-llama-70b'],
  },
  {
    id: 'openai/gpt-4o-mini',
    provider: 'openrouter',
    inputCostUsdPer1M: 0.15,
    outputCostUsdPer1M: 0.6,
    qualityTier: 8,
    baselineLatencyMs: 650,
    contextWindow: 128_000,
    supportsTools: true,
    supportsJsonSchema: true,
    supportsStreaming: true,
  },
];

export function findModelSpec(modelName: string): ModelSpec | undefined {
  const normalized = modelName.trim().toLowerCase();
  if (!normalized || normalized === 'auto') return undefined;
  return MODEL_CATALOG.find(
    (m) =>
      m.id.toLowerCase() === normalized ||
      m.aliases?.some((a) => a.toLowerCase() === normalized)
  );
}

export function calculateCostInr(
  modelName: string,
  promptTokens: number,
  completionTokens: number,
  usdToInr = config.usdToInr
): number {
  const spec = findModelSpec(modelName);
  const inUsdPer1M = spec?.inputCostUsdPer1M ?? 0.25;
  const outUsdPer1M = spec?.outputCostUsdPer1M ?? 1.0;
  const costUsd =
    (Math.max(0, promptTokens) / 1_000_000) * inUsdPer1M +
    (Math.max(0, completionTokens) / 1_000_000) * outUsdPer1M;
  return Number((costUsd * usdToInr).toFixed(6));
}

export function estimateBlendedCostPer1MInr(spec: ModelSpec, usdToInr = config.usdToInr): number {
  return (spec.inputCostUsdPer1M * 0.7 + spec.outputCostUsdPer1M * 0.3) * usdToInr;
}

export interface RankCandidatesOptions {
  requestedModel: string;
  policy: RoutingPolicy;
  enabledProviders: string[];
  excludedProviders?: Set<string>;
  requiresTools?: boolean;
  requiresJsonSchema?: boolean;
  latencyByProvider?: Record<string, number>;
  preferredFirstModel?: string | null;
}

export function rankRouteCandidates(opts: RankCandidatesOptions): ModelSpec[] {
  const enabled = new Set(opts.enabledProviders);
  const excluded = opts.excludedProviders ?? new Set<string>();

  let pool = MODEL_CATALOG.filter((m) => enabled.has(m.provider) && !excluded.has(m.provider));

  if (opts.requiresTools) {
    const toolCapable = pool.filter((m) => m.supportsTools);
    if (toolCapable.length > 0) pool = toolCapable;
  }
  if (opts.requiresJsonSchema) {
    const jsonCapable = pool.filter((m) => m.supportsJsonSchema);
    if (jsonCapable.length > 0) pool = jsonCapable;
  }

  const effectiveLatency = (m: ModelSpec): number =>
    opts.latencyByProvider?.[m.provider] ?? m.baselineLatencyMs;

  const sorted = [...pool].sort((a, b) => {
    if (opts.policy === 'cheapest') {
      return estimateBlendedCostPer1MInr(a) - estimateBlendedCostPer1MInr(b);
    }
    if (opts.policy === 'fastest') {
      return effectiveLatency(a) - effectiveLatency(b);
    }
    // best_quality
    if (b.qualityTier !== a.qualityTier) return b.qualityTier - a.qualityTier;
    return estimateBlendedCostPer1MInr(a) - estimateBlendedCostPer1MInr(b);
  });

  // Deduplicate so we try diverse providers early during fallback
  const diverseFirst: ModelSpec[] = [];
  const rest: ModelSpec[] = [];
  const seenProviders = new Set<string>();
  for (const m of sorted) {
    if (!seenProviders.has(m.provider)) {
      seenProviders.add(m.provider);
      diverseFirst.push(m);
    } else {
      rest.push(m);
    }
  }
  const ordered = [...diverseFirst, ...rest];

  // Put explicit model or A/B preferred model at the front if available and not excluded
  const pinModelName = opts.preferredFirstModel ?? opts.requestedModel;
  const pinned = findModelSpec(pinModelName);
  if (pinned && enabled.has(pinned.provider) && !excluded.has(pinned.provider)) {
    const without = ordered.filter((m) => m.id !== pinned.id);
    // Keep one candidate from each OTHER provider right after the pinned model for instant fallback
    const otherProviders = without.filter((m) => m.provider !== pinned.provider);
    const sameProvider = without.filter((m) => m.provider === pinned.provider);
    return [pinned, ...otherProviders, ...sameProvider];
  }

  return ordered;
}
