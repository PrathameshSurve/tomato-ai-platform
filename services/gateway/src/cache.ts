import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import {
  config,
  cosineSimilarity,
  generateEmbedding,
  isPgVectorAvailable,
  newId,
  sha256Hex,
  toPgVectorLiteral,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ChatMessage,
} from '@tomato/shared';

export interface CacheLookupResult {
  hit: boolean;
  type: 'none' | 'exact' | 'semantic';
  similarity?: number;
  response?: ChatCompletionResponse;
  scopeHash: string;
  exactKeyHash: string;
  queryText: string;
  embedding?: number[];
  eligible: boolean;
  ineligibleReason?: string;
}

function messagesToCacheText(messages: ChatMessage[]): string {
  return messages
    .map((m) => {
      const content =
        typeof m.content === 'string'
          ? m.content
          : Array.isArray(m.content)
            ? m.content.map((p) => (p.type === 'text' ? p.text ?? '' : '')).join(' ')
            : '';
      return `${m.role}: ${content.trim()}`;
    })
    .join('\n')
    .trim();
}

export class SemanticCacheService {
  constructor(
    private readonly pool: Pool,
    private readonly redis: Redis
  ) {}

  /**
   * Safety check to prevent serving stale or wrong answers from semantic cache:
   *  - Skip when tools/tool_choice are used (side-effectful / live-data agent calls)
   *  - Skip when temperature > 0.3 (caller explicitly wants diverse/creative output)
   *  - Skip when request explicitly sets metadata.skip_cache or bypass header
   *  - Scope hash binds cache entries to team_id + model/policy + prompt version + response_format
   */
  buildScope(
    req: ChatCompletionRequest,
    teamId: string,
    routePolicy: string,
    promptKey: string,
    bypassRequested: boolean
  ): { eligible: boolean; reason?: string; scopeHash: string; exactKeyHash: string; queryText: string } {
    const queryText = messagesToCacheText(req.messages);
    const formatHash = req.response_format ? sha256Hex(JSON.stringify(req.response_format)) : 'text';
    const tempBucket = (req.temperature ?? 0) <= 0.3 ? 'det' : 'cre';
    const scopeHash = sha256Hex(
      `${teamId}|${req.model}|${routePolicy}|${promptKey}|${formatHash}|${tempBucket}`
    );
    const exactKeyHash = sha256Hex(`${scopeHash}|${queryText}`);

    if (!config.semanticCacheEnabled || bypassRequested || req.metadata?.skip_cache) {
      return { eligible: false, reason: 'bypass', scopeHash, exactKeyHash, queryText };
    }
    if (req.tools && req.tools.length > 0) {
      return { eligible: false, reason: 'tools_present', scopeHash, exactKeyHash, queryText };
    }
    if (req.messages.some((m) => m.role === 'tool' || (m.tool_calls && m.tool_calls.length > 0))) {
      return { eligible: false, reason: 'tool_history', scopeHash, exactKeyHash, queryText };
    }
    if ((req.temperature ?? 0) > 0.3) {
      return { eligible: false, reason: 'high_temperature', scopeHash, exactKeyHash, queryText };
    }
    if (!queryText) {
      return { eligible: false, reason: 'empty_prompt', scopeHash, exactKeyHash, queryText };
    }

    return { eligible: true, scopeHash, exactKeyHash, queryText };
  }

