// In-memory token-bucket rate limiter. Single Zeabur instance, no Redis needed
// (the single-replica assumption from AGENTS.md; scaling >1 replica first needs
// an external rate store). Buckets are evicted opportunistically once we exceed
// MAX_BUCKETS.
//
// §8.3.2 ② - per-org rate limiting. The org-scoped entry point is
// `rateLimitOrg(orgId, bucket, opts)`, which namespaces keys as
// `org:<orgId>:<bucket>` so two orgs NEVER share a bucket - a runaway agent in
// org A cannot exhaust org B's budget. The auth layer (withAuthOrToken) uses it
// to bound each org's API-key request traffic; the storm guards (events/inbox)
// use it for org/site-scoped blast-radius caps.

export type RateLimitOptions = { limit: number; windowMs: number };

export type RateLimitResult = {
  allowed: boolean;
  remaining: number;
  resetMs: number;
};

const buckets = new Map<string, { windowStart: number; count: number }>();
const MAX_BUCKETS = 50_000;

export function rateLimit(key: string, opts: RateLimitOptions): RateLimitResult {
  const now = Date.now();
  let bucket = buckets.get(key);

  if (!bucket || now - bucket.windowStart >= opts.windowMs) {
    bucket = { windowStart: now, count: 0 };
    buckets.set(key, bucket);
  }

  bucket.count += 1;

  if (buckets.size > MAX_BUCKETS) {
    // drop the oldest 10% to bound memory
    const drop = Math.floor(MAX_BUCKETS / 10);
    let i = 0;
    for (const k of buckets.keys()) {
      if (i++ >= drop) break;
      buckets.delete(k);
    }
  }

  return {
    allowed: bucket.count <= opts.limit,
    remaining: Math.max(0, opts.limit - bucket.count),
    resetMs: opts.windowMs - (now - bucket.windowStart),
  };
}

// §8.3.2 ② - org-scoped rate limit. Namespaces the key with the org id so each
// org's budget is isolated. `bucket` is the use-case tag (e.g. 'api',
// 'emit:email_sent'); the full key is `org:<orgId>:<bucket>`.
export function rateLimitOrg(
  orgId: string,
  bucket: string,
  opts: RateLimitOptions,
): RateLimitResult {
  return rateLimit(`org:${orgId}:${bucket}`, opts);
}

export const ORG_API_RATE_WINDOW_MS = 60_000;

export function orgApiRateLimitPerMin(): number {
  const raw = process.env.ORG_API_RATE_LIMIT_PER_MIN;
  if (raw === undefined || raw === '') return 600;
  return Math.max(0, Math.floor(Number(raw)) || 0);
}

export function rateLimitOrgApi(orgId: string): (RateLimitResult & { limit: number }) | null {
  const limit = orgApiRateLimitPerMin();
  if (limit === 0) return null;
  return {
    ...rateLimitOrg(orgId, 'api', { limit, windowMs: ORG_API_RATE_WINDOW_MS }),
    limit,
  };
}

export function getClientIp(req: any): string {
  return (
    req.headers['cf-connecting-ip'] ||
    (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.socket?.remoteAddress ||
    'unknown'
  );
}

// Test-only: clear the in-memory store so unit tests start from a known state.
// Not exported through any runtime path; guarded by being test-only.
export function __resetRateLimiterForTests(): void {
  buckets.clear();
}
