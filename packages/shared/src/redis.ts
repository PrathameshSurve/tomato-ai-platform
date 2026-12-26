import { Redis } from 'ioredis';
import { config } from './config.js';
import type { TraceEvent } from './types.js';

let _redis: Redis | null = null;

export function createRedisClient(name = 'tomato'): Redis {
  return new Redis(config.redisUrl, {
    connectionName: name,
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    retryStrategy(times) {
      return Math.min(times * 200, 3000);
    },
  });
}

export function getRedis(): Redis {
  if (!_redis) {
    _redis = createRedisClient('tomato-shared');
  }
  return _redis;
}

/**
 * Atomic per-key RPM rate limit using Redis fixed-window with millisecond precision
 * (sliding counter approximation via INCR + PEXPIRE).
 * Returns [allowed (1|0), currentCount, remaining, resetEpochSec].
 */
export const RPM_LUA_SCRIPT = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local now_ms = tonumber(ARGV[3])

local current = redis.call('INCR', key)
if current == 1 then
  redis.call('PEXPIRE', key, window_ms)
end

local pttl = redis.call('PTTL', key)
if pttl < 0 then
  redis.call('PEXPIRE', key, window_ms)
  pttl = window_ms
end

local reset_sec = math.floor((now_ms + pttl) / 1000)
if current > limit then
  return {0, current, 0, reset_sec, math.ceil(pttl / 1000)}
end
return {1, current, limit - current, reset_sec, 0}
`;

export function currentMonthKey(date = new Date()): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function spendRedisKey(teamId: string, month = currentMonthKey()): string {
  return `tomato:spend:${teamId}:${month}`;
}

export function tokensRedisKey(teamId: string, month = currentMonthKey()): string {
  return `tomato:tokens:${teamId}:${month}`;
}

export function apiKeyCacheKey(keyHash: string): string {
  return `tomato:apikey:${keyHash}`;
}

export function promptCacheKey(promptName: string, version?: number): string {
  return version !== undefined
    ? `tomato:prompt:${promptName}:v${version}`
    : `tomato:prompt:${promptName}:active`;
}

export function publishTraceNonBlocking(redis: Redis, trace: TraceEvent): void {
  // Fire-and-forget onto Redis Stream so tracing NEVER blocks the hot path response
  void redis
    .xadd(
      config.traceStreamKey,
      'MAXLEN',
      '~',
      '100000',
      '*',
      'payload',
      JSON.stringify(trace)
    )
    .catch(() => {
      // Drop silently on transient queue outage rather than hurting user requests
    });
}
