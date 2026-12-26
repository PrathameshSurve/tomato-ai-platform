# Tomato AI Platform — Architecture & Design Decisions

## 1. System Architecture

```mermaid
flowchart LR
    subgraph Clients["Callers (40 Tomato Teams)"]
        APP["Product Services / SDKs"]
        AGENT["Refund-Resolution Agent\n(M8 Reference App)"]
        BROWSER["Engineers & PMs\n(Browser)"]
        MCPCLIENT["AI Assistants\n(Claude / Cursor)"]
    end

    subgraph Edge["Edge Reverse Proxy (nginx)"]
        PROXY["Single Public Domain\n/v1/* · /api/eval/* · /api/* · /agent/* · /mcp"]
    end

    subgraph DataPlane["Data Plane (Hot Path)"]
        GW["Gateway Service\n(Fastify · :3003)\nAuth · RPM Lua · Budget\nPII (EN+HI) · Topics · Cache\nRouter · Circuit Breaker · Schema Repair"]
    end

    subgraph ControlPlane["Control & Ops Plane"]
        CP["Control Plane API\n(Fastify · :3012)"]
        UI["Admin UI\n(React + Vite + Tailwind + Recharts)"]
        MCP["MCP Server\n(Streamable HTTP & stdio · :3014)"]
    end

    subgraph AsyncPlane["Async Pipelines & Workers"]
        RS[("Redis 7\nRPM Lua · Spend · L1 Cache\nStreams: tomato:traces, tomato:evals")]
        TW["Trace Worker\n(Batch INSERT + Ledger Upsert)"]
        ER["Eval Runner\n(Prompt v1 vs v2 × 2 Models)"]
    end

    subgraph Storage["Persistent Storage"]
        PG[("PostgreSQL 16 + pgvector\nTeams · Keys · Prompts · Evals\nTraces · Semantic Cache · Orders")]
    end

    subgraph Providers["Upstream LLM Providers"]
        OAI["OpenAI API\n(gpt-4o-mini / gpt-4o)"]
        GEM["Google Gemini API\n(gemini-2.0-flash / gemini-2.5-pro)"]
        COMPAT["Optional OpenAI-Compat\n(Groq / OpenRouter)"]
    end

    APP --> PROXY
    AGENT -->|"/v1/chat/completions ONLY"| PROXY
    BROWSER --> PROXY
    MCPCLIENT --> MCP

    PROXY --> GW
    PROXY --> CP
    PROXY --> UI
    PROXY --> AGENT
    PROXY --> MCP

    GW <--> RS
    GW <--> PG
    GW --> OAI
    GW --> GEM
    GW --> COMPAT
    GW -. "XADD (fire-and-forget)" .-> RS
    GW -. "Async shadow call" .-> OAI

    CP <--> PG
    CP <--> RS
    CP -. "XADD tomato:evals" .-> RS
    MCP <--> PG
    MCP --> GW

    RS --> TW --> PG
    RS --> ER --> GW
    ER <--> PG
    AGENT <--> PG
```

---

## 2. Where the Hot Path Ends

Everything required to return the first byte / response to the caller stays strictly inside `services/gateway` with **zero blocking writes to PostgreSQL**:

| Stage | Hot Path (Blocking)? | Store / Compute | Typical Overhead |
|---|---|---|---|
| Bearer key lookup & SHA-256 hash | Yes | Redis `GET tomato:apikey:<hash>` (DB only on cold miss) | < 0.5 ms |
| Per-key RPM rate limiting | Yes | Atomic Redis Lua script (`INCR` + `PEXPIRE`) | < 0.5 ms |
| Budget pre-flight (₹ & tokens) | Yes | Redis `MGET` cached monthly spend/tokens | < 0.5 ms |
| Prompt registry resolution | Yes (if requested) | Redis `GET tomato:prompt:<name>` | < 0.3 ms |
| PII redaction (EN + Hindi) & blocked-topic check | Yes | Pure in-memory regex + Verhoeff check | < 0.8 ms |
| L1 Exact Cache lookup | Yes (if eligible) | Redis `GET tomato:cache:exact:<team>:<hash>` | < 0.5 ms |
| L2 Semantic Cache lookup | Yes (on L1 miss) | Postgres `pgvector` HNSW cosine index | 2–6 ms |
| Circuit breaker check + policy routing | Yes | In-memory rolling window + EWMA latency | < 0.1 ms |
| Provider call + retries/fallback | Yes (external) | Upstream HTTPS / SSE | Provider time |
| JSON-schema validation (+ 1 repair if invalid) | Yes (only when `json_schema` set) | In-memory Ajv validator | < 0.5 ms |
| **Spend increment** | **No (fire-and-forget)** | Redis pipeline `INCRBYFLOAT` / `INCRBY` | Async |
| **Semantic cache write** | **No (fire-and-forget)** | Redis `SET` + Postgres `INSERT` | Async |
| **Trace ingestion** | **No (fire-and-forget)** | Redis Stream `XADD tomato:traces` → `trace-worker` | Async |
| **Shadow traffic (G3)** | **No (fire-and-forget)** | Background call → `shadow_comparisons` table | Async |

