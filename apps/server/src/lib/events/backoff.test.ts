// Unit tests for the delivery retry schedule (design §4): exponential backoff
// 30s → 2m → 10m → 1h → 4h → 12h → 24h → 24h (8 retries ≈ 3 days) → dead.
import { describe, it, expect } from 'bun:test';
import { nextRetry, MAX_DELIVERY_ATTEMPTS } from '@/lib/events/backoff';

const NOW = new Date('2026-07-17T00:00:00Z');

describe('nextRetry', () => {
  it('walks the documented backoff sequence', () => {
    const expectedMs = [
      30 * 1000,
      2 * 60 * 1000,
      10 * 60 * 1000,
      60 * 60 * 1000,
      4 * 60 * 60 * 1000,
      12 * 60 * 60 * 1000,
      24 * 60 * 60 * 1000,
      24 * 60 * 60 * 1000,
    ];
    expectedMs.forEach((delay, i) => {
      const attemptCount = i + 1; // attempts already made
      const retry = nextRetry(attemptCount, NOW);
      expect(retry.status).toBe('failed');
      if (retry.status === 'failed') {
        expect(retry.nextAttemptAt.getTime() - NOW.getTime()).toBe(delay);
      }
    });
  });

  it('goes dead after the retries are exhausted', () => {
    // 8 backoff steps = 8 retries; the 9th failure (initial + 8 retries made)
    // is the dead terminal.
    expect(nextRetry(9, NOW)).toEqual({ status: 'dead', nextAttemptAt: null });
    expect(nextRetry(10, NOW)).toEqual({ status: 'dead', nextAttemptAt: null });
    expect(MAX_DELIVERY_ATTEMPTS).toBe(9);
  });

  it('totals roughly three days of retry coverage', () => {
    let total = 0;
    for (let attempt = 1; attempt <= 8; attempt++) {
      const retry = nextRetry(attempt, NOW);
      if (retry.status === 'failed') total += retry.nextAttemptAt.getTime() - NOW.getTime();
    }
    const twoDays = 2 * 24 * 60 * 60 * 1000;
    const fourDays = 4 * 24 * 60 * 60 * 1000;
    expect(total).toBeGreaterThan(twoDays);
    expect(total).toBeLessThan(fourDays);
  });
});
