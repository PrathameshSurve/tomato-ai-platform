# Tomato AI Platform

An **OpenAI-compatible multi-service LLM gateway, control plane, async trace pipeline, prompt registry, evaluation runner, refund-resolution agent, MCP server, and admin dashboard** built for Tomato's 40 product teams.

---

## Services & Architecture

| Service | Port | Tech | Responsibility |
|---|---|---|---|
| **gateway** | `:3001` | Fastify + TypeScript | Hot-path OpenAI-compatible API (`POST /v1/chat/completions`), SSE streaming, tool calls, routing policies, circuit breakers, chaos hook, RPM/budget limits, L1+L2 semantic cache, EN+HI PII redaction, blocked topics, JSON-schema repair, shadow traffic, A/B routing |
| **control-plane** | `:3002` | Fastify + TypeScript | Auth (JWT), teams, API keys, budgets, routing/shadow/A-B policies, versioned prompt registry + zero-deploy promotion, eval orchestration, trace & analytics APIs |
| **trace-worker** | worker | TypeScript | Consumes Redis Stream `tomato:traces` consumer group → batch-inserts into Postgres `traces` + updates `team_usage_monthly` spend ledger (never blocks gateway!) |
| **eval-runner** | worker | TypeScript | Background eval jobs comparing prompt `v1 vs v2` across 2 models through the gateway on accuracy, latency, and cost (₹) |
| **refund-agent** | `:3003` | Fastify + TypeScript | Reference app (M8): tool-calling refund agent over mock Postgres orders DB; talks to LLMs **exclusively** through the gateway |
| **mcp-server** | `:3004` | MCP SDK (`@modelcontextprotocol/sdk`) | Bonus: exposes Tomato analytics/ops tools (`top_spending_teams`, `get_latency_metrics`, `get_provider_health`, etc.) via **Streamable HTTP (`/mcp`)** and **stdio** |
| **admin-ui** | `:8080` (prod) / `:5173` (dev) | React + Vite + Tailwind + Recharts | Full Admin UI + reverse proxy exposing everything on a single origin |
| **postgres** | `:5432` | `pgvector/pgvector:pg16` | Control plane, traces, evals, orders, and HNSW semantic cache |
| **redis** | `:6379` | `redis:7-alpine` | Atomic Lua RPM limits, spend counters, L1 cache, key/prompt cache, Redis Streams |

See [`ARCHITECTURE.md`](./ARCHITECTURE.md) for the full diagram, hot-path boundary, circuit breaker state machine, cache safety guarantees, data model, trade-offs, and 10× scaling analysis.

---

## Feature Status

### Core (Mandatory)
- [x] **M1 Gateway:** OpenAI-compatible `POST /v1/chat/completions` & `GET /v1/models` with SSE streaming and tool calls across real **OpenAI** + **Gemini** adapters (+ optional Groq/OpenRouter OpenAI-compat adapters). Per-team API keys (SHA-256 hashed).
- [x] **M2 Routing & Resilience:** Per-team `cheapest`, `fastest`, `best_quality` routing; unknown models (`"auto"`) route by team policy; automatic fallback on 429/5xx/timeouts with exponential backoff + jitter and rolling-window circuit breaker (`CLOSED` → `OPEN` → `HALF_OPEN`); `X-Tomato-Chaos: fail-provider=<name>` triggers fallback cleanly without poisoning healthy traffic.
- [x] **M3 Budgets & Rate Limits:** Atomic Redis Lua per-key RPM limits, per-team monthly ₹ and token budgets, exact provider token usage accounting, clear `429` OpenAI-formatted errors with `Retry-After`.
- [x] **M4 Semantic Cache:** Two-tier cache (L1 Redis exact + L2 Postgres `pgvector` HNSW cosine similarity with graceful `DOUBLE PRECISION[]` fallback), configurable threshold & TTL, strict `team_id` + `scope_hash` isolation, temperature/tool safety guards, hit-rate metrics.
- [x] **M5 Guardrails:** PII redaction (phone, email, Aadhaar with Verhoeff check, PAN) **before provider and logs**; per-team blocked-topics policy (400 `policy_violation`); JSON-schema output validation (`ajv`) with **1 automatic repair retry**.
- [x] **M6 Prompt Registry & Evals:** Versioned prompts with `{{variables}}`, eval datasets, background `eval-runner` comparing v1 vs v2 across 2 models on accuracy/latency/cost, zero-deploy atomic promotion with Redis invalidation.
- [x] **M7 Observability:** Non-blocking Redis Streams → `trace-worker` → Postgres trace pipeline; dashboard with p50/p95 total & gateway overhead latency, error rate, cache hit rate, fallback counts, PII redactions, and spend by team.
- [x] **M8 Reference Agent:** Refund-resolution agent with 5 tools (`get_order`, `get_customer_history`, `check_refund_eligibility`, `issue_refund`, `escalate_to_human`) on a mock orders DB running strictly through the gateway with clickable trace links.

### Good to Have
- [x] **G1 Admin UI:** Complete React dashboard for teams, keys, budgets, policies, prompts, evals, traces, refund agent playground, and live Chaos/PII Lab.
- [x] **G2 Load Test:** `scripts/load-test.ts` benchmarks 50 concurrent SSE streams and reports gateway overhead p50/p95/p99 separately from provider time (see Results below).
- [x] **G3 Shadow Traffic:** Async background dispatch to candidate model with side-by-side latency, cost, and lexical agreement report.

