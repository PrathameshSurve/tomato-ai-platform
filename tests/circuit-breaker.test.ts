import { describe, expect, it } from 'vitest';
import { ProviderCircuitBreaker } from '@tomato/shared';

describe('ProviderCircuitBreaker', () => {
  it('transitions CLOSED -> OPEN -> HALF_OPEN -> CLOSED', () => {
    let now = 1_000_000;
    const cb = new ProviderCircuitBreaker('openai', {
      failureThreshold: 3,
      windowMs: 30_000,
      resetTimeoutMs: 10_000,
      halfOpenProbes: 2,
      now: () => now,
    });

    expect(cb.snapshot().state).toBe('CLOSED');
    expect(cb.canExecute()).toBe(true);

    cb.recordFailure();
    cb.recordFailure();
    expect(cb.snapshot().state).toBe('CLOSED');

    cb.recordFailure();
    expect(cb.snapshot().state).toBe('OPEN');
    expect(cb.canExecute()).toBe(false);

    // Still inside cooldown
    now += 5_000;
    expect(cb.canExecute()).toBe(false);

    // Cooldown elapsed -> HALF_OPEN probe allowed
    now += 5_001;
    expect(cb.canExecute()).toBe(true);
    expect(cb.snapshot().state).toBe('HALF_OPEN');

    cb.recordSuccess(200);
    expect(cb.snapshot().state).toBe('HALF_OPEN');

    expect(cb.canExecute()).toBe(true);
    cb.recordSuccess(180);
    expect(cb.snapshot().state).toBe('CLOSED');
  });

  it('re-opens immediately on HALF_OPEN probe failure', () => {
    let now = 1_000_000;
    const cb = new ProviderCircuitBreaker('gemini', {
      failureThreshold: 2,
      windowMs: 30_000,
      resetTimeoutMs: 5_000,
      halfOpenProbes: 2,
      now: () => now,
    });

    cb.recordFailure();
    cb.recordFailure();
    expect(cb.snapshot().state).toBe('OPEN');

    now += 6_000;
    expect(cb.canExecute()).toBe(true);
    expect(cb.snapshot().state).toBe('HALF_OPEN');

    cb.recordFailure();
    expect(cb.snapshot().state).toBe('OPEN');
  });
});