  async lookup(
    req: ChatCompletionRequest,
    teamId: string,
    routePolicy: string,
    promptKey: string,
    threshold: number,
    bypassRequested: boolean
  ): Promise<CacheLookupResult> {
    const scope = this.buildScope(req, teamId, routePolicy, promptKey, bypassRequested);
    if (!scope.eligible) {
      return {
        hit: false,
        type: 'none',
        scopeHash: scope.scopeHash,
        exactKeyHash: scope.exactKeyHash,
        queryText: scope.queryText,
        eligible: false,
        ineligibleReason: scope.reason,
      };
    }

    // L1: Redis exact match (sub-millisecond)
    const l1Key = `tomato:cache:exact:${teamId}:${scope.exactKeyHash}`;
    try {
      const cached = await this.redis.get(l1Key);
      if (cached) {
        await this.redis.hincrby(`tomato:cache:stats:${teamId}`, 'exact_hits', 1).catch(() => {});
        await this.redis.hincrby('tomato:cache:stats:global', 'exact_hits', 1).catch(() => {});
        return {
          hit: true,
          type: 'exact',
          similarity: 1.0,
          response: JSON.parse(cached) as ChatCompletionResponse,
          scopeHash: scope.scopeHash,
          exactKeyHash: scope.exactKeyHash,
          queryText: scope.queryText,
          eligible: true,
        };
      }
    } catch {
      // Redis error shouldn't crash request
    }

    // L2: Vector semantic match isolated strictly by (team_id, scope_hash, unexpired)
    const { embedding } = await generateEmbedding(scope.queryText, config.embeddingDimension);
    const hasPgVec = await isPgVectorAvailable(this.pool);

    try {
      if (hasPgVec) {
        const vecLit = toPgVectorLiteral(embedding);
        const res = await this.pool.query(
          `SELECT id, response_json, 1 - (embedding <=> $1::vector) AS similarity
           FROM semantic_cache
           WHERE team_id = $2
             AND scope_hash = $3
             AND expires_at > NOW()
           ORDER BY embedding <=> $1::vector ASC
           LIMIT 1`,
          [vecLit, teamId, scope.scopeHash]
        );
        const row = res.rows[0];
        if (row && Number(row.similarity) >= threshold) {
          const sim = Number(Number(row.similarity).toFixed(4));
          void this.pool
            .query(`UPDATE semantic_cache SET hit_count = hit_count + 1 WHERE id = $1`, [row.id])
            .catch(() => {});
          void this.redis.hincrby(`tomato:cache:stats:${teamId}`, 'semantic_hits', 1).catch(() => {});
          void this.redis.hincrby('tomato:cache:stats:global', 'semantic_hits', 1).catch(() => {});
          return {
            hit: true,
            type: 'semantic',
            similarity: sim,
            response: row.response_json as ChatCompletionResponse,
            scopeHash: scope.scopeHash,
            exactKeyHash: scope.exactKeyHash,
            queryText: scope.queryText,
            embedding,
            eligible: true,
          };
        }
      } else {
        const res = await this.pool.query(
          `SELECT id, response_json, embedding
           FROM semantic_cache
           WHERE team_id = $1
             AND scope_hash = $2
             AND expires_at > NOW()
           ORDER BY created_at DESC
           LIMIT 150`,
          [teamId, scope.scopeHash]
        );
        let bestRow: { id: string; response_json: ChatCompletionResponse } | null = null;
        let bestSim = -1;
        for (const row of res.rows) {
          const storedEmb = row.embedding as number[];
          const sim = cosineSimilarity(embedding, storedEmb);
          if (sim > bestSim) {
            bestSim = sim;
            bestRow = row;
          }
        }
        if (bestRow && bestSim >= threshold) {
          const sim = Number(bestSim.toFixed(4));
          void this.pool
            .query(`UPDATE semantic_cache SET hit_count = hit_count + 1 WHERE id = $1`, [bestRow.id])
            .catch(() => {});
          void this.redis.hincrby(`tomato:cache:stats:${teamId}`, 'semantic_hits', 1).catch(() => {});
          void this.redis.hincrby('tomato:cache:stats:global', 'semantic_hits', 1).catch(() => {});
          return {
            hit: true,
            type: 'semantic',
            similarity: sim,
            response: bestRow.response_json,
            scopeHash: scope.scopeHash,
            exactKeyHash: scope.exactKeyHash,
            queryText: scope.queryText,
            embedding,
            eligible: true,
          };
        }
      }
    } catch {
      // Cache lookup failure falls back gracefully to cache miss
    }

    void this.redis.hincrby(`tomato:cache:stats:${teamId}`, 'misses', 1).catch(() => {});
    void this.redis.hincrby('tomato:cache:stats:global', 'misses', 1).catch(() => {});
    return {
      hit: false,
      type: 'none',
      scopeHash: scope.scopeHash,
      exactKeyHash: scope.exactKeyHash,
      queryText: scope.queryText,
      embedding,
      eligible: true,
    };
  }

  storeNonBlocking(
    teamId: string,
    lookup: CacheLookupResult,
    response: ChatCompletionResponse,
    resolvedProvider: string,
    resolvedModel: string,
    costInr: number,
    ttlSeconds: number
  ): void {
    if (!lookup.eligible) return;
    if (response.choices[0]?.finish_reason !== 'stop') return;
    if (response.choices[0]?.message?.tool_calls?.length) return;

    const cleanResp: ChatCompletionResponse = {
      id: response.id,
      object: 'chat.completion',
      created: response.created,
      model: response.model,
      choices: response.choices,
      usage: response.usage,
    };

    const l1Key = `tomato:cache:exact:${teamId}:${lookup.exactKeyHash}`;
    void this.redis.set(l1Key, JSON.stringify(cleanResp), 'EX', Math.max(30, ttlSeconds)).catch(() => {});

    // Persist asynchronously to pgvector L2 store
    void (async () => {
      try {
        const embedding =
          lookup.embedding ?? (await generateEmbedding(lookup.queryText, config.embeddingDimension)).embedding;
        const hasPgVec = await isPgVectorAvailable(this.pool);
        const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
        const id = newId('sc');

        if (hasPgVec) {
          await this.pool.query(
            `INSERT INTO semantic_cache
              (id, team_id, scope_hash, exact_key_hash, query_text_redacted, embedding, response_json, resolved_model, resolved_provider, cost_inr_saved, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6::vector, $7::jsonb, $8, $9, $10, $11)`,
            [
              id,
              teamId,
              lookup.scopeHash,
              lookup.exactKeyHash,
              lookup.queryText.slice(0, 1000),
              toPgVectorLiteral(embedding),
              JSON.stringify(cleanResp),
              resolvedModel,
              resolvedProvider,
              costInr,
              expiresAt,
            ]
          );
        } else {
          await this.pool.query(
            `INSERT INTO semantic_cache
              (id, team_id, scope_hash, exact_key_hash, query_text_redacted, embedding, response_json, resolved_model, resolved_provider, cost_inr_saved, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6::double precision[], $7::jsonb, $8, $9, $10, $11)`,
            [
              id,
              teamId,
              lookup.scopeHash,
              lookup.exactKeyHash,
              lookup.queryText.slice(0, 1000),
              embedding,
              JSON.stringify(cleanResp),
              resolvedModel,
              resolvedProvider,
              costInr,
              expiresAt,
            ]
          );
        }
      } catch {
        // Never disrupt hot path on cache write errors
      }
    })();
  }
}