This keeps **gateway overhead p95 well under 50 ms** even under 50 concurrent SSE streams.

---

## 3. Circuit Breaker State Machine

Implemented per provider in [`packages/shared/src/circuit-breaker.ts`](packages/shared/src/circuit-breaker.ts):

- **`CLOSED` (normal):** Tracks a sliding time window (`CB_WINDOW_MS`, default 30s) of outcomes.
  - Opens immediately when **failures >= `CB_FAILURE_THRESHOLD` (5)** OR when **window total >= 5 and failure rate >= 50%**.
- **`OPEN` (tripped):** Fast-fails / skips the provider immediately with zero upstream latency for `CB_RESET_TIMEOUT_MS` (default 30s). Fallback automatically routes to the next healthy provider.
- **`HALF_OPEN` (recovery probe):** After cooldown elapses, permits up to `CB_HALF_OPEN_PROBES` (2) probe requests:
  - Both succeed → transitions back to **`CLOSED`** and clears failure history.
  - Any probe fails → immediately re-opens to **`OPEN`** for another cooldown period.

**Important Chaos Header Isolation:**
When a test sends `X-Tomato-Chaos: fail-provider=<name>`, the gateway simulates a 503 failure **strictly for that request** and routes to the fallback provider **without** poisoning the shared circuit breaker for other concurrent normal traffic. Real `429`, `5xx`, and timeouts from providers DO update the circuit breaker.

---

## 4. How We Prevent the Semantic Cache From Serving Wrong Answers

Semantic caching is powerful for repeated FAQ/support prompts, and dangerous if scoped loosely. We enforce **5 layered safeguards** in [`services/gateway/src/cache.ts`](services/gateway/src/cache.ts):

1. **Strict per-team isolation:** Every L1 Redis key and every L2 SQL query filters on `team_id = $teamId`. Team A can never receive Team B's cached response.
2. **Scope hashing:** `scope_hash = SHA-256(team_id | requested_model | route_policy | prompt_name:version | response_format_schema_hash | temperature_bucket)`. Promoting a prompt from `v1` → `v2` or changing a JSON schema automatically invalidates matches from older versions.
3. **Deterministic-only caching:** Requests with `temperature > 0.3` skip cache completely (callers requesting creativity never get frozen answers).
4. **No caching for tool-calling or stateful turns:** Requests containing `tools`, `tool_calls`, or `role: "tool"` messages are never cached, preventing stale database/refund actions.
5. **High cosine threshold + TTL + finish-reason check:** Defaults to similarity threshold `0.92` and TTL `3600s`; only responses with `finish_reason === "stop"` are persisted.

*Embedding strategy:* Uses OpenAI `text-embedding-3-small` (or Gemini `text-embedding-004`) when API keys are configured; falls back cleanly to a deterministic 384-dim L2-normalized feature-hashing vector (`localDeterministicEmbed`) in offline/CI/load-test environments.

---

## 5. Data Model

All tables are created idempotently by `runMigrations()` in [`packages/shared/src/db.ts`](packages/shared/src/db.ts):

