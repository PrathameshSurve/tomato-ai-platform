export type RoutingPolicy = 'cheapest' | 'fastest' | 'best_quality';

export type ProviderName = 'openai' | 'gemini' | 'groq' | 'openrouter' | string;

export interface ChatMessageContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string; detail?: string };
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
  index?: number;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ChatMessageContentPart[] | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export interface ResponseFormat {
  type: 'text' | 'json_object' | 'json_schema';
  json_schema?: {
    name: string;
    description?: string;
    schema: Record<string, unknown>;
    strict?: boolean;
  };
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  tools?: ToolDefinition[];
  tool_choice?: 'none' | 'auto' | 'required' | { type: 'function'; function: { name: string } };
  response_format?: ResponseFormat;
  stop?: string | string[];
  user?: string;
  metadata?: {
    prompt_name?: string;
    prompt_version?: number;
    variables?: Record<string, string | number | boolean>;
    session_id?: string;
    agent?: string;
    skip_cache?: boolean;
    [key: string]: unknown;
  };
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface ChatCompletionResponse {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: ChatMessage;
    finish_reason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | null;
  }>;
  usage: Usage;
  tomato?: {
    trace_id: string;
    provider: string;
    model: string;
    route_policy: RoutingPolicy;
    cache_hit: boolean;
    cache_type: 'none' | 'exact' | 'semantic';
    cache_similarity?: number;
    fallback_used: boolean;
    fallback_from?: string[];
    pii_redacted_count: number;
    pii_types: string[];
    schema_repaired: boolean;
    cost_inr: number;
    ab_variant?: 'A' | 'B' | null;
    gateway_overhead_ms: number;
  };
}

export interface ChatCompletionChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: {
      role?: 'assistant';
      content?: string | null;
      tool_calls?: Array<{
        index: number;
        id?: string;
        type?: 'function';
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | null;
  }>;
  usage?: Usage | null;
}

export interface ModelSpec {
  id: string;
  provider: ProviderName;
  inputCostUsdPer1M: number;
  outputCostUsdPer1M: number;
  qualityTier: number; // 1 (basic) - 10 (frontier)
  baselineLatencyMs: number;
  contextWindow: number;
  supportsTools: boolean;
  supportsJsonSchema: boolean;
  supportsStreaming: boolean;
  aliases?: string[];
}

export interface TeamAuthContext {
  team_id: string;
  team_name: string;
  api_key_id: string;
  api_key_prefix: string;
  rpm_limit: number;
  budget_inr: number;
  token_budget: number;
  routing_policy: RoutingPolicy;
  blocked_topics: string[];
  cache_enabled: boolean;
  cache_threshold: number;
  cache_ttl_seconds: number;
  shadow_enabled: boolean;
  shadow_model: string | null;
  shadow_sample_rate: number;
  ab_enabled: boolean;
  ab_split_pct: number;
  ab_model_a: string | null;
  ab_model_b: string | null;
  ab_prompt_name: string | null;
  ab_prompt_version_a: number | null;
  ab_prompt_version_b: number | null;
}

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface ProviderHealthSnapshot {
  provider: string;
  state: CircuitState;
  failureCount: number;
  successCount: number;
  totalInWindow: number;
  failureRate: number;
  lastFailureAt: number | null;
  openedAt: number | null;
  nextAttemptAt: number | null;
  ewmaLatencyMs: number;
}

export interface TraceEvent {
  id: string;
  request_id: string;
  team_id: string;
  api_key_id: string | null;
  route_policy: string;
  requested_model: string;
  resolved_provider: string | null;
  resolved_model: string | null;
  prompt_name: string | null;
  prompt_version: number | null;
  ab_variant: 'A' | 'B' | null;
  shadow_of_trace_id: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost_inr: number;
  total_latency_ms: number;
  provider_latency_ms: number;
  gateway_overhead_ms: number;
  cache_hit: boolean;
  cache_type: 'none' | 'exact' | 'semantic';
  cache_similarity: number | null;
  fallback_used: boolean;
  fallback_from: string[];
  retry_count: number;
  chaos_triggered: boolean;
  pii_redacted_count: number;
  pii_types: string[];
  blocked_topic: string | null;
  schema_validated: boolean;
  schema_repaired: boolean;
  status_code: number;
  error_type: string | null;
  error_message: string | null;
  request_preview: string;
  response_preview: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface ShadowComparisonEvent {
  primary_trace_id: string;
  shadow_trace_id: string;
  team_id: string;
  primary_model: string;
  shadow_model: string;
  primary_latency_ms: number;
  shadow_latency_ms: number;
  primary_cost_inr: number;
  shadow_cost_inr: number;
  primary_tokens: number;
  shadow_tokens: number;
  agreement_score: number;
  shadow_error: string | null;
  primary_preview: string;
  shadow_preview: string;
  created_at: string;
}

export interface EvalJobPayload {
  run_id: string;
  triggered_at: string;
}
