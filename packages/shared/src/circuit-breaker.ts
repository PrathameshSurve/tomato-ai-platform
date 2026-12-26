import type { CircuitState, ProviderHealthSnapshot } from './types.js';

export interface CircuitBreakerOptions {
  failureThreshold: number; // consecutive or windowed failures to trip OPEN
  failureRateThreshold?: number; // 0..1 ratio when minRequests met
  minRequestsInWindow?: number;
  windowMs: number;
  resetTimeoutMs: number;
  halfOpenProbes: number;
  now?: () => number;
}

interface Outcome {
  ts: number;
  ok: boolean;
}

export class ProviderCircuitBreaker {
  private state: CircuitState = 'CLOSED';
  private outcomes: Outcome[] = [];
  private openedAt: number | null = null;
  private halfOpenSuccesses = 0;
  private halfOpenInFlight = 0;
  private lastFailureAt: number | null = null;
  private ewmaLatencyMs: number;
  private readonly now: () => number;
  private readonly failureRateThreshold: number;
  private readonly minRequestsInWindow: number;

  constructor(
    public readonly provider: string,
    private readonly opts: CircuitBreakerOptions,
    initialLatencyMs = 400
  ) {
    this.now = opts.now ?? (() => Date.now());
    this.ewmaLatencyMs = initialLatencyMs;
    this.failureRateThreshold = opts.failureRateThreshold ?? 0.5;
    this.minRequestsInWindow = opts.minRequestsInWindow ?? opts.failureThreshold;
  }

  private prune(now: number): void {
    const cutoff = now - this.opts.windowMs;
    while (this.outcomes.length > 0 && this.outcomes[0].ts < cutoff) {
      this.outcomes.shift();
    }
  }

  canExecute(): boolean {
    const now = this.now();
    this.prune(now);

    if (this.state === 'CLOSED') {
      return true;
    }

    if (this.state === 'OPEN') {
      if (this.openedAt !== null && now - this.openedAt >= this.opts.resetTimeoutMs) {
        this.state = 'HALF_OPEN';
        this.halfOpenSuccesses = 0;
        this.halfOpenInFlight = 1;
        return true;
      }
      return false;
    }

    // HALF_OPEN: allow bounded probe requests
    if (this.halfOpenInFlight < this.opts.halfOpenProbes) {
      this.halfOpenInFlight += 1;
      return true;
    }
    return false;
  }

  recordSuccess(latencyMs?: number): void {
    const now = this.now();
    this.prune(now);

    if (latencyMs !== undefined && latencyMs >= 0) {
      this.ewmaLatencyMs = Number((this.ewmaLatencyMs * 0.8 + latencyMs * 0.2).toFixed(1));
    }

    this.outcomes.push({ ts: now, ok: true });

    if (this.state === 'HALF_OPEN') {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      this.halfOpenSuccesses += 1;
      if (this.halfOpenSuccesses >= this.opts.halfOpenProbes) {
        this.state = 'CLOSED';
        this.openedAt = null;
        this.halfOpenSuccesses = 0;
        this.outcomes = [];
      }
    }
  }

  recordFailure(): void {
    const now = this.now();
    this.prune(now);
    this.lastFailureAt = now;
    this.outcomes.push({ ts: now, ok: false });

    if (this.state === 'HALF_OPEN') {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      this.state = 'OPEN';
      this.openedAt = now;
      this.halfOpenSuccesses = 0;
      return;
    }

    if (this.state === 'CLOSED') {
      const failures = this.outcomes.filter((o) => !o.ok).length;
      const total = this.outcomes.length;
      const failureRate = total > 0 ? failures / total : 0;

      if (
        failures >= this.opts.failureThreshold ||
        (total >= this.minRequestsInWindow && failureRate >= this.failureRateThreshold)
      ) {
        this.state = 'OPEN';
        this.openedAt = now;
      }
    }
  }

  forceState(state: CircuitState): void {
    this.state = state;
    this.openedAt = state === 'OPEN' ? this.now() : null;
    this.halfOpenSuccesses = 0;
    this.halfOpenInFlight = 0;
    if (state === 'CLOSED') this.outcomes = [];
  }

  getEwmaLatencyMs(): number {
    return this.ewmaLatencyMs;
  }

  snapshot(): ProviderHealthSnapshot {
    const now = this.now();
    this.prune(now);
    const failures = this.outcomes.filter((o) => !o.ok).length;
    const successes = this.outcomes.length - failures;
    const total = this.outcomes.length;
    return {
      provider: this.provider,
      state: this.state,
      failureCount: failures,
      successCount: successes,
      totalInWindow: total,
      failureRate: total > 0 ? Number((failures / total).toFixed(3)) : 0,
      lastFailureAt: this.lastFailureAt,
      openedAt: this.openedAt,
      nextAttemptAt:
        this.state === 'OPEN' && this.openedAt !== null
          ? this.openedAt + this.opts.resetTimeoutMs
          : null,
      ewmaLatencyMs: this.ewmaLatencyMs,
    };
  }
}

export class CircuitBreakerRegistry {
  private readonly breakers = new Map<string, ProviderCircuitBreaker>();

  constructor(private readonly defaults: CircuitBreakerOptions) {}

  get(provider: string, initialLatencyMs?: number): ProviderCircuitBreaker {
    let cb = this.breakers.get(provider);
    if (!cb) {
      cb = new ProviderCircuitBreaker(provider, this.defaults, initialLatencyMs);
      this.breakers.set(provider, cb);
    }
    return cb;
  }

  snapshots(): ProviderHealthSnapshot[] {
    return Array.from(this.breakers.values()).map((b) => b.snapshot());
  }

  latencyMap(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [provider, cb] of this.breakers.entries()) {
      out[provider] = cb.getEwmaLatencyMs();
    }
    return out;
  }
}