- **Control Plane & Auth:** `users`, `teams` (budgets, RPM, policy, blocked topics, cache, shadow, A/B configs), `api_keys` (SHA-256 `key_hash` only — plaintext is never stored).
- **Usage Accounting:** `team_usage_monthly` (`team_id`, `period_month`, `spend_inr`, `prompt_tokens`, `completion_tokens`, `total_tokens`, `request_count`).
- **Prompt Registry:** `prompts` (`active_version_id` enables instant atomic zero-deploy promotion) + `prompt_versions`.
- **Evaluations:** `eval_datasets`, `eval_dataset_items`, `eval_runs` (`status`, `summary` matrix JSON), `eval_results`.
- **Observability & Experiments:** `traces` (indexed on `created_at`, `(team_id, created_at)`, `resolved_provider`, `ab_variant`, `shadow_of_trace_id`), `shadow_comparisons`.
- **Semantic Cache:** `semantic_cache` (native `vector(384)` with **HNSW cosine index** when `pgvector` is installed; graceful `DOUBLE PRECISION[]` fallback otherwise).
- **Refund Agent (M8):** `orders`, `order_items`, `refunds`.

---

## 6. Key Trade-Offs

| Decision | Trade-Off Chosen | Why |
|---|---|---|
| **Redis Lua RPM vs sliding-log ZSET** | Fixed-window minute counter with `PEXPIRE` | O(1) memory and sub-ms atomic execution per key vs O(N) sorted-set memory per request. Small boundary burst tradeoff acceptable for RPM enforcement. |
| **Async Redis Streams for traces** | Eventual consistency (0.5–1s lag) | Never puts Postgres write latency or downtime on the LLM hot path. Survives brief DB restarts via consumer-group PEL/XACK. |
| **In-memory Circuit Breaker + EWMA** | Per-replica state initially | Zero network hop on routing decision. At multi-replica scale, publish breaker state changes over Redis Pub/Sub so all pods trip together within ms. |
| **Local hash embeddings fallback** | Less semantic recall than neural embeddings when no API key is set | Guarantees deterministic sub-ms caching in offline tests/load tests while seamlessly upgrading to `text-embedding-3-small` / `text-embedding-004` in production. |
| **Fail-open on transient Redis hiccup** | Brief unprotected window over hard outage | Avoids turning a Redis restart into a company-wide LLM outage (same reason teams adopted a resilient gateway). |
| **Streaming fallback only before first chunk** | Cannot swap providers mid-stream | Once SSE bytes are committed to the client, switching providers would corrupt tokens; pre-first-chunk fallback covers 429/5xx/timeouts cleanly. |

---

## 7. What Breaks First at 10× Traffic?

1. **PostgreSQL `traces` table & `semantic_cache` HNSW scan:**
   - At 10× traffic (~500+ RPS), single-node Postgres writes and `traces` analytics queries (`percentile_cont`) contend on I/O and CPU.
   - *Fix:* Partition `traces` by day, move hot analytics & traces to **ClickHouse** (already decoupled behind Redis Streams — zero gateway code change!), and add read replicas / PgBouncer.
2. **External Embedding API calls on L2 cache miss:**
   - Calling OpenAI/Gemini embeddings synchronously adds 50–150 ms to cache-miss tail latency and can hit embedding RPM limits.
   - *Fix:* Local ONNX/fastembed sidecar (`bge-small-en-v1.5`) or dedicated GPU embedding batcher + L1 Redis exact cache (already absorbs hot repeats).
3. **Single-process Redis Stream consumer (`trace-worker`):**
   - One worker batch-inserting 100 rows/flush eventually lags behind spike bursts.
   - *Fix:* Horizontally scale `trace-worker` pods inside the same consumer group (`trace-workers`) — Redis Streams automatically load-balances partitions across workers.
4. **Per-replica Circuit Breakers & Spend Drift:**
   - With N gateway pods, each pod might send up to `N × failureThreshold` probes before opening, and concurrent in-flight requests can slightly overshoot a tight budget by the sum of in-flight tokens.
   - *Fix:* Sync breaker transitions via Redis Pub/Sub; reserve an estimated worst-case token cost pre-flight and reconcile delta post-response.
5. **Single Node.js gateway event loop:**
   - Regex PII scanning on huge (100k+ char) payloads is CPU-bound on the JS thread.
   - *Fix:* Cap/chunk scanned fields, run stateless gateway replicas behind an L7 load balancer, or offload PII scanning to a Rust/WASM worker.
