// Pure retry schedule (design §4): exponential backoff 30s → 2m → 10m → 1h →
// 4h → 12h → 24h → 24h (8 retries ≈ 3 days), then the delivery goes `dead`.

const BACKOFF_MS = [
  30 * 1000,
  2 * 60 * 1000,
  10 * 60 * 1000,
  60 * 60 * 1000,
  4 * 60 * 60 * 1000,
  12 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000,
] as const;

// attemptCount is the number of attempts ALREADY made (1-based after the first
// failure). Returns the next state: a `failed` row scheduled backoff[n-1] out,
// or `dead` once the retries are exhausted.
export function nextRetry(
  attemptCount: number,
  now: Date,
): { status: 'failed'; nextAttemptAt: Date } | { status: 'dead'; nextAttemptAt: null } {
  if (attemptCount > BACKOFF_MS.length) return { status: 'dead', nextAttemptAt: null };
  return {
    status: 'failed',
    nextAttemptAt: new Date(now.getTime() + BACKOFF_MS[attemptCount - 1]),
  };
}

export const MAX_DELIVERY_ATTEMPTS = BACKOFF_MS.length + 1; // initial + 8 retries