### Bonus (+30)
- [x] **MCP Server:** `@modelcontextprotocol/sdk` server over Streamable HTTP (`/mcp`) and stdio (`npm run start:stdio -w @tomato/mcp-server`) — supports *"Which team spent the most yesterday?"* (`top_spending_teams`).
- [x] **A/B Routing with Online Metrics:** Per-team configurable traffic split (`ab_split_pct`) between model/prompt variants A & B with live p50/p95, cost, error, and fallback comparisons.
- [x] **Hindi PII Detection:** Detects and redacts Devanagari digits (`०-९`) and Hindi context cues (`फ़ोन`, `मोबाइल`, `आधार`, `पैन`) plus Hindi blocked-topic synonyms.

---

## Required Contract & Test Hooks

All required endpoints are preserved exactly (enabled when `ENABLE_EVAL_HOOKS=true`):

- `POST /v1/chat/completions` — OpenAI-compatible (`Authorization: Bearer <api_key>`, `stream: true`, `tools`, `response_format`, `"model": "auto"`).
- Chaos header: `X-Tomato-Chaos: fail-provider=<name>`
- `POST /api/eval/team` — Optional body `{ "rpm", "budget_inr", "blocked_topics" }` → returns `201` `{ "api_key", "team_id", ... }`.
- `GET /api/eval/providers` — Returns `{ "providers": ["openai", "gemini", ...] }`.

---

## Test Logins (Demo / Incognito)

| Role | Email | Password |
|---|---|---|
| **Admin** (full read/write) | `admin@tomato.ai` | `tomato-admin-demo` |
| **Viewer** (read-only) | `viewer@tomato.ai` | `tomato-viewer-demo` |

*(Configurable via `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `VIEWER_EMAIL`, `VIEWER_PASSWORD` in `.env`.)*

---

## Setup & Running Locally

### Option 1: Docker Compose (Recommended — full multi-service stack)

```bash
# 1. Configure environment
cp .env.example .env
# Edit .env: add OPENAI_API_KEY and GEMINI_API_KEY (or set ENABLE_MOCK_PROVIDERS=true for offline testing)

# 2. Boot all services (Postgres+pgvector, Redis, Gateway, Control Plane, Trace Worker, Eval Runner, Refund Agent, MCP Server, Admin UI)
docker compose up --build -d

# 3. Seed demo users, teams, prompts, eval dataset, mock orders, and baseline traces
docker compose exec control-plane npx tsx scripts/seed.ts

# 4. Open Admin UI (also reverse-proxies /v1/*, /api/eval/*, /api/*, /agent/*, /mcp)
# http://localhost:8083 (Gateway direct: http://localhost:3003)
```

### Option 2: Local Dev (Node 20+)

```bash
npm install
cp .env.example .env
# Ensure PostgreSQL and Redis are running and DATABASE_URL / REDIS_URL point to them
npm run build
npm run seed

# Start services in separate terminals (or via your process manager):
npm run start -w @tomato/gateway
npm run start -w @tomato/control-plane
npm run start -w @tomato/trace-worker
npm run start -w @tomato/eval-runner
npm run start -w @tomato/refund-agent
npm run start -w @tomato/mcp-server
npm run dev -w @tomato/admin-ui
```

### Cloud Deployment (Render Blueprint / Railway)

- `render.yaml` defines all 7 services (`gateway`, `control-plane`, `trace-worker`, `eval-runner`, `refund-agent`, `mcp-server`, `admin-ui`).
- Provision managed **Postgres with pgvector** (Render Postgres / Supabase / Neon) and **Redis** (Render Key Value / Upstash), set env secrets, and run `npm run seed` once against `DATABASE_URL`.
- Never commit `.env` or API keys — only `.env.example` is tracked.

---

## Verification, Tests & Load Test (G2)

```bash
# Unit tests (no Docker/DB required): PII EN+HI, circuit breaker, routing/pricing, embeddings, JSON-schema repair
npm test

# Live E2E contract suite against running gateway
GATEWAY_URL=http://localhost:3003 npm run verify:e2e

# G2: 50 concurrent SSE streams load test (isolates gateway overhead via X-Tomato-Gateway-Overhead-Ms)
GATEWAY_URL=http://localhost:3003 CONCURRENCY=50 TOTAL_REQUESTS=150 npm run load-test
```

### Load Test Results (G2)

Measured on Docker Compose stack (`ENABLE_MOCK_PROVIDERS=true`, 150 SSE streams, 50 concurrent, `provider latency` excluded via `X-Tomato-Gateway-Overhead-Ms`):

| Metric | Target | Measured |
|---|---|---|
| Concurrency | 50 SSE streams | **50** |
| Total Requests | — | **150** (150 succeeded / 0 failed) |
| Error Rate | 0.00% | **0.00%** |
| Wall Time | — | **0.48 s** |
| Throughput | — | **311.1 streams/s** |
| Gateway Overhead p50 | < 15 ms | **12.93 ms** |
| Gateway Overhead p95 | **< 50 ms** | **38.37 ms (PASS)** |
| Gateway Overhead p99 | — | **53.20 ms** |
| End-to-End Total p50 / p95 / p99 | — | **146.31 / 215.00 / 267.87 ms** |

---

## AI Usage Log

This project was developed with AI pair-programming assistance (Antigravity) during architecture design, boilerplate generation, adapter implementation, React dashboard scaffolding, and unit-test authoring. All architectural decisions (hot-path boundary, circuit breaker semantics, chaos header isolation, semantic cache scoping, Hindi Devanagari PII rules, and async Redis Streams pipeline) were reviewed, structured into modular TypeScript workspaces, and verified with automated unit tests and strict TypeScript builds.
