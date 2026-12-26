import { config } from './config.js';

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'for', 'of', 'on', 'in', 'to', 'from', 'by', 'at', 'with', 'about',
  'what', 'which', 'how', 'do', 'does', 'did', 'can', 'could', 'would',
  'i', 'my', 'me', 'you', 'your', 'we', 'our', 'it', 'this', 'that',
  'and', 'or', 'if', 'as', 'please', 'tell',
]);

function fnv1aHash(str: string, seed = 2166136261): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

/**
 * Deterministic, fast, zero-dependency local dense embedding (feature hashing of
 * normalized words + character trigrams + bigrams).
 *
 * Used automatically when no external embedding API key is configured, or in
 * unit/load tests where embedding latency must stay sub-millisecond.
 * Always L2-normalized so cosine similarity === dot product.
 */
export function localDeterministicEmbed(
  text: string,
  dim = config.embeddingDimension
): number[] {
  const vec = new Float32Array(dim);
  const cleaned = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    vec[0] = 1;
    return Array.from(vec);
  }

  const tokens = cleaned
    .split(' ')
    .filter((t) => t.length > 0 && !STOP_WORDS.has(t));
  const activeTokens = tokens.length > 0 ? tokens : cleaned.split(' ');
  const addFeature = (feature: string, weight: number) => {
    const h1 = fnv1aHash(feature, 2166136261);
    const h2 = fnv1aHash(feature, 0x9e3779b1);
    const idx = h1 % dim;
    const sign = (h2 & 1) === 0 ? 1 : -1;
    vec[idx] += sign * weight;
  };

  for (let i = 0; i < activeTokens.length; i++) {
    const tok = activeTokens[i];
    if (!tok) continue;
    addFeature(`w:${tok}`, 3.0);
    // Light stem approximation for English plurals/ing/ed
    if (tok.length > 4) {
      addFeature(`s:${tok.slice(0, 4)}`, 1.2);
    }
    if (i + 1 < activeTokens.length) {
      addFeature(`bi:${tok}_${activeTokens[i + 1]}`, 1.0);
    }
    // Character trigrams for typo/morphological similarity
    const padded = `^${tok}$`;
    for (let j = 0; j <= padded.length - 3; j++) {
      addFeature(`tri:${padded.slice(j, j + 3)}`, 0.45);
    }
  }

  let normSq = 0;
  for (let i = 0; i < dim; i++) {
    normSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(normSq) || 1;
  const out = new Array<number>(dim);
  for (let i = 0; i < dim; i++) {
    out[i] = Number((vec[i] / norm).toFixed(6));
  }
  return out;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function toPgVectorLiteral(vec: number[]): string {
  return `[${vec.map((n) => (Number.isFinite(n) ? n.toFixed(6) : '0')).join(',')}]`;
}

export async function generateEmbedding(
  text: string,
  dim = config.embeddingDimension
): Promise<{ embedding: number[]; source: 'openai' | 'gemini' | 'local' }> {
  // Prefer OpenAI text-embedding-3-small (supports custom `dimensions`) when configured
  if (config.openaiApiKey && !config.enableMockProviders) {
    try {
      const res = await fetch(`${config.openaiBaseUrl}/embeddings`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.openaiApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'text-embedding-3-small',
          input: text.slice(0, 6000),
          dimensions: dim,
        }),
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const data = (await res.json()) as { data?: Array<{ embedding: number[] }> };
        const emb = data.data?.[0]?.embedding;
        if (emb && emb.length === dim) {
          return { embedding: emb, source: 'openai' };
        }
      }
    } catch {
      // Fall through cleanly to next embedder
    }
  }

  // Gemini text-embedding-004 fallback if configured
  if (config.geminiApiKey && !config.enableMockProviders) {
    try {
      const url = `${config.geminiBaseUrl}/models/text-embedding-004:embedContent?key=${encodeURIComponent(config.geminiApiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: { parts: [{ text: text.slice(0, 6000) }] },
          outputDimensionality: dim,
        }),
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const data = (await res.json()) as { embedding?: { values: number[] } };
        const emb = data.embedding?.values;
        if (emb && emb.length === dim) {
          return { embedding: emb, source: 'gemini' };
        }
      }
    } catch {
      // Fall through cleanly to deterministic local embedding
    }
  }

  return { embedding: localDeterministicEmbed(text, dim), source: 'local' };
}
